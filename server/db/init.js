require('dotenv').config();
const fs = require('fs');
const path = require('path');
const pool = require('../config/database');
const { calculateTeamPoints } = require('../config/ducks');

// One-time data migrations, tracked by name so re-running db:init never
// repeats them (a repeat would wipe out everyone's all-time highs).
async function runOnce(name, migrate) {
    const done = await pool.query('SELECT 1 FROM data_migrations WHERE name = $1', [name]);
    if (done.rows.length > 0) return false;
    await migrate();
    await pool.query('INSERT INTO data_migrations (name) VALUES ($1)', [name]);
    return true;
}

// The leaderboard originally scored a player's whole collection; it now scores
// their saved team. Recompute every player's high score from their current
// team, replacing the old collection-based numbers (which were on a different
// basis and would otherwise sit above every team score forever).
async function migrateToTeamBasedPoints() {
    const { rows } = await pool.query('SELECT user_id, user_ducks, selected_team, updated_at FROM game_data');
    for (const row of rows) {
        const points = calculateTeamPoints(row.user_ducks, row.selected_team);
        await pool.query(
            'UPDATE game_data SET high_points = $1, high_points_at = $2 WHERE user_id = $3',
            [points, row.updated_at, row.user_id]
        );
    }
    return rows.length;
}

async function init() {
    const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    await pool.query(schema);
    console.log('Schema applied.');

    let scored = 0;
    const ran = await runOnce('team-based-high-points', async () => {
        scored = await migrateToTeamBasedPoints();
    });
    console.log(ran
        ? `Leaderboard scores recomputed from saved teams for ${scored} player(s).`
        : 'Leaderboard scores already team-based; nothing to migrate.');

    await pool.end();
}

init().catch(err => {
    console.error('Failed to initialize database:', err.message);
    process.exit(1);
});
