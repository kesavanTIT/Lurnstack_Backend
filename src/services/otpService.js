/**
 * otpService.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Handles the *delivery* side of OTP verification.
 *
 * SMS  → Fast2SMS Quick-SMS API
 *         Set SMS_MOCK_MODE=true in .env to skip real API calls during dev/QA.
 *
 * Email → Nodemailer SMTP transporter
 *         Configure SMTP_* variables in .env (Gmail, Mailgun, Resend, etc.)
 * ─────────────────────────────────────────────────────────────────────────────
 */

"use strict";

const axios = require("axios");
const nodemailer = require("nodemailer");

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Generates a cryptographically adequate 6-digit OTP.
 * Math.random() is fine for non-security-critical codes; swap with
 * `crypto.randomInt(100000, 999999)` if you need stronger randomness.
 */
const generateOTP = () => {
  return String(Math.floor(100000 + Math.random() * 900000));
};

// ─── SMS Delivery (Fast2SMS for Mobile App OTP) ───────────────────────────────

/**
 * Strips country code and returns a 10-digit Indian mobile number when applicable.
 */
const normalizeTenDigitIndian = (raw) => {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  return digits.length === 10 ? digits : null;
};

/**
 * Sends a 6-digit SMS OTP via Fast2SMS.
 * Supports SMS_MOCK_MODE=true for local/dev QA without spending SMS credits.
 *
 * @param {string} phoneNumber - Local digits or E.164 digits
 * @param {string} otp - 6-digit OTP code
 * @param {string} [countryCode='+91'] - Selected dialing country code
 */
const sendMobileOTP = async (phoneNumber, otp, countryCode = "+91") => {
  const countryDigits = String(countryCode || "+91").replace(/\D/g, "") || "91";
  const rawDigits = String(phoneNumber || "").replace(/\D/g, "");

  if (process.env.SMS_MOCK_MODE === "true") {
    console.log(`[SMS-OTP] 🧪 MOCK MODE — OTP ${otp} for +${countryDigits}${rawDigits}`);
    return { mocked: true, phone: `+${countryDigits}${rawDigits}` };
  }

  if (countryDigits !== "91") {
    throw new Error("SMS OTP is currently supported for Indian numbers (+91). Please select +91 or sign in with Email.");
  }

  const tenDigit = normalizeTenDigitIndian(rawDigits);
  if (!tenDigit) {
    throw new Error("Please enter a valid 10-digit Indian mobile number.");
  }

  const apiKey = String(process.env.FAST2SMS_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("FAST2SMS_API_KEY is not configured on the server.");
  }

  const route = String(process.env.FAST2SMS_OTP_ROUTE || process.env.FAST2SMS_ROUTE || "q")
    .trim()
    .toLowerCase();
  const payload = {
    route,
    flash: 0,
    numbers: tenDigit,
  };

  if (route === "dlt") {
    const senderId = String(process.env.FAST2SMS_SENDER_ID || "").trim();
    const messageId = String(
      process.env.FAST2SMS_OTP_MESSAGE_ID ||
        process.env.FAST2SMS_OTP_TEMPLATE_ID ||
        process.env.FAST2SMS_TEMPLATE_ID ||
        ""
    ).trim();
    if (!senderId || !messageId) {
      throw new Error("DLT SMS route requires FAST2SMS_SENDER_ID and FAST2SMS_OTP_MESSAGE_ID.");
    }
    payload.sender_id = senderId;
    payload.message = messageId;
    payload.variables_values = String(otp);
  } else if (route === "otp") {
    payload.variables_values = otp;
  } else {
    payload.language = "english";
    payload.message = `Your LurnStack verification code is ${otp}. Valid for 5 minutes. Do not share this OTP with anyone.`;
  }

  const response = await axios.post("https://www.fast2sms.com/dev/bulkV2", payload, {
    headers: {
      authorization: apiKey,
      "Content-Type": "application/json",
    },
    timeout: 15000,
  });

  if (response.data?.return !== true) {
    const reason = Array.isArray(response.data?.message)
      ? response.data.message.join(", ")
      : response.data?.message || "SMS delivery rejected by Fast2SMS";
    throw new Error(reason);
  }

  return { mocked: false, phone: tenDigit, requestId: response.data?.request_id || null };
};

// ─── Email Delivery ───────────────────────────────────────────────────────────


/**
 * Lazily creates and caches a Nodemailer transporter.
 * Required env variables:
 *   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS
 *   SMTP_FROM  (optional — defaults to SMTP_USER)
 */
let _transporter = null;
const getTransporter = () => {
  if (_transporter) return _transporter;

  // Log SMTP config on first use (never log the full password)
  console.log("[SMTP] Creating transporter with:", {
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT) || 587,
    secure: process.env.SMTP_PORT === "465",
    user: process.env.SMTP_USER,
    from: process.env.SMTP_FROM,
    passLength: process.env.SMTP_PASS ? process.env.SMTP_PASS.length : 0,
  });

  _transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,        // smtp.zeptomail.in
    port: Number(process.env.SMTP_PORT) || 587,
    secure: process.env.SMTP_PORT === "465", // true only for port 465 (SSL)
    auth: {
      user: process.env.SMTP_USER,      // emailapikey
      pass: process.env.SMTP_PASS,      // Zeptomail API key
    },
    // Increase timeout for Zeptomail
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });

  return _transporter;
};

/**
 * sendEmailOTP
 * Sends a styled OTP email to `email`.
 *
 * @param {string} email - Recipient email address
 * @param {string} otp   - 6-digit OTP string
 * @returns {Promise<void>}
 */
const sendEmailOTP = async (email, otp) => {
  const from = process.env.SMTP_FROM || process.env.SMTP_USER;

  if (!from) {
    throw new Error(
      "SMTP_FROM / SMTP_USER is not set. Configure your SMTP credentials in .env."
    );
  }

  const transporter = getTransporter();
  const currentYear = new Date().getFullYear();
  const replyTo = process.env.SUPPORT_EMAIL || "support@lurnstack.com";

  const mailOptions = {
    from: `"LurnStack" <${from}>`,
    replyTo: replyTo,
    to: email,
    subject: `${otp} is your LurnStack verification code`,
    // Plain-text fallback for antispam & non-HTML clients
    text: `Your LurnStack verification code is: ${otp}\n\nThis verification code is valid for 5 minutes. For your security, do not share this code with anyone.\n\nIf you did not request this code, you can safely ignore this email.\n\nSupport: support@lurnstack.com\nWebsite: https://lurnstack.com\n\n© ${currentYear} LurnStack. All rights reserved.`,
    // Clean transactional HTML email body
    html: `
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>LurnStack Verification Code</title>
      </head>
      <body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1e293b;">
        <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;padding:36px 16px;">
          <tr>
            <td align="center">
              <table width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;box-shadow:0 1px 3px rgba(0,0,0,0.05);">
                <!-- Brand Header -->
                <tr>
                  <td align="center" style="background:#0f172a;padding:24px 20px;">
                    <div style="font-size:22px;font-weight:800;letter-spacing:1px;color:#ffffff;">
                      LurnStack
                    </div>
                  </td>
                </tr>
                <!-- Content Body -->
                <tr>
                  <td style="padding:36px 32px 28px;">
                    <h1 style="margin:0 0 12px;font-size:20px;font-weight:700;color:#0f172a;">
                      Verify your account
                    </h1>
                    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
                      Please use the following 6-digit verification code to complete your verification on LurnStack:
                    </p>
                    
                    <!-- Clean Code Box -->
                    <div style="text-align:center;margin:28px 0;">
                      <div style="display:inline-block;background:#f1f5f9;border-radius:8px;padding:16px 36px;font-family:'Courier New',Courier,monospace,sans-serif;font-size:34px;font-weight:700;letter-spacing:10px;color:#0f172a;">
                        ${otp}
                      </div>
                    </div>

                    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#475569;">
                      This code is valid for <strong>5 minutes</strong>. For your security, please do not share this code with anyone.
                    </p>
                    <p style="margin:0;font-size:13px;line-height:1.5;color:#94a3b8;">
                      If you did not request this verification code, no further action is required and you can safely ignore this email.
                    </p>
                  </td>
                </tr>
                <!-- Footer -->
                <tr>
                  <td style="background:#f8fafc;padding:20px 32px;border-top:1px solid #f1f5f9;text-align:center;">
                    <p style="margin:0 0 6px;font-size:12px;line-height:1.5;color:#64748b;">
                      Need help? Contact us at <a href="mailto:support@lurnstack.com" style="color:#2563eb;text-decoration:none;">support@lurnstack.com</a>
                    </p>
                    <p style="margin:0;font-size:12px;line-height:1.5;color:#94a3b8;">
                      © ${currentYear} LurnStack. <a href="https://lurnstack.com" style="color:#94a3b8;text-decoration:none;">lurnstack.com</a>
                    </p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
      </html>
    `,
    headers: {
      "X-Entity-Ref-ID": `otp-${Date.now()}-${otp}`,
      "Auto-Submitted": "auto-generated",
      "X-Auto-Response-Suppress": "All",
    },
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`[EMAIL] OTP sent successfully to ${email}`);
  } catch (error) {
    console.error("[EMAIL] Delivery failed:", error.message);
    throw new Error("Failed to send OTP via Email. Please try again.");
  }
};

// ─── Password Reset Email Delivery ───────────────────────────────────────────

/**
 * sendPasswordResetEmail
 * Sends a professional password reset email to `email` containing a secure link.
 * Uses Zeptomail SMTP configured via SMTP_* env variables.
 *
 * @param {string} email  - Recipient email address
 * @param {string} token  - Cryptographically secure reset token (64-char hex)
 * @returns {Promise<void>}
 */
const sendPasswordResetEmail = async (email, token) => {
  const from = process.env.SMTP_FROM || process.env.SMTP_USER;

  if (!from) {
    throw new Error(
      "SMTP_FROM / SMTP_USER is not set. Configure your SMTP credentials in .env."
    );
  }

  const frontendUrl = process.env.FRONTEND_URL || "https://lurnstack.com";
  const resetLink = `${frontendUrl}/reset-password?token=${token}`;

  const transporter = getTransporter();

  const mailOptions = {
    from: `"LurnStack" <${from}>`,
    to: email,
    subject: "Reset your LurnStack password",
    // Plain-text fallback
    text: `We received a request to reset your LurnStack password.\n\nClick the link below to reset your password:\n${resetLink}\n\nThis link is valid for 30 minutes. If you did not request this, please ignore this email.`,
    // Styled HTML body
    html: `
<!doctype html>
<html>
  <body style="margin:0;background:#f6faf7;font-family:Arial,sans-serif;color:#102018;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6faf7;padding:32px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #dcebe2;border-radius:18px;overflow:hidden;">
            <tr>
              <td style="background:#004d3d;padding:24px;text-align:center;color:#ffffff;">
                <div style="font-size:24px;font-weight:800;">LurnStack</div>
              </td>
            </tr>
            <tr>
              <td style="padding:32px 28px;">
                <h1 style="margin:0 0 12px;font-size:24px;line-height:1.25;color:#004d3d;">Reset your password</h1>
                <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
                  We received a request to reset your LurnStack password. Click the button below to choose a new password.
                </p>
                <p style="margin:28px 0;text-align:center;">
                  <a href="${resetLink}" style="display:inline-block;background:#004d3d;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:14px 24px;border-radius:12px;">
                    Reset Password
                  </a>
                </p>
                <p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:#64748b;">
                  This link expires in 30 minutes. If you did not request this, you can safely ignore this email.
                </p>
                <p style="margin:18px 0 0;font-size:12px;line-height:1.6;color:#64748b;">
                  If the button does not work, copy and paste this URL into your browser:
                </p>
                <p style="word-break:break-all;margin:8px 0 0;font-size:12px;line-height:1.6;color:#004d3d;">
                  ${resetLink}
                </p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
    `,
  };

  try {
    // Verify SMTP connection before sending (5-second timeout)
    console.log("[EMAIL] Verifying SMTP connection to Zeptomail...");
    await Promise.race([
      transporter.verify(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("SMTP verification timeout")), 5000))
    ]);
    console.log("[EMAIL] ✅ SMTP connection verified successfully.");

    console.log(`[EMAIL] Attempting to send reset email to: ${email}`);
    // Send email with a promise race timeout of 10 seconds
    const info = await Promise.race([
      transporter.sendMail(mailOptions),
      new Promise((_, reject) => setTimeout(() => reject(new Error("ZeptoMail sending timeout")), 10000))
    ]);

    // Log the full Nodemailer response — this shows if Zeptomail accepted the email
    console.log("[EMAIL] ✅ Password reset email sent!");
    console.log("[EMAIL] Message ID:", info.messageId);
    console.log("[EMAIL] Accepted by server:", info.accepted);
    console.log("[EMAIL] Rejected by server:", info.rejected);
    console.log("[EMAIL] Server response:", info.response);
  } catch (error) {
    console.error("[EMAIL] ❌ Password reset delivery failed:");
    console.error("[EMAIL] Error code:", error.code);
    console.error("[EMAIL] Error message:", error.message);
    throw new Error(`Failed to send password reset email: ${error.message}`);
  }
};

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = { generateOTP, sendEmailOTP, sendPasswordResetEmail, sendMobileOTP };
