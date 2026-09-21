const express = require('express');
const pool = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const logger = require('../utils/logger');

const router = express.Router();

const MAX_TEAM_SIZE = 6;

// Source of truth for the payout schedule — duck_game_enhanced.html has a
// display-only copy under the same constant name. Keep both in sync manually;
// there's no shared module between the frontend and backend.
const DAILY_REWARD_TIERS = [50, 50, 100, 100, 150, 150, 500];

function getRewardForStreakDay(day) {
    return DAILY_REWARD_TIERS[(day - 1) % 7];
}

function todayUTC() {
    return new Date().toISOString().slice(0, 10);
}

router.get('/profile', requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, email, username, created_at, last_login, tokens, daily_streak,
                    last_daily_claim::text AS last_daily_claim
             FROM users WHERE id = $1`,
            [req.user.userId]
        );
        const user = result.rows[0];

        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        const lastClaim = user.last_daily_claim;

        res.json({
            userId: user.id,
            email: user.email,
            username: user.username,
            createdAt: user.created_at,
            lastLogin: user.last_login,
            tokens: user.tokens,
            dailyStreak: user.daily_streak,
            dailyRewardAvailable: lastClaim !== todayUTC()
        });
    } catch (err) {
        logger.error(`Profile fetch error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to fetch profile' });
    }
});

router.post('/tokens/spend', requireAuth, async (req, res) => {
    const { amount } = req.body || {};

    if (typeof amount !== 'number' || amount <= 0) {
        return res.status(400).json({ error: 'A positive amount is required' });
    }

    try {
        const result = await pool.query(
            'UPDATE users SET tokens = tokens - $1 WHERE id = $2 AND tokens >= $1 RETURNING tokens',
            [amount, req.user.userId]
        );

        if (result.rows.length === 0) {
            return res.status(409).json({ error: 'Not enough tokens' });
        }

        res.json({ tokens: result.rows[0].tokens });
    } catch (err) {
        logger.error(`Token spend error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to spend tokens' });
    }
});

router.post('/daily-reward/claim', requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT tokens, daily_streak, last_daily_claim::text AS last_daily_claim FROM users WHERE id = $1',
            [req.user.userId]
        );
        const user = result.rows[0];
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        const today = todayUTC();
        const lastClaim = user.last_daily_claim;

        if (lastClaim === today) {
            return res.status(409).json({ error: 'Daily reward already claimed today' });
        }

        let newStreak = 1;
        if (lastClaim) {
            const dayDiff = Math.round((new Date(today) - new Date(lastClaim)) / 86400000);
            newStreak = dayDiff === 1 ? user.daily_streak + 1 : 1;
        }
        if (newStreak > 7) newStreak = 1;

        const reward = getRewardForStreakDay(newStreak);
        const newTokens = user.tokens + reward;

        await pool.query(
            'UPDATE users SET tokens = $1, daily_streak = $2, last_daily_claim = $3 WHERE id = $4',
            [newTokens, newStreak, today, req.user.userId]
        );

        res.json({ tokens: newTokens, streak: newStreak, reward });
    } catch (err) {
        logger.error(`Daily reward claim error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to claim daily reward' });
    }
});

router.get('/game-data', requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT user_ducks, current_egg_index, selected_team, epic_pity_count, legendary_pity_count FROM game_data WHERE user_id = $1',
            [req.user.userId]
        );

        if (result.rows.length === 0) {
            return res.json({ exists: false });
        }

        const row = result.rows[0];
        res.json({
            exists: true,
            userDucks: row.user_ducks,
            currentEggIndex: row.current_egg_index,
            selectedTeam: row.selected_team,
            epicPityCount: row.epic_pity_count,
            legendaryPityCount: row.legendary_pity_count
        });
    } catch (err) {
        logger.error(`Game data fetch error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to fetch game data' });
    }
});

// A non-negative integer, or 0 if missing/malformed — pity counters are
// low-stakes (worst case a client resets its own progress toward a
// guarantee), so this defaults rather than rejecting the whole save.
function toPityCount(value) {
    return Number.isInteger(value) && value >= 0 ? value : 0;
}

router.put('/game-data', requireAuth, async (req, res) => {
    const { userDucks, currentEggIndex, selectedTeam, epicPityCount, legendaryPityCount } = req.body || {};

    if (!Array.isArray(userDucks) || typeof currentEggIndex !== 'number' || !Array.isArray(selectedTeam)) {
        return res.status(400).json({
            error: 'userDucks (array), currentEggIndex (number), and selectedTeam (array) are required'
        });
    }
    if (selectedTeam.length > MAX_TEAM_SIZE) {
        return res.status(400).json({ error: `selectedTeam cannot have more than ${MAX_TEAM_SIZE} members` });
    }

    const epicPity = toPityCount(epicPityCount);
    const legendaryPity = toPityCount(legendaryPityCount);

    try {
        await pool.query(
            `INSERT INTO game_data (user_id, user_ducks, current_egg_index, selected_team, epic_pity_count, legendary_pity_count)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (user_id)
             DO UPDATE SET user_ducks = $2, current_egg_index = $3, selected_team = $4,
                           epic_pity_count = $5, legendary_pity_count = $6, updated_at = NOW()`,
            [req.user.userId, JSON.stringify(userDucks), currentEggIndex, JSON.stringify(selectedTeam), epicPity, legendaryPity]
        );

        res.json({ saved: true, timestamp: new Date().toISOString() });
    } catch (err) {
        logger.error(`Game data save error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to save game data' });
    }
});

const DEBUG_TOKEN_GRANT = 1000;

// Backs the client's "duckrng1423" secret shortcut — a quick way to top up
// tokens while testing the shop/hatching locally without a real Stripe
// purchase each time. Disabled outside dev/test: the trigger string still
// ships in the client file (nothing in a single-file frontend is truly
// hidden), but since this route 404s in production, finding it there can't
// be used to mint real economic value once the shop is live.
router.post('/debug/grant-tokens', requireAuth, async (req, res) => {
    if (process.env.NODE_ENV === 'production') {
        return res.status(404).json({ error: 'Not found' });
    }

    try {
        const result = await pool.query(
            'UPDATE users SET tokens = tokens + $1 WHERE id = $2 RETURNING tokens',
            [DEBUG_TOKEN_GRANT, req.user.userId]
        );
        res.json({ tokens: result.rows[0].tokens });
    } catch (err) {
        logger.error(`Debug token grant error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to grant tokens' });
    }
});

module.exports = router;
