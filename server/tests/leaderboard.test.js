const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../config/database', () => ({ query: jest.fn() }));

const pool = require('../config/database');
const app = require('../app');
const { calculateTeamPoints } = require('../config/ducks');
const { currentWeekStartUTC, nextWeekStartUTC } = require('../utils/week');

function authHeader(userId) {
    const token = jwt.sign({ userId, email: 'a@b.com', tokenVersion: 0 }, process.env.JWT_SECRET, { expiresIn: '1h' });
    return `Bearer ${token}`;
}

function row(rank, username, score, id = `id-${rank}`, total = 100) {
    return { id, username, score, user_ducks: [], selected_team: [], rank: String(rank), total: String(total) };
}

afterEach(() => jest.clearAllMocks());

describe('GET /api/leaderboard (all-time)', () => {
    it('returns the top entries without a "me" block for anonymous callers', async () => {
        pool.query.mockResolvedValueOnce({ rows: [row(1, 'alice', 900), row(2, 'bob', 500)] });
        const res = await request(app).get('/api/leaderboard');

        expect(res.status).toBe(200);
        expect(res.body.me).toBeNull();
        expect(res.body.total).toBe(100);
        expect(res.body.entries.map(e => [e.rank, e.username, e.score])).toEqual([[1, 'alice', 900], [2, 'bob', 500]]);
        expect(res.body.entries[0].id).toBeUndefined(); // internal user ids aren't exposed
    });

    it("includes the caller's own rank even when they're outside the top 30", async () => {
        pool.query.mockResolvedValueOnce({ rows: [row(1, 'alice', 900), row(57, 'me-user', 120, 'user-me')] });
        const res = await request(app).get('/api/leaderboard').set('Authorization', authHeader('user-me'));

        expect(res.body.me).toEqual({ rank: 57, score: 120 });
        expect(res.body.entries).toHaveLength(1); // rank 57 is not in the top-30 list
    });

    it('reports a logged-in player with no score as unranked', async () => {
        pool.query.mockResolvedValueOnce({ rows: [row(1, 'alice', 900)] });
        const res = await request(app).get('/api/leaderboard').set('Authorization', authHeader('user-nobody'));
        expect(res.body.me).toEqual({ rank: null, score: 0 });
    });

    it('treats an invalid token as anonymous instead of failing', async () => {
        pool.query.mockResolvedValueOnce({ rows: [] });
        const res = await request(app).get('/api/leaderboard').set('Authorization', 'Bearer garbage');
        expect(res.status).toBe(200);
        expect(res.body.me).toBeNull();
        expect(res.body.total).toBe(0);
    });
});

describe('GET /api/leaderboard/weekly', () => {
    it("queries the current week's board and reports when it resets", async () => {
        pool.query.mockResolvedValueOnce({ rows: [row(1, 'alice', 42)] });
        const res = await request(app).get('/api/leaderboard/weekly').set('Authorization', authHeader('id-1'));

        expect(res.status).toBe(200);
        expect(res.body.me).toEqual({ rank: 1, score: 42 });
        expect(res.body.weekStart).toBe(currentWeekStartUTC());
        expect(res.body.resetsAt).toBe(nextWeekStartUTC());
        expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('weekly_hatches'), [30, 'id-1', currentWeekStartUTC()]);
    });
});

describe('week boundaries', () => {
    it('starts the week on Monday 00:00 UTC', () => {
        expect(currentWeekStartUTC(new Date('2026-09-21T12:00:00Z'))).toBe('2026-09-21'); // a Monday
        expect(currentWeekStartUTC(new Date('2026-09-27T23:59:59Z'))).toBe('2026-09-21'); // Sunday night
        expect(currentWeekStartUTC(new Date('2026-09-28T00:00:00Z'))).toBe('2026-09-28'); // next Monday
        expect(nextWeekStartUTC(new Date('2026-09-23T08:00:00Z'))).toBe('2026-09-28T00:00:00.000Z');
    });
});

describe('calculateTeamPoints', () => {
    const owned = [
        { typeName: 'Mallard', count: 5 },     // common 10
        { typeName: 'Long Boi', count: 1 },    // legendary 300
        { typeName: 'Rubber Duck', count: 2 }, // epic 100
        { typeName: 'Ghost', count: 1 }        // not in the catalog: worth 0
    ];

    it('scores only the ducks on the saved team, by rarity', () => {
        expect(calculateTeamPoints(owned, ['Long Boi', 'Mallard'])).toBe(310);
        expect(calculateTeamPoints(owned, [])).toBe(0); // owning ducks alone scores nothing
    });

    it('does not count duplicates more than once', () => {
        expect(calculateTeamPoints(owned, ['Long Boi', 'Long Boi', 'Long Boi'])).toBe(300);
        // ...and owning five copies of a duck doesn't make it worth more either
        expect(calculateTeamPoints(owned, ['Mallard'])).toBe(10);
    });

    it("ignores team members the player doesn't own, and unknown ducks", () => {
        expect(calculateTeamPoints(owned, ['Coot', 'Ghost', 'Mallard'])).toBe(10);
    });

    it('tolerates missing input', () => {
        expect(calculateTeamPoints(undefined, undefined)).toBe(0);
    });
});
