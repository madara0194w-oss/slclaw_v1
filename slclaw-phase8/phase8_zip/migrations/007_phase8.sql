-- ============================================================
-- SLC LAW — D1 Migration: Phase 8
-- migrations/007_phase8.sql
-- Apply: wrangler d1 execute slclaw-db --file=migrations/007_phase8.sql
-- ============================================================

-- ─────────────────────────────────────────────────────────────
-- 1. Bots registry (multi-bot support)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS bots (
  id                  TEXT PRIMARY KEY,          -- short slug, e.g. "codeclaw"
  name                TEXT NOT NULL,
  token               TEXT NOT NULL,             -- Telegram bot token (treat as secret)
  token_hint          TEXT,                      -- last 4 chars
  default_agent       TEXT NOT NULL DEFAULT 'CodeClaw',
  webhook_path        TEXT NOT NULL UNIQUE,      -- /api/bot/{id}/gateway
  secret_token        TEXT NOT NULL,             -- webhook verify secret
  allowed_users_json  TEXT DEFAULT '[]',         -- empty = public
  active              INTEGER DEFAULT 1,
  created_at          TEXT DEFAULT (datetime('now')),
  updated_at          TEXT DEFAULT (datetime('now'))
);

-- Seed default bot (will be populated by first /bot register command)
-- INSERT OR IGNORE INTO bots (id, name, ...) VALUES ('default', ...);

-- ─────────────────────────────────────────────────────────────
-- 2. Webhook configs (outbound webhooks per chat)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS webhook_configs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id     TEXT NOT NULL,
  url         TEXT NOT NULL,
  secret      TEXT NOT NULL,                     -- HMAC signing secret
  events_json TEXT NOT NULL DEFAULT '["*"]',    -- JSON array of event types
  active      INTEGER DEFAULT 1,
  created_at  TEXT DEFAULT (datetime('now')),
  updated_at  TEXT DEFAULT (datetime('now')),
  UNIQUE(chat_id, url)
);

CREATE INDEX IF NOT EXISTS idx_wh_config_chat ON webhook_configs(chat_id, active);

-- ─────────────────────────────────────────────────────────────
-- 3. Webhook deliveries (outbound delivery log)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id  TEXT NOT NULL,
  chat_id      TEXT NOT NULL,
  event        TEXT NOT NULL,
  url          TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending',  -- pending|ok|failed
  attempts     INTEGER DEFAULT 0,
  http_status  INTEGER,
  error        TEXT,
  created_at   TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_wh_delivery_chat ON webhook_deliveries(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wh_delivery_id   ON webhook_deliveries(delivery_id);

-- ─────────────────────────────────────────────────────────────
-- 4. Dashboard snapshots (cached hourly aggregates)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS dashboard_snapshots (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  scope        TEXT NOT NULL DEFAULT 'global',   -- 'global'|chat_id
  period_hours INTEGER NOT NULL DEFAULT 24,
  snapshot_json TEXT NOT NULL,
  created_at   TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dash_scope ON dashboard_snapshots(scope, created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 5. Bot event log (unified audit trail across all bots)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS bot_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id     TEXT NOT NULL DEFAULT 'default',
  chat_id    TEXT NOT NULL,
  event_type TEXT NOT NULL,
  agent_name TEXT,
  payload    TEXT,                               -- JSON, truncated to 2KB
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_bot_events_chat ON bot_events(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_events_type ON bot_events(event_type, created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 6. Cron job log (visibility into background tasks)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cron_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  cron        TEXT NOT NULL,                     -- cron expression
  task        TEXT NOT NULL,
  duration_ms INTEGER,
  status      TEXT NOT NULL DEFAULT 'ok',        -- ok|error
  detail      TEXT,
  created_at  TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_cron_log ON cron_log(created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 7. Phase 8 config
-- ─────────────────────────────────────────────────────────────
INSERT OR REPLACE INTO config (key, value) VALUES
  ('version',                   '8.0.0-slclaw'),
  ('current_phase',             '8'),
  ('observability_enabled',     'true'),
  ('webhook_delivery_enabled',  'true'),
  ('multi_bot_enabled',         'true'),
  ('dashboard_cache_ttl_sec',   '300'),
  ('webhook_max_retries',       '3'),
  ('webhook_timeout_ms',        '8000'),
  ('bot_max_count',             '10'),
  ('event_log_retention_days',  '30');
