-- P2 Dependency Risk Bot D1 Schema

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS marketplace_subscriptions (
  account_id INTEGER PRIMARY KEY,
  account_login TEXT NOT NULL,
  plan_id INTEGER NOT NULL,
  plan_name TEXT NOT NULL,
  status TEXT NOT NULL,
  effective_date TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_marketplace_subscriptions_login
  ON marketplace_subscriptions (account_login);

CREATE TABLE IF NOT EXISTS http_cache (
  url TEXT PRIMARY KEY,
  etag TEXT,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_spend_ledger (
  day_utc TEXT PRIMARY KEY,
  est_usd REAL NOT NULL DEFAULT 0.0,
  updated_at TEXT NOT NULL
);
