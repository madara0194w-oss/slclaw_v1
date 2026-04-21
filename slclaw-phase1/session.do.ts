// ============================================================
// SLC LAW — Session Durable Object
// src/durable-objects/session.do.ts
//
// One DO instance per Telegram chat_id.
// Holds live in-memory state + append-only memory log.
// Proxies agent exec loop calls and streams replies back.
// ============================================================

import { DurableObjectState, DurableObjectStorage } from "@cloudflare/workers-types";

// ── Types ────────────────────────────────────────────────────

export interface Env {
  DB: D1Database;
  R2: R2Bucket;
  MEDIA: R2Bucket;
  AGENT_DO: DurableObjectNamespace;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_SECRET_TOKEN: string;
  ANTHROPIC_API_KEY: string;
  ANTHROPIC_MODEL: string;
  TELEGRAM_API_URL: string;
  MAX_TOKENS: string;
  AGENT_DEFAULT: string;
  WORKSPACE_PREFIX: string;
  MEMORY_CHUNK_LIMIT: string;
}

export interface SessionState {
  chatId: string;
  agentName: string;
  userId?: string;
  username?: string;
  /** pending tool-call context between turns */
  pendingToolCall?: ToolCallContext | null;
  /** rolling context window (last N messages for LLM) */
  contextWindow: ContextMessage[];
  /** metadata scratch pad */
  meta: Record<string, unknown>;
  lastActiveAt: number;
  createdAt: number;
}

export interface ContextMessage {
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: number;
}

export interface ToolCallContext {
  toolName: string;
  input: Record<string, unknown>;
  callId: string;
}

export interface IncomingMessage {
  updateId: number;
  chatId: string;
  messageId: number;
  fromUserId?: string;
  fromUsername?: string;
  text?: string;
  contentType: "text" | "photo" | "document" | "voice";
  mediaFileId?: string;
  caption?: string;
}

// ── Constants ─────────────────────────────────────────────────

const CONTEXT_WINDOW_MAX = 20;   // messages kept in live context
const STATE_KEY          = "session_state";
const MEMORY_FLUSH_SIZE  = 5;    // flush D1 every N new chunks

// ── Durable Object ────────────────────────────────────────────

export class SessionDurableObject {
  private state: DurableObjectState;
  private env: Env;
  private storage: DurableObjectStorage;

  // In-memory session (reconstructed from DO storage on cold start)
  private session!: SessionState;
  private memoryBuffer: ContextMessage[] = [];
  private initialized = false;

  constructor(state: DurableObjectState, env: Env) {
    this.state  = state;
    this.env    = env;
    this.storage = state.storage;
  }

  // ── Lifecycle ────────────────────────────────────────────────

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    const stored = await this.storage.get<SessionState>(STATE_KEY);
    if (stored) {
      this.session = stored;
    } else {
      // cold start — will be properly seeded on first handleMessage call
      this.session = {
        chatId: "",
        agentName: this.env.AGENT_DEFAULT ?? "CodeClaw",
        contextWindow: [],
        meta: {},
        lastActiveAt: Date.now(),
        createdAt: Date.now(),
      };
    }
    this.initialized = true;
  }

  private async persistState(): Promise<void> {
    this.session.lastActiveAt = Date.now();
    await this.storage.put(STATE_KEY, this.session);
  }

  // ── HTTP Router (DO fetch) ───────────────────────────────────

  async fetch(request: Request): Promise<Response> {
    await this.ensureInitialized();

    const url      = new URL(request.url);
    const pathname = url.pathname;

    try {
      if (request.method === "POST" && pathname === "/message") {
        return this.handleMessage(request);
      }
      if (request.method === "GET" && pathname === "/state") {
        return this.handleGetState();
      }
      if (request.method === "POST" && pathname === "/agent") {
        return this.handleSetAgent(request);
      }
      if (request.method === "DELETE" && pathname === "/memory") {
        return this.handleClearMemory();
      }
      if (request.method === "GET" && pathname === "/memory") {
        return this.handleGetMemory();
      }
      return new Response("Not Found", { status: 404 });
    } catch (err) {
      console.error("[SessionDO] fetch error:", err);
      return new Response(
        JSON.stringify({ error: (err as Error).message }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  // ── /message — main entry point ──────────────────────────────

  private async handleMessage(request: Request): Promise<Response> {
    const msg = await request.json<IncomingMessage>();

    // Seed session on first message
    if (!this.session.chatId) {
      this.session.chatId    = msg.chatId;
      this.session.userId    = msg.fromUserId;
      this.session.username  = msg.fromUsername;
      this.session.createdAt = Date.now();
      await this.syncSessionToD1(msg.chatId);
    }

    // Dedup: check update_id in D1
    const dup = await this.env.DB
      .prepare("SELECT id FROM messages WHERE update_id = ?")
      .bind(msg.updateId)
      .first();
    if (dup) {
      return new Response(JSON.stringify({ status: "duplicate" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Log inbound message
    await this.logMessage(msg, "in");

    // Build user context message
    const userText = msg.text ?? msg.caption ?? "[media]";
    const userCtx: ContextMessage = {
      role: "user",
      content: userText,
      timestamp: Date.now(),
    };
    this.appendToContext(userCtx);

    // ── Stream response back via TransformStream ──
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();

    // Fire-and-forget the agent exec loop; stream chunks to response
    this.runAgentLoop(msg, userText, writer).catch((err) => {
      console.error("[SessionDO] agent loop error:", err);
      writer.close();
    });

    return new Response(readable, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Session-ChatId": this.session.chatId,
      },
    });
  }

  // ── Agent Exec Loop ──────────────────────────────────────────

  private async runAgentLoop(
    msg: IncomingMessage,
    userText: string,
    writer: WritableStreamDefaultWriter<Uint8Array>
  ): Promise<void> {
    const enc = new TextEncoder();

    try {
      // 1. Build context: SOUL.md + AGENTS.md + memory RAG + context window
      const context = await this.buildContext(userText);

      // 2. Call Anthropic API (streaming)
      const anthropicMessages = this.buildAnthropicMessages(context, userText);
      const systemPrompt      = await this.buildSystemPrompt();

      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key":         this.env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "Content-Type":      "application/json",
        },
        body: JSON.stringify({
          model:      this.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514",
          max_tokens: parseInt(this.env.MAX_TOKENS ?? "4096", 10),
          system:     systemPrompt,
          stream:     true,
          tools:      this.buildToolDefinitions(),
          messages:   anthropicMessages,
        }),
      });

      if (!response.ok || !response.body) {
        throw new Error(`Anthropic API error: ${response.status}`);
      }

      // 3. Process SSE stream from Anthropic
      let fullReply = "";
      let toolUse: { id: string; name: string; input: Record<string, unknown> } | null = null;
      const reader = response.body.getReader();
      const dec    = new TextDecoder();

      outer: while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk  = dec.decode(value, { stream: true });
        const events = chunk.split("\n\n").filter(Boolean);

        for (const evt of events) {
          const dataLine = evt.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          const raw = dataLine.slice(6).trim();
          if (raw === "[DONE]") break outer;

          let parsed: AnthropicStreamEvent;
          try {
            parsed = JSON.parse(raw);
          } catch {
            continue;
          }

          // Text delta → forward to client
          if (
            parsed.type === "content_block_delta" &&
            parsed.delta?.type === "text_delta"
          ) {
            const text = parsed.delta.text ?? "";
            fullReply += text;
            await writer.write(enc.encode(`data: ${JSON.stringify({ type: "text", text })}\n\n`));
          }

          // Tool use start
          if (parsed.type === "content_block_start" && parsed.content_block?.type === "tool_use") {
            toolUse = {
              id:    parsed.content_block.id,
              name:  parsed.content_block.name,
              input: {},
            };
          }

          // Tool input delta (JSON accumulation)
          if (
            parsed.type === "content_block_delta" &&
            parsed.delta?.type === "input_json_delta" &&
            toolUse
          ) {
            // Accumulate raw JSON string then parse at end
            (toolUse as { _raw?: string })._raw =
              ((toolUse as { _raw?: string })._raw ?? "") + parsed.delta.partial_json;
          }

          // Tool use end → execute skill
          if (parsed.type === "content_block_stop" && toolUse) {
            try {
              toolUse.input = JSON.parse((toolUse as { _raw?: string })._raw ?? "{}");
            } catch {
              toolUse.input = {};
            }
            const toolResult = await this.executeSkill(toolUse.name, toolUse.input, msg.chatId);
            await writer.write(
              enc.encode(
                `data: ${JSON.stringify({ type: "tool_result", name: toolUse.name, result: toolResult })}\n\n`
              )
            );
            // Log tool call
            await this.logToolCall(
              msg.chatId,
              this.session.agentName,
              toolUse.name,
              toolUse.input,
              toolResult
            );
            fullReply += `\n[Tool: ${toolUse.name}]\n${JSON.stringify(toolResult, null, 2)}`;
            toolUse = null;
          }

          // Message stop
          if (parsed.type === "message_stop") break outer;
        }
      }

      // 4. Persist assistant reply to memory
      const assistantCtx: ContextMessage = {
        role: "assistant",
        content: fullReply,
        timestamp: Date.now(),
      };
      this.appendToContext(assistantCtx);
      this.memoryBuffer.push(userCtx as ContextMessage, assistantCtx);

      if (this.memoryBuffer.length >= MEMORY_FLUSH_SIZE) {
        await this.flushMemoryToD1();
      }

      // 5. Send final via Telegram (non-streaming fallback)
      if (fullReply.trim()) {
        await this.sendTelegramMessage(msg.chatId, fullReply);
        await this.logMessage(
          { ...msg, text: fullReply, contentType: "text" },
          "out"
        );
      }

      // 6. Persist state
      await this.persistState();

      await writer.write(enc.encode(`data: ${JSON.stringify({ type: "done" })}\n\n`));
    } finally {
      await writer.close();
    }
  }

  // ── Context Builder ──────────────────────────────────────────

  private async buildContext(userText: string): Promise<ContextualMemory> {
    const agentName = this.session.agentName;

    // Fetch SOUL.md + AGENTS.md from R2
    const soulKey   = `workspaces/${agentName}/SOUL.md`;
    const agentsKey = `workspaces/${agentName}/AGENTS.md`;

    const [soulObj, agentsObj] = await Promise.all([
      this.env.R2.get(soulKey).catch(() => null),
      this.env.R2.get(agentsKey).catch(() => null),
    ]);

    const soulMd   = soulObj   ? await soulObj.text()   : "";
    const agentsMd = agentsObj ? await agentsObj.text() : "";

    // Fetch recent memory from D1 (simple recency — Phase 3 adds vector RAG)
    const limit = parseInt(this.env.MEMORY_CHUNK_LIMIT ?? "20", 10);
    const memRows = await this.env.DB
      .prepare(
        `SELECT role, content FROM memory
         WHERE session_id = ? AND agent_name = ?
         ORDER BY created_at DESC LIMIT ?`
      )
      .bind(this.session.chatId, agentName, limit)
      .all<{ role: string; content: string }>();

    const memChunks = (memRows.results ?? []).reverse();

    return { soulMd, agentsMd, memChunks };
  }

  private async buildSystemPrompt(): Promise<string> {
    const agentName = this.session.agentName;
    const agentRow  = await this.env.DB
      .prepare("SELECT system_prompt, description FROM agents WHERE name = ?")
      .bind(agentName)
      .first<{ system_prompt: string | null; description: string }>();

    if (agentRow?.system_prompt) return agentRow.system_prompt;

    return `You are ${agentName}, a powerful AI agent operating inside SLC LAW — a serverless Cloudflare Workers-based multi-agent framework (OpenClaw clone).

${agentRow?.description ?? ""}

You have access to skills (tools) and can read/write files in your R2 workspace.
Always think step-by-step. Use tools when needed. Be concise in Telegram replies.
Current UTC: ${new Date().toISOString()}
Session chat_id: ${this.session.chatId}`;
  }

  private buildAnthropicMessages(
    ctx: ContextualMemory,
    userText: string
  ): AnthropicMessage[] {
    const msgs: AnthropicMessage[] = [];

    // Inject workspace context as a system-style user message
    if (ctx.soulMd || ctx.agentsMd) {
      msgs.push({
        role: "user",
        content: [
          ctx.soulMd   ? `<soul>\n${ctx.soulMd}\n</soul>`   : "",
          ctx.agentsMd ? `<agents>\n${ctx.agentsMd}\n</agents>` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      });
      msgs.push({ role: "assistant", content: "Understood. I have loaded my workspace context." });
    }

    // Past memory chunks
    for (const chunk of ctx.memChunks) {
      msgs.push({ role: chunk.role as "user" | "assistant", content: chunk.content });
    }

    // Live context window (dedup with memory)
    for (const m of this.session.contextWindow.slice(-CONTEXT_WINDOW_MAX)) {
      msgs.push({ role: m.role === "system" ? "user" : m.role, content: m.content });
    }

    // Current user message (already in contextWindow, but ensure it's last)
    // Remove duplicate if already appended by context window
    if (msgs[msgs.length - 1]?.content !== userText) {
      msgs.push({ role: "user", content: userText });
    }

    return msgs;
  }

  private buildToolDefinitions(): AnthropicTool[] {
    return [
      {
        name: "fs_read",
        description: "Read a file from the agent's R2 workspace. Returns text content.",
        input_schema: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path relative to workspace root, e.g. 'src/index.ts'" },
          },
          required: ["path"],
        },
      },
      {
        name: "fs_write",
        description: "Write or overwrite a file in the agent's R2 workspace.",
        input_schema: {
          type: "object",
          properties: {
            path:    { type: "string", description: "File path relative to workspace root" },
            content: { type: "string", description: "Full file content to write" },
          },
          required: ["path", "content"],
        },
      },
      {
        name: "fs_list",
        description: "List files in a directory of the agent's R2 workspace.",
        input_schema: {
          type: "object",
          properties: {
            prefix: { type: "string", description: "Directory prefix to list, e.g. 'src/'" },
          },
          required: [],
        },
      },
      {
        name: "sessions_send",
        description: "Send a Telegram message to a chat_id (for sub-agent notifications).",
        input_schema: {
          type: "object",
          properties: {
            chat_id: { type: "string" },
            text:    { type: "string" },
            parse_mode: { type: "string", enum: ["Markdown", "HTML", "MarkdownV2"], description: "optional" },
          },
          required: ["chat_id", "text"],
        },
      },
      {
        name: "sub_agent",
        description: "Delegate a task to a named sub-agent (PlanBot, TestBot, ReviewBot).",
        input_schema: {
          type: "object",
          properties: {
            agent:   { type: "string", description: "Agent name, e.g. 'PlanBot'" },
            task:    { type: "string", description: "Task description / prompt for the sub-agent" },
            context: { type: "string", description: "Additional context to pass" },
          },
          required: ["agent", "task"],
        },
      },
      {
        name: "memory_search",
        description: "Search past memory chunks for relevant context.",
        input_schema: {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
    ];
  }

  // ── Skill Executor ───────────────────────────────────────────

  private async executeSkill(
    name: string,
    input: Record<string, unknown>,
    chatId: string
  ): Promise<unknown> {
    const agentName = this.session.agentName;
    const prefix    = `workspaces/${agentName}/`;

    switch (name) {
      case "fs_read": {
        const key = prefix + (input.path as string).replace(/^\//, "");
        const obj = await this.env.R2.get(key);
        if (!obj) return { error: `File not found: ${input.path}` };
        return { content: await obj.text() };
      }

      case "fs_write": {
        const key     = prefix + (input.path as string).replace(/^\//, "");
        const content = input.content as string;
        await this.env.R2.put(key, content, {
          httpMetadata: { contentType: "text/plain" },
        });
        // Update manifest in D1
        await this.env.DB
          .prepare(
            `INSERT INTO workspace_files (agent_name, r2_key, filename, size_bytes, updated_at)
             VALUES (?, ?, ?, ?, datetime('now'))
             ON CONFLICT(r2_key) DO UPDATE SET size_bytes=excluded.size_bytes, updated_at=excluded.updated_at`
          )
          .bind(agentName, key, input.path as string, content.length)
          .run();
        return { ok: true, key };
      }

      case "fs_list": {
        const listPrefix = prefix + ((input.prefix as string) ?? "");
        const listed     = await this.env.R2.list({ prefix: listPrefix, limit: 100 });
        return {
          files: listed.objects.map((o) => ({
            key:  o.key.replace(prefix, ""),
            size: o.size,
          })),
        };
      }

      case "sessions_send": {
        const res = await this.sendTelegramMessage(
          (input.chat_id as string) ?? chatId,
          input.text as string,
          (input.parse_mode as string) ?? "Markdown"
        );
        return { ok: res };
      }

      case "sub_agent": {
        // Forward to AgentDO with a new session context
        const subName   = input.agent as string;
        const subDoId   = this.env.AGENT_DO.idFromName(`${chatId}:${subName}`);
        const subDo     = this.env.AGENT_DO.get(subDoId);
        const subRes    = await subDo.fetch("https://agent/task", {
          method: "POST",
          body: JSON.stringify({
            parentAgent: agentName,
            agentName:   subName,
            chatId,
            task:    input.task,
            context: input.context ?? "",
          }),
          headers: { "Content-Type": "application/json" },
        });
        const subText = await subRes.text();
        return { result: subText };
      }

      case "memory_search": {
        const query = input.query as string;
        const limit = (input.limit as number) ?? 10;
        // Simple LIKE search (Phase 3 replaces with vector embeddings)
        const rows = await this.env.DB
          .prepare(
            `SELECT role, content, created_at FROM memory
             WHERE session_id = ? AND content LIKE ? LIMIT ?`
          )
          .bind(chatId, `%${query}%`, limit)
          .all<{ role: string; content: string; created_at: string }>();
        return { chunks: rows.results ?? [] };
      }

      default:
        return { error: `Unknown skill: ${name}` };
    }
  }

  // ── Context Window Helpers ───────────────────────────────────

  private appendToContext(msg: ContextMessage): void {
    this.session.contextWindow.push(msg);
    if (this.session.contextWindow.length > CONTEXT_WINDOW_MAX * 2) {
      // Trim oldest, keeping system msgs
      this.session.contextWindow = this.session.contextWindow.slice(-CONTEXT_WINDOW_MAX);
    }
  }

  // ── D1 Flush Helpers ─────────────────────────────────────────

  private async flushMemoryToD1(): Promise<void> {
    if (this.memoryBuffer.length === 0) return;
    const stmts = this.memoryBuffer.map((m) =>
      this.env.DB
        .prepare(
          `INSERT INTO memory (session_id, agent_name, role, content, token_est)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(
          this.session.chatId,
          this.session.agentName,
          m.role,
          m.content,
          Math.ceil(m.content.length / 4)
        )
    );
    await this.env.DB.batch(stmts);
    this.memoryBuffer = [];
  }

  private async syncSessionToD1(chatId: string): Promise<void> {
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
      .run();
  }

  private async logMessage(msg: IncomingMessage, direction: "in" | "out"): Promise<void> {
    await this.env.DB
      .prepare(
        `INSERT OR IGNORE INTO messages
           (update_id, chat_id, message_id, from_user_id, from_username, direction, content_type, text_content)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        msg.updateId,
        msg.chatId,
        msg.messageId,
        msg.fromUserId ?? null,
        msg.fromUsername ?? null,
        direction,
        msg.contentType,
        direction === "in" ? (msg.text ?? msg.caption ?? null) : (msg.text ?? null)
      )
      .run();
  }

  private async logToolCall(
    sessionId: string,
    agentName: string,
    skillName: string,
    input: unknown,
    output: unknown
  ): Promise<void> {
    await this.env.DB
      .prepare(
        `INSERT INTO tool_calls (session_id, agent_name, skill_name, input_json, output_json)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(sessionId, agentName, skillName, JSON.stringify(input), JSON.stringify(output))
      .run();
  }

  // ── Telegram Helper ──────────────────────────────────────────

  private async sendTelegramMessage(
    chatId: string,
    text: string,
    parseMode = "Markdown"
  ): Promise<boolean> {
    const url = `${this.env.TELEGRAM_API_URL}/bot${this.env.TELEGRAM_BOT_TOKEN}/sendMessage`;
    // Telegram limit: 4096 chars per message
    const chunks = splitText(text, 4000);
    for (const chunk of chunks) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: chunk, parse_mode: parseMode }),
      });
      if (!res.ok) {
        console.error("[SessionDO] Telegram sendMessage failed:", await res.text());
      }
    }
    return true;
  }

  // ── State / Memory HTTP Handlers ─────────────────────────────

  private handleGetState(): Response {
    return new Response(JSON.stringify(this.session), {
      headers: { "Content-Type": "application/json" },
    });
  }

  private async handleSetAgent(request: Request): Promise<Response> {
    const { agentName } = await request.json<{ agentName: string }>();
    this.session.agentName = agentName;
    await this.persistState();
    await this.syncSessionToD1(this.session.chatId);
    return new Response(JSON.stringify({ ok: true, agentName }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  private async handleClearMemory(): Promise<Response> {
    this.session.contextWindow = [];
    this.memoryBuffer          = [];
    await this.persistState();
    await this.env.DB
      .prepare("DELETE FROM memory WHERE session_id = ?")
      .bind(this.session.chatId)
      .run();
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  private async handleGetMemory(): Promise<Response> {
    const rows = await this.env.DB
      .prepare("SELECT role, content, created_at FROM memory WHERE session_id = ? ORDER BY created_at DESC LIMIT 50")
      .bind(this.session.chatId)
      .all<{ role: string; content: string; created_at: string }>();
    return new Response(JSON.stringify({ memory: rows.results ?? [] }), {
      headers: { "Content-Type": "application/json" },
    });
  }
}

// ── AgentDurableObject (sub-agent stub — Phase 4 expands) ────

export class AgentDurableObject {
  private state: DurableObjectState;
  private env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env   = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/task") {
      return this.handleTask(request);
    }
    return new Response("Not Found", { status: 404 });
  }

  private async handleTask(request: Request): Promise<Response> {
    const body = await request.json<{
      parentAgent: string;
      agentName: string;
      chatId: string;
      task: string;
      context: string;
    }>();

    // Fetch agent config
    const agentRow = await this.env.DB
      .prepare("SELECT * FROM agents WHERE name = ?")
      .bind(body.agentName)
      .first<{ system_prompt?: string; description?: string; model?: string; max_tokens?: number }>();

    const systemPrompt =
      agentRow?.system_prompt ??
      `You are ${body.agentName}, a sub-agent of ${body.parentAgent} inside SLC LAW.
${agentRow?.description ?? ""}
Complete the given task and return your result concisely.`;

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key":         this.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "Content-Type":      "application/json",
      },
      body: JSON.stringify({
        model:      agentRow?.model ?? this.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514",
        max_tokens: agentRow?.max_tokens ?? 2048,
        system:     systemPrompt,
        messages: [
          {
            role: "user",
            content: body.context
              ? `Context:\n${body.context}\n\nTask:\n${body.task}`
              : body.task,
          },
        ],
      }),
    });

    const data = await response.json<{ content: Array<{ type: string; text?: string }> }>();
    const text = data.content
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("\n");

    return new Response(text, { status: 200 });
  }
}

// ── Utilities ─────────────────────────────────────────────────

function splitText(text: string, maxLen: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += maxLen) {
    chunks.push(text.slice(i, i + maxLen));
  }
  return chunks;
}

// ── Internal Types ────────────────────────────────────────────

interface ContextualMemory {
  soulMd:    string;
  agentsMd:  string;
  memChunks: Array<{ role: string; content: string }>;
}

interface AnthropicMessage {
  role:    "user" | "assistant";
  content: string;
}

interface AnthropicTool {
  name:         string;
  description:  string;
  input_schema: {
    type: "object";
    properties: Record<string, { type: string; description?: string; enum?: string[] }>;
    required?: string[];
  };
}

interface AnthropicStreamEvent {
  type: string;
  delta?: {
    type:         string;
    text?:        string;
    partial_json?: string;
  };
  content_block?: {
    type: string;
    id:   string;
    name: string;
  };
}
