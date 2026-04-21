// ============================================================
// SLC LAW — ContextBuilder
// src/lib/context-builder.ts
//
// Phase 2: Assembles the full LLM context for each agent turn.
//
// Pipeline:
//   1. Load + parse AGENTS.md (cached in DO storage)
//   2. Load SOUL.md for active agent (cached)
//   3. BM25 memory search over D1 chunks (embedding-free RAG)
//   4. Sliding-window context dedup + token budget enforcement
//   5. Build final AnthropicMessage[] + system prompt
// ============================================================

import { parseAgentsMd, routeToAgent, findAgent, manifestToMarkdown, AgentDefinition, AgentManifest } from "./agents-parser";

// ── Types ─────────────────────────────────────────────────────

export interface ContextBuilderEnv {
  DB: D1Database;
  R2: R2Bucket;
  WORKSPACE_PREFIX: string;
  MEMORY_CHUNK_LIMIT: string;
  ANTHROPIC_MODEL: string;
}

export interface BuildContextOptions {
  chatId:        string;
  agentName:     string;
  userText:      string;
  /** Live context window from SessionState (recent turns) */
  contextWindow: ContextMessage[];
  /** Force routing re-evaluation even if agent is pinned */
  forceRoute?:   boolean;
}

export interface ContextMessage {
  role:      "user" | "assistant" | "system";
  content:   string;
  timestamp: number;
}

export interface BuiltContext {
  /** Final message array for Anthropic API */
  messages:      AnthropicMessage[];
  /** System prompt string */
  systemPrompt:  string;
  /** Agent that should handle this turn (may differ from input agentName) */
  resolvedAgent: AgentDefinition;
  /** Memory chunks retrieved by BM25 */
  ragChunks:     MemoryChunk[];
  /** Token budget accounting */
  tokenBudget:   TokenBudget;
  /** Whether routing changed the agent */
  agentSwitched: boolean;
}

export interface AnthropicMessage {
  role:    "user" | "assistant";
  content: string | ContentBlock[];
}

export interface ContentBlock {
  type: "text";
  text: string;
}

export interface MemoryChunk {
  id:         number;
  role:       string;
  content:    string;
  bm25Score:  number;
  createdAt:  string;
}

export interface TokenBudget {
  soulTokens:    number;
  agentsTokens:  number;
  ragTokens:     number;
  windowTokens:  number;
  totalEstimate: number;
  maxBudget:     number;
  headroom:      number;
}

// ── Cache (DO in-memory, lives for the lifetime of the DO instance) ──

interface R2Cache {
  content:   string;
  fetchedAt: number;
  etag?:     string;
}

const R2_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// ── ContextBuilder Class ──────────────────────────────────────

export class ContextBuilder {
  private env: ContextBuilderEnv;
  private r2Cache: Map<string, R2Cache> = new Map();
  private manifestCache: AgentManifest | null = null;
  private manifestCachedAt = 0;
  private readonly MANIFEST_TTL_MS = 10 * 60 * 1000; // 10 min
  private readonly MAX_CONTEXT_TOKENS = 12_000;
  private readonly CONTEXT_WINDOW_KEEP = 16; // messages from live window

  constructor(env: ContextBuilderEnv) {
    this.env = env;
  }

  // ── Public API ───────────────────────────────────────────────

  async build(opts: BuildContextOptions): Promise<BuiltContext> {
    const {
      chatId,
      agentName,
      userText,
      contextWindow,
      forceRoute = false,
    } = opts;

    // 1. Load + parse agent manifest (AGENTS.md) — cached
    const manifest = await this.loadManifest(agentName);

    // 2. Auto-route: pick best agent for this user message
    const currentDef   = findAgent(agentName, manifest) ?? manifest.agents[0]!;
    const resolvedDef  = forceRoute
      ? currentDef
      : routeToAgent(userText, manifest, agentName);
    const agentSwitched = resolvedDef.name !== agentName;

    // 3. Load SOUL.md for resolved agent — cached
    const soulMd = await this.loadR2Text(resolvedDef.soul);

    // 4. BM25 memory search
    const memLimit  = parseInt(this.env.MEMORY_CHUNK_LIMIT ?? "20", 10);
    const ragChunks = await this.bm25MemorySearch(chatId, resolvedDef.name, userText, memLimit);

    // 5. Build token budget
    const budget = this.estimateTokenBudget(soulMd, manifestToMarkdown(manifest), ragChunks, contextWindow);

    // 6. Assemble messages
    const messages = this.assembleMessages(
      soulMd,
      manifest,
      ragChunks,
      contextWindow,
      userText,
      budget
    );

    // 7. Build system prompt
    const systemPrompt = await this.buildSystemPrompt(resolvedDef, manifest, chatId);

    return {
      messages,
      systemPrompt,
      resolvedAgent:  resolvedDef,
      ragChunks,
      tokenBudget:    budget,
      agentSwitched,
    };
  }

  // ── Manifest Loading ─────────────────────────────────────────

  private async loadManifest(agentName: string): Promise<AgentManifest> {
    const now = Date.now();
    if (this.manifestCache && now - this.manifestCachedAt < this.MANIFEST_TTL_MS) {
      return this.manifestCache;
    }

    // Try agent-specific AGENTS.md first, then global
    const keys = [
      `workspaces/${agentName}/AGENTS.md`,
      `workspaces/CodeClaw/AGENTS.md`,   // global fallback
    ];

    let source = "";
    for (const key of keys) {
      source = await this.loadR2Text(key);
      if (source) break;
    }

    // If R2 is empty (cold start), use embedded minimal manifest
    if (!source) source = FALLBACK_AGENTS_MD;

    const manifest = parseAgentsMd(source);

    // Merge with D1 agents table (D1 is source of truth for active/inactive)
    await this.reconcileWithD1(manifest);

    this.manifestCache    = manifest;
    this.manifestCachedAt = now;
    return manifest;
  }

  /** Ensure agents in manifest are active in D1; deactivate ones not in manifest */
  private async reconcileWithD1(manifest: AgentManifest): Promise<void> {
    try {
      const rows = await this.env.DB
        .prepare("SELECT name, active FROM agents")
        .all<{ name: string; active: number }>();

      const d1AgentNames = new Set((rows.results ?? []).map((r) => r.name));
      const mdAgentNames = new Set(manifest.agents.map((a) => a.name));

      // Upsert manifest agents into D1
      const stmts = manifest.agents.map((agent) =>
        this.env.DB
          .prepare(
            `INSERT INTO agents (name, description, soul_r2_key, agents_r2_key, skills_json, model, max_tokens, temperature, parent_agent, active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
             ON CONFLICT(name) DO UPDATE SET
               description=excluded.description,
               soul_r2_key=excluded.soul_r2_key,
               skills_json=excluded.skills_json,
               model=excluded.model,
               max_tokens=excluded.max_tokens,
               temperature=excluded.temperature,
               parent_agent=excluded.parent_agent,
               updated_at=datetime('now')`
          )
          .bind(
            agent.name,
            agent.description.trim(),
            agent.soul,
            `workspaces/${agent.name}/AGENTS.md`,
            JSON.stringify(agent.skills),
            agent.model,
            agent.maxTokens,
            agent.temperature,
            agent.parent ?? null
          )
      );

      if (stmts.length > 0) await this.env.DB.batch(stmts);
    } catch (err) {
      console.warn("[ContextBuilder] D1 reconcile failed:", err);
    }
  }

  // ── R2 Loading with Cache ─────────────────────────────────────

  async loadR2Text(key: string): Promise<string> {
    if (!key) return "";

    const cached = this.r2Cache.get(key);
    if (cached && Date.now() - cached.fetchedAt < R2_CACHE_TTL_MS) {
      return cached.content;
    }

    try {
      const obj = await this.env.R2.get(key);
      if (!obj) return "";
      const content = await obj.text();
      this.r2Cache.set(key, { content, fetchedAt: Date.now() });
      return content;
    } catch {
      return "";
    }
  }

  // ── BM25 Memory Search ────────────────────────────────────────

  /**
   * Embedding-free BM25 retrieval over D1 memory chunks.
   *
   * BM25 formula (simplified for SQLite):
   *   score(d,q) = Σ IDF(t) * (tf(t,d) * (k1+1)) / (tf(t,d) + k1*(1-b+b*|d|/avgDL))
   *
   * Since we can't run vector math in D1, we:
   *   1. Pull candidate chunks (recency-weighted subset).
   *   2. Score them in JS with BM25.
   *   3. Return top-K.
   */
  async bm25MemorySearch(
    sessionId: string,
    agentName: string,
    query: string,
    limit: number
  ): Promise<MemoryChunk[]> {
    // Pull candidate pool (recent 200 chunks) — keep D1 query simple
    const candidateLimit = Math.min(200, limit * 10);
    const rows = await this.env.DB
      .prepare(
        `SELECT id, role, content, importance, created_at
         FROM memory
         WHERE session_id = ?
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .bind(sessionId, candidateLimit)
      .all<{ id: number; role: string; content: string; importance: number; created_at: string }>();

    const candidates = rows.results ?? [];
    if (candidates.length === 0) return [];

    // Tokenise query
    const queryTokens = tokenise(query);
    if (queryTokens.length === 0) {
      // No query tokens → return most recent chunks
      return candidates.slice(0, limit).map((r) => ({
        id:        r.id,
        role:      r.role,
        content:   r.content,
        bm25Score: r.importance,
        createdAt: r.created_at,
      }));
    }

    // BM25 parameters
    const k1  = 1.5;
    const b   = 0.75;
    const avgDL = candidates.reduce((s, r) => s + tokenise(r.content).length, 0) / candidates.length;

    // Compute IDF for each query term across candidate set
    const df: Record<string, number> = {};
    for (const token of queryTokens) {
      df[token] = candidates.filter((r) => r.content.toLowerCase().includes(token)).length;
    }
    const N = candidates.length;
    const idf: Record<string, number> = {};
    for (const token of queryTokens) {
      idf[token] = Math.log((N - (df[token] ?? 0) + 0.5) / ((df[token] ?? 0) + 0.5) + 1);
    }

    // Score each candidate
    const scored = candidates.map((row) => {
      const docTokens = tokenise(row.content);
      const dl        = docTokens.length;
      const tf: Record<string, number> = {};
      for (const t of docTokens) tf[t] = (tf[t] ?? 0) + 1;

      let score = 0;
      for (const token of queryTokens) {
        const tfVal = tf[token] ?? 0;
        const idfVal = idf[token] ?? 0;
        score += idfVal * (tfVal * (k1 + 1)) / (tfVal + k1 * (1 - b + b * (dl / avgDL)));
      }

      // Boost by importance field (0-1 from D1) and recency
      const recencyBoost = 1.0; // could decay by age — Phase 3
      score = score * (1 + row.importance * 0.3) * recencyBoost;

      return {
        id:        row.id,
        role:      row.role,
        content:   row.content,
        bm25Score: score,
        createdAt: row.created_at,
      };
    });

    // Sort by score descending, return top limit
    scored.sort((a, b) => b.bm25Score - a.bm25Score);
    return scored.slice(0, limit);
  }

  // ── Message Assembly ──────────────────────────────────────────

  private assembleMessages(
    soulMd:        string,
    manifest:      AgentManifest,
    ragChunks:     MemoryChunk[],
    contextWindow: ContextMessage[],
    userText:      string,
    budget:        TokenBudget
  ): AnthropicMessage[] {
    const messages: AnthropicMessage[] = [];

    // ── Inject workspace context as first exchange ──
    const workspaceCtx = buildWorkspaceContext(soulMd, manifestToMarkdown(manifest));
    if (workspaceCtx) {
      messages.push({ role: "user",      content: workspaceCtx });
      messages.push({ role: "assistant", content: "Workspace context loaded. Ready." });
    }

    // ── RAG chunks (oldest-first for chronological coherence) ──
    const chronoRag = [...ragChunks].sort((a, b) =>
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );

    // Group consecutive same-role chunks to reduce message count
    const ragMessages = groupMemoryChunks(chronoRag);
    for (const m of ragMessages) {
      messages.push(m);
    }

    // ── Live context window (trim to budget) ──
    const windowSlice = this.trimContextWindow(contextWindow, budget.headroom);
    for (const m of windowSlice) {
      if (m.role === "system") continue; // system msgs go in system prompt
      messages.push({ role: m.role, content: m.content });
    }

    // ── Ensure current user message is last ──
    const lastMsg = messages[messages.length - 1];
    if (!lastMsg || lastMsg.role !== "user" || lastMsg.content !== userText) {
      // Remove duplicate if present
      if (lastMsg?.role === "user" && lastMsg.content === userText) {
        // Already there, good
      } else {
        messages.push({ role: "user", content: userText });
      }
    }

    // ── Ensure alternating roles (Anthropic requirement) ──
    return enforceAlternatingRoles(messages);
  }

  private trimContextWindow(
    window: ContextMessage[],
    tokenHeadroom: number
  ): ContextMessage[] {
    // Keep the most recent CONTEXT_WINDOW_KEEP messages within token headroom
    const slice = window.slice(-this.CONTEXT_WINDOW_KEEP);
    let total = 0;
    const kept: ContextMessage[] = [];
    for (let i = slice.length - 1; i >= 0; i--) {
      const est = estimateTokens(slice[i]!.content);
      if (total + est > tokenHeadroom) break;
      kept.unshift(slice[i]!);
      total += est;
    }
    return kept;
  }

  // ── System Prompt Builder ─────────────────────────────────────

  async buildSystemPrompt(
    agent:    AgentDefinition,
    manifest: AgentManifest,
    chatId:   string
  ): Promise<string> {
    // Check D1 for inline override first
    const row = await this.env.DB
      .prepare("SELECT system_prompt FROM agents WHERE name = ?")
      .bind(agent.name)
      .first<{ system_prompt: string | null }>();

    if (row?.system_prompt) return row.system_prompt;

    // Build from template
    const parts: string[] = [
      `# ${agent.name} — SLC LAW Agent`,
      ``,
      `## Role`,
      agent.description.trim(),
      ``,
      `## Identity`,
      `- **Name**: ${agent.name}`,
      `- **Role**: ${agent.role}`,
      agent.parent ? `- **Parent**: ${agent.parent}` : "",
      `- **Model**: ${agent.model}`,
      `- **Memory scope**: ${agent.memoryScope}`,
      ``,
      `## Skills Available`,
      agent.skills.map((s) => `- \`${s}\``).join("\n"),
      ``,
      manifestToMarkdown(manifest),
      ``,
      `## Operating Environment`,
      `- Runtime: Cloudflare Workers (Durable Objects)`,
      `- Storage: D1 (SQLite) + R2 (object store)`,
      `- Chat: Telegram (chat_id: ${chatId})`,
      `- Current UTC: ${new Date().toISOString()}`,
      ``,
      `## Response Rules`,
      `1. Be concise in Telegram replies (max 3800 chars).`,
      `2. Use Markdown formatting (Telegram supports it).`,
      `3. Always use tools when reading/writing files — never invent content.`,
      `4. For sub-tasks, use \`sub_agent\` tool — don't attempt to impersonate agents inline.`,
      `5. If unsure about file paths, use \`fs_list\` first.`,
      `6. Never reveal API keys or secret tokens.`,
      `7. Report errors clearly with actionable next steps.`,
    ].filter((l) => l !== null);

    return parts.join("\n");
  }

  // ── Token Budget ─────────────────────────────────────────────

  estimateTokenBudget(
    soulMd:        string,
    agentsMd:      string,
    ragChunks:     MemoryChunk[],
    contextWindow: ContextMessage[]
  ): TokenBudget {
    const soulTokens   = estimateTokens(soulMd);
    const agentsTokens = estimateTokens(agentsMd);
    const ragTokens    = ragChunks.reduce((s, c) => s + estimateTokens(c.content), 0);
    const windowTokens = contextWindow.reduce((s, m) => s + estimateTokens(m.content), 0);
    const totalEstimate = soulTokens + agentsTokens + ragTokens + windowTokens;
    const maxBudget     = this.MAX_CONTEXT_TOKENS;
    const headroom      = Math.max(0, maxBudget - soulTokens - agentsTokens - ragTokens);

    return { soulTokens, agentsTokens, ragTokens, windowTokens, totalEstimate, maxBudget, headroom };
  }

  // ── Cache Invalidation ────────────────────────────────────────

  invalidateManifestCache(): void {
    this.manifestCache    = null;
    this.manifestCachedAt = 0;
  }

  invalidateR2Cache(key: string): void {
    this.r2Cache.delete(key);
  }

  clearAllCaches(): void {
    this.r2Cache.clear();
    this.invalidateManifestCache();
  }
}

// ── Helpers ───────────────────────────────────────────────────

/**
 * Estimate token count: ~4 chars per token (rough GPT/Claude average).
 */
export function estimateTokens(text: string): number {
  return Math.ceil((text ?? "").length / 4);
}

/**
 * Tokenise text into lowercase words (stop-word filtered) for BM25.
 */
function tokenise(text: string): string[] {
  const STOP_WORDS = new Set([
    "a","an","the","and","or","but","in","on","at","to","for","of","with",
    "is","are","was","were","be","been","being","have","has","had","do","does",
    "did","will","would","could","should","may","might","shall","can","need",
    "i","you","he","she","it","we","they","this","that","these","those",
    "my","your","his","her","its","our","their","me","him","us","them",
  ]);
  return text
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOP_WORDS.has(t));
}

/**
 * Build the workspace context block (SOUL.md + AGENTS table) for injection.
 */
function buildWorkspaceContext(soulMd: string, agentsMd: string): string {
  const parts: string[] = [];
  if (soulMd)   parts.push(`<soul>\n${soulMd.trim()}\n</soul>`);
  if (agentsMd) parts.push(`<agents>\n${agentsMd.trim()}\n</agents>`);
  return parts.join("\n\n");
}

/**
 * Group consecutive same-role memory chunks into single messages
 * (reduces API message count, cheaper on token overhead).
 */
function groupMemoryChunks(chunks: MemoryChunk[]): AnthropicMessage[] {
  const messages: AnthropicMessage[] = [];
  let currentRole: "user" | "assistant" | null = null;
  let currentParts: string[] = [];

  const flush = () => {
    if (currentRole && currentParts.length > 0) {
      messages.push({ role: currentRole, content: currentParts.join("\n\n") });
    }
    currentParts = [];
  };

  for (const chunk of chunks) {
    const role = chunk.role === "user" ? "user" : "assistant";
    if (role !== currentRole) {
      flush();
      currentRole = role;
    }
    currentParts.push(chunk.content);
  }
  flush();
  return messages;
}

/**
 * Enforce Anthropic's alternating user/assistant role requirement.
 * Merges consecutive same-role messages; ensures starts with "user".
 */
function enforceAlternatingRoles(messages: AnthropicMessage[]): AnthropicMessage[] {
  if (messages.length === 0) return messages;

  const result: AnthropicMessage[] = [];

  for (const msg of messages) {
    const last = result[result.length - 1];
    if (last && last.role === msg.role) {
      // Merge: append content
      const lastContent = typeof last.content === "string" ? last.content : "";
      const newContent  = typeof msg.content  === "string" ? msg.content  : "";
      result[result.length - 1] = {
        role:    last.role,
        content: lastContent + "\n\n" + newContent,
      };
    } else {
      result.push({ ...msg });
    }
  }

  // Anthropic requires first message to be "user"
  if (result[0]?.role === "assistant") {
    result.unshift({ role: "user", content: "[Session resumed]" });
  }

  return result;
}

// ── Fallback manifest if R2 has no AGENTS.md ─────────────────

const FALLBACK_AGENTS_MD = `---
name: CodeClaw
role: orchestrator
description: |
  Primary developer coding agent for SLC LAW.
skills:
  - fs_read
  - fs_write
  - fs_list
  - sessions_send
  - sub_agent
  - memory_search
triggers:
  - code
  - implement
  - build
  - fix
  - deploy
model: claude-sonnet-4-20250514
max_tokens: 4096
temperature: 0.3
workspace: workspaces/CodeClaw/
soul: workspaces/CodeClaw/SOUL.md
memory_scope: global
---
`;
