-- ============================================================
-- SLC LAW — D1 Migration: Phase 4
-- migrations/003_phase4.sql
-- Apply: wrangler d1 execute slclaw-db --file=migrations/003_phase4.sql
-- ============================================================

-- ─────────────────────────────────────────────────────────────
-- 1. Flow run log (audit trail for /flow and coding flow executions)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS flow_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id    TEXT    NOT NULL,
  flow_type     TEXT    NOT NULL DEFAULT 'manual',  -- 'manual'|'auto'|'coding'
  agents        TEXT    NOT NULL,                   -- JSON array of agent names
  task          TEXT    NOT NULL,
  total_ms      INTEGER DEFAULT 0,
  steps_json    TEXT,                               -- JSON array of {agent, durationMs, saved}
  created_at    TEXT    DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_flow_session ON flow_runs(session_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 2. Add "save_to" column to tool_calls if missing
--    (tracks R2 output paths from sub_agent + flow calls)
-- ─────────────────────────────────────────────────────────────
ALTER TABLE tool_calls ADD COLUMN save_to TEXT;

-- ─────────────────────────────────────────────────────────────
-- 3. Phase 4 skills: browser_fetch, browser_screenshot, code_exec
--    (upsert in case schema_phase3.sql was applied)
-- ─────────────────────────────────────────────────────────────
INSERT OR IGNORE INTO skills (name, description, handler_module, input_schema, is_builtin) VALUES
  ('browser_fetch',
   'Fetch text/HTML from a URL and return readable text.',
   'skills/browser',
   '{"type":"object","properties":{"url":{"type":"string"},"max_chars":{"type":"string"},"selector":{"type":"string"}},"required":["url"]}',
   1),
  ('browser_screenshot',
   'Screenshot URL via Browser Rendering → R2 PNG. Requires paid plan.',
   'skills/browser',
   '{"type":"object","properties":{"url":{"type":"string"},"r2_key":{"type":"string"}},"required":["url"]}',
   1),
  ('code_exec',
   'Execute JS/TS in sandboxed Worker isolate. Returns stdout + return value.',
   'skills/code_exec',
   '{"type":"object","properties":{"code":{"type":"string"},"language":{"type":"string","enum":["javascript","typescript"]},"timeout":{"type":"string"}},"required":["code"]}',
   1);

-- ─────────────────────────────────────────────────────────────
-- 4. Update CodeClaw skills_json to include all Phase 4 tools
-- ─────────────────────────────────────────────────────────────
UPDATE agents SET
  skills_json = '["fs_read","fs_write","fs_list","fs_delete","browser_fetch","browser_screenshot","code_exec","sessions_send","sub_agent","memory_search","memory_stats","workspace_context"]'
WHERE name = 'CodeClaw';

-- ─────────────────────────────────────────────────────────────
-- 5. Phase 4 config
-- ─────────────────────────────────────────────────────────────
INSERT OR REPLACE INTO config (key, value) VALUES
  ('version',                '4.0.0-slclaw'),
  ('current_phase',          '4'),
  ('flow_max_agents',        '5'),
  ('coding_flow_enabled',    'true'),
  ('auto_routing_enabled',   'true'),
  ('routing_log_enabled',    'true');
