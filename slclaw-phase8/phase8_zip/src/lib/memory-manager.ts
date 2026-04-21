// ============================================================
// SLC LAW — Memory Manager
// src/lib/memory-manager.ts
//
// Phase 2: Full memory lifecycle management.
//
// Responsibilities:
//   - Append new chunks with importance scoring
//   - Sliding-window eviction from live context
//   - D1 compaction: summarise + archive low-importance chunks
//   - R2 archival for offloaded memory
//   - Session memory stats
// ============================================================

import { estimateTokens } from "./context-builder";

// ── Types ─────────────────────────────────────────────────────

export interface MemoryManagerEnv {
  DB: D1Database;
  R2: R2Bucket;
  ANTHROPIC_API_KEY: string;
  ANTHROPIC_MODEL:   string;
}

export interface MemoryChunkInput {
  sessionId:  string;
  agentName:  string;
  role:       "user" | "assistant" | "system";
  content:    string;
  /** Optional: override auto-scored importance */
  importance?: number;
}

export interface MemoryStats {
  sessionId:      string;
  agentName:      string;
  totalChunks:    number;
  totalTokensEst: number;
  oldestChunk:    string | null;
  newestChunk:    string | null;
  avgImportance:  number;
  archivedChunks: number;
}

export interface CompactionResult {
  summarised:  number;
  archived:    number;
  deleted:     number;
  summaryKey?: string;
}

// ── Constants ─────────────────────────────────────────────────

const COMPACTION_THRESHOLD = 50;    // compact when D1 row count exceeds this
const ARCHIVE_IMPORTANCE   = 0.4;   // archive chunks below this importance
const SUMMARY_BATCH_SIZE   = 20;    // chunks per summarisation call
const TOKEN_TARGET         = 1000;  // target tokens for summary

// ── MemoryManager ─────────────────────────────────────────────

export class MemoryManager {
  private env: MemoryManagerEnv;

  constructor(env: MemoryManagerEnv) {
    this.env = env;
  }

  // ── Append ───────────────────────────────────────────────────

  /**
   * Append one or more memory chunks to D1.
   * Auto-scores importance based on content heuristics.
   */
  async append(chunks: MemoryChunkInput[]): Promise<void> {
    if (chunks.length === 0) return;

    const stmts = chunks.map((c) => {
      const importance = c.importance ?? scoreImportance(c.content, c.role);
      const tokenEst   = estimateTokens(c.content);
      return this.env.DB
        .prepare(
          `INSERT INTO memory (session_id, agent_name, role, content, token_est, importance)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(c.sessionId, c.agentName, c.role, c.content, tokenEst, importance);
    });

    await this.env.DB.batch(stmts);
  }

  // ── Stats ─────────────────────────────────────────────────────

  async getStats(sessionId: string, agentName?: string): Promise<MemoryStats> {
    const agentClause = agentName ? "AND agent_name = ?" : "";
    const binds: (string | number)[] = agentName
      ? [sessionId, agentName]
      : [sessionId];

    const row = await this.env.DB
      .prepare(
        `SELECT
           COUNT(*)             AS total_chunks,
           SUM(token_est)       AS total_tokens,
           MIN(created_at)      AS oldest,
           MAX(created_at)      AS newest,
           AVG(importance)      AS avg_importance
         FROM memory
         WHERE session_id = ? ${agentClause} AND r2_key IS NULL`
      )
      .bind(...binds)
      .first<{
        total_chunks:   number;
        total_tokens:   number;
        oldest:         string | null;
        newest:         string | null;
        avg_importance: number;
      }>();

    const archivedRow = await this.env.DB
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memory
         WHERE session_id = ? ${agentClause} AND r2_key IS NOT NULL`
      )
      .bind(...binds)
      .first<{ cnt: number }>();

    return {
      sessionId,
      agentName:      agentName ?? "all",
      totalChunks:    row?.total_chunks    ?? 0,
      totalTokensEst: row?.total_tokens    ?? 0,
      oldestChunk:    row?.oldest          ?? null,
      newestChunk:    row?.newest          ?? null,
      avgImportance:  row?.avg_importance  ?? 0,
      archivedChunks: archivedRow?.cnt     ?? 0,
    };
  }

  // ── Compaction ────────────────────────────────────────────────

  /**
   * Full compaction pipeline for a session:
   *   1. Check if threshold exceeded.
   *   2. Identify low-importance chunks for summarisation.
   *   3. Call LLM to summarise them into one dense chunk.
   *   4. Archive originals to R2.
   *   5. Delete originals from D1, insert summary.
   */
  async compact(sessionId: string, agentName: string): Promise<CompactionResult> {
    const stats = await this.getStats(sessionId, agentName);

    if (stats.totalChunks <= COMPACTION_THRESHOLD) {
      return { summarised: 0, archived: 0, deleted: 0 };
    }

    // Fetch oldest low-importance chunks to compact
    const candidates = await this.env.DB
      .prepare(
        `SELECT id, role, content, importance, created_at
         FROM memory
         WHERE session_id = ? AND agent_name = ? AND importance < ? AND r2_key IS NULL
         ORDER BY created_at ASC
         LIMIT ?`
      )
      .bind(sessionId, agentName, ARCHIVE_IMPORTANCE + 0.2, SUMMARY_BATCH_SIZE)
      .all<{ id: number; role: string; content: string; importance: number; created_at: string }>();

    const rows = candidates.results ?? [];
    if (rows.length < 3) return { summarised: 0, archived: 0, deleted: 0 };  // not worth compacting

    // ── Summarise via LLM ──
    let summary: string;
    try {
      summary = await this.summariseWithLLM(rows.map((r) => ({ role: r.role, content: r.content })));
    } catch {
      // LLM unavailable → fallback: concatenate truncated content
      summary = rows.map((r) => `[${r.role}] ${r.content.slice(0, 200)}`).join("\n\n");
    }

    const ids       = rows.map((r) => r.id);
    const archiveTs = new Date().toISOString().replace(/[:.]/g, "-");
    const archiveKey = `archives/${sessionId}/${agentName}/${archiveTs}.md`;

    // ── Archive originals to R2 ──
    const archiveMd = rows
      .map((r) => `## [${r.role}] — ${r.created_at}\n\n${r.content}`)
      .join("\n\n---\n\n");

    await this.env.R2.put(archiveKey, archiveMd, {
      httpMetadata: { contentType: "text/markdown" },
      customMetadata: {
        session_id: sessionId,
        agent_name: agentName,
        chunk_count: String(rows.length),
        compacted_at: new Date().toISOString(),
      },
    });

    // ── Delete originals from D1 ──
    if (ids.length > 0) {
      await this.env.DB
        .prepare(`DELETE FROM memory WHERE id IN (${ids.map(() => "?").join(",")})`)
        .bind(...ids)
        .run();
    }

    // ── Insert summary chunk ──
    const summaryImportance = 0.8; // summaries are high-importance
    await this.env.DB
      .prepare(
        `INSERT INTO memory (session_id, agent_name, role, content, token_est, importance, r2_key)
         VALUES (?, ?, 'system', ?, ?, ?, ?)`
      )
      .bind(
        sessionId,
        agentName,
        `[SUMMARY of ${rows.length} messages]\n\n${summary}`,
        estimateTokens(summary),
        summaryImportance,
        null   // summary stays in D1, originals in R2
      )
      .run();

    // ── Mark archived rows (already deleted, but log the R2 ref) ──
    // (optional audit — insert placeholder rows with r2_key set)
    await this.env.DB
      .prepare(
        `INSERT INTO memory (session_id, agent_name, role, content, token_est, importance, r2_key)
         VALUES (?, ?, 'system', ?, 0, 0.1, ?)`
      )
      .bind(sessionId, agentName, `[${rows.length} chunks archived to R2]`, archiveKey)
      .run();

    return {
      summarised: rows.length,
      archived:   rows.length,
      deleted:    rows.length,
      summaryKey: archiveKey,
    };
  }

  // ── LLM Summarisation ─────────────────────────────────────────

  private async summariseWithLLM(
    chunks: Array<{ role: string; content: string }>
  ): Promise<string> {
    const transcript = chunks
      .map((c) => `**${c.role}**: ${c.content}`)
      .join("\n\n");

    const prompt = [
      `Summarise the following conversation transcript into a dense, factual memory chunk.`,
      `Focus on: decisions made, code written, files changed, errors encountered, and conclusions reached.`,
      `Target: ~${TOKEN_TARGET} tokens. Use bullet points. Be specific.`,
      ``,
      `<transcript>`,
      transcript,
      `</transcript>`,
      ``,
      `Output only the summary — no preamble, no meta-commentary.`,
    ].join("\n");

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key":         this.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "Content-Type":      "application/json",
      },
      body: JSON.stringify({
        model:      this.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514",
        max_tokens: TOKEN_TARGET + 200,
        messages:   [{ role: "user", content: prompt }],
      }),
    });

    if (!response.ok) throw new Error(`LLM summarise failed: ${response.status}`);

    const data = await response.json<{ content: Array<{ type: string; text?: string }> }>();
    return data.content
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("\n")
      .trim();
  }

  // ── Bulk Compaction (Cron) ────────────────────────────────────

  /**
   * Called from the cron handler — compacts all sessions that exceed threshold.
   */
  async compactAll(): Promise<{ sessionsProcessed: number; totalCompacted: number }> {
    const rows = await this.env.DB
      .prepare(
        `SELECT session_id, agent_name, COUNT(*) as cnt
         FROM memory
         WHERE r2_key IS NULL
         GROUP BY session_id, agent_name
         HAVING cnt > ?`
      )
      .bind(COMPACTION_THRESHOLD)
      .all<{ session_id: string; agent_name: string; cnt: number }>();

    let totalCompacted = 0;
    const sessions = rows.results ?? [];

    for (const row of sessions) {
      try {
        const result = await this.compact(row.session_id, row.agent_name);
        totalCompacted += result.summarised;
      } catch (err) {
        console.error(`[MemoryManager] Compaction failed for ${row.session_id}:`, err);
      }
    }

    return { sessionsProcessed: sessions.length, totalCompacted };
  }

  // ── Clear ─────────────────────────────────────────────────────

  async clear(sessionId: string): Promise<void> {
    await this.env.DB
      .prepare("DELETE FROM memory WHERE session_id = ?")
      .bind(sessionId)
      .run();
  }

  // ── Retrieve for Context ──────────────────────────────────────

  /**
   * Simple recency fetch (used when BM25 is skipped — e.g. no query text).
   */
  async getRecent(
    sessionId: string,
    agentName: string,
    limit: number
  ): Promise<Array<{ role: string; content: string; created_at: string }>> {
    const rows = await this.env.DB
      .prepare(
        `SELECT role, content, created_at
         FROM memory
         WHERE session_id = ? AND agent_name = ?
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .bind(sessionId, agentName, limit)
      .all<{ role: string; content: string; created_at: string }>();
    return (rows.results ?? []).reverse();
  }

  // ── Update Importance (feedback signal) ──────────────────────

  /**
   * Boost importance of specific memory chunks — e.g. when user references
   * past content (Phase 3: explicit feedback loop).
   */
  async boostImportance(ids: number[], delta = 0.2): Promise<void> {
    if (ids.length === 0) return;
    await this.env.DB
      .prepare(
        `UPDATE memory
         SET importance = MIN(1.0, importance + ?)
         WHERE id IN (${ids.map(() => "?").join(",")}) AND r2_key IS NULL`
      )
      .bind(delta, ...ids)
      .run();
  }
}

// ── Importance Scorer ─────────────────────────────────────────

/**
 * Heuristic importance scoring (0.0 – 1.0).
 * No embeddings needed — rule-based on content signals.
 */
export function scoreImportance(content: string, role: string): number {
  let score = 0.5; // baseline

  // Role adjustments
  if (role === "system") score += 0.2;
  if (role === "user")   score += 0.05; // user msgs slightly more important than assistant

  // Content length: very short (noise) → lower; medium (dense info) → higher
  const len = content.length;
  if (len < 30)  score -= 0.2;
  if (len > 200) score += 0.1;
  if (len > 500) score += 0.1;

  const lower = content.toLowerCase();

  // High-value signals
  const HIGH_SIGNAL = [
    "error:", "exception:", "failed:", "bug:", "fix:", "fixed",
    "implemented", "created", "deployed", "schema", "migration",
    "wrangler.toml", ".ts", ".sql", "function ", "class ", "interface ",
    "import ", "export ", "const ", "let ", "var ",
    "remember", "important", "note:", "warning:",
    "api key", "token", "secret", "password",
    "todo:", "fixme:", "hack:", "workaround:",
    "result:", "output:", "summary:",
  ];
  for (const sig of HIGH_SIGNAL) {
    if (lower.includes(sig)) { score += 0.05; }
  }

  // Low-value signals (conversational filler)
  const LOW_SIGNAL = [
    "thanks", "thank you", "ok", "okay", "sure", "got it",
    "hello", "hi ", "hey", "bye", "goodbye",
    "please", "can you", "could you", "would you",
  ];
  for (const sig of LOW_SIGNAL) {
    if (lower.includes(sig)) { score -= 0.05; }
  }

  // Code blocks are high value
  const codeBlockCount = (content.match(/```/g) ?? []).length / 2;
  score += Math.min(codeBlockCount * 0.1, 0.3);

  return Math.max(0.0, Math.min(1.0, score));
}
