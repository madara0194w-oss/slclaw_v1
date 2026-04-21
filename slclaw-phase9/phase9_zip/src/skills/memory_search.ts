// ============================================================
// SLC LAW — Skill: memory_search
// src/skills/memory_search.ts
//
// BM25-based search over D1 memory chunks for a session.
// Same algorithm as Phase 2 ContextBuilder but exposed as a
// callable skill so the LLM can explicitly query memory.
// ============================================================

import { Env } from "../durable-objects/session.do";
import { SkillResult } from "./registry";

const DEFAULT_TOP_K    = 5;
const CANDIDATE_LIMIT  = 200;

export async function executeMemorySearch(
  input: Record<string, unknown>,
  env: Env,
  chatId: string
): Promise<SkillResult> {
  const query     = String(input.query ?? "").trim();
  const topK      = Math.min(parseInt(String(input.top_k ?? DEFAULT_TOP_K), 10), 20);
  const agentFilter = input.agent ? String(input.agent) : null;

  if (!query) return { ok: false, output: null, error: "query is required" };

  // Fetch candidates from D1
  let rows: Array<{ id: number; role: string; content: string; agent_name: string; created_at: string }>;
  if (agentFilter) {
    const res = await env.DB
      .prepare(
        `SELECT id, role, content, agent_name, created_at FROM memory
         WHERE session_id = ? AND agent_name = ?
         ORDER BY created_at DESC LIMIT ?`
      )
      .bind(chatId, agentFilter, CANDIDATE_LIMIT)
      .all<{ id: number; role: string; content: string; agent_name: string; created_at: string }>();
    rows = res.results ?? [];
  } else {
    const res = await env.DB
      .prepare(
        `SELECT id, role, content, agent_name, created_at FROM memory
         WHERE session_id = ?
         ORDER BY created_at DESC LIMIT ?`
      )
      .bind(chatId, CANDIDATE_LIMIT)
      .all<{ id: number; role: string; content: string; agent_name: string; created_at: string }>();
    rows = res.results ?? [];
  }

  if (rows.length === 0) {
    return { ok: true, output: { query, results: [], total_searched: 0 } };
  }

  // BM25 scoring
  const scored = bm25Score(query, rows.map(r => r.content));
  const topIdx = scored
    .map((score, i) => ({ score, i }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  const results = topIdx.map(({ score, i }) => ({
    id:         rows[i].id,
    role:       rows[i].role,
    agent:      rows[i].agent_name,
    content:    rows[i].content.slice(0, 500),   // truncate per chunk
    score:      Math.round(score * 1000) / 1000,
    created_at: rows[i].created_at,
  }));

  return {
    ok:     true,
    output: { query, results, total_searched: rows.length },
  };
}

// ── BM25 Implementation ───────────────────────────────────────

function bm25Score(query: string, docs: string[]): number[] {
  const k1 = 1.5;
  const b  = 0.75;

  const queryTerms   = tokenize(query);
  const tokenizedDocs = docs.map(tokenize);
  const avgDocLen    = tokenizedDocs.reduce((s, d) => s + d.length, 0) / (tokenizedDocs.length || 1);
  const N            = docs.length;

  // Build IDF per term
  const idf: Record<string, number> = {};
  for (const term of queryTerms) {
    if (term in idf) continue;
    const df = tokenizedDocs.filter(d => d.includes(term)).length;
    idf[term] = Math.log((N - df + 0.5) / (df + 0.5) + 1);
  }

  return tokenizedDocs.map(docTerms => {
    const docLen = docTerms.length;
    const tf: Record<string, number> = {};
    for (const t of docTerms) tf[t] = (tf[t] ?? 0) + 1;

    let score = 0;
    for (const term of queryTerms) {
      const termFreq = tf[term] ?? 0;
      if (termFreq === 0) continue;
      const numerator   = termFreq * (k1 + 1);
      const denominator = termFreq + k1 * (1 - b + b * (docLen / avgDocLen));
      score += (idf[term] ?? 0) * (numerator / denominator);
    }
    return score;
  });
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(t => t.length > 1);
}
