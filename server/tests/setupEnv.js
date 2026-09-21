// Jest sets NODE_ENV=test automatically before this runs, which routes the
// logger to a silent console transport and skips rate limiting.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-not-for-production';
process.env.JWT_EXPIRY = '1h';
process.env.CORS_ORIGIN = 'http://localhost:5500';
process.env.APP_RESET_URL_BASE = 'http://localhost:5500/duck_game_enhanced.html';
// A syntactically-valid placeholder so the real `stripe` package can
// construct itself in test files that don't jest.mock('stripe') — none of
// them actually call the Stripe API, so this key is never used for real.
process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder_not_a_real_key';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_placeholder_not_a_real_secret';
