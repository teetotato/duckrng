require('dotenv').config();
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');

const logger = require('./utils/logger');
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/user');
const leaderboardRoutes = require('./routes/leaderboard');

const app = express();

// Only trust X-Forwarded-For when actually deployed behind a reverse proxy —
// trusting it unconditionally lets any client spoof req.ip and dodge the
// rate limiters below. Set TRUST_PROXY=true only when there really is one
// (Nginx, Render, Heroku, a CDN, etc).
if (process.env.TRUST_PROXY === 'true') {
    app.set('trust proxy', 1);
}

// CORS_ORIGIN is a comma-separated allowlist (not a wildcard). "null" covers
// the game running as a local file:// page, which browsers report as origin
// "null" — but browsers also send that same "null" for sandboxed iframes and
// data: URLs on ANY site, so only include it for local file:// development
// and never in a production allowlist.
const allowedOrigins = (process.env.CORS_ORIGIN || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);

app.use(cors({
    origin(origin, callback) {
        // No Origin header means a non-browser request (curl, server-to-server
        // health checks) — allow it through; browsers always send one for
        // cross-origin fetches, so this doesn't weaken same-origin protection.
        if (!origin || allowedOrigins.includes(origin)) {
            return callback(null, true);
        }
        return callback(new Error('Not allowed by CORS'));
    }
}));
app.use(express.json());
if (process.env.NODE_ENV !== 'test') {
    app.use(morgan('combined', { stream: logger.stream }));
}

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.use('/api/auth', authRoutes);
app.use('/api/user', userRoutes);
app.use('/api/leaderboard', leaderboardRoutes);

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err, req, res, next) => {
    if (err.message === 'Not allowed by CORS') {
        return res.status(403).json({ error: 'Origin not allowed' });
    }
    logger.error(err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
});

module.exports = app;
