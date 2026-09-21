const express = require('express');
const Stripe = require('stripe');
const pool = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const logger = require('../utils/logger');

const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

const router = express.Router();

// Source of truth for what a package costs and grants. The frontend has a
// display-only copy (TOKEN_PACKAGES in duck_game_enhanced.html) under the
// same ids — keep both in sync manually; there's no shared module between
// the frontend and backend. amountPence is GBP in the smallest currency unit
// (pence), as Stripe's API expects.
const TOKEN_PACKAGES = {
    small: { tokens: 300, amountPence: 99 },
    medium: { tokens: 1750, amountPence: 499 },
    large: { tokens: 4500, amountPence: 999 },
    mega: { tokens: 11500, amountPence: 1899 }
};

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://duckrng.pages.dev';

router.post('/checkout', requireAuth, async (req, res) => {
    const { packageId } = req.body || {};
    const pkg = TOKEN_PACKAGES[packageId];

    if (!pkg) {
        return res.status(400).json({ error: 'Unknown token package' });
    }

    try {
        const session = await stripe.checkout.sessions.create({
            mode: 'payment',
            payment_method_types: ['card'],
            line_items: [{
                price_data: {
                    currency: 'gbp',
                    product_data: { name: `${pkg.tokens.toLocaleString()} Duck RNG Tokens` },
                    unit_amount: pkg.amountPence
                },
                quantity: 1
            }],
            // Read back by the webhook to know who to credit and by how much —
            // the webhook has no other reliable link back to our own user id.
            metadata: {
                userId: req.user.userId,
                packageId,
                tokens: String(pkg.tokens)
            },
            // Adds a required "I agree to the Terms" tick-box to Stripe's page and
            // records the acceptance on the session (read back in the webhook).
            // Stripe rejects this until a Terms of Service URL is set in the
            // Dashboard (Settings > Public details), so it's opt-in via env.
            ...(process.env.STRIPE_COLLECT_TERMS_CONSENT === 'true'
                ? { consent_collection: { terms_of_service: 'required' } }
                : {}),
            success_url: `${FRONTEND_URL}?purchase=success`,
            cancel_url: `${FRONTEND_URL}?purchase=cancelled`
        });

        res.json({ url: session.url });
    } catch (err) {
        logger.error(`Stripe checkout session creation failed: ${err.stack || err.message}`);
        res.status(500).json({ error: 'Failed to start checkout' });
    }
});

// Mounted in app.js with express.raw() (not express.json()) — Stripe's
// signature verification needs the exact raw request body bytes, which a
// JSON-parsed-and-re-stringified body would not reproduce byte-for-byte.
async function handleWebhook(req, res) {
    const signature = req.headers['stripe-signature'];
    let event;

    try {
        event = stripe.webhooks.constructEvent(req.body, signature, process.env.STRIPE_WEBHOOK_SECRET);
    } catch (err) {
        logger.error(`Stripe webhook signature verification failed: ${err.message}`);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event.type !== 'checkout.session.completed') {
        return res.json({ received: true });
    }

    const session = event.data.object;
    const userId = session.metadata && session.metadata.userId;
    const tokens = parseInt(session.metadata && session.metadata.tokens, 10);

    if (!userId || !Number.isFinite(tokens) || tokens <= 0) {
        // Malformed metadata isn't something a retry will fix — acknowledge
        // so Stripe stops resending, but log loudly since it means a paid
        // session may not have granted tokens.
        logger.error(`Stripe webhook: checkout session ${session.id} has invalid metadata, tokens not granted`);
        return res.json({ received: true });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Stripe can redeliver the same event; the unique constraint on
        // stripe_session_id makes a duplicate delivery a no-op instead of
        // double-crediting tokens.
        const insertResult = await client.query(
            `INSERT INTO stripe_purchases (stripe_session_id, user_id, tokens_granted, amount_cents, currency, terms_accepted)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (stripe_session_id) DO NOTHING
             RETURNING id`,
            [
                session.id, userId, tokens, session.amount_total, session.currency,
                Boolean(session.consent && session.consent.terms_of_service === 'accepted')
            ]
        );

        if (insertResult.rows.length > 0) {
            await client.query('UPDATE users SET tokens = tokens + $1 WHERE id = $2', [tokens, userId]);
        }

        await client.query('COMMIT');
        res.json({ received: true });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        logger.error(`Stripe webhook processing error: ${err.stack || err.message}`);
        // A non-2xx response makes Stripe retry later, which is what we want
        // for a transient DB error (as opposed to the malformed-metadata case
        // above, which a retry can't fix).
        res.status(500).json({ error: 'Failed to process webhook' });
    } finally {
        client.release();
    }
}

module.exports = { router, handleWebhook, TOKEN_PACKAGES };
