-- ============================================================
-- SLC LAW — D1 Migration: Phase 2
-- migrations/002_phase2.sql
-- Apply: wrangler d1 execute slclaw-db --file=migrations/002_phase2.sql
-- ============================================================

-- ─────────────────────────────────────────────────────────────
-- 1. BM25 full-text search virtual table over memory content
--    SQLite FTS5 — lets us do MATCH queries for keyword search
--    as a complement to (or replacement for) the JS BM25 impl.
-- ─────────────────────────────────────────────────────────────
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  content,
  role UNINDEXED,
  session_id UNINDEXED,
  agent_name UNINDEXED,
  content='memory',
  content_rowid='id',
  tokenize='porter unicode61'
);

-- Sync triggers: keep FTS in sync with memory table
CREATE TRIGGER IF NOT EXISTS memory_fts_insert
  AFTER INSERT ON memory BEGIN
    INSERT INTO memory_fts(rowid, content, role, session_id, agent_name)
    VALUES (new.id, new.content, new.role, new.session_id, new.agent_name);
  END;

CREATE TRIGGER IF NOT EXISTS memory_fts_delete
  AFTER DELETE ON memory BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, content, role, session_id, agent_name)
    VALUES ('delete', old.id, old.content, old.role, old.session_id, old.agent_name);
  END;

CREATE TRIGGER IF NOT EXISTS memory_fts_update
  AFTER UPDATE ON memory BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, content, role, session_id, agent_name)
    VALUES ('delete', old.id, old.content, old.role, old.session_id, old.agent_name);
    INSERT INTO memory_fts(rowid, content, role, session_id, agent_name)
    VALUES (new.id, new.content, new.role, new.session_id, new.agent_name);
  END;

-- ─────────────────────────────────────────────────────────────
-- 2. Compaction log (audit trail for memory compaction events)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS compaction_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id    TEXT    NOT NULL,
  agent_name    TEXT    NOT NULL,
  chunks_before INTEGER NOT NULL,
  chunks_after  INTEGER NOT NULL,
  summarised    INTEGER DEFAULT 0,
  archived      INTEGER DEFAULT 0,
  archive_r2_key TEXT,
  duration_ms   INTEGER,
  created_at    TEXT    DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_compaction_session ON compaction_log(session_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 3. Agent routing events (observability — which agent was chosen and why)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS routing_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id      TEXT NOT NULL,
  from_agent      TEXT NOT NULL,
  to_agent        TEXT NOT NULL,
  trigger_text    TEXT,            -- first 200 chars of message that caused switch
  route_method    TEXT DEFAULT 'trigger_score',  -- 'trigger_score' | 'manual' | 'llm'
  score_from      REAL,
  score_to        REAL,
  created_at      TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_routing_session ON routing_events(session_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 4. Context snapshots (optional debug — last built context per session)
--    Enabled only in dev/staging via ENVIRONMENT var check in code.
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS context_snapshots (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id     TEXT NOT NULL,
  agent_name     TEXT NOT NULL,
  soul_tokens    INTEGER,
  agents_tokens  INTEGER,
  rag_chunks     INTEGER,
  rag_tokens     INTEGER,
  window_tokens  INTEGER,
  total_tokens   INTEGER,
  headroom       INTEGER,
  rag_query      TEXT,
  created_at     TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ctx_snap_session ON context_snapshots(session_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────
-- 5. Memory importance update log (Phase 3: feedback loop)
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS importance_updates (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_ids TEXT NOT NULL,   -- JSON array of memory.id values
  delta      REAL NOT NULL,
  reason     TEXT,
  session_id TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- ─────────────────────────────────────────────────────────────
-- 6. Update config with Phase 2 settings
-- ─────────────────────────────────────────────────────────────
INSERT OR REPLACE INTO config (key, value) VALUES
  ('version',                    '2.0.0-slclaw'),
  ('bm25_enabled',               'true'),
  ('bm25_k1',                    '1.5'),
  ('bm25_b',                     '0.75'),
  ('bm25_candidate_pool',        '200'),
  ('fts5_enabled',               'true'),
  ('auto_routing_enabled',       'true'),
  ('routing_sticky_bias',        '0.5'),
  ('compaction_summarise',       'true'),
  ('compaction_lm_model',        'claude-sonnet-4-20250514'),
  ('context_snapshot_debug',     'false'),
  ('memory_flush_size',          '4'),
  ('typing_indicator_enabled',   'true'),
  ('multi_turn_max',             '6');

-- ─────────────────────────────────────────────────────────────
-- 7. FTS rebuild (populate from existing memory rows)
-- ─────────────────────────────────────────────────────────────
INSERT OR IGNORE INTO memory_fts(rowid, content, role, session_id, agent_name)
  SELECT id, content, role, session_id, agent_name FROM memory;
