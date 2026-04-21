// ============================================================
// SLC LAW — Gateway Worker
// src/index.ts  (main Worker entry point)
//
// Handles:
//   POST /api/gateway        ← Telegram webhook
//   GET  /api/health         ← health check
//   POST /api/set-webhook    ← register webhook with Telegram
//   GET  /api/session/:id    ← admin: session state
//   DELETE /api/session/:id/memory ← admin: clear memory
// ============================================================

import { SessionDurableObject, AgentDurableObject, Env } from "./durable-objects/session.do";

// Re-export DO classes so wrangler can wire them
export { SessionDurableObject, AgentDurableObject };

// ── Command Router ────────────────────────────────────────────

const COMMANDS: Record<string, string> = {
  "/start":    "Greet the user and explain SLC LAW capabilities.",
  "/agent":    "Switch active agent. Usage: /agent <name>  (CodeClaw|PlanBot|TestBot|ReviewBot)",
  "/memory":   "Show recent memory chunks for this session.",
  "/forget":   "Clear all memory for this session.",
  "/skills":   "List available skills/tools for the current agent.",
  "/status":   "Show current session state and agent config.",
  "/help":     "Show all available commands.",
};

// ── Main Worker Export ────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url  = new URL(request.url);
    const path = url.pathname;

    // ── Health ──
    if (path === "/api/health" && request.method === "GET") {
      return json({ status: "ok", version: "1.0.0-slclaw", ts: Date.now() });
    }

    // ── Set Webhook (admin) ──
    if (path === "/api/set-webhook" && request.method === "POST") {
      return handleSetWebhook(request, env, url);
    }

    // ── Admin: session state ──
    if (path.startsWith("/api/session/")) {
      return handleAdminSession(request, env, path);
    }

    // ── Telegram Webhook ──
    if (path === "/api/gateway" && request.method === "POST") {
      return handleTelegramWebhook(request, env, ctx);
    }

    return new Response("Not Found", { status: 404 });
  },

  // ── Cron Handler ────────────────────────────────────────────
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCronTasks(event, env));
  },
};

// ── Telegram Webhook Handler ──────────────────────────────────

async function handleTelegramWebhook(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  // 1. Verify Telegram secret token
  const secretHeader = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (env.TELEGRAM_SECRET_TOKEN && secretHeader !== env.TELEGRAM_SECRET_TOKEN) {
    return new Response("Unauthorized", { status: 401 });
  }

  let update: TelegramUpdate;
  try {
    update = await request.json<TelegramUpdate>();
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  // 2. Respond to Telegram immediately (200 OK) — process async
  ctx.waitUntil(processUpdate(update, env));
  return new Response("OK", { status: 200 });
}

// ── Update Processor ──────────────────────────────────────────

async function processUpdate(update: TelegramUpdate, env: Env): Promise<void> {
  const msg = update.message ?? update.edited_message;
  if (!msg) return; // ignore non-message updates (inline queries etc. — Phase 3)

  const chatId    = String(msg.chat.id);
  const fromUser  = msg.from;
  const updateId  = update.update_id;

  // ── Normalize message ──
  const normalized = normalizeMessage(msg, updateId, chatId);
  if (!normalized) return;

  // ── Command handling (pre-LLM) ──
  const textRaw = msg.text ?? msg.caption ?? "";
  if (textRaw.startsWith("/")) {
    const handled = await handleCommand(textRaw, chatId, env);
    if (handled) return;
  }

  // ── Route to SessionDO ──
  const doId = env.SESSION_DO.idFromName(chatId);
  const doStub = env.SESSION_DO.get(doId);

  try {
    await doStub.fetch("https://session/message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(normalized),
    });
  } catch (err) {
    console.error("[Gateway] SessionDO error:", err);
    await sendTelegram(env, chatId, "⚠️ An error occurred. Please try again.");
  }
}

// ── Command Handler ───────────────────────────────────────────

async function handleCommand(
  text: string,
  chatId: string,
  env: Env
): Promise<boolean> {
  const [cmd, ...args] = text.split(/\s+/);

  switch (cmd.toLowerCase()) {
    case "/start":
      await sendTelegram(env, chatId,
        `🦞 *SLC LAW — Serverless OpenClaw* activated!\n\n` +
        `I am *CodeClaw*, your AI coding agent.\n` +
        `Sub-agents available: PlanBot, TestBot, ReviewBot.\n\n` +
        `Type anything to begin. Use /help for commands.`
      );
      return true;

    case "/help":
      const helpText = Object.entries(COMMANDS)
        .map(([c, d]) => `${c} — ${d}`)
        .join("\n");
      await sendTelegram(env, chatId, `*SLC LAW Commands:*\n\n${helpText}`);
      return true;

    case "/agent": {
      const agentName = args[0];
      if (!agentName) {
        await sendTelegram(env, chatId, "Usage: /agent <name>\nAvailable: CodeClaw, PlanBot, TestBot, ReviewBot");
        return true;
      }
      const doId   = env.SESSION_DO.idFromName(chatId);
      const doStub = env.SESSION_DO.get(doId);
      await doStub.fetch("https://session/agent", {
        method: "POST",
        body: JSON.stringify({ agentName }),
        headers: { "Content-Type": "application/json" },
      });
      await sendTelegram(env, chatId, `✅ Switched to agent: *${agentName}*`);
      return true;
    }

    case "/forget": {
      const doId   = env.SESSION_DO.idFromName(chatId);
      const doStub = env.SESSION_DO.get(doId);
      await doStub.fetch("https://session/memory", { method: "DELETE" });
      await sendTelegram(env, chatId, "🗑️ Memory cleared for this session.");
      return true;
    }

    case "/memory": {
      const doId   = env.SESSION_DO.idFromName(chatId);
      const doStub = env.SESSION_DO.get(doId);
      const res    = await doStub.fetch("https://session/memory", { method: "GET" });
      const data   = await res.json<{ memory: Array<{ role: string; content: string; created_at: string }> }>();
      const chunks = data.memory.slice(0, 5);
      if (chunks.length === 0) {
        await sendTelegram(env, chatId, "No memory chunks found.");
      } else {
        const preview = chunks
          .map((c) => `*[${c.role}]* ${c.content.slice(0, 80)}…`)
          .join("\n\n");
        await sendTelegram(env, chatId, `*Recent Memory (last 5):*\n\n${preview}`);
      }
      return true;
    }

    case "/status": {
      const doId   = env.SESSION_DO.idFromName(chatId);
      const doStub = env.SESSION_DO.get(doId);
      const res    = await doStub.fetch("https://session/state", { method: "GET" });
      const state  = await res.json<{ agentName: string; contextWindow: unknown[]; lastActiveAt: number }>();
      await sendTelegram(env, chatId,
        `*Session Status*\n` +
        `Agent: ${state.agentName}\n` +
        `Context window: ${state.contextWindow?.length ?? 0} messages\n` +
        `Last active: ${new Date(state.lastActiveAt ?? 0).toISOString()}`
      );
      return true;
    }

    case "/skills": {
      const rows = await env.DB
        .prepare("SELECT name, description FROM skills WHERE active = 1")
        .all<{ name: string; description: string }>();
      const list = (rows.results ?? [])
        .map((s) => `• *${s.name}*: ${s.description}`)
        .join("\n");
      await sendTelegram(env, chatId, `*Available Skills:*\n\n${list}`);
      return true;
    }

    default:
      return false; // not a recognised command → pass to LLM
  }
}

// ── Message Normalizer ────────────────────────────────────────

function normalizeMessage(
  msg: TelegramMessage,
  updateId: number,
  chatId: string
): NormalizedMessage | null {
  const fromUserId  = String(msg.from?.id ?? "");
  const fromUsername = msg.from?.username ?? "";
  const messageId   = msg.message_id;

  if (msg.text) {
    return {
      updateId,
      chatId,
      messageId,
      fromUserId,
      fromUsername,
      text: msg.text,
      contentType: "text",
    };
  }

  if (msg.photo) {
    const largest = msg.photo[msg.photo.length - 1];
    return {
      updateId,
      chatId,
      messageId,
      fromUserId,
      fromUsername,
      contentType: "photo",
      mediaFileId: largest.file_id,
      caption: msg.caption,
    };
  }

  if (msg.document) {
    return {
      updateId,
      chatId,
      messageId,
      fromUserId,
      fromUsername,
      contentType: "document",
      mediaFileId: msg.document.file_id,
      caption: msg.caption,
    };
  }

  if (msg.voice) {
    return {
      updateId,
      chatId,
      messageId,
      fromUserId,
      fromUsername,
      contentType: "voice",
      mediaFileId: msg.voice.file_id,
    };
  }

  return null; // unsupported type
}

// ── Admin Session Handler ─────────────────────────────────────

async function handleAdminSession(
  request: Request,
  env: Env,
  path: string
): Promise<Response> {
  // Simple token auth for admin endpoints
  const authHeader = request.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ") || authHeader.slice(7) !== env.TELEGRAM_SECRET_TOKEN) {
    return new Response("Unauthorized", { status: 401 });
  }

  const parts  = path.replace("/api/session/", "").split("/");
  const chatId = parts[0];
  const action = parts[1]; // "memory" | undefined

  const doId   = env.SESSION_DO.idFromName(chatId);
  const doStub = env.SESSION_DO.get(doId);

  if (action === "memory") {
    if (request.method === "DELETE") {
      const res = await doStub.fetch("https://session/memory", { method: "DELETE" });
      return res;
    }
    if (request.method === "GET") {
      const res = await doStub.fetch("https://session/memory", { method: "GET" });
      return res;
    }
  }

  if (!action && request.method === "GET") {
    const res = await doStub.fetch("https://session/state", { method: "GET" });
    return res;
  }

  return new Response("Not Found", { status: 404 });
}

// ── Set Webhook ───────────────────────────────────────────────

async function handleSetWebhook(
  request: Request,
  env: Env,
  url: URL
): Promise<Response> {
  const body       = await request.json<{ webhook_url?: string }>().catch(() => ({}));
  const webhookUrl = body.webhook_url ??
    `https://${url.hostname}/api/gateway`;

  const tgUrl = `${env.TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`;
  const res   = await fetch(tgUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url:          webhookUrl,
      secret_token: env.TELEGRAM_SECRET_TOKEN,
      allowed_updates: ["message", "edited_message", "callback_query"],
    }),
  });

  const data = await res.json();
  return json(data);
}

// ── Cron Tasks ────────────────────────────────────────────────

async function runCronTasks(event: ScheduledEvent, env: Env): Promise<void> {
  const cron = event.cron;
  console.log(`[Cron] Triggered: ${cron}`);

  if (cron === "*/15 * * * *") {
    // Memory compaction: offload old low-importance chunks to R2
    await compactMemory(env);
  }

  if (cron === "0 * * * *") {
    // Hourly: sync D1 session timestamps, GC orphaned R2 objects (Phase 3)
    console.log("[Cron] Hourly tasks placeholder");
  }
}

async function compactMemory(env: Env): Promise<void> {
  const threshold = 50;
  // Find sessions with > threshold chunks
  const rows = await env.DB
    .prepare(
      `SELECT session_id, COUNT(*) as cnt FROM memory
       GROUP BY session_id HAVING cnt > ?`
    )
    .bind(threshold)
    .all<{ session_id: string; cnt: number }>();

  for (const row of rows.results ?? []) {
    // Get oldest low-importance chunks
    const old = await env.DB
      .prepare(
        `SELECT id, role, content FROM memory
         WHERE session_id = ? AND importance < 0.6
         ORDER BY created_at ASC LIMIT 20`
      )
      .bind(row.session_id)
      .all<{ id: number; role: string; content: string }>();

    if (!old.results?.length) continue;

    // Offload to R2 as a Markdown archive
    const archiveKey = `archives/${row.session_id}/${Date.now()}.md`;
    const archiveMd  = old.results
      .map((c) => `**[${c.role}]**\n${c.content}`)
      .join("\n\n---\n\n");
    await env.R2.put(archiveKey, archiveMd);

    // Delete from D1
    const ids = old.results.map((c) => c.id);
    await env.DB
      .prepare(`DELETE FROM memory WHERE id IN (${ids.join(",")})`)
      .run();

    console.log(`[Compaction] Archived ${ids.length} chunks for session ${row.session_id}`);
  }
}

// ── Utilities ─────────────────────────────────────────────────

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function sendTelegram(
  env: Env,
  chatId: string,
  text: string,
  parseMode = "Markdown"
): Promise<void> {
  const url = `${env.TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: parseMode }),
  });
}

// ── Telegram Types ────────────────────────────────────────────

interface TelegramUpdate {
  update_id:      number;
  message?:       TelegramMessage;
  edited_message?: TelegramMessage;
}

interface TelegramMessage {
  message_id: number;
  from?: {
    id:        number;
    username?: string;
    first_name?: string;
  };
  chat: {
    id:   number;
    type: string;
  };
  text?:     string;
  caption?:  string;
  photo?:    Array<{ file_id: string; file_size?: number }>;
  document?: { file_id: string; file_name?: string };
  voice?:    { file_id: string; duration?: number };
}

interface NormalizedMessage {
  updateId:     number;
  chatId:       string;
  messageId:    number;
  fromUserId:   string;
  fromUsername: string;
  text?:        string;
  contentType:  "text" | "photo" | "document" | "voice";
  mediaFileId?: string;
  caption?:     string;
}
