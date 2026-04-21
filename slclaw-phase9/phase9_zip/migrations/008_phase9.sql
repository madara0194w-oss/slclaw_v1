-- ============================================================
-- SLC LAW — D1 Migration: Phase 9
-- migrations/008_phase9.sql
-- Apply: wrangler d1 execute slclaw-db --file=migrations/008_phase9.sql
-- ============================================================

-- ─────────────────────────────────────────────────────────────
-- 1. Marketplace installs (audit trail of package installs)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS marketplace_installs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  package_id      TEXT NOT NULL,
  package_name    TEXT NOT NULL,
  version         TEXT,
  chat_id         TEXT NOT NULL,
  installed_json  TEXT DEFAULT '[]',    -- JSON array of what was installed
  created_at      TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mp_chat ON marketplace_installs(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mp_pkg  ON marketplace_installs(package_id);

-- ─────────────────────────────────────────────────────────────
-- 2. Conversation exports (audit log of export requests)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS export_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id     TEXT NOT NULL,
  format      TEXT NOT NULL DEFAULT 'json',
  row_count   INTEGER DEFAULT 0,
  size_bytes  INTEGER DEFAULT 0,
  requested_by TEXT,
  created_at  TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_export_chat ON export_log(chat_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 3. Admin access log
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS admin_access_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  path       TEXT NOT NULL,
  method     TEXT NOT NULL DEFAULT 'GET',
  ip         TEXT,
  user_agent TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_admin_log ON admin_access_log(created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 4. Phase 9 config
-- ─────────────────────────────────────────────────────────────
INSERT OR REPLACE INTO config (key, value) VALUES
  ('version',                   '9.0.0-slclaw'),
  ('current_phase',             '9'),
  ('admin_ui_enabled',          'true'),
  ('export_enabled',            'true'),
  ('marketplace_enabled',       'true'),
  ('admin_ui_path',             '/admin'),
  ('export_max_messages',       '2000'),
  ('marketplace_builtin_count', '6');
