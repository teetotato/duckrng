const request = require('supertest');
const jwt = require('jsonwebtoken');

const mockCreate = jest.fn();
const mockConstructEvent = jest.fn();

jest.mock('stripe', () => jest.fn(() => ({
    checkout: { sessions: { create: mockCreate } },
    webhooks: { constructEvent: mockConstructEvent }
})));

jest.mock('../config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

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

// /stripe/webhook runs its writes inside a pool.connect() transaction; give
// each test a fresh mock client with its own query/release.
function mockDbClient() {
    const client = { query: jest.fn(), release: jest.fn() };
    pool.connect.mockResolvedValueOnce(client);
    return client;
}

afterEach(() => jest.clearAllMocks());

describe('POST /api/stripe/checkout', () => {
    it('requires authentication', async () => {
        const res = await request(app).post('/api/stripe/checkout').send({ packageId: 'medium' });
        expect(res.status).toBe(401);
        expect(mockCreate).not.toHaveBeenCalled();
    });

    it('rejects an unknown package id without calling Stripe', async () => {
        mockAuthOk();
        const res = await request(app).post('/api/stripe/checkout')
            .set('Authorization', authHeader())
            .send({ packageId: 'not-a-real-package' });
        expect(res.status).toBe(400);
        expect(mockCreate).not.toHaveBeenCalled();
    });

    it('creates a checkout session for a valid package and returns its url', async () => {
        mockAuthOk();
        mockCreate.mockResolvedValueOnce({ url: 'https://checkout.stripe.com/session-1' });

        const res = await request(app).post('/api/stripe/checkout')
            .set('Authorization', authHeader('user-1'))
            .send({ packageId: 'medium' });

        expect(res.status).toBe(200);
        expect(res.body.url).toBe('https://checkout.stripe.com/session-1');
        expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ userId: 'user-1', packageId: 'medium', tokens: '1750' })
        }));
    });
});

describe('POST /api/stripe/webhook', () => {
    it('rejects a request with an invalid signature', async () => {
        mockConstructEvent.mockImplementationOnce(() => { throw new Error('bad signature'); });

        const res = await request(app).post('/api/stripe/webhook')
            .set('Content-Type', 'application/json')
            .set('Stripe-Signature', 'bad')
            .send(Buffer.from('{}'));

        expect(res.status).toBe(400);
        expect(pool.connect).not.toHaveBeenCalled();
    });

    it('credits tokens for a checkout.session.completed event', async () => {
        mockConstructEvent.mockReturnValueOnce({
            type: 'checkout.session.completed',
            data: {
                object: {
                    id: 'sess_1',
                    amount_total: 499,
                    currency: 'gbp',
                    consent: { terms_of_service: 'accepted' },
                    metadata: { userId: 'user-1', tokens: '1750', packageId: 'medium' }
                }
            }
        });
        const client = mockDbClient();
        client.query
            .mockResolvedValueOnce() // BEGIN
            .mockResolvedValueOnce({ rows: [{ id: 'purchase-1' }] }) // insert (new purchase)
            .mockResolvedValueOnce({ rows: [] }) // credit tokens
            .mockResolvedValueOnce(); // COMMIT

        const res = await request(app).post('/api/stripe/webhook')
            .set('Content-Type', 'application/json')
            .set('Stripe-Signature', 'valid')
            .send(Buffer.from('{}'));

        expect(res.status).toBe(200);
        expect(client.query).toHaveBeenCalledWith(
            expect.stringContaining('terms_accepted'),
            ['sess_1', 'user-1', 1750, 499, 'gbp', true]
        );
        expect(client.query).toHaveBeenCalledWith(
            'UPDATE users SET tokens = tokens + $1 WHERE id = $2',
            [1750, 'user-1']
        );
        expect(client.query).toHaveBeenCalledWith('COMMIT');
        expect(client.release).toHaveBeenCalled();
    });

    it('does not double-credit a duplicate delivery of an already-processed session', async () => {
        mockConstructEvent.mockReturnValueOnce({
            type: 'checkout.session.completed',
            data: {
                object: {
                    id: 'sess_1',
                    amount_total: 499,
                    currency: 'gbp',
                    metadata: { userId: 'user-1', tokens: '1750', packageId: 'medium' }
                }
            }
        });
        const client = mockDbClient();
        client.query
            .mockResolvedValueOnce() // BEGIN
            .mockResolvedValueOnce({ rows: [] }) // insert conflicts on stripe_session_id, nothing returned
            .mockResolvedValueOnce(); // COMMIT

        const res = await request(app).post('/api/stripe/webhook')
            .set('Content-Type', 'application/json')
            .set('Stripe-Signature', 'valid')
            .send(Buffer.from('{}'));

        expect(res.status).toBe(200);
        expect(client.query).not.toHaveBeenCalledWith(
            expect.stringContaining('UPDATE users'),
            expect.anything()
        );
    });

    it('acknowledges but does not touch the database for malformed metadata', async () => {
        mockConstructEvent.mockReturnValueOnce({
            type: 'checkout.session.completed',
            data: { object: { id: 'sess_2', metadata: {} } }
        });

        const res = await request(app).post('/api/stripe/webhook')
            .set('Content-Type', 'application/json')
            .set('Stripe-Signature', 'valid')
            .send(Buffer.from('{}'));

        expect(res.status).toBe(200);
        expect(pool.connect).not.toHaveBeenCalled();
    });

    it('ignores event types other than checkout.session.completed', async () => {
        mockConstructEvent.mockReturnValueOnce({ type: 'payment_intent.created', data: { object: {} } });

        const res = await request(app).post('/api/stripe/webhook')
            .set('Content-Type', 'application/json')
            .set('Stripe-Signature', 'valid')
            .send(Buffer.from('{}'));

        expect(res.status).toBe(200);
        expect(pool.connect).not.toHaveBeenCalled();
    });
});
