const request = require('supertest');

jest.mock('../config/database', () => ({ query: jest.fn() }));

const app = require('../app');

// tests/setupEnv.js sets CORS_ORIGIN=http://localhost:5500 for this suite.
describe('CORS allowlist', () => {
    it('allows a configured origin', async () => {
        const res = await request(app).get('/api/health').set('Origin', 'http://localhost:5500');
        expect(res.status).toBe(200);
        expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5500');
    });

    it('blocks an origin not on the allowlist', async () => {
        const res = await request(app).get('/api/health').set('Origin', 'http://evil.example.com');
        expect(res.status).toBe(403);
    });

    it('allows requests with no Origin header (non-browser clients)', async () => {
        const res = await request(app).get('/api/health');
        expect(res.status).toBe(200);
    });
});
