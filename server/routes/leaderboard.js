const express = require('express');
const pool = require('../config/database');
const logger = require('../utils/logger');

const router = express.Router();

router.get('/', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT u.username, g.user_ducks, g.selected_team
             FROM game_data g
             JOIN users u ON u.id = g.user_id
             ORDER BY g.updated_at DESC
             LIMIT 100`
        );

        res.json({
            entries: result.rows.map(row => ({
                username: row.username,
                userDucks: row.user_ducks,
                selectedTeam: row.selected_team
            }))
        });
    } catch (err) {
        logger.error(`Leaderboard fetch error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to fetch leaderboard' });
    }
});

module.exports = router;
