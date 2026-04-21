-- ============================================================
-- SLC LAW — D1 Migration: Phase 7
-- migrations/006_phase7.sql
-- Apply: wrangler d1 execute slclaw-db --file=migrations/006_phase7.sql
-- ============================================================

-- ─────────────────────────────────────────────────────────────
-- 1. Secrets vault (envelope-encrypted secret references)
--    Actual secret bytes live in KV, not here.
--    D1 holds: name, KV key, algorithm, created_at, expiry.
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS secrets (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id      TEXT    NOT NULL,
  name         TEXT    NOT NULL,          -- e.g. "GITHUB_TOKEN", "OPENAI_KEY"
  kv_key       TEXT    NOT NULL,          -- KV namespace key where ciphertext lives
  algorithm    TEXT    NOT NULL DEFAULT 'AES-GCM-256',
  hint         TEXT,                      -- last 4 chars for display
  expires_at   TEXT,                      -- ISO 8601 or NULL = never
  created_at   TEXT    DEFAULT (datetime('now')),
  rotated_at   TEXT,
  UNIQUE(chat_id, name)
);
CREATE INDEX IF NOT EXISTS idx_secrets_chat ON secrets(chat_id);

-- ─────────────────────────────────────────────────────────────
-- 2. Rate limit rules (per chat, per skill, per window)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS rate_limit_rules (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  scope        TEXT NOT NULL DEFAULT 'global', -- 'global'|'chat'|'skill'|'agent'
  scope_id     TEXT,                           -- chat_id or skill name when scope != global
  skill        TEXT,                           -- NULL = all skills
  max_calls    INTEGER NOT NULL,               -- max calls per window
  window_sec   INTEGER NOT NULL,               -- window size in seconds
  burst        INTEGER DEFAULT 0,              -- extra burst allowance
  action       TEXT NOT NULL DEFAULT 'reject', -- 'reject'|'queue'|'degrade'
  active       INTEGER DEFAULT 1,
  created_at   TEXT DEFAULT (datetime('now'))
);

-- Default global rules
INSERT OR IGNORE INTO rate_limit_rules (scope, skill, max_calls, window_sec, burst, action) VALUES
  ('global', NULL,               1000,  3600,  50,  'reject'),   -- 1000 req/hr total
  ('global', 'code_exec',        30,    60,    5,   'reject'),   -- 30 code execs/min
  ('global', 'browser_fetch',    60,    60,    10,  'reject'),   -- 60 fetches/min
  ('global', 'browser_screenshot', 10,  60,    2,   'reject'),   -- 10 screenshots/min
  ('global', 'github_push',      20,    60,    3,   'reject'),   -- 20 pushes/min
  ('global', 'github_commit_multi', 10, 60,    2,   'reject'),   -- 10 multi-commits/min
  ('global', 'sub_agent',        50,    60,    5,   'reject');   -- 50 sub-agent calls/min

-- ─────────────────────────────────────────────────────────────
-- 3. Rate limit hit log (audit — recent hits only, TTL via cron)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS rate_limit_hits (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    TEXT NOT NULL,
  skill      TEXT,
  rule_id    INTEGER,
  action     TEXT,                          -- what happened: rejected / queued
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_rl_hits_chat ON rate_limit_hits(chat_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 4. KV cache policies (which data gets KV-cached and for how long)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS kv_cache_policies (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  cache_type  TEXT NOT NULL UNIQUE,       -- 'r2_file'|'agent_context'|'skill_def'|'session'
  ttl_sec     INTEGER NOT NULL,           -- cache TTL in seconds
  max_size_kb INTEGER DEFAULT 256,        -- max value size to cache
  active      INTEGER DEFAULT 1,
  created_at  TEXT DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO kv_cache_policies (cache_type, ttl_sec, max_size_kb) VALUES
  ('r2_file',       300,   512),     -- R2 file reads: 5 min cache
  ('agent_context', 600,   128),     -- SOUL.md + AGENTS.md: 10 min
  ('skill_def',     3600,  64),      -- D1 skills table: 1 hr
  ('session_snap',  60,    256),     -- D1 session snapshot: 1 min
  ('memory_rag',    120,   256),     -- BM25 RAG results: 2 min
  ('github_file',   180,   512),     -- GitHub file reads: 3 min
  ('bm25_index',    300,   1024);    -- BM25 candidate pool: 5 min

-- ─────────────────────────────────────────────────────────────
-- 5. Cache invalidation log (track what was busted + why)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cache_invalidations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kv_key      TEXT NOT NULL,
  reason      TEXT,
  triggered_by TEXT,   -- skill name or 'cron' or 'manual'
  created_at  TEXT DEFAULT (datetime('now'))
);

-- ─────────────────────────────────────────────────────────────
-- 6. Phase 7 config
-- ─────────────────────────────────────────────────────────────
INSERT OR REPLACE INTO config (key, value) VALUES
  ('version',                '7.0.0-slclaw'),
  ('current_phase',          '7'),
  ('secrets_vault_enabled',  'true'),
  ('rate_limiting_enabled',  'true'),
  ('kv_cache_enabled',       'true'),
  ('kv_cache_prefix',        'slclaw:'),
  ('rate_limit_kv_window',   'true'),     -- use KV for rate limit counters
  ('secret_rotation_days',   '90'),
  ('cache_invalidation_log', 'true');
