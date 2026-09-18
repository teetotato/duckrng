const rateLimit = require('express-rate-limit');

const skipInTests = () => process.env.NODE_ENV === 'test';

// Covers register/login/refresh-token — generous enough for real users retrying
// a typo'd password, tight enough to blunt credential-stuffing/brute force.
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTests,
    message: { error: 'Too many attempts. Please try again later.' }
});

// Password reset requests are also an email-bombing / enumeration vector,
// so this stays much stricter than the general auth limiter.
const passwordResetLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTests,
    message: { error: 'Too many password reset requests. Please try again later.' }
});

module.exports = { authLimiter, passwordResetLimiter };
