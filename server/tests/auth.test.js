const request = require('supertest');
const bcrypt = require('bcrypt');

jest.mock('../config/database', () => ({
    query: jest.fn(),
    connect: jest.fn()
}));
jest.mock('../utils/mailer', () => ({
    sendPasswordResetEmail: jest.fn().mockResolvedValue({ delivered: false })
}));

const pool = require('../config/database');
const { sendPasswordResetEmail } = require('../utils/mailer');
const { TERMS_VERSION } = require('../config/legal');
const app = require('../app');

// /reset-password runs its writes inside a pool.connect() transaction; give
// each test a fresh mock client with its own query/release.
function mockDbClient() {
    const client = { query: jest.fn(), release: jest.fn() };
    pool.connect.mockResolvedValueOnce(client);
    return client;
}

afterEach(() => jest.clearAllMocks());

describe('POST /api/auth/register', () => {
    it('rejects signup without accepting the current terms', async () => {
        const res = await request(app).post('/api/auth/register').send({
            email: 'a@b.com',
            username: 'ducklover',
            password: 'password1',
            confirmPassword: 'password1'
        });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/Terms/);
        expect(pool.query).not.toHaveBeenCalled();
    });

    it('rejects an invalid email', async () => {
        const res = await request(app).post('/api/auth/register').send({
            email: 'not-an-email',
            termsVersion: TERMS_VERSION,
            username: 'ducklover',
            password: 'password1',
            confirmPassword: 'password1'
        });
        expect(res.status).toBe(400);
        expect(pool.query).not.toHaveBeenCalled();
    });

    it('rejects a password without a number', async () => {
        const res = await request(app).post('/api/auth/register').send({
            email: 'a@b.com',
            termsVersion: TERMS_VERSION,
            username: 'ducklover',
            password: 'nonumbershere',
            confirmPassword: 'nonumbershere'
        });
        expect(res.status).toBe(400);
    });

    it('rejects mismatched passwords', async () => {
        const res = await request(app).post('/api/auth/register').send({
            email: 'a@b.com',
            termsVersion: TERMS_VERSION,
            username: 'ducklover',
            password: 'password1',
            confirmPassword: 'password2'
        });
        expect(res.status).toBe(400);
    });

    it('rejects a profane username', async () => {
        const res = await request(app).post('/api/auth/register').send({
            email: 'a@b.com',
            termsVersion: TERMS_VERSION,
            username: 'sh1tduck',
            password: 'password1',
            confirmPassword: 'password1'
        });
        expect(res.status).toBe(400);
        expect(pool.query).not.toHaveBeenCalled();
    });

    it('rejects an already-registered email', async () => {
        pool.query.mockResolvedValueOnce({ rows: [{ id: 'existing-id' }] });
        const res = await request(app).post('/api/auth/register').send({
            email: 'taken@example.com',
            termsVersion: TERMS_VERSION,
            username: 'ducklover',
            password: 'password1',
            confirmPassword: 'password1'
        });
        expect(res.status).toBe(409);
    });

    it('creates a new account and returns a token', async () => {
        pool.query
            .mockResolvedValueOnce({ rows: [] }) // email uniqueness
            .mockResolvedValueOnce({ rows: [] }) // username uniqueness
            .mockResolvedValueOnce({
                rows: [{
                    id: 'user-1',
                    email: 'new@example.com',
                    username: 'newduck',
                    created_at: new Date().toISOString(),
                    tokens: 1000,
                    duck_coins: 0,
                    daily_streak: 0
                }]
            });

        const res = await request(app).post('/api/auth/register').send({
            email: 'new@example.com',
            termsVersion: TERMS_VERSION,
            username: 'newduck',
            password: 'password1',
            confirmPassword: 'password1'
        });

        expect(res.status).toBe(201);
        expect(res.body.user.duckCoins).toBe(0);
        expect(pool.query).toHaveBeenLastCalledWith(
            expect.stringContaining('terms_accepted_at'),
            expect.arrayContaining([TERMS_VERSION])
        );
        expect(res.body.token).toBeDefined();
        expect(res.body.user.dailyRewardAvailable).toBe(true);
    });
});

describe('POST /api/auth/login', () => {
    it('rejects an unknown identifier', async () => {
        pool.query.mockResolvedValueOnce({ rows: [] });
        const res = await request(app).post('/api/auth/login').send({ identifier: 'ghost', password: 'whatever1' });
        expect(res.status).toBe(401);
    });

    it('rejects a wrong password', async () => {
        const passwordHash = await bcrypt.hash('correct-password1', 10);
        pool.query.mockResolvedValueOnce({
            rows: [{
                id: 'user-1', email: 'a@b.com', username: 'ducklover', password_hash: passwordHash,
                created_at: new Date().toISOString(), tokens: 1000, daily_streak: 0, last_daily_claim: null
            }]
        });
        const res = await request(app).post('/api/auth/login').send({ identifier: 'ducklover', password: 'wrong' });
        expect(res.status).toBe(401);
    });

    it('logs in with a correct username + password', async () => {
        const passwordHash = await bcrypt.hash('correct-password1', 10);
        pool.query
            .mockResolvedValueOnce({
                rows: [{
                    id: 'user-1', email: 'a@b.com', username: 'ducklover', password_hash: passwordHash,
                    created_at: new Date().toISOString(), tokens: 1000, daily_streak: 0, last_daily_claim: null
                }]
            })
            .mockResolvedValueOnce({ rows: [] }); // last_login update

        const res = await request(app).post('/api/auth/login').send({ identifier: 'ducklover', password: 'correct-password1' });
        expect(res.status).toBe(200);
        expect(res.body.token).toBeDefined();
        expect(res.body.user.dailyRewardAvailable).toBe(true);
    });
});

describe('POST /api/auth/forgot-password', () => {
    it('returns the same generic message whether or not the account exists', async () => {
        pool.query.mockResolvedValueOnce({ rows: [] });
        const notFound = await request(app).post('/api/auth/forgot-password').send({ identifier: 'ghost' });
        expect(notFound.status).toBe(200);
        expect(sendPasswordResetEmail).not.toHaveBeenCalled();

        pool.query
            .mockResolvedValueOnce({ rows: [{ id: 'user-1', email: 'a@b.com' }] })
            .mockResolvedValueOnce({ rows: [] }); // insert reset token
        const found = await request(app).post('/api/auth/forgot-password').send({ identifier: 'a@b.com' });
        expect(found.status).toBe(200);
        expect(found.body.message).toBe(notFound.body.message);
        expect(sendPasswordResetEmail).toHaveBeenCalledTimes(1);
    });
});

describe('POST /api/auth/reset-password', () => {
    it('rejects a weak new password before touching the database', async () => {
        const res = await request(app).post('/api/auth/reset-password').send({
            token: 'sometoken', newPassword: 'short', confirmPassword: 'short'
        });
        expect(res.status).toBe(400);
        expect(pool.query).not.toHaveBeenCalled();
    });

    it('rejects an invalid or expired token and rolls back', async () => {
        const client = mockDbClient();
        client.query.mockImplementation((sql) => {
            if (sql === 'BEGIN' || sql === 'ROLLBACK') return Promise.resolve();
            return Promise.resolve({ rows: [] }); // token claim finds nothing
        });

        const res = await request(app).post('/api/auth/reset-password').send({
            token: 'bad-token', newPassword: 'newpassword1', confirmPassword: 'newpassword1'
        });
        expect(res.status).toBe(400);
        expect(client.query).toHaveBeenCalledWith('ROLLBACK');
        expect(client.release).toHaveBeenCalled();
    });

    it('resets the password with a valid token', async () => {
        const client = mockDbClient();
        client.query
            .mockResolvedValueOnce() // BEGIN
            .mockResolvedValueOnce({ rows: [{ id: 'reset-1', user_id: 'user-1' }] }) // claim token
            .mockResolvedValueOnce({ rows: [] }) // update password
            .mockResolvedValueOnce({ rows: [] }) // invalidate outstanding tokens
            .mockResolvedValueOnce(); // COMMIT

        const res = await request(app).post('/api/auth/reset-password').send({
            token: 'good-token', newPassword: 'newpassword1', confirmPassword: 'newpassword1'
        });
        expect(res.status).toBe(200);
        expect(client.query).toHaveBeenCalledWith('COMMIT');
        expect(client.release).toHaveBeenCalled();
    });
});
