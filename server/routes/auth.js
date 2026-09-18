const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const pool = require('../config/database');

const router = express.Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_RE = /^(?=.*\d).{8,}$/;
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;

function signToken(user) {
    return jwt.sign(
        { userId: user.id, email: user.email },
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
        dailyStreak: row.daily_streak,
        dailyRewardAvailable
    };
}

router.post('/register', async (req, res) => {
    const { email, username, password, confirmPassword } = req.body || {};

    if (!email || !EMAIL_RE.test(email)) {
        return res.status(400).json({ error: 'Valid email is required' });
    }
    if (!username || !USERNAME_RE.test(username)) {
        return res.status(400).json({
            error: 'Username must be 3-20 characters and can only contain letters, numbers, and underscores'
        });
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
            `INSERT INTO users (email, username, password_hash)
             VALUES ($1, $2, $3)
             RETURNING id, email, username, created_at, tokens, daily_streak`,
            [normalizedEmail, username, passwordHash]
        );

        const user = result.rows[0];
        const token = signToken(user);

        // Fresh account — no daily reward has ever been claimed, so it's always available.
        res.status(201).json({ userId: user.id, token, user: toPublicUser(user, true) });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Email or username is already taken' });
        }
        console.error('Register error:', err);
        res.status(500).json({ error: 'Failed to register' });
    }
});

router.post('/login', async (req, res) => {
    const { identifier, password } = req.body || {};

    if (!identifier || !password) {
        return res.status(400).json({ error: 'Email/username and password are required' });
    }

    try {
        const normalizedIdentifier = identifier.trim().toLowerCase();
        const result = await pool.query(
            `SELECT id, email, username, password_hash, created_at, tokens, daily_streak,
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
        console.error('Login error:', err);
        res.status(500).json({ error: 'Failed to log in' });
    }
});

router.post('/refresh-token', async (req, res) => {
    const header = req.headers.authorization;
    const token = header && header.startsWith('Bearer ') ? header.slice(7) : null;

    if (!token) {
        return res.status(401).json({ error: 'Missing authorization token' });
    }

    try {
        // Allow refreshing a token that is expired but otherwise valid/untampered
        const decoded = jwt.verify(token, process.env.JWT_SECRET, { ignoreExpiration: true });
        const result = await pool.query('SELECT id, email FROM users WHERE id = $1', [decoded.userId]);
        const user = result.rows[0];

        if (!user) {
            return res.status(401).json({ error: 'Invalid token' });
        }

        res.json({ token: signToken(user) });
    } catch (err) {
        return res.status(401).json({ error: 'Invalid token' });
    }
});

module.exports = router;
