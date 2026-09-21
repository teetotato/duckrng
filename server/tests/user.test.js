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
});
