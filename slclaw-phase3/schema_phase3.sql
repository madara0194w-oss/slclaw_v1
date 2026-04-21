-- ============================================================
-- SLC LAW — D1 Schema Migration: Phase 3
-- Apply: wrangler d1 execute slclaw-db --file=schema_phase3.sql
-- (Run AFTER schema.sql from Phase 1)
-- ============================================================

-- Update existing skill input_schema to match Phase 3 registry
-- (Phase 1 seeded rows with empty schema '{}')

UPDATE skills SET
  input_schema = '{"type":"object","properties":{"key":{"type":"string","description":"R2 object key"}},"required":["key"]}',
  description  = 'Read a file from R2 workspace. Returns text content.'
WHERE name = 'fs';

-- Replace generic 'fs' with specific fs_* skills
INSERT OR IGNORE INTO skills (name, description, handler_module, input_schema, is_builtin) VALUES
  ('fs_read',   'Read a file from R2 workspace.',
   'skills/fs',
   '{"type":"object","properties":{"key":{"type":"string","description":"R2 object key, e.g. workspaces/CodeClaw/main.ts"}},"required":["key"]}',
   1),
  ('fs_write',  'Write (create/overwrite) a file in R2 workspace.',
   'skills/fs',
   '{"type":"object","properties":{"key":{"type":"string"},"content":{"type":"string"},"mime":{"type":"string","description":"MIME type, default text/plain"}},"required":["key","content"]}',
   1),
  ('fs_list',   'List files in an R2 workspace prefix.',
   'skills/fs',
   '{"type":"object","properties":{"prefix":{"type":"string"},"limit":{"type":"string","description":"Max results, default 50"}},"required":["prefix"]}',
   1),
  ('fs_delete', 'Delete a file from R2 workspace.',
   'skills/fs',
   '{"type":"object","properties":{"key":{"type":"string"}},"required":["key"]}',
   1);

-- Browser skills
INSERT OR IGNORE INTO skills (name, description, handler_module, input_schema, is_builtin) VALUES
  ('browser_fetch',
   'Fetch text/HTML from a URL. Strips tags, returns readable text.',
   'skills/browser',
   '{"type":"object","properties":{"url":{"type":"string"},"max_chars":{"type":"string","description":"Max chars to return, default 8000"},"selector":{"type":"string","description":"CSS selector to extract (optional)"}},"required":["url"]}',
   1),
  ('browser_screenshot',
   'Screenshot a URL via Cloudflare Browser Rendering (paid plan) and save PNG to R2.',
   'skills/browser',
   '{"type":"object","properties":{"url":{"type":"string"},"r2_key":{"type":"string","description":"R2 key for PNG output (auto-generated if omitted)"},"width":{"type":"string","description":"Viewport width, default 1280"},"height":{"type":"string","description":"Viewport height, default 800"}},"required":["url"]}',
   1);

-- Code execution skill
INSERT OR IGNORE INTO skills (name, description, handler_module, input_schema, is_builtin) VALUES
  ('code_exec',
   'Execute JavaScript/TypeScript in a sandboxed Worker isolate. Returns stdout and return value.',
   'skills/code_exec',
   '{"type":"object","properties":{"code":{"type":"string","description":"JS/TS code. Use console.log() for output. Must be self-contained."},"language":{"type":"string","enum":["javascript","typescript"],"description":"default javascript"},"timeout":{"type":"string","description":"Timeout ms, default 5000, max 10000"}},"required":["code"]}',
   1);

-- Update memory_search schema  
UPDATE skills SET
  input_schema = '{"type":"object","properties":{"query":{"type":"string"},"top_k":{"type":"string","description":"Number of results, default 5"},"agent":{"type":"string","description":"Filter by agent name (optional)"}},"required":["query"]}'
WHERE name = 'memory_search';

-- Update sessions_send schema
UPDATE skills SET
  input_schema = '{"type":"object","properties":{"chat_id":{"type":"string"},"text":{"type":"string"},"parse_mode":{"type":"string","description":"Markdown or HTML, default Markdown"}},"required":["chat_id","text"]}'
WHERE name = 'sessions_send';

-- Update sub_agent schema
UPDATE skills SET
  input_schema = '{"type":"object","properties":{"agent":{"type":"string","enum":["PlanBot","TestBot","ReviewBot"]},"task":{"type":"string"},"context":{"type":"string","description":"Optional context"}},"required":["agent","task"]}'
WHERE name = 'sub_agent';

-- Update agent skills_json to include new Phase 3 skills
UPDATE agents SET
  skills_json = '["fs_read","fs_write","fs_list","fs_delete","browser_fetch","browser_screenshot","code_exec","sessions_send","sub_agent","memory_search"]'
WHERE name = 'CodeClaw';

UPDATE agents SET
  skills_json = '["fs_read","fs_write","fs_list","sessions_send","memory_search"]'
WHERE name IN ('PlanBot', 'TestBot', 'ReviewBot');

-- Config: record phase
INSERT OR REPLACE INTO config (key, value) VALUES
  ('current_phase', '3'),
  ('version',       '1.0.0-slclaw-p3');
