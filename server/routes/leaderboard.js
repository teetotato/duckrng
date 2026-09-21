const express = require('express');
const pool = require('../config/database');
const logger = require('../utils/logger');
const { getOptionalUserId } = require('../middleware/auth');
const { currentWeekStartUTC, nextWeekStartUTC } = require('../utils/week');

const router = express.Router();

const TOP_N = 30;

// Both boards rank with ROW_NUMBER over the full player list (ties broken by
// who got there first, then id, so every rank is distinct and stable), then
// return the top TOP_N plus the caller's own row wherever it sits — so "your
// placement" works even far below the top 30. Only players with a non-zero
// score are ranked.
const ALL_TIME_SQL = `
    WITH ranked AS (
        SELECT u.id, u.username, g.high_points AS score, g.user_ducks, g.selected_team,
               ROW_NUMBER() OVER (ORDER BY g.high_points DESC, g.high_points_at ASC, u.id) AS rank,
               COUNT(*) OVER () AS total
        FROM game_data g
        JOIN users u ON u.id = g.user_id
        WHERE g.high_points > 0
    )
    SELECT * FROM ranked WHERE rank <= $1 OR id = $2::uuid ORDER BY rank`;

const WEEKLY_SQL = `
    WITH ranked AS (
        SELECT u.id, u.username, w.eggs AS score, g.user_ducks, g.selected_team,
               ROW_NUMBER() OVER (ORDER BY w.eggs DESC, w.updated_at ASC, u.id) AS rank,
               COUNT(*) OVER () AS total
        FROM weekly_hatches w
        JOIN users u ON u.id = w.user_id
        LEFT JOIN game_data g ON g.user_id = u.id
        WHERE w.week_start = $3::date AND w.eggs > 0
    )
    SELECT * FROM ranked WHERE rank <= $1 OR id = $2::uuid ORDER BY rank`;

function buildResponse(rows, userId) {
    const ranked = rows.map(row => ({
        id: row.id,
        rank: Number(row.rank),
        username: row.username,
        score: row.score,
        userDucks: row.user_ducks || [],
        selectedTeam: row.selected_team || []
    }));

    let me = null;
    if (userId) {
        // Logged in but not on the board (no score yet) is still a real answer.
        const mine = ranked.find(r => r.id === userId);
        me = mine ? { rank: mine.rank, score: mine.score } : { rank: null, score: 0 };
    }

    return {
        entries: ranked
            .filter(r => r.rank <= TOP_N)
            .map(({ id, ...entry }) => entry),
        me,
        total: rows.length ? Number(rows[0].total) : 0
    };
}

// All-time: each player's best-ever collection score.
router.get('/', async (req, res) => {
    try {
        const userId = getOptionalUserId(req);
        const result = await pool.query(ALL_TIME_SQL, [TOP_N, userId]);
        res.json(buildResponse(result.rows, userId));
    } catch (err) {
        logger.error(`Leaderboard fetch error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to fetch leaderboard' });
    }
});

// Weekly: eggs hatched since Monday 00:00 UTC.
router.get('/weekly', async (req, res) => {
    try {
        const userId = getOptionalUserId(req);
        const weekStart = currentWeekStartUTC();
        const result = await pool.query(WEEKLY_SQL, [TOP_N, userId, weekStart]);
        res.json({
            ...buildResponse(result.rows, userId),
            weekStart,
            resetsAt: nextWeekStartUTC()
        });
    } catch (err) {
        logger.error(`Weekly leaderboard fetch error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to fetch weekly leaderboard' });
    }
});

module.exports = router;
