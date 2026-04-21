-- ============================================================
-- SLC LAW — D1 Migration: Phase 6
-- migrations/005_phase6.sql
-- Apply: wrangler d1 execute slclaw-db --file=migrations/005_phase6.sql
-- ============================================================

-- ─────────────────────────────────────────────────────────────
-- 1. Editor sessions — tracks open file in per-chat "editor"
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS editor_sessions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id      TEXT NOT NULL,
  r2_key       TEXT NOT NULL,
  agent_name   TEXT NOT NULL DEFAULT 'CodeClaw',
  content_snap TEXT NOT NULL,           -- snapshot when file was opened
  cursor_line  INTEGER DEFAULT 0,
  is_dirty     INTEGER DEFAULT 0,       -- 1 = unsaved local edits
  opened_at    TEXT DEFAULT (datetime('now')),
  saved_at     TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_editor_chat ON editor_sessions(chat_id);

-- ─────────────────────────────────────────────────────────────
-- 2. Diffs — every save produces a unified diff entry
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS file_diffs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id      TEXT NOT NULL,
  r2_key       TEXT NOT NULL,
  agent_name   TEXT NOT NULL,
  before_sha   TEXT,                    -- sha256 hex of old content
  after_sha    TEXT,                    -- sha256 hex of new content
  diff_text    TEXT NOT NULL,           -- unified diff (truncated to 8KB)
  lines_added  INTEGER DEFAULT 0,
  lines_removed INTEGER DEFAULT 0,
  commit_msg   TEXT,
  github_sha   TEXT,                    -- filled after GitHub push
  created_at   TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_diffs_chat    ON file_diffs(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_diffs_r2_key  ON file_diffs(r2_key);

-- ─────────────────────────────────────────────────────────────
-- 3. GitHub integration config (per chat)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS github_configs (
  chat_id       TEXT PRIMARY KEY,
  owner         TEXT NOT NULL,          -- GitHub username/org
  repo          TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  base_path     TEXT DEFAULT '',        -- prefix within repo, e.g. "src/"
  github_token  TEXT,                   -- encrypted or via KV/secret
  token_hint    TEXT,                   -- last 4 chars for display
  auto_push     INTEGER DEFAULT 0,      -- 1 = push on every fs_write
  pr_enabled    INTEGER DEFAULT 1,
  created_at    TEXT DEFAULT (datetime('now')),
  updated_at    TEXT DEFAULT (datetime('now'))
);

-- ─────────────────────────────────────────────────────────────
-- 4. Pull requests (created / tracked)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pull_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id      TEXT NOT NULL,
  pr_number    INTEGER,                 -- GitHub PR number
  pr_url       TEXT,
  title        TEXT NOT NULL,
  body         TEXT,
  head_branch  TEXT NOT NULL,
  base_branch  TEXT NOT NULL DEFAULT 'main',
  state        TEXT DEFAULT 'open',    -- open | closed | merged
  files_json   TEXT DEFAULT '[]',      -- JSON array of changed files
  review_summary TEXT,                 -- ReviewBot output
  github_sha   TEXT,
  created_at   TEXT DEFAULT (datetime('now')),
  updated_at   TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_pr_chat ON pull_requests(chat_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 5. Commit log (every GitHub push)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS github_commits (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id      TEXT NOT NULL,
  sha          TEXT NOT NULL,
  branch       TEXT NOT NULL,
  message      TEXT NOT NULL,
  files_json   TEXT DEFAULT '[]',
  author       TEXT,
  pushed_at    TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_commits_chat ON github_commits(chat_id, pushed_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 6. Phase 6 config
-- ─────────────────────────────────────────────────────────────
INSERT OR REPLACE INTO config (key, value) VALUES
  ('version',             '6.0.0-slclaw'),
  ('current_phase',       '6'),
  ('editor_enabled',      'true'),
  ('diff_viewer_enabled', 'true'),
  ('github_enabled',      'true'),
  ('diff_max_lines',      '200'),
  ('diff_context_lines',  '3'),
  ('github_api_url',      'https://api.github.com'),
  ('pr_review_auto',      'true');
