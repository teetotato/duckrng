const nodemailer = require('nodemailer');
const logger = require('./logger');

function hasSmtpConfig() {
    return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

let transporter = null;
function getTransporter() {
    if (!transporter) {
        transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: Number(process.env.SMTP_PORT) || 587,
            secure: Number(process.env.SMTP_PORT) === 465,
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        });
    }
    return transporter;
}

// No SMTP creds configured yet (nothing in .env) — falls back to logging the
// link so the reset flow is fully testable locally. Set SMTP_HOST/PORT/USER/PASS
// to send real emails once a provider is chosen.
async function sendPasswordResetEmail(toEmail, resetLink) {
    if (!hasSmtpConfig()) {
        // Deny-by-default: only ever write the raw token to logs when NODE_ENV
        // is explicitly "development". Anything else — staging, qa, an unset
        // NODE_ENV, a mis-typed environment name — gets the safe message, so a
        // forgotten SMTP config can't silently leak live reset tokens to disk.
        if (process.env.NODE_ENV === 'development') {
            logger.warn(`SMTP not configured — password reset link for ${toEmail}: ${resetLink}`);
        } else {
            logger.warn(`SMTP is not configured — password reset email to ${toEmail} was NOT sent. Set SMTP_HOST/PORT/USER/PASS.`);
        }
        return { delivered: false };
    }

    await getTransporter().sendMail({
        from: process.env.SMTP_FROM || 'no-reply@duckrng.local',
        to: toEmail,
        subject: 'Reset your Duck RNG password',
        text: `Reset your password: ${resetLink}\n\nThis link expires in 30 minutes. If you didn't request this, you can ignore this email.`,
        html: `<p>Reset your password by clicking the link below:</p><p><a href="${resetLink}">${resetLink}</a></p><p>This link expires in 30 minutes. If you didn't request this, you can ignore this email.</p>`
    });
    return { delivered: true };
}

module.exports = { sendPasswordResetEmail };
