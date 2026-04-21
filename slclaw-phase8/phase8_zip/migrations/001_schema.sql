-- ============================================================
-- SLC LAW — D1 Schema (SQLite)
-- Phase 1: schema.sql
-- Apply: wrangler d1 execute slclaw-db --file=schema.sql
-- ============================================================

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ─────────────────────────────────────────────────────────────
-- 1. AGENTS
--    Mirrors OpenClaw's AGENTS.md concept but in relational form.
--    Each row is a named agent persona with its bindings config.
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS agents (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL UNIQUE,          -- e.g. "CodeClaw", "PlanBot"
  description  TEXT,
  soul_r2_key  TEXT,                             -- R2 path to SOUL.md
  agents_r2_key TEXT,                            -- R2 path to AGENTS.md
  skills_json  TEXT    DEFAULT '[]',             -- JSON array of skill names
  model        TEXT    DEFAULT 'claude-sonnet-4-20250514',
  max_tokens   INTEGER DEFAULT 4096,
  temperature  REAL    DEFAULT 0.7,
  system_prompt TEXT,                            -- inline override (optional)
  parent_agent TEXT,                             -- sub-agent: parent name
  active       INTEGER DEFAULT 1,               -- bool
  created_at   TEXT    DEFAULT (datetime('now')),
  updated_at   TEXT    DEFAULT (datetime('now'))
);

-- Seed default agents
INSERT OR IGNORE INTO agents (name, description, soul_r2_key, skills_json, parent_agent) VALUES
  ('CodeClaw', 'Main developer coding agent. Orchestrates PlanBot/TestBot/ReviewBot.',
   'workspaces/CodeClaw/SOUL.md',
   '["fs","browser","code_exec","sessions_send","sub_agent"]',
   NULL),
  ('PlanBot', 'Architecture diagrams and TODO list generation.',
   'workspaces/PlanBot/SOUL.md',
   '["fs","sessions_send"]',
   'CodeClaw'),
  ('TestBot', 'Unit/integration test generation and Telegram message simulation.',
   'workspaces/TestBot/SOUL.md',
   '["fs","sessions_send"]',
   'CodeClaw'),
  ('ReviewBot', 'Code review, security audit, optimization suggestions.',
   'workspaces/ReviewBot/SOUL.md',
   '["fs","sessions_send"]',
   'CodeClaw');

-- ─────────────────────────────────────────────────────────────
-- 2. SKILLS (Registry — mirrors OpenClaw skill allowlist)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skills (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL UNIQUE,
  description  TEXT,
  skill_r2_key TEXT,                             -- R2 path to SKILL.md
  handler_module TEXT,                           -- internal module name
  input_schema TEXT    DEFAULT '{}',             -- JSON Schema for inputs
  is_builtin   INTEGER DEFAULT 0,
  active       INTEGER DEFAULT 1,
  created_at   TEXT    DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO skills (name, description, handler_module, is_builtin) VALUES
  ('fs',            'R2 file-system: read/write/list workspace files', 'skills/fs',       1),
  ('browser',       'Puppeteer Workers: headless browse/screenshot',   'skills/browser',  1),
  ('code_exec',     'Sandboxed JS/TS execution in Worker isolate',     'skills/code_exec',1),
  ('sessions_send', 'Send Telegram messages to a chat_id',            'skills/sessions_send',1),
  ('sub_agent',     'Spawn a named sub-agent and collect its reply',   'skills/sub_agent',1),
  ('memory_search', 'Semantic search over D1 memory chunks',           'skills/memory_search',1);

-- ─────────────────────────────────────────────────────────────
-- 3. SESSIONS
--    One row per Telegram chat_id (group or DM).
--    DO holds live state; D1 holds persisted snapshot.
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sessions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id        TEXT    NOT NULL UNIQUE,         -- Telegram chat_id (string)
  agent_name     TEXT    NOT NULL DEFAULT 'CodeClaw',
  state_json     TEXT    DEFAULT '{}',            -- serialised SessionState
  last_active_at TEXT    DEFAULT (datetime('now')),
  created_at     TEXT    DEFAULT (datetime('now')),
  FOREIGN KEY (agent_name) REFERENCES agents(name) ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_chat_id ON sessions(chat_id);

-- ─────────────────────────────────────────────────────────────
-- 4. MEMORY (Markdown chunks — RAG source)
--    Mirrors OpenClaw MEMORY.md / ~/.openclaw/memory/
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS memory (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT    NOT NULL,                   -- chat_id
  agent_name  TEXT    NOT NULL DEFAULT 'CodeClaw',
  role        TEXT    NOT NULL DEFAULT 'assistant', -- 'user' | 'assistant' | 'system'
  content     TEXT    NOT NULL,                   -- Markdown chunk
  token_est   INTEGER DEFAULT 0,                  -- rough token count
  importance  REAL    DEFAULT 0.5,                -- 0-1 for compaction priority
  r2_key      TEXT,                               -- if offloaded to R2
  created_at  TEXT    DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_memory_session   ON memory(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_agent     ON memory(agent_name);
CREATE INDEX IF NOT EXISTS idx_memory_importance ON memory(importance DESC);

-- ─────────────────────────────────────────────────────────────
-- 5. TOOL_CALLS (audit log of every skill invocation)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tool_calls (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   TEXT NOT NULL,
  agent_name   TEXT NOT NULL,
  skill_name   TEXT NOT NULL,
  input_json   TEXT DEFAULT '{}',
  output_json  TEXT,
  error        TEXT,
  duration_ms  INTEGER,
  created_at   TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tool_session ON tool_calls(session_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 6. MESSAGES (Telegram msg log — idempotency + history)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  update_id    INTEGER UNIQUE NOT NULL,           -- Telegram update_id (dedup)
  chat_id      TEXT    NOT NULL,
  message_id   INTEGER,
  from_user_id TEXT,
  from_username TEXT,
  direction    TEXT    NOT NULL DEFAULT 'in',     -- 'in' | 'out'
  content_type TEXT    NOT NULL DEFAULT 'text',   -- 'text'|'photo'|'document'|'voice'
  text_content TEXT,
  media_r2_key TEXT,                              -- if direction='in' and has media
  processed    INTEGER DEFAULT 0,
  created_at   TEXT    DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_update ON messages(update_id);

-- ─────────────────────────────────────────────────────────────
-- 7. WORKSPACE_FILES (R2 manifest — what's in each workspace)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS workspace_files (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_name TEXT NOT NULL,
  r2_key     TEXT NOT NULL UNIQUE,
  filename   TEXT NOT NULL,
  mime_type  TEXT DEFAULT 'text/plain',
  size_bytes INTEGER DEFAULT 0,
  checksum   TEXT,
  updated_at TEXT DEFAULT (datetime('now')),
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ws_files_agent ON workspace_files(agent_name);

-- ─────────────────────────────────────────────────────────────
-- 8. CONFIG (key-value store for runtime settings)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO config (key, value) VALUES
  ('memory_compaction_threshold', '50'),   -- compact when chunks > this
  ('max_context_tokens',          '12000'),
  ('streaming_enabled',           'true'),
  ('webhook_path',                '/api/gateway'),
  ('version',                     '1.0.0-slclaw');
