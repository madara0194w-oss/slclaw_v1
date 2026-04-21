-- ============================================================
-- SLC LAW — D1 Migration: Phase 5
-- migrations/004_phase5.sql
-- Apply: wrangler d1 execute slclaw-db --file=migrations/004_phase5.sql
-- ============================================================

-- ─────────────────────────────────────────────────────────────
-- 1. Media uploads table (tracks all Telegram media stored in R2)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS media_uploads (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id       TEXT    NOT NULL,
  file_id       TEXT    NOT NULL,                -- Telegram file_id
  content_type  TEXT    NOT NULL,                -- 'photo'|'document'|'voice'
  mime_type     TEXT,
  r2_key        TEXT    NOT NULL,                -- MEDIA bucket key
  size_bytes    INTEGER DEFAULT 0,
  caption       TEXT,
  text_for_llm  TEXT,                           -- extracted/transcribed text
  created_at    TEXT    DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_media_chat ON media_uploads(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_file ON media_uploads(file_id);

-- ─────────────────────────────────────────────────────────────
-- 2. Callback query log (audit trail for button presses)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS callback_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id       TEXT NOT NULL,
  from_user_id  TEXT,
  callback_id   TEXT NOT NULL,
  data          TEXT,
  action        TEXT,
  params        TEXT,                           -- JSON array
  resolved      INTEGER DEFAULT 0,
  created_at    TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_cb_chat ON callback_log(chat_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 3. Phase 5 config
-- ─────────────────────────────────────────────────────────────
INSERT OR REPLACE INTO config (key, value) VALUES
  ('version',                  '5.0.0-slclaw'),
  ('current_phase',            '5'),
  ('media_enabled',            'true'),
  ('voice_transcription',      'true'),
  ('photo_description',        'true'),
  ('inline_keyboards',         'true'),
  ('callback_query_enabled',   'true'),
  ('max_media_size_bytes',     '20971520');   -- 20MB Telegram limit
