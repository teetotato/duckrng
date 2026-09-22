const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const pool = require('../config/database');
const logger = require('../utils/logger');
const { TERMS_VERSION } = require('../config/legal');
const { sendPasswordResetEmail } = require('../utils/mailer');
const { containsProfanity } = require('../utils/profanityFilter');
const { authLimiter, passwordResetLimiter } = require('../middleware/rateLimit');

const router = express.Router();

const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;

function hashResetToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_RE = /^(?=.*\d).{8,}$/;
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;

function signToken(user) {
    return jwt.sign(
        { userId: user.id, email: user.email, tokenVersion: user.token_version || 0 },
        process.env.JWT_SECRET,
        { expiresIn: process.env.JWT_EXPIRY || '7d' }
    );
}

function todayUTC() {
    return new Date().toISOString().slice(0, 10);
}

function toPublicUser(row, dailyRewardAvailable) {
    return {
        userId: row.id,
        email: row.email,
        username: row.username,
        createdAt: row.created_at,
        tokens: row.tokens,
        duckCoins: row.duck_coins,
        dailyStreak: row.daily_streak,
        dailyRewardAvailable
    };
}

router.post('/register', authLimiter, async (req, res) => {
    const { email, username, password, confirmPassword, termsVersion } = req.body || {};

    if (termsVersion !== TERMS_VERSION) {
        return res.status(400).json({ error: 'You must accept the Terms & Conditions and Privacy Policy' });
    }
    if (!email || !EMAIL_RE.test(email)) {
        return res.status(400).json({ error: 'Valid email is required' });
    }
    if (!username || !USERNAME_RE.test(username)) {
        return res.status(400).json({
            error: 'Username must be 3-20 characters and can only contain letters, numbers, and underscores'
        });
    }
    if (containsProfanity(username)) {
        return res.status(400).json({ error: 'That username is not allowed. Please choose another.' });
    }
    if (!password || !PASSWORD_RE.test(password)) {
        return res.status(400).json({
            error: 'Password must be at least 8 characters and include a number'
        });
    }
    if (password !== confirmPassword) {
        return res.status(400).json({ error: 'Passwords do not match' });
    }

    const normalizedEmail = email.toLowerCase();

    try {
        const existingEmail = await pool.query('SELECT id FROM users WHERE email = $1', [normalizedEmail]);
        if (existingEmail.rows.length > 0) {
            return res.status(409).json({ error: 'An account with this email already exists' });
        }

        const existingUsername = await pool.query('SELECT id FROM users WHERE LOWER(username) = LOWER($1)', [username]);
        if (existingUsername.rows.length > 0) {
            return res.status(409).json({ error: 'That username is already taken' });
        }

        const passwordHash = await bcrypt.hash(password, 10);
        const result = await pool.query(
            `INSERT INTO users (email, username, password_hash, terms_version, terms_accepted_at)
             VALUES ($1, $2, $3, $4, NOW())
             RETURNING id, email, username, created_at, tokens, duck_coins, daily_streak, token_version`,
            [normalizedEmail, username, passwordHash, TERMS_VERSION]
        );

        const user = result.rows[0];
        const token = signToken(user);

        // Fresh account — no daily reward has ever been claimed, so it's always available.
        res.status(201).json({ userId: user.id, token, user: toPublicUser(user, true) });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Email or username is already taken' });
        }
        logger.error(`Register error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to register' });
    }
});

router.post('/login', authLimiter, async (req, res) => {
    const { identifier, password } = req.body || {};

    if (!identifier || !password) {
        return res.status(400).json({ error: 'Email/username and password are required' });
    }

    try {
        const normalizedIdentifier = identifier.trim().toLowerCase();
        const result = await pool.query(
            `SELECT id, email, username, password_hash, created_at, tokens, duck_coins, daily_streak, token_version,
                    last_daily_claim::text AS last_daily_claim
             FROM users WHERE email = $1 OR LOWER(username) = $1`,
            [normalizedIdentifier]
        );
        const user = result.rows[0];

        if (!user) {
            return res.status(401).json({ error: 'Invalid email/username or password' });
        }

        const passwordMatches = await bcrypt.compare(password, user.password_hash);
        if (!passwordMatches) {
            return res.status(401).json({ error: 'Invalid email/username or password' });
        }

        await pool.query('UPDATE users SET last_login = NOW() WHERE id = $1', [user.id]);

        const token = signToken(user);
        const dailyRewardAvailable = user.last_daily_claim !== todayUTC();
        res.json({ userId: user.id, token, user: toPublicUser(user, dailyRewardAvailable) });
    } catch (err) {
        logger.error(`Login error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to log in' });
    }
});

router.post('/refresh-token', authLimiter, async (req, res) => {
    const header = req.headers.authorization;
    const token = header && header.startsWith('Bearer ') ? header.slice(7) : null;

    if (!token) {
        return res.status(401).json({ error: 'Missing authorization token' });
    }

    try {
        // Allow refreshing a token that is expired but otherwise valid/untampered
        const decoded = jwt.verify(token, process.env.JWT_SECRET, { ignoreExpiration: true });
        const result = await pool.query('SELECT id, email, token_version FROM users WHERE id = $1', [decoded.userId]);
        const user = result.rows[0];

        if (!user || (decoded.tokenVersion ?? 0) !== user.token_version) {
            return res.status(401).json({ error: 'Invalid token' });
        }

        res.json({ token: signToken(user) });
    } catch (err) {
        return res.status(401).json({ error: 'Invalid token' });
    }
});

const FORGOT_PASSWORD_MIN_RESPONSE_MS = 300;

router.post('/forgot-password', passwordResetLimiter, async (req, res) => {
    const { identifier } = req.body || {};

    // Always return the same generic response whether or not the account
    // exists, so this endpoint can't be used to enumerate registered users.
    const genericResponse = {
        message: 'If an account with that email or username exists, a password reset link has been sent.'
    };

    if (!identifier) {
        return res.status(400).json({ error: 'Email or username is required' });
    }

    const startedAt = Date.now();

    try {
        const normalizedIdentifier = identifier.trim().toLowerCase();
        const result = await pool.query(
            'SELECT id, email FROM users WHERE email = $1 OR LOWER(username) = $1',
            [normalizedIdentifier]
        );
        const user = result.rows[0];

        if (user) {
            const rawToken = crypto.randomBytes(32).toString('hex');
            const tokenHash = hashResetToken(rawToken);
            const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);

            await pool.query(
                'INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
                [user.id, tokenHash, expiresAt]
            );

            const resetBase = process.env.APP_RESET_URL_BASE || 'http://localhost:5500/duck_game_enhanced.html';
            const resetLink = `${resetBase}?resetToken=${rawToken}`;
            await sendPasswordResetEmail(user.email, resetLink);
        }

        // The "account exists" path does strictly more work (an INSERT, plus an
        // email send/log write) than the "not found" path, which would otherwise
        // let response latency alone reveal whether an identifier is registered.
        // Padding every response to a fixed floor closes that timing side-channel.
        const remaining = FORGOT_PASSWORD_MIN_RESPONSE_MS - (Date.now() - startedAt);
        if (remaining > 0) {
            await new Promise(resolve => setTimeout(resolve, remaining));
        }

        res.json(genericResponse);
    } catch (err) {
        logger.error(`Forgot-password error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to process request' });
    }
});

router.post('/reset-password', passwordResetLimiter, async (req, res) => {
    const { token, newPassword, confirmPassword } = req.body || {};

    if (!token) {
        return res.status(400).json({ error: 'Reset token is required' });
    }
    if (!newPassword || !PASSWORD_RE.test(newPassword)) {
        return res.status(400).json({
            error: 'Password must be at least 8 characters and include a number'
        });
    }
    if (newPassword !== confirmPassword) {
        return res.status(400).json({ error: 'Passwords do not match' });
    }

    // Hash first so a bad-input failure here (e.g. a non-string password after
    // JSON coercion) can't happen after the token is already claimed below.
    let passwordHash;
    try {
        passwordHash = await bcrypt.hash(newPassword, 10);
    } catch (err) {
        logger.error(`Reset-password hash error: ${err.stack || err.message}`);
        return res.status(400).json({ error: 'Invalid password' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const tokenHash = hashResetToken(token);
        // Atomically claim the token (SELECT-then-UPDATE would let two
        // concurrent requests for the same token both pass validation before
        // either marks it used).
        const claimResult = await client.query(
            `UPDATE password_resets
             SET used_at = NOW()
             WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
             RETURNING id, user_id`,
            [tokenHash]
        );
        const resetRow = claimResult.rows[0];

        if (!resetRow) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'This reset link is invalid or has expired' });
        }

        // token_version bump invalidates any JWT issued before this reset.
        await client.query(
            'UPDATE users SET password_hash = $1, token_version = token_version + 1 WHERE id = $2',
            [passwordHash, resetRow.user_id]
        );
        // Invalidate every other outstanding reset token for this user, so an
        // older leaked link can't still work.
        await client.query(
            'UPDATE password_resets SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
            [resetRow.user_id]
        );

        await client.query('COMMIT');
        res.json({ message: 'Password has been reset. You can now log in with your new password.' });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        logger.error(`Reset-password error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to reset password' });
    } finally {
        client.release();
    }
});

module.exports = router;
