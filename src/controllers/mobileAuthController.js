"use strict";

const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const prisma = require("../config/db");
const { generateOTP, sendMobileOTP } = require("../services/otpService");
const { normalizePhone } = require("../utils/phone");

const PLACEHOLDER_DOMAIN = "@phone.lurnstack.local";
const OTP_EXPIRY_MINUTES = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 30;

function isPlaceholderEmail(email) {
  return !email || String(email).trim().toLowerCase().endsWith(PLACEHOLDER_DOMAIN);
}

function isValidEmailFormat(email) {
  const clean = String(email || "").trim().toLowerCase();
  if (!clean || clean.length > 254 || clean.endsWith(PLACEHOLDER_DOMAIN)) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean) && !clean.includes("..");
}

/**
 * Resolves canonical digits & local 10-digit suffix from raw phone + countryCode.
 */
function parseMobileInput(rawPhone, rawCountryCode = "+91") {
  const countryDigits = String(rawCountryCode || "+91").replace(/\D/g, "") || "91";
  let phoneDigits = normalizePhone(rawPhone);

  // Strip country code if user pasted full number into phone box (e.g., +91 9876543210)
  if (phoneDigits.length > 10 && phoneDigits.startsWith(countryDigits)) {
    phoneDigits = phoneDigits.slice(countryDigits.length);
  }
  if (phoneDigits.length === 11 && phoneDigits.startsWith("0")) {
    phoneDigits = phoneDigits.slice(1);
  }

  const normalized = `${countryDigits}${phoneDigits}`;
  const formatted = `+${countryDigits}${phoneDigits}`;
  const localTen = phoneDigits.length >= 10 ? phoneDigits.slice(-10) : phoneDigits;

  return { countryDigits, phoneDigits, normalized, formatted, localTen };
}

function formatMobileAuthUser(user) {
  let finalRole = user.role;
  if (user.role === "TRAINER") finalRole = "trainer";
  else if (user.role === "TRIDIN_CANDIDATE") finalRole = "tridin";

  const hasPlaceholderEmail = isPlaceholderEmail(user.email);
  const needsProfileCompletion =
    hasPlaceholderEmail || !user.fullName || user.fullName === "Learner" || user.fullName === "Student";

  return {
    jwtRole: finalRole,
    user: {
      id: user.id,
      name: user.fullName,
      fullName: user.fullName,
      email: hasPlaceholderEmail ? "" : user.email,
      EMAIL_ADDRESS: hasPlaceholderEmail ? "" : user.email,
      phoneNumber: user.phoneNumber,
      role: finalRole,
      isActive: user.isActive,
      profilePhotoUrl: user.profilePhotoUrl || null,
      needsProfileCompletion,
    },
  };
}

/**
 * Finds an existing user matching the normalized mobile number (same matching logic as registerUser).
 */
async function findUserByMobile(normalized, localTen) {
  return prisma.user.findFirst({
    where: {
      OR: [
        { phoneNormalized: normalized },
        ...(localTen.length >= 10
          ? [
              { phoneNormalized: { endsWith: localTen } },
              { phoneNumber: { endsWith: localTen } },
            ]
          : []),
      ],
    },
  });
}

// ─────────────────────────────────────────────
// @desc    Send 6-digit SMS OTP for Mobile App Login/Signup
// @route   POST /api/auth/mobile/send-otp
// @access  Public (Mobile App only — website flow untouched)
// ─────────────────────────────────────────────
const sendMobileOTPController = async (req, res) => {
  try {
    const { phone, countryCode = "+91" } = req.body;
    const { countryDigits, phoneDigits, normalized, formatted, localTen } = parseMobileInput(phone, countryCode);

    if (!phoneDigits || (countryDigits === "91" ? phoneDigits.length !== 10 : phoneDigits.length < 7 || phoneDigits.length > 15)) {
      return res.status(400).json({
        success: false,
        message: countryDigits === "91"
          ? "Please enter a valid 10-digit mobile number."
          : "Please enter a valid mobile number.",
      });
    }

    // Check 30s resend cooldown to prevent SMS spam
    const latestOtp = await prisma.oTPVerification.findFirst({
      where: { identifier: normalized },
      orderBy: { createdAt: "desc" },
    });

    if (latestOtp) {
      const elapsedSec = Math.floor((Date.now() - new Date(latestOtp.createdAt).getTime()) / 1000);
      if (elapsedSec < OTP_RESEND_COOLDOWN_SECONDS) {
        const waitSec = OTP_RESEND_COOLDOWN_SECONDS - elapsedSec;
        return res.status(429).json({
          success: false,
          message: `Please wait ${waitSec}s before requesting a new OTP.`,
          retryAfterSeconds: waitSec,
        });
      }
    }

    // Optional Play Store Review demo number bypass configured via .env
    const demoPhone = process.env.MOBILE_DEMO_PHONE ? normalizePhone(process.env.MOBILE_DEMO_PHONE).slice(-10) : null;
    const demoOtp = process.env.MOBILE_DEMO_OTP || "123456";
    const isDemoUser = Boolean(demoPhone && localTen === demoPhone);

    const otp = isDemoUser ? demoOtp : generateOTP();
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

    await prisma.oTPVerification.deleteMany({ where: { identifier: normalized } });
    await prisma.oTPVerification.create({
      data: {
        identifier: normalized,
        code: otp,
        expiresAt,
      },
    });

    if (!isDemoUser) {
      await sendMobileOTP(phoneDigits, otp, countryCode);
    } else {
      console.log(`[MOBILE-AUTH] Demo review OTP prepared for ${formatted}`);
    }

    return res.status(200).json({
      success: true,
      message: `Verification code sent to ${formatted}.`,
      phone: formatted,
      expiresInSeconds: OTP_EXPIRY_MINUTES * 60,
      cooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    });
  } catch (error) {
    console.error("[MOBILE-AUTH] sendMobileOTP Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to send OTP. Please try again.",
    });
  }
};

// ─────────────────────────────────────────────
// @desc    Verify 6-digit SMS OTP & Log In (or Auto-Create Student Account)
// @route   POST /api/auth/mobile/verify-otp
// @access  Public (Mobile App only — website flow untouched)
// ─────────────────────────────────────────────
const verifyMobileOTPController = async (req, res) => {
  try {
    const { phone, countryCode = "+91", code } = req.body;
    const cleanCode = String(code || "").replace(/\D/g, "");

    if (!phone || cleanCode.length !== 6) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid mobile number and 6-digit OTP.",
      });
    }

    const { normalized, formatted, localTen } = parseMobileInput(phone, countryCode);

    const otpRecord = await prisma.oTPVerification.findFirst({
      where: { identifier: normalized },
      orderBy: { createdAt: "desc" },
    });

    if (!otpRecord) {
      return res.status(404).json({
        success: false,
        message: "OTP not found or expired. Please request a new one.",
      });
    }

    if (new Date() > new Date(otpRecord.expiresAt)) {
      await prisma.oTPVerification.delete({ where: { id: otpRecord.id } }).catch(() => null);
      return res.status(400).json({
        success: false,
        message: "OTP has expired. Please request a new code.",
      });
    }

    if (otpRecord.code !== cleanCode) {
      return res.status(400).json({
        success: false,
        message: "Invalid OTP. Please check the 6-digit code and try again.",
      });
    }

    // Consume OTP on successful verification
    await prisma.oTPVerification.deleteMany({ where: { identifier: normalized } });

    let user = await findUserByMobile(normalized, localTen);
    let isNewUser = false;

    if (!user) {
      isNewUser = true;
      const randomSecret = crypto.randomBytes(32).toString("hex");
      const hashedPassword = await bcrypt.hash(randomSecret, 10);
      const placeholderEmail = `${localTen || normalized}${PLACEHOLDER_DOMAIN}`;

      user = await prisma.user.create({
        data: {
          fullName: "Learner",
          email: placeholderEmail,
          password: hashedPassword,
          phoneNumber: formatted,
          phoneNormalized: normalized,
          role: "STUDENT",
        },
      });
    } else if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "Your account is currently deactivated. Please contact support.",
      });
    }

    const { jwtRole, user: formattedUser } = formatMobileAuthUser(user);

    const token = jwt.sign(
      { id: user.id, role: jwtRole },
      process.env.JWT_SECRET,
      { expiresIn: "90d" }
    );

    return res.status(200).json({
      success: true,
      message: isNewUser ? "Welcome to LurnStack!" : "Login successful!",
      token,
      isNewUser,
      needsProfileCompletion: formattedUser.needsProfileCompletion,
      user: formattedUser,
    });
  } catch (error) {
    console.error("[MOBILE-AUTH] verifyMobileOTP Error:", error);
    return res.status(500).json({
      success: false,
      message: "Verification failed. Please try again.",
    });
  }
};

// ─────────────────────────────────────────────
// @desc    Save Full Name & Email for Mobile-OTP Student (on first course join / profile completion)
// @route   POST /api/auth/mobile/complete-profile
// @access  Private (Authenticated Users)
// ─────────────────────────────────────────────
const completeMobileProfileController = async (req, res) => {
  try {
    const userId = parseInt(req.user.id, 10);
    const cleanName = String(req.body.fullName || req.body.name || "").trim();
    const cleanEmail = String(req.body.email || req.body.EMAIL_ADDRESS || "").trim().toLowerCase();

    if (!cleanName || cleanName.length < 2 || cleanName.toLowerCase() === "learner") {
      return res.status(400).json({
        success: false,
        message: "Please enter your full name (minimum 2 characters).",
      });
    }

    if (!isValidEmailFormat(cleanEmail)) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid email address.",
      });
    }

    const existingOwner = await prisma.user.findFirst({
      where: {
        email: cleanEmail,
        id: { not: userId },
      },
      select: { id: true },
    });

    if (existingOwner) {
      return res.status(409).json({
        success: false,
        message: "This email is already registered with another account. Please use a different email address.",
      });
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        fullName: cleanName,
        email: cleanEmail,
      },
    });

    const { user: formattedUser } = formatMobileAuthUser(updatedUser);

    return res.status(200).json({
      success: true,
      message: "Profile details saved successfully!",
      user: formattedUser,
    });
  } catch (error) {
    console.error("[MOBILE-AUTH] completeMobileProfile Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to save profile details. Please try again.",
    });
  }
};

module.exports = {
  sendMobileOTPController,
  verifyMobileOTPController,
  completeMobileProfileController,
};

