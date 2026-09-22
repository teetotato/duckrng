const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../config/database', () => ({ query: jest.fn() }));

const pool = require('../config/database');
const app = require('../app');

function authHeader(userId = 'user-1', tokenVersion = 0) {
    const token = jwt.sign({ userId, email: 'a@b.com', tokenVersion }, process.env.JWT_SECRET, { expiresIn: '1h' });
    return `Bearer ${token}`;
}

// requireAuth queries the user's current token_version on every authenticated
// request; queue that lookup before the route handler's own mocked queries.
function mockAuthOk(tokenVersion = 0) {
    pool.query.mockResolvedValueOnce({ rows: [{ token_version: tokenVersion }] });
}

afterEach(() => jest.clearAllMocks());

describe('requireAuth', () => {
    it('rejects requests without a token', async () => {
        const res = await request(app).get('/api/user/profile');
        expect(res.status).toBe(401);
        expect(pool.query).not.toHaveBeenCalled();
    });

    it('rejects a garbage token', async () => {
        const res = await request(app).get('/api/user/profile').set('Authorization', 'Bearer garbage');
        expect(res.status).toBe(401);
        expect(pool.query).not.toHaveBeenCalled();
    });

    it('rejects a token whose tokenVersion no longer matches the account (revoked by a password reset)', async () => {
        mockAuthOk(3); // account's current token_version has moved on
        const res = await request(app).get('/api/user/profile').set('Authorization', authHeader('user-1', 0));
        expect(res.status).toBe(401);
    });
});

describe('POST /api/user/tokens/spend', () => {
    it('rejects a non-positive amount without touching the balance', async () => {
        mockAuthOk();
        const res = await request(app).post('/api/user/tokens/spend')
            .set('Authorization', authHeader())
            .send({ amount: -5 });
        expect(res.status).toBe(400);
        expect(pool.query).toHaveBeenCalledTimes(1); // only the requireAuth lookup
    });

    it('spends tokens atomically when the balance is sufficient', async () => {
        mockAuthOk();
        pool.query.mockResolvedValueOnce({ rows: [{ tokens: 950 }] });
        const res = await request(app).post('/api/user/tokens/spend')
            .set('Authorization', authHeader())
            .send({ amount: 50 });
        expect(res.status).toBe(200);
        expect(res.body.tokens).toBe(950);
    });

    it('returns 409 when the balance is insufficient', async () => {
        mockAuthOk();
        pool.query.mockResolvedValueOnce({ rows: [] });
        const res = await request(app).post('/api/user/tokens/spend')
            .set('Authorization', authHeader())
            .send({ amount: 5000 });
        expect(res.status).toBe(409);
    });

    it('counts eggs toward the weekly leaderboard when the spend is a hatch', async () => {
        mockAuthOk();
        pool.query.mockResolvedValueOnce({ rows: [{ tokens: 850 }] });
        const res = await request(app).post('/api/user/tokens/spend')
            .set('Authorization', authHeader())
            .send({ amount: 150, eggs: 3 });
        expect(res.status).toBe(200);
        expect(res.body.tokens).toBe(850);
        expect(pool.query).toHaveBeenLastCalledWith(
            expect.stringContaining('weekly_hatches'),
            [150, 'user-1', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), 3]
        );
    });

    it('rejects a hatch whose amount does not match the egg count', async () => {
        mockAuthOk();
        const res = await request(app).post('/api/user/tokens/spend')
            .set('Authorization', authHeader())
            .send({ amount: 50, eggs: 3 });
        expect(res.status).toBe(400);
        expect(pool.query).toHaveBeenCalledTimes(1); // only the requireAuth lookup
    });

    it('rejects a non-integer or oversized egg count', async () => {
        for (const eggs of [0, 1.5, 11, '3']) {
            mockAuthOk();
            const res = await request(app).post('/api/user/tokens/spend')
                .set('Authorization', authHeader())
                .send({ amount: 50 * (Number(eggs) || 1), eggs });
            expect(res.status).toBe(400);
        }
    });
});

describe('POST /api/user/duck-coins/award', () => {
    it('awards Duck Coins atomically and returns the new balance', async () => {
        mockAuthOk();
        pool.query.mockResolvedValueOnce({ rows: [{ duck_coins: 37 }] });
        const res = await request(app).post('/api/user/duck-coins/award')
            .set('Authorization', authHeader())
            .send({ amount: 12, eggs: 3 });
        expect(res.status).toBe(200);
        expect(res.body.duckCoins).toBe(37);
        expect(pool.query).toHaveBeenLastCalledWith(expect.any(String), [12, 'user-1']);
    });

    it('accepts the lowest and highest amount a batch could plausibly earn (all common vs. all mythical)', async () => {
        mockAuthOk();
        pool.query.mockResolvedValueOnce({ rows: [{ duck_coins: 3 }] });
        const low = await request(app).post('/api/user/duck-coins/award')
            .set('Authorization', authHeader())
            .send({ amount: 3, eggs: 3 }); // 3 commons
        expect(low.status).toBe(200);

        mockAuthOk();
        pool.query.mockResolvedValueOnce({ rows: [{ duck_coins: 75 }] });
        const high = await request(app).post('/api/user/duck-coins/award')
            .set('Authorization', authHeader())
            .send({ amount: 75, eggs: 3 }); // 3 mythicals
        expect(high.status).toBe(200);
    });

    it('rejects an amount higher than the batch could plausibly earn, without touching the balance', async () => {
        mockAuthOk();
        const res = await request(app).post('/api/user/duck-coins/award')
            .set('Authorization', authHeader())
            .send({ amount: 76, eggs: 3 }); // 3 mythicals is only 75
        expect(res.status).toBe(400);
        expect(pool.query).toHaveBeenCalledTimes(1); // only the requireAuth lookup
    });

    it('rejects an amount lower than the batch could plausibly earn', async () => {
        mockAuthOk();
        const res = await request(app).post('/api/user/duck-coins/award')
            .set('Authorization', authHeader())
            .send({ amount: 2, eggs: 3 }); // 3 commons is at least 3
        expect(res.status).toBe(400);
    });

    it('rejects a non-integer or oversized egg count', async () => {
        for (const eggs of [0, 1.5, 11, '3']) {
            mockAuthOk();
            const res = await request(app).post('/api/user/duck-coins/award')
                .set('Authorization', authHeader())
                .send({ amount: 1, eggs });
            expect(res.status).toBe(400);
        }
    });
});

describe('POST /api/user/daily-reward/claim', () => {
    it('rejects a second claim on the same UTC day', async () => {
        mockAuthOk();
        const today = new Date().toISOString().slice(0, 10);
        pool.query.mockResolvedValueOnce({ rows: [{ tokens: 1000, daily_streak: 1, last_daily_claim: today }] });
        const res = await request(app).post('/api/user/daily-reward/claim').set('Authorization', authHeader());
        expect(res.status).toBe(409);
    });

    it('grants a first-ever claim at streak day 1 (50 tokens)', async () => {
        mockAuthOk();
        pool.query
            .mockResolvedValueOnce({ rows: [{ tokens: 1000, daily_streak: 0, last_daily_claim: null }] })
            .mockResolvedValueOnce({ rows: [] });
        const res = await request(app).post('/api/user/daily-reward/claim').set('Authorization', authHeader());
        expect(res.status).toBe(200);
        expect(res.body.streak).toBe(1);
        expect(res.body.reward).toBe(50);
    });

    it('resets the streak to 1 after a gap of more than one day', async () => {
        mockAuthOk();
        const threeDaysAgo = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
        pool.query
            .mockResolvedValueOnce({ rows: [{ tokens: 1000, daily_streak: 5, last_daily_claim: threeDaysAgo }] })
            .mockResolvedValueOnce({ rows: [] });
        const res = await request(app).post('/api/user/daily-reward/claim').set('Authorization', authHeader());
        expect(res.status).toBe(200);
        expect(res.body.streak).toBe(1);
    });

    it('wraps the streak back to the day-1 reward tier after day 7', async () => {
        mockAuthOk();
        const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
        pool.query
            .mockResolvedValueOnce({ rows: [{ tokens: 1000, daily_streak: 7, last_daily_claim: yesterday }] })
            .mockResolvedValueOnce({ rows: [] });
        const res = await request(app).post('/api/user/daily-reward/claim').set('Authorization', authHeader());
        expect(res.status).toBe(200);
        expect(res.body.streak).toBe(1);
        expect(res.body.reward).toBe(50);
    });
});

describe('GET /api/user/game-data', () => {
    it('includes pity counters in an existing save', async () => {
        mockAuthOk();
        pool.query.mockResolvedValueOnce({
            rows: [{ user_ducks: [], current_egg_index: 0, selected_team: [], epic_pity_count: 4, legendary_pity_count: 30 }]
        });
        const res = await request(app).get('/api/user/game-data').set('Authorization', authHeader());
        expect(res.status).toBe(200);
        expect(res.body.epicPityCount).toBe(4);
        expect(res.body.legendaryPityCount).toBe(30);
    });
});

describe('PUT /api/user/game-data', () => {
    it('rejects a selectedTeam larger than 6 without saving', async () => {
        mockAuthOk();
        const res = await request(app).put('/api/user/game-data')
            .set('Authorization', authHeader())
            .send({ userDucks: [], currentEggIndex: 0, selectedTeam: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
        expect(res.status).toBe(400);
        expect(pool.query).toHaveBeenCalledTimes(1); // only the requireAuth lookup
    });

    it('saves valid game data', async () => {
        mockAuthOk();
        pool.query.mockResolvedValueOnce({ rows: [] });
        const res = await request(app).put('/api/user/game-data')
            .set('Authorization', authHeader())
            .send({ userDucks: [], currentEggIndex: 2, selectedTeam: [] });
        expect(res.status).toBe(200);
        expect(res.body.saved).toBe(true);
    });

    it('persists valid pity counters', async () => {
        mockAuthOk();
        pool.query.mockResolvedValueOnce({ rows: [] });
        await request(app).put('/api/user/game-data')
            .set('Authorization', authHeader())
            .send({ userDucks: [], currentEggIndex: 0, selectedTeam: [], epicPityCount: 7, legendaryPityCount: 42 });
        expect(pool.query).toHaveBeenLastCalledWith(
            expect.stringContaining('epic_pity_count'),
            expect.arrayContaining([7, 42])
        );
    });

    it("computes all-time points server-side from the saved team, counting each duck once", async () => {
        mockAuthOk();
        pool.query.mockResolvedValueOnce({ rows: [] });
        await request(app).put('/api/user/game-data')
            .set('Authorization', authHeader())
            .send({
                userDucks: [
                    { typeName: 'Mallard', count: 3, egg: 'Duck Egg', obtained: '2026-09-21' },
                    { typeName: 'Long Boi', count: 1, egg: 'Duck Egg', obtained: '2026-09-21' }
                ],
                currentEggIndex: 0,
                selectedTeam: ['Long Boi', 'Long Boi', 'Mallard']
            });
        expect(pool.query).toHaveBeenLastCalledWith(
            expect.stringContaining('GREATEST(game_data.high_points'),
            expect.arrayContaining([310])
        );
    });

    it('defaults missing or malformed pity counters to 0 instead of failing', async () => {
        mockAuthOk();
        pool.query.mockResolvedValueOnce({ rows: [] });
        const res = await request(app).put('/api/user/game-data')
            .set('Authorization', authHeader())
            .send({ userDucks: [], currentEggIndex: 0, selectedTeam: [], epicPityCount: -3, legendaryPityCount: 'nope' });
        expect(res.status).toBe(200);
        expect(pool.query).toHaveBeenLastCalledWith(
            expect.any(String),
            expect.arrayContaining([0, 0])
        );
    });
});

describe('POST /api/user/debug/grant-tokens', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    afterEach(() => { process.env.NODE_ENV = originalNodeEnv; });

    it('is disabled in production', async () => {
        process.env.NODE_ENV = 'production';
        mockAuthOk();
        const res = await request(app).post('/api/user/debug/grant-tokens').set('Authorization', authHeader());
        expect(res.status).toBe(404);
        expect(pool.query).toHaveBeenCalledTimes(1); // only the requireAuth lookup
    });

    it('grants 1000 tokens outside production', async () => {
        mockAuthOk();
        pool.query.mockResolvedValueOnce({ rows: [{ tokens: 2000 }] });
        const res = await request(app).post('/api/user/debug/grant-tokens').set('Authorization', authHeader());
        expect(res.status).toBe(200);
        expect(res.body.tokens).toBe(2000);
        expect(pool.query).toHaveBeenLastCalledWith(expect.any(String), [1000, 'user-1']);
    });
});
