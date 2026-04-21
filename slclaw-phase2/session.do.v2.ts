// ============================================================
// SLC LAW — Session Durable Object (Phase 2)
// src/durable-objects/session.do.ts
//
// Phase 2 upgrades over Phase 1:
//   - ContextBuilder integration (AGENTS.md parsing, BM25 RAG)
//   - MemoryManager integration (importance scoring, compaction)
//   - Auto-routing: agent switches based on message content
//   - Richer tool definitions (aligned with skill registry)
//   - Multi-turn tool_use / tool_result cycle (Anthropic API)
//   - Improved streaming with per-chunk Telegram typing action
// ============================================================

import { ContextBuilder, ContextBuilderEnv } from "../lib/context-builder";
import { MemoryManager, MemoryChunkInput }   from "../lib/memory-manager";
import { AgentDefinition }                    from "../lib/agents-parser";

// ── Env (re-exported for index.ts) ───────────────────────────

export interface Env {
  DB:                    D1Database;
  R2:                    R2Bucket;
  MEDIA:                 R2Bucket;
  SESSION_DO:            DurableObjectNamespace;
  AGENT_DO:              DurableObjectNamespace;
  TELEGRAM_BOT_TOKEN:    string;
  TELEGRAM_SECRET_TOKEN: string;
  ANTHROPIC_API_KEY:     string;
  ANTHROPIC_MODEL:       string;
  TELEGRAM_API_URL:      string;
  MAX_TOKENS:            string;
  AGENT_DEFAULT:         string;
  WORKSPACE_PREFIX:      string;
  MEMORY_CHUNK_LIMIT:    string;
  ENVIRONMENT:           string;
}

// ── Session State ─────────────────────────────────────────────

export interface SessionState {
  chatId:        string;
  agentName:     string;
  userId?:       string;
  username?:     string;
  contextWindow: ContextMessage[];
  meta:          Record<string, unknown>;
  lastActiveAt:  number;
  createdAt:     number;
}

export interface ContextMessage {
  role:      "user" | "assistant" | "system";
  content:   string;
  timestamp: number;
}

export interface IncomingMessage {
  updateId:      number;
  chatId:        string;
  messageId:     number;
  fromUserId?:   string;
  fromUsername?: string;
  text?:         string;
  contentType:   "text" | "photo" | "document" | "voice";
  mediaFileId?:  string;
  caption?:      string;
}

// ── Constants ─────────────────────────────────────────────────

const CONTEXT_WINDOW_MAX  = 20;
const STATE_KEY           = "session_state_v2";
const MEMORY_FLUSH_SIZE   = 4;
const TYPING_INTERVAL_MS  = 4500;

// ── SessionDurableObject ──────────────────────────────────────

export class SessionDurableObject {
  private state:   DurableObjectState;
  private env:     Env;
  private storage: DurableObjectStorage;

  private session!:       SessionState;
  private initialized =   false;
  private memBuf:         MemoryChunkInput[] = [];

  // Phase 2: sub-system instances (created once per DO lifetime)
  private ctxBuilder!: ContextBuilder;
  private memManager!: MemoryManager;

  constructor(state: DurableObjectState, env: Env) {
    this.state   = state;
    this.env     = env;
    this.storage = state.storage;
  }

  // ── Init ──────────────────────────────────────────────────────

  private async ensureInit(): Promise<void> {
    if (this.initialized) return;

    const stored = await this.storage.get<SessionState>(STATE_KEY);
    this.session = stored ?? {
      chatId:        "",
      agentName:     this.env.AGENT_DEFAULT ?? "CodeClaw",
      contextWindow: [],
      meta:          {},
      lastActiveAt:  Date.now(),
      createdAt:     Date.now(),
    };

    const ctxEnv: ContextBuilderEnv = {
      DB:                 this.env.DB,
      R2:                 this.env.R2,
      WORKSPACE_PREFIX:   this.env.WORKSPACE_PREFIX,
      MEMORY_CHUNK_LIMIT: this.env.MEMORY_CHUNK_LIMIT,
      ANTHROPIC_MODEL:    this.env.ANTHROPIC_MODEL,
    };

    this.ctxBuilder = new ContextBuilder(ctxEnv);
    this.memManager = new MemoryManager({
      DB:                this.env.DB,
      R2:                this.env.R2,
      ANTHROPIC_API_KEY: this.env.ANTHROPIC_API_KEY,
      ANTHROPIC_MODEL:   this.env.ANTHROPIC_MODEL,
    });

    this.initialized = true;
  }

  private async persist(): Promise<void> {
    this.session.lastActiveAt = Date.now();
    await this.storage.put(STATE_KEY, this.session);
  }

  // ── HTTP Router ────────────────────────────────────────────

  async fetch(request: Request): Promise<Response> {
    await this.ensureInit();
    const url  = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === "POST" && path === "/message") return this.onMessage(request);
      if (request.method === "GET"  && path === "/state")   return this.onGetState();
      if (request.method === "POST" && path === "/agent")   return this.onSetAgent(request);
      if (request.method === "GET"  && path === "/memory")  return this.onGetMemory();
      if (request.method === "DELETE" && path === "/memory") return this.onClearMemory();
      if (request.method === "GET"  && path === "/stats")   return this.onStats();
      if (request.method === "POST" && path === "/compact") return this.onCompact();
      return new Response("Not Found", { status: 404 });
    } catch (err) {
      console.error("[SessionDO] fetch error:", err);
      return new Response(
        JSON.stringify({ error: (err as Error).message }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  // ── /message ──────────────────────────────────────────────────

  private async onMessage(request: Request): Promise<Response> {
    const msg = await request.json<IncomingMessage>();

    // Seed session
    if (!this.session.chatId) {
      this.session.chatId    = msg.chatId;
      this.session.userId    = msg.fromUserId;
      this.session.username  = msg.fromUsername;
      this.session.createdAt = Date.now();
      await this.upsertSessionD1(msg.chatId);
    }

    // Idempotency check
    const dup = await this.env.DB
      .prepare("SELECT id FROM messages WHERE update_id = ?")
      .bind(msg.updateId)
      .first();
    if (dup) return jsonResp({ status: "duplicate" });

    await this.logInboundMessage(msg);

    const userText = msg.text ?? msg.caption ?? "[media message]";
    const userCtx: ContextMessage = { role: "user", content: userText, timestamp: Date.now() };
    this.appendCtx(userCtx);

    // Stream response
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();

    this.agentLoop(msg, userText, writer).catch((err) => {
      console.error("[SessionDO] agentLoop error:", err);
      writer.close().catch(() => {});
    });

    return new Response(readable, {
      headers: {
        "Content-Type":    "text/event-stream",
        "Cache-Control":   "no-cache",
        "X-Chat-Id":       this.session.chatId,
        "X-Agent":         this.session.agentName,
      },
    });
  }

  // ── Agent Loop (Phase 2) ──────────────────────────────────────

  private async agentLoop(
    msg:      IncomingMessage,
    userText: string,
    writer:   WritableStreamDefaultWriter<Uint8Array>
  ): Promise<void> {
    const enc = new TextEncoder();
    const emit = (obj: unknown) =>
      writer.write(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));

    try {
      // ── 1. Build full context (Phase 2) ──
      const ctx = await this.ctxBuilder.build({
        chatId:        this.session.chatId,
        agentName:     this.session.agentName,
        userText,
        contextWindow: this.session.contextWindow,
        forceRoute:    false,
      });

      // Auto-switch agent if routing changed
      if (ctx.agentSwitched) {
        const prev = this.session.agentName;
        this.session.agentName = ctx.resolvedAgent.name;
        await emit({
          type:      "agent_switch",
          from:      prev,
          to:        ctx.resolvedAgent.name,
          reason:    "auto-route",
        });
        // Notify user (non-blocking)
        this.sendTg(
          msg.chatId,
          `🔀 Routing to *${ctx.resolvedAgent.name}*…`
        ).catch(() => {});
      }

      // ── 2. Start Telegram typing indicator ──
      const stopTyping = this.startTypingIndicator(msg.chatId);

      // ── 3. Call Anthropic (streaming) ──
      const { fullReply, toolCalls } = await this.callAnthropic(
        ctx.messages,
        ctx.systemPrompt,
        ctx.resolvedAgent,
        msg.chatId,
        emit
      );

      stopTyping();

      // ── 4. Persist reply to memory ──
      const assistantCtx: ContextMessage = {
        role:      "assistant",
        content:   fullReply,
        timestamp: Date.now(),
      };
      this.appendCtx(assistantCtx);

      this.memBuf.push(
        { sessionId: msg.chatId, agentName: this.session.agentName, role: "user",      content: userText },
        { sessionId: msg.chatId, agentName: this.session.agentName, role: "assistant", content: fullReply }
      );

      // Tool calls go into memory too (trimmed)
      for (const tc of toolCalls) {
        this.memBuf.push({
          sessionId:  msg.chatId,
          agentName:  this.session.agentName,
          role:       "system",
          content:    `Tool: ${tc.name}\nInput: ${JSON.stringify(tc.input).slice(0, 300)}\nResult: ${JSON.stringify(tc.result).slice(0, 300)}`,
          importance: 0.7,
        });
      }

      if (this.memBuf.length >= MEMORY_FLUSH_SIZE) {
        await this.memManager.append(this.memBuf);
        this.memBuf = [];
      }

      // ── 5. Send reply via Telegram ──
      if (fullReply.trim()) {
        await this.sendTgChunked(msg.chatId, fullReply);
        await this.logOutboundMessage(msg, fullReply);
      }

      // ── 6. Opportunistic compaction ──
      const stats = await this.memManager.getStats(msg.chatId, this.session.agentName);
      if (stats.totalChunks > 60) {
        // Fire-and-forget (don't block response)
        this.memManager.compact(msg.chatId, this.session.agentName).catch((e) =>
          console.error("[SessionDO] compaction error:", e)
        );
      }

      // ── 7. Persist state ──
      await this.persist();
      await this.upsertSessionD1(msg.chatId);

      await emit({ type: "done", agent: this.session.agentName });

    } finally {
      await writer.close().catch(() => {});
    }
  }

  // ── Anthropic Streaming Call ──────────────────────────────────

  private async callAnthropic(
    messages:     unknown[],
    systemPrompt: string,
    agent:        AgentDefinition,
    chatId:       string,
    emit:         (obj: unknown) => Promise<void>
  ): Promise<{ fullReply: string; toolCalls: ToolCallRecord[] }> {

    const tools     = this.buildToolDefs(agent);
    const toolCalls: ToolCallRecord[] = [];

    // Multi-turn: we may loop if tool_use requires tool_result
    const apiMessages: unknown[] = [...messages];
    let fullReply = "";
    let turns     = 0;
    const MAX_TURNS = 6;

    while (turns < MAX_TURNS) {
      turns++;

      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key":         this.env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "Content-Type":      "application/json",
        },
        body: JSON.stringify({
          model:      agent.model ?? this.env.ANTHROPIC_MODEL,
          max_tokens: agent.maxTokens ?? parseInt(this.env.MAX_TOKENS, 10),
          temperature: agent.temperature,
          system:     systemPrompt,
          stream:     true,
          tools,
          messages:   apiMessages,
        }),
      });

      if (!response.ok || !response.body) {
        const errText = await response.text().catch(() => response.statusText);
        throw new Error(`Anthropic API ${response.status}: ${errText}`);
      }

      // Parse SSE stream
      const {
        textContent,
        toolUseBlocks,
        stopReason,
      } = await this.parseAnthropicStream(response.body, emit);

      fullReply += (fullReply ? "\n" : "") + textContent;

      // If no tool use — we're done
      if (toolUseBlocks.length === 0 || stopReason === "end_turn") break;

      // Execute tools + build tool_result messages
      const assistantMsg = {
        role:    "assistant",
        content: [
          ...(textContent ? [{ type: "text", text: textContent }] : []),
          ...toolUseBlocks.map((b) => ({
            type:  "tool_use",
            id:    b.id,
            name:  b.name,
            input: b.input,
          })),
        ],
      };
      apiMessages.push(assistantMsg);

      const toolResults: unknown[] = [];
      for (const tool of toolUseBlocks) {
        const start  = Date.now();
        const result = await this.executeSkill(tool.name, tool.input, chatId);
        const ms     = Date.now() - start;

        await this.logToolCall(chatId, agent.name, tool.name, tool.input, result, ms);
        await emit({ type: "tool_result", name: tool.name, result });

        toolCalls.push({ name: tool.name, input: tool.input, result });

        toolResults.push({
          type:        "tool_result",
          tool_use_id: tool.id,
          content:     JSON.stringify(result),
        });
      }

      apiMessages.push({ role: "user", content: toolResults });

      // If stop_reason was tool_use, loop for next assistant turn
      if (stopReason !== "tool_use") break;
    }

    return { fullReply, toolCalls };
  }

  // ── SSE Stream Parser ─────────────────────────────────────────

  private async parseAnthropicStream(
    body:   ReadableStream<Uint8Array>,
    emit:   (obj: unknown) => Promise<void>
  ): Promise<{
    textContent:    string;
    toolUseBlocks:  Array<{ id: string; name: string; input: Record<string, unknown>; _rawJson: string }>;
    stopReason:     string;
  }> {
    const reader = body.getReader();
    const dec    = new TextDecoder();
    let textContent   = "";
    let stopReason    = "end_turn";
    let buf           = "";

    // Track multiple tool_use blocks (one stream can have several)
    const toolMap: Record<number, { id: string; name: string; _rawJson: string }> = {};
    let currentToolIdx = -1;

    outer: while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buf += dec.decode(value, { stream: true });
      const events = buf.split("\n\n");
      buf = events.pop() ?? "";

      for (const evt of events) {
        const dataLine = evt.split("\n").find((l) => l.startsWith("data: "));
        if (!dataLine) continue;
        const raw = dataLine.slice(6).trim();
        if (raw === "[DONE]") break outer;

        let e: AnthropicEvent;
        try { e = JSON.parse(raw); } catch { continue; }

        switch (e.type) {
          case "content_block_start":
            if (e.content_block?.type === "tool_use") {
              currentToolIdx = e.index ?? 0;
              toolMap[currentToolIdx] = {
                id:       e.content_block.id,
                name:     e.content_block.name,
                _rawJson: "",
              };
            }
            break;

          case "content_block_delta":
            if (e.delta?.type === "text_delta") {
              const text = e.delta.text ?? "";
              textContent += text;
              await emit({ type: "text", text });
            }
            if (e.delta?.type === "input_json_delta" && currentToolIdx >= 0) {
              toolMap[currentToolIdx]!._rawJson += e.delta.partial_json ?? "";
            }
            break;

          case "content_block_stop":
            currentToolIdx = -1;
            break;

          case "message_delta":
            stopReason = e.delta?.stop_reason ?? stopReason;
            break;

          case "message_stop":
            break outer;
        }
      }
    }

    // Parse tool inputs
    const toolUseBlocks = Object.values(toolMap).map((t) => {
      let input: Record<string, unknown> = {};
      try { input = JSON.parse(t._rawJson || "{}"); } catch {}
      return { id: t.id, name: t.name, input, _rawJson: t._rawJson };
    });

    return { textContent, toolUseBlocks, stopReason };
  }

  // ── Tool Definitions (Phase 2 — aligned with skill registry) ─

  private buildToolDefs(agent: AgentDefinition): AnthropicTool[] {
    const allTools: AnthropicTool[] = [
      {
        name:        "fs_read",
        description: "Read a text file from the agent's R2 workspace. Returns file content.",
        input_schema: {
          type:       "object",
          properties: {
            path: { type: "string", description: "Path relative to workspace root, e.g. 'src/index.ts'" },
          },
          required: ["path"],
        },
      },
      {
        name:        "fs_write",
        description: "Write or overwrite a file in the agent's R2 workspace.",
        input_schema: {
          type:       "object",
          properties: {
            path:    { type: "string", description: "Path relative to workspace root" },
            content: { type: "string", description: "Full file content" },
          },
          required: ["path", "content"],
        },
      },
      {
        name:        "fs_list",
        description: "List files in the agent's R2 workspace. Returns array of {key, size} objects.",
        input_schema: {
          type:       "object",
          properties: {
            prefix: { type: "string", description: "Directory prefix to list, e.g. 'src/'" },
          },
        },
      },
      {
        name:        "fs_delete",
        description: "Delete a file from the agent's R2 workspace.",
        input_schema: {
          type:       "object",
          properties: {
            path: { type: "string", description: "Path relative to workspace root" },
          },
          required: ["path"],
        },
      },
      {
        name:        "sessions_send",
        description: "Send a Telegram message to a chat. Used for notifications and sub-agent reports.",
        input_schema: {
          type:       "object",
          properties: {
            chat_id:    { type: "string",  description: "Telegram chat_id (omit to use current session)" },
            text:       { type: "string",  description: "Message text (Markdown supported)" },
            parse_mode: { type: "string",  enum: ["Markdown", "HTML"], description: "Parse mode" },
          },
          required: ["text"],
        },
      },
      {
        name:        "sub_agent",
        description: "Delegate a task to a specialist sub-agent (PlanBot, TestBot, ReviewBot) and get their response.",
        input_schema: {
          type:       "object",
          properties: {
            agent:   { type: "string", description: "Agent name: PlanBot | TestBot | ReviewBot" },
            task:    { type: "string", description: "Task description / prompt for the sub-agent" },
            context: { type: "string", description: "Additional context (e.g. file contents, error messages)" },
            save_to: { type: "string", description: "Optional R2 path to save sub-agent output, e.g. 'plans/arch.md'" },
          },
          required: ["agent", "task"],
        },
      },
      {
        name:        "memory_search",
        description: "Search past conversation memory using BM25 keyword scoring. Returns relevant chunks.",
        input_schema: {
          type:       "object",
          properties: {
            query: { type: "string", description: "Keywords to search for in memory" },
            limit: { type: "number", description: "Max chunks to return (default: 10)" },
          },
          required: ["query"],
        },
      },
      {
        name:        "memory_stats",
        description: "Get memory statistics for the current session (chunk count, token estimate, etc.).",
        input_schema: {
          type:       "object",
          properties: {},
        },
      },
      {
        name:        "workspace_context",
        description: "Load a workspace file (SOUL.md, AGENTS.md, MEMORY.md, etc.) into context.",
        input_schema: {
          type:       "object",
          properties: {
            file: { type: "string", description: "Filename relative to agent workspace, e.g. 'SOUL.md'" },
          },
          required: ["file"],
        },
      },
    ];

    // Filter to agent's allowlisted skills (map tool names to skill names)
    const TOOL_TO_SKILL: Record<string, string> = {
      fs_read:          "fs",
      fs_write:         "fs",
      fs_list:          "fs",
      fs_delete:        "fs",
      sessions_send:    "sessions_send",
      sub_agent:        "sub_agent",
      memory_search:    "memory_search",
      memory_stats:     "memory_search",
      workspace_context: "fs",
    };

    return allTools.filter((t) => {
      const skill = TOOL_TO_SKILL[t.name] ?? t.name;
      return agent.skills.includes(skill) || agent.role === "orchestrator";
    });
  }

  // ── Skill Executor (Phase 2) ──────────────────────────────────

  private async executeSkill(
    name:   string,
    input:  Record<string, unknown>,
    chatId: string
  ): Promise<unknown> {
    const agentName = this.session.agentName;
    const prefix    = `workspaces/${agentName}/`;

    switch (name) {
      // ── File system ──
      case "fs_read": {
        const key = prefix + sanitizePath(input.path as string);
        const obj = await this.env.R2.get(key);
        if (!obj) return { error: `File not found: ${input.path}`, key };
        const content = await obj.text();
        return { content, size: content.length, key };
      }

      case "fs_write": {
        const key     = prefix + sanitizePath(input.path as string);
        const content = String(input.content ?? "");
        await this.env.R2.put(key, content, {
          httpMetadata:   { contentType: inferMimeType(key) },
          customMetadata: { agent: agentName, written_at: new Date().toISOString() },
        });
        await this.env.DB
          .prepare(
            `INSERT INTO workspace_files (agent_name, r2_key, filename, size_bytes, updated_at)
             VALUES (?, ?, ?, ?, datetime('now'))
             ON CONFLICT(r2_key) DO UPDATE
               SET size_bytes=excluded.size_bytes, updated_at=excluded.updated_at`
          )
          .bind(agentName, key, input.path as string, content.length)
          .run();
        this.ctxBuilder.invalidateR2Cache(key); // bust cache after write
        return { ok: true, key, bytes: content.length };
      }

      case "fs_list": {
        const listPrefix = prefix + sanitizePath((input.prefix as string) ?? "");
        const listed     = await this.env.R2.list({ prefix: listPrefix, limit: 200 });
        return {
          files: listed.objects.map((o) => ({
            path:  o.key.replace(prefix, ""),
            size:  o.size,
            etag:  o.etag,
          })),
          truncated: listed.truncated,
        };
      }

      case "fs_delete": {
        const key = prefix + sanitizePath(input.path as string);
        await this.env.R2.delete(key);
        await this.env.DB
          .prepare("DELETE FROM workspace_files WHERE r2_key = ?")
          .bind(key)
          .run();
        this.ctxBuilder.invalidateR2Cache(key);
        return { ok: true, key };
      }

      // ── Messaging ──
      case "sessions_send": {
        const target = (input.chat_id as string) || chatId;
        const text   = String(input.text ?? "");
        const mode   = String(input.parse_mode ?? "Markdown");
        await this.sendTgChunked(target, text, mode);
        return { ok: true, chat_id: target, length: text.length };
      }

      // ── Sub-agent delegation ──
      case "sub_agent": {
        const subName = String(input.agent ?? "PlanBot");
        const task    = String(input.task ?? "");
        const context = String(input.context ?? "");
        const saveTo  = input.save_to ? String(input.save_to) : null;

        const doId   = this.env.AGENT_DO.idFromName(`${chatId}:${subName}`);
        const doStub = this.env.AGENT_DO.get(doId);

        const subRes = await doStub.fetch("https://agent/task", {
          method:  "POST",
          headers: { "Content-Type": "application/json" },
          body:    JSON.stringify({ parentAgent: agentName, agentName: subName, chatId, task, context }),
        });

        const subText = await subRes.text();

        // Optionally save sub-agent output to R2
        if (saveTo) {
          const saveKey = prefix + sanitizePath(saveTo);
          await this.env.R2.put(saveKey, subText);
        }

        return { result: subText, agent: subName, saved: saveTo ?? null };
      }

      // ── Memory ──
      case "memory_search": {
        const limit = Number(input.limit ?? 10);
        const chunks = await this.ctxBuilder.bm25MemorySearch(
          chatId,
          agentName,
          String(input.query ?? ""),
          limit
        );
        return {
          chunks: chunks.map((c) => ({
            role:     c.role,
            content:  c.content.slice(0, 500),
            score:    Math.round(c.bm25Score * 100) / 100,
            when:     c.createdAt,
          })),
        };
      }

      case "memory_stats": {
        const stats = await this.memManager.getStats(chatId, agentName);
        return stats;
      }

      // ── Workspace file loader ──
      case "workspace_context": {
        const file = sanitizePath(String(input.file ?? "SOUL.md"));
        const key  = prefix + file;
        const content = await this.ctxBuilder.loadR2Text(key);
        if (!content) return { error: `Workspace file not found: ${file}` };
        return { file, content: content.slice(0, 8000) }; // safety truncation
      }

      default:
        return { error: `Unknown skill: ${name}` };
    }
  }

  // ── Helpers ───────────────────────────────────────────────────

  private appendCtx(msg: ContextMessage): void {
    this.session.contextWindow.push(msg);
    if (this.session.contextWindow.length > CONTEXT_WINDOW_MAX * 2) {
      this.session.contextWindow = this.session.contextWindow.slice(-CONTEXT_WINDOW_MAX);
    }
  }

  private startTypingIndicator(chatId: string): () => void {
    let active = true;
    const send = () => {
      if (!active) return;
      this.sendTypingAction(chatId).catch(() => {});
      if (active) setTimeout(send, TYPING_INTERVAL_MS);
    };
    setTimeout(send, 0);
    return () => { active = false; };
  }

  private async sendTypingAction(chatId: string): Promise<void> {
    const url = `${this.env.TELEGRAM_API_URL}/bot${this.env.TELEGRAM_BOT_TOKEN}/sendChatAction`;
    await fetch(url, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ chat_id: chatId, action: "typing" }),
    }).catch(() => {});
  }

  private async sendTg(chatId: string, text: string, parseMode = "Markdown"): Promise<void> {
    const url = `${this.env.TELEGRAM_API_URL}/bot${this.env.TELEGRAM_BOT_TOKEN}/sendMessage`;
    await fetch(url, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ chat_id: chatId, text, parse_mode: parseMode }),
    }).catch(() => {});
  }

  private async sendTgChunked(chatId: string, text: string, parseMode = "Markdown"): Promise<void> {
    const chunks = splitText(text, 3900);
    for (const chunk of chunks) {
      await this.sendTg(chatId, chunk, parseMode);
      if (chunks.length > 1) await sleep(300);
    }
  }

  private async upsertSessionD1(chatId: string): Promise<void> {
    await this.env.DB
      .prepare(
        `INSERT INTO sessions (chat_id, agent_name, state_json, last_active_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(chat_id) DO UPDATE
           SET agent_name=excluded.agent_name,
               state_json=excluded.state_json,
               last_active_at=datetime('now')`
      )
      .bind(chatId, this.session.agentName, JSON.stringify(this.session))
      .run()
      .catch(() => {});
  }

  private async logInboundMessage(msg: IncomingMessage): Promise<void> {
    await this.env.DB
      .prepare(
        `INSERT OR IGNORE INTO messages
           (update_id, chat_id, message_id, from_user_id, from_username, direction, content_type, text_content)
         VALUES (?, ?, ?, ?, ?, 'in', ?, ?)`
      )
      .bind(
        msg.updateId, msg.chatId, msg.messageId,
        msg.fromUserId ?? null, msg.fromUsername ?? null,
        msg.contentType, msg.text ?? msg.caption ?? null
      )
      .run()
      .catch(() => {});
  }

  private async logOutboundMessage(msg: IncomingMessage, text: string): Promise<void> {
    await this.env.DB
      .prepare(
        `INSERT OR IGNORE INTO messages
           (update_id, chat_id, message_id, direction, content_type, text_content)
         VALUES (?, ?, ?, 'out', 'text', ?)`
      )
      .bind(msg.updateId + 1000000, msg.chatId, msg.messageId, text.slice(0, 2000))
      .run()
      .catch(() => {});
  }

  private async logToolCall(
    sessionId: string, agentName: string, skill: string,
    input: unknown, output: unknown, ms: number
  ): Promise<void> {
    await this.env.DB
      .prepare(
        `INSERT INTO tool_calls (session_id, agent_name, skill_name, input_json, output_json, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(
        sessionId, agentName, skill,
        JSON.stringify(input).slice(0, 2000),
        JSON.stringify(output).slice(0, 2000),
        ms
      )
      .run()
      .catch(() => {});
  }

  // ── Admin handlers ────────────────────────────────────────────

  private onGetState(): Response {
    return jsonResp(this.session);
  }

  private async onSetAgent(request: Request): Promise<Response> {
    const { agentName } = await request.json<{ agentName: string }>();
    this.session.agentName = agentName;
    this.ctxBuilder.invalidateManifestCache();
    await this.persist();
    await this.upsertSessionD1(this.session.chatId);
    return jsonResp({ ok: true, agentName });
  }

  private async onGetMemory(): Promise<Response> {
    const rows = await this.memManager.getRecent(
      this.session.chatId, this.session.agentName, 50
    );
    return jsonResp({ memory: rows });
  }

  private async onClearMemory(): Promise<Response> {
    this.session.contextWindow = [];
    this.memBuf = [];
    await this.memManager.clear(this.session.chatId);
    await this.persist();
    return jsonResp({ ok: true });
  }

  private async onStats(): Promise<Response> {
    const stats = await this.memManager.getStats(this.session.chatId, this.session.agentName);
    const budget = this.ctxBuilder.estimateTokenBudget("", "", [], this.session.contextWindow);
    return jsonResp({ memory: stats, tokens: budget, session: this.session });
  }

  private async onCompact(): Promise<Response> {
    const result = await this.memManager.compact(this.session.chatId, this.session.agentName);
    return jsonResp(result);
  }
}

// ── AgentDurableObject (Phase 2 — richer sub-agent) ──────────

export class AgentDurableObject {
  private state: DurableObjectState;
  private env:   Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env   = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url  = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/task") {
      return this.handleTask(request);
    }
    return new Response("Not Found", { status: 404 });
  }

  private async handleTask(request: Request): Promise<Response> {
    const body = await request.json<{
      parentAgent: string;
      agentName:   string;
      chatId:      string;
      task:        string;
      context:     string;
    }>();

    // Load agent from D1
    const agentRow = await this.env.DB
      .prepare("SELECT * FROM agents WHERE name = ?")
      .bind(body.agentName)
      .first<{
        system_prompt?: string | null;
        description?:   string;
        model?:         string;
        max_tokens?:    number;
        temperature?:   number;
        soul_r2_key?:   string;
      }>();

    // Try to load SOUL.md for richer context
    let soulCtx = "";
    if (agentRow?.soul_r2_key) {
      const obj = await this.env.R2.get(agentRow.soul_r2_key).catch(() => null);
      if (obj) soulCtx = await obj.text();
    }

    const systemPrompt = agentRow?.system_prompt ??
      `You are ${body.agentName}, a sub-agent inside SLC LAW.\n` +
      `Parent agent: ${body.parentAgent}\n` +
      (agentRow?.description ?? "") +
      (soulCtx ? `\n\n<soul>\n${soulCtx}\n</soul>` : "") +
      `\n\nComplete the task precisely and return your result.`;

    const userContent = body.context
      ? `<context>\n${body.context}\n</context>\n\n<task>\n${body.task}\n</task>`
      : body.task;

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method:  "POST",
      headers: {
        "x-api-key":         this.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "Content-Type":      "application/json",
      },
      body: JSON.stringify({
        model:       agentRow?.model       ?? this.env.ANTHROPIC_MODEL,
        max_tokens:  agentRow?.max_tokens  ?? 2048,
        temperature: agentRow?.temperature ?? 0.5,
        system:      systemPrompt,
        messages:    [{ role: "user", content: userContent }],
      }),
    });

    const data = await response.json<{ content: Array<{ type: string; text?: string }> }>();
    const text = data.content
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("\n")
      .trim();

    return new Response(text, { status: 200 });
  }
}

// ── Shared Utilities ──────────────────────────────────────────

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sanitizePath(path: string): string {
  return path
    .replace(/\.\.\//g, "")   // no path traversal
    .replace(/^\//, "")        // no leading slash
    .trim();
}

function inferMimeType(key: string): string {
  const ext = key.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    ts:   "text/plain",
    js:   "text/javascript",
    md:   "text/markdown",
    json: "application/json",
    sql:  "text/plain",
    toml: "text/plain",
    html: "text/html",
    css:  "text/css",
    txt:  "text/plain",
  };
  return map[ext] ?? "application/octet-stream";
}

function splitText(text: string, maxLen: number): string[] {
  const chunks: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    let end = pos + maxLen;
    if (end < text.length) {
      // Try to break at newline
      const nl = text.lastIndexOf("\n", end);
      if (nl > pos) end = nl;
    }
    chunks.push(text.slice(pos, end));
    pos = end;
  }
  return chunks;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Anthropic Stream Types ────────────────────────────────────

interface AnthropicEvent {
  type:          string;
  index?:        number;
  content_block?: { type: string; id: string; name: string };
  delta?:        { type: string; text?: string; partial_json?: string; stop_reason?: string };
}

interface AnthropicTool {
  name:         string;
  description:  string;
  input_schema: {
    type:       "object";
    properties: Record<string, { type: string; description?: string; enum?: string[] }>;
    required?:  string[];
  };
}

interface ToolCallRecord {
  name:   string;
  input:  Record<string, unknown>;
  result: unknown;
}
