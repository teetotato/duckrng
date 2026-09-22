CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) UNIQUE NOT NULL,
  username VARCHAR(100),
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  last_login TIMESTAMP
);

ALTER TABLE users ALTER COLUMN username SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique_idx ON users (LOWER(username));

CREATE TABLE IF NOT EXISTS game_data (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  user_ducks JSONB NOT NULL DEFAULT '[]',
  current_egg_index INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE game_data ADD COLUMN IF NOT EXISTS selected_team JSONB NOT NULL DEFAULT '[]';
-- Hatch pity counters, synced here so they follow the account across
-- devices instead of living only in one browser's localStorage.
ALTER TABLE game_data ADD COLUMN IF NOT EXISTS epic_pity_count INT NOT NULL DEFAULT 0;
ALTER TABLE game_data ADD COLUMN IF NOT EXISTS legendary_pity_count INT NOT NULL DEFAULT 0;

ALTER TABLE users ADD COLUMN IF NOT EXISTS tokens INT NOT NULL DEFAULT 1000;
-- Duck Coins: a separate currency from tokens, earned per duck hatched based
-- on its rarity (see DUCK_COIN_VALUES in config/ducks.js and
-- duck_game_enhanced.html). Nothing spends them yet.
ALTER TABLE users ADD COLUMN IF NOT EXISTS duck_coins INT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_streak INT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_daily_claim DATE;
-- Bumped whenever the password changes, so JWTs issued before a reset stop
-- being accepted instead of staying valid until they naturally expire.
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS password_resets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash VARCHAR(255) NOT NULL,
  expires_at TIMESTAMP NOT NULL,
  used_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS password_resets_user_id_idx ON password_resets (user_id);
CREATE INDEX IF NOT EXISTS password_resets_token_hash_idx ON password_resets (token_hash);

-- One row per completed Stripe Checkout session. The UNIQUE constraint on
-- stripe_session_id is what makes crediting tokens idempotent against
-- Stripe's at-least-once webhook delivery (see routes/stripe.js).
CREATE TABLE IF NOT EXISTS stripe_purchases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stripe_session_id VARCHAR(255) UNIQUE NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tokens_granted INT NOT NULL,
  amount_cents INT NOT NULL,
  currency VARCHAR(10) NOT NULL,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS stripe_purchases_user_id_idx ON stripe_purchases (user_id);

-- Proof of which Terms & Conditions / Privacy Policy version each user
-- agreed to at signup, and when (see config/legal.js for the current version).
-- Null for accounts created before the terms existed.
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_version VARCHAR(20);
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMP;

-- Whether Stripe Checkout recorded the buyer accepting the Terms (incl. the
-- loss of the right to cancel digital content) before paying.
ALTER TABLE stripe_purchases ADD COLUMN IF NOT EXISTS terms_accepted BOOLEAN NOT NULL DEFAULT FALSE;

-- Leaderboards. high_points is a player's all-time best team score — the
-- points of the ducks on their saved team, computed server-side on every save
-- from config/ducks.js; it only ever goes up. high_points_at is when it last
-- increased — the tiebreak, so whoever reached a score first ranks higher.
ALTER TABLE game_data ADD COLUMN IF NOT EXISTS high_points INT NOT NULL DEFAULT 0;
ALTER TABLE game_data ADD COLUMN IF NOT EXISTS high_points_at TIMESTAMP DEFAULT NOW();
CREATE INDEX IF NOT EXISTS game_data_high_points_idx ON game_data (high_points DESC);

-- Eggs hatched per player per week (week_start = that week's Monday, UTC),
-- incremented atomically with the token spend that pays for the hatch.
-- updated_at is the tiebreak: whoever reached a count first ranks higher.
CREATE TABLE IF NOT EXISTS weekly_hatches (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  week_start DATE NOT NULL,
  eggs INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMP DEFAULT NOW(),
  PRIMARY KEY (user_id, week_start)
);

CREATE INDEX IF NOT EXISTS weekly_hatches_week_eggs_idx ON weekly_hatches (week_start, eggs DESC);

-- Names of one-time data migrations already applied by db/init.js.
CREATE TABLE IF NOT EXISTS data_migrations (
  name VARCHAR(100) PRIMARY KEY,
  applied_at TIMESTAMP DEFAULT NOW()
);
