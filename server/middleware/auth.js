const jwt = require('jsonwebtoken');
const pool = require('../config/database');
const logger = require('../utils/logger');

async function requireAuth(req, res, next) {
    const header = req.headers.authorization;
    const token = header && header.startsWith('Bearer ') ? header.slice(7) : null;

    if (!token) {
        return res.status(401).json({ error: 'Missing authorization token' });
    }

    let decoded;
    try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
        return res.status(401).json({ error: 'Invalid or expired token' });
    }

    try {
        // A token's tokenVersion must match the account's current value, so a
        // password reset (which bumps token_version) instantly invalidates any
        // JWT issued before it, instead of leaving it valid until it expires.
        const result = await pool.query('SELECT token_version FROM users WHERE id = $1', [decoded.userId]);
        const user = result.rows[0];

        if (!user || (decoded.tokenVersion ?? 0) !== user.token_version) {
            return res.status(401).json({ error: 'Invalid or expired token' });
        }

        req.user = decoded;
        next();
    } catch (err) {
        // A DB outage here is a server problem, not an invalid token — keep it
        // distinguishable from real auth failures rather than masking it as 401.
        logger.error(`Auth token-version check failed: ${err.stack || err.message}`);
        res.status(503).json({ error: 'Service temporarily unavailable' });
    }
}

module.exports = { requireAuth };
