const express = require('express');
const pool = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const logger = require('../utils/logger');
const { calculateTeamPoints, DUCK_COIN_VALUES } = require('../config/ducks');
const { currentWeekStartUTC } = require('../utils/week');

const router = express.Router();

const MAX_TEAM_SIZE = 6;

// What one egg costs, and the most eggs one hatch action can open ("Hatch 3"
// today). duck_game_enhanced.html has a display-side HATCH_COST — keep both in
// sync manually; there's no shared module between the frontend and backend.
const HATCH_COST = 50;
const MAX_EGGS_PER_HATCH = 10;

// Bounds for /duck-coins/award below: the least and most a single hatched
// egg could plausibly earn (a common vs. a mythical), used to sanity-check
// a claimed amount against the batch size it's for.
const MIN_DUCK_COIN_PER_EGG = Math.min(...Object.values(DUCK_COIN_VALUES));
const MAX_DUCK_COIN_PER_EGG = Math.max(...Object.values(DUCK_COIN_VALUES));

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
            `SELECT id, email, username, created_at, last_login, tokens, duck_coins, daily_streak,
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
            duckCoins: user.duck_coins,
            dailyStreak: user.daily_streak,
            dailyRewardAvailable: lastClaim !== todayUTC()
        });
    } catch (err) {
        logger.error(`Profile fetch error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to fetch profile' });
    }
});

router.post('/tokens/spend', requireAuth, async (req, res) => {
    const { amount, eggs } = req.body || {};

    if (typeof amount !== 'number' || amount <= 0) {
        return res.status(400).json({ error: 'A positive amount is required' });
    }

    // `eggs` marks the spend as paying for a hatch, which also counts toward
    // the weekly hatch leaderboard. The amount has to match the eggs exactly,
    // so the weekly count can't be inflated without actually spending tokens.
    const isHatch = eggs !== undefined;
    if (isHatch && (!Number.isInteger(eggs) || eggs < 1 || eggs > MAX_EGGS_PER_HATCH || amount !== eggs * HATCH_COST)) {
        return res.status(400).json({ error: 'Invalid hatch' });
    }

    try {
        // One statement, so the tokens and the weekly count change together or
        // not at all (the second CTE only inserts when the first one spent).
        const result = isHatch
            ? await pool.query(
                `WITH spent AS (
                    UPDATE users SET tokens = tokens - $1 WHERE id = $2 AND tokens >= $1 RETURNING tokens
                ), counted AS (
                    INSERT INTO weekly_hatches (user_id, week_start, eggs)
                    SELECT $2, $3::date, $4 FROM spent
                    ON CONFLICT (user_id, week_start)
                    DO UPDATE SET eggs = weekly_hatches.eggs + $4, updated_at = NOW()
                    RETURNING 1
                )
                SELECT tokens FROM spent`,
                [amount, req.user.userId, currentWeekStartUTC(), eggs]
            )
            : await pool.query(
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

// Awards Duck Coins for a hatch already paid for via /tokens/spend above.
// A separate call rather than folded into that one: the coin amount depends
// on which rarities were actually rolled, and rolling happens client-side
// only after /tokens/spend succeeds (see the comment in createDuck() in
// duck_game_enhanced.html — ducks aren't rolled until tokens are actually
// spent, so pity progress isn't burned on a hatch that never happened), so
// the amount to award isn't known yet at that point.
// `eggs` is the same hatch-batch size /tokens/spend already validates;
// here it's only used to bound the claimed amount to what that many hatches
// could plausibly earn (1-25 Duck Coins each). This is the same trust level
// already accepted for the weekly hatch count above — real validation would
// need hatching itself to be server-authoritative, a known, separate,
// pre-existing limitation this doesn't change.
router.post('/duck-coins/award', requireAuth, async (req, res) => {
    const { amount, eggs } = req.body || {};

    if (!Number.isInteger(eggs) || eggs < 1 || eggs > MAX_EGGS_PER_HATCH) {
        return res.status(400).json({ error: 'Invalid eggs' });
    }
    if (!Number.isInteger(amount) || amount < eggs * MIN_DUCK_COIN_PER_EGG || amount > eggs * MAX_DUCK_COIN_PER_EGG) {
        return res.status(400).json({ error: 'Invalid Duck Coin amount' });
    }

    try {
        const result = await pool.query(
            'UPDATE users SET duck_coins = duck_coins + $1 WHERE id = $2 RETURNING duck_coins',
            [amount, req.user.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }

        res.json({ duckCoins: result.rows[0].duck_coins });
    } catch (err) {
        logger.error(`Duck Coin award error: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to award Duck Coins' });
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
    const points = calculateTeamPoints(userDucks, selectedTeam);

    try {
        // high_points is the best team score the player has ever had: it only
        // ever rises (swapping to a weaker team doesn't lower it), and
        // high_points_at (the leaderboard tiebreak) moves only when it does.
        await pool.query(
            `INSERT INTO game_data (user_id, user_ducks, current_egg_index, selected_team, epic_pity_count, legendary_pity_count, high_points)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (user_id)
             DO UPDATE SET user_ducks = $2, current_egg_index = $3, selected_team = $4,
                           epic_pity_count = $5, legendary_pity_count = $6, updated_at = NOW(),
                           high_points_at = CASE WHEN $7 > game_data.high_points THEN NOW() ELSE game_data.high_points_at END,
                           high_points = GREATEST(game_data.high_points, $7)`,
            [req.user.userId, JSON.stringify(userDucks), currentEggIndex, JSON.stringify(selectedTeam), epicPity, legendaryPity, points]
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
