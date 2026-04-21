// ============================================================
// SLC LAW — Gateway Worker (Phase 5)
// src/index.ts
// Phase 5: callback_query, media preprocessing, keyboards
// ============================================================

import { SessionDurableObject, AgentDurableObject, Env } from "./durable-objects/session.do";
import { handleCallbackQuery, TelegramCallbackQuery }     from "./lib/callback-handler";
import { agentSwitcherKeyboard, skillQuickLaunchKeyboard, fileBrowserKeyboard } from "./lib/keyboards";
import { handleTelegramMedia }                            from "./lib/media-handler";

export { SessionDurableObject, AgentDurableObject };

const COMMANDS: Record<string, string> = {
  "/start":   "Greet + show menu.",
  "/help":    "Show all commands.",
  "/agents":  "Interactive agent switcher keyboard.",
  "/menu":    "Skill quick-launch keyboard.",
  "/agent":   "Switch agent. Usage: /agent <n>",
  "/skills":  "List skills.",
  "/memory":  "Show recent memory.",
  "/forget":  "Clear session memory.",
  "/status":  "Session state + agent switcher.",
  "/stats":   "Memory stats + token budget.",
  "/compact": "Manual memory compaction.",
  "/flow":    "Multi-agent flow. Usage: /flow <Agent1,Agent2> <task>",
  "/ls":      "Browse workspace files. Usage: /ls [prefix]",
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url); const path = url.pathname;
    if (path === "/api/health" && request.method === "GET") return json({ status: "ok", version: "5.0.0-slclaw", ts: Date.now() });
    if (path === "/api/set-webhook" && request.method === "POST") return handleSetWebhook(request, env, url);
    if (path.startsWith("/api/session/")) return handleAdminSession(request, env, path);
    if (path === "/api/gateway" && request.method === "POST") return handleWebhook(request, env, ctx);
    return new Response("Not Found", { status: 404 });
  },
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCron(event, env));
  },
};

async function handleWebhook(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const secret = req.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (env.TELEGRAM_SECRET_TOKEN && secret !== env.TELEGRAM_SECRET_TOKEN) return new Response("Unauthorized", { status: 401 });
  let update: TelegramUpdate;
  try { update = await req.json<TelegramUpdate>(); } catch { return new Response("Bad Request", { status: 400 }); }
  ctx.waitUntil(processUpdate(update, env));
  return new Response("OK", { status: 200 });
}

async function processUpdate(update: TelegramUpdate, env: Env): Promise<void> {
  // Callback queries (inline button presses)
  if (update.callback_query) {
    await handleCallbackQuery(update.callback_query as TelegramCallbackQuery, {
      DB: env.DB, R2: env.R2, SESSION_DO: env.SESSION_DO,
      TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN, TELEGRAM_API_URL: env.TELEGRAM_API_URL,
    });
    return;
  }

  const msg = update.message ?? update.edited_message;
  if (!msg) return;
  const chatId  = String(msg.chat.id);
  const textRaw = msg.text ?? msg.caption ?? "";

  // Inline commands (no LLM, no /flow)
  if (textRaw.startsWith("/") && !textRaw.startsWith("/flow")) {
    const handled = await handleCommand(textRaw, chatId, env);
    if (handled) return;
  }

  // Media preprocessing: download + describe/transcribe, then forward as text to SessionDO
  let overrideText: string | undefined = msg.text;
  if (msg.photo || msg.document || msg.voice) {
    const mediaType = msg.photo ? "photo" : msg.document ? "document" : "voice";
    const fileId    = msg.photo ? msg.photo[msg.photo.length-1]!.file_id : msg.document ? msg.document.file_id : msg.voice!.file_id;
    try {
      const r = await handleTelegramMedia(fileId, mediaType, msg.caption, chatId, {
        MEDIA: env.MEDIA, R2: env.R2,
        TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN, TELEGRAM_API_URL: env.TELEGRAM_API_URL,
        ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY, ANTHROPIC_MODEL: env.ANTHROPIC_MODEL,
      });
      overrideText = r.textForLLM;
    } catch (err) {
      console.error("[Gateway] media error:", err);
      overrideText = msg.caption ?? `[${mediaType}]`;
    }
  }

  const normalized = normalizeMsg(msg, update.update_id, chatId, overrideText);
  if (!normalized) return;

  try {
    await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(normalized),
    });
  } catch (err) {
    console.error("[Gateway] DO error:", err);
    await tg(env, chatId, "⚠️ Error. Please try again.");
  }
}

async function handleCommand(text: string, chatId: string, env: Env): Promise<boolean> {
  const [cmd, ...args] = text.split(/\s+/);
  const stub = () => env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));

  switch (cmd?.toLowerCase()) {
    case "/start":
      await tgKb(env, chatId, "🦞 *SLC LAW v5*\nCodeClaw + PlanBot · TestBot · ReviewBot\n\nSend any message to begin.", skillQuickLaunchKeyboard());
      return true;
    case "/help":
      await tg(env, chatId, "*Commands:*\n\n" + Object.entries(COMMANDS).map(([c,d]) => `${c} — ${d}`).join("\n"));
      return true;
    case "/agents": {
      const s = await (await stub().fetch("https://session/state")).json<{ agentName: string }>().catch(() => ({ agentName: "CodeClaw" }));
      await tgKb(env, chatId, "Select agent:", agentSwitcherKeyboard(s.agentName));
      return true;
    }
    case "/menu":
      await tgKb(env, chatId, "⚡ Quick actions:", skillQuickLaunchKeyboard());
      return true;
    case "/ls": {
      const prefix = args.join("/").replace(/^\//, "") || "workspaces/CodeClaw/";
      const l = await env.R2.list({ prefix, limit: 50 });
      const files = l.objects.map((o) => ({ path: o.key, size: o.size }));
      if (!files.length) { await tg(env, chatId, `No files at \`${prefix}\``); return true; }
      await tgKb(env, chatId, `📁 *${prefix}* (${files.length})`, fileBrowserKeyboard({ files, prefix, page: 0, pageSize: 8, totalFiles: files.length }));
      return true;
    }
    case "/agent": {
      if (!args[0]) { const s = await (await stub().fetch("https://session/state")).json<{ agentName: string }>().catch(() => ({ agentName: "CodeClaw" })); await tgKb(env, chatId, "Select:", agentSwitcherKeyboard(s.agentName)); return true; }
      await stub().fetch("https://session/agent", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentName: args[0] }) });
      await tg(env, chatId, `✅ Switched to *${args[0]}*`);
      return true;
    }
    case "/forget":
      await stub().fetch("https://session/memory", { method: "DELETE" });
      await tg(env, chatId, "🗑️ Memory cleared.");
      return true;
    case "/memory": {
      const r = await (await stub().fetch("https://session/memory")).json<{ memory: Array<{ role: string; content: string }> }>();
      const c = (r.memory ?? []).slice(0, 5);
      await tg(env, chatId, c.length ? `*Memory:*\n\n${c.map((x) => `*[${x.role}]* ${x.content.slice(0,80)}…`).join("\n\n")}` : "No memory.");
      return true;
    }
    case "/status": {
      const s = await (await stub().fetch("https://session/state")).json<{ agentName: string; contextWindow: unknown[]; lastActiveAt: number }>();
      await tgKb(env, chatId, `*Status*\nAgent: *${s.agentName}*\nContext: ${s.contextWindow?.length ?? 0} msgs\nLast: ${new Date(s.lastActiveAt ?? 0).toISOString()}`, agentSwitcherKeyboard(s.agentName));
      return true;
    }
    case "/stats": {
      const d = await (await stub().fetch("https://session/stats")).json<{ memory: { totalChunks: number; totalTokensEst: number; avgImportance: number }; tokens: { totalEstimate: number; maxBudget: number; headroom: number } }>();
      await tg(env, chatId, `*Memory*\nChunks: ${d.memory?.totalChunks??0}\nTokens: ${d.memory?.totalTokensEst??0}\nImportance: ${(d.memory?.avgImportance??0).toFixed(2)}\n\n*Budget*\nUsed: ${d.tokens?.totalEstimate??0}/${d.tokens?.maxBudget??12000}\nHeadroom: ${d.tokens?.headroom??0}`);
      return true;
    }
    case "/compact": {
      const d = await (await stub().fetch("https://session/compact", { method: "POST" })).json<{ summarised: number; archived: number }>();
      await tg(env, chatId, `🗜️ Done: ${d.summarised??0} summarised, ${d.archived??0} archived.`);
      return true;
    }
    case "/skills": {
      const r = await env.DB.prepare("SELECT name,description FROM skills WHERE active=1 ORDER BY name").all<{ name: string; description: string }>();
      await tg(env, chatId, `*Skills:*\n\n${(r.results??[]).map((s) => `• *${s.name}*: ${s.description}`).join("\n") || "None."}`);
      return true;
    }
    default: return false;
  }
}

function normalizeMsg(msg: TelegramMessage, updateId: number, chatId: string, textOverride?: string): NMsg | null {
  const fromUserId = String(msg.from?.id ?? ""); const fromUsername = msg.from?.username ?? ""; const messageId = msg.message_id;
  if (msg.text)     return { updateId, chatId, messageId, fromUserId, fromUsername, text: msg.text,     contentType: "text" };
  if (msg.photo)    return { updateId, chatId, messageId, fromUserId, fromUsername, text: textOverride, contentType: "photo",    mediaFileId: msg.photo[msg.photo.length-1]?.file_id, caption: msg.caption };
  if (msg.document) return { updateId, chatId, messageId, fromUserId, fromUsername, text: textOverride, contentType: "document", mediaFileId: msg.document.file_id, caption: msg.caption };
  if (msg.voice)    return { updateId, chatId, messageId, fromUserId, fromUsername, text: textOverride, contentType: "voice",    mediaFileId: msg.voice.file_id };
  return null;
}

async function handleAdminSession(req: Request, env: Env, path: string): Promise<Response> {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ") || auth.slice(7) !== env.TELEGRAM_SECRET_TOKEN) return new Response("Unauthorized", { status: 401 });
  const parts = path.replace("/api/session/", "").split("/"); const chatId = parts[0]!; const action = parts[1];
  const stub  = env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));
  if (action === "memory") { if (req.method === "DELETE") return stub.fetch("https://session/memory", { method: "DELETE" }); if (req.method === "GET") return stub.fetch("https://session/memory"); }
  if (!action && req.method === "GET") return stub.fetch("https://session/state");
  return new Response("Not Found", { status: 404 });
}

async function handleSetWebhook(req: Request, env: Env, url: URL): Promise<Response> {
  const body = await req.json<{ webhook_url?: string }>().catch(() => ({} as Record<string, string>));
  const wh   = (body as { webhook_url?: string }).webhook_url ?? `https://${url.hostname}/api/gateway`;
  const res  = await fetch(`${env.TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: wh, secret_token: env.TELEGRAM_SECRET_TOKEN, allowed_updates: ["message", "edited_message", "callback_query"] }) });
  return json(await res.json());
}

async function runCron(event: ScheduledEvent, env: Env): Promise<void> {
  if (event.cron === "*/15 * * * *") {
    const rows = await env.DB.prepare("SELECT session_id FROM memory WHERE r2_key IS NULL GROUP BY session_id HAVING COUNT(*) > 50").all<{ session_id: string }>();
    for (const r of rows.results ?? []) env.SESSION_DO.get(env.SESSION_DO.idFromName(r.session_id)).fetch("https://session/compact", { method: "POST" }).catch(() => {});
  }
}

function json(d: unknown, s = 200): Response { return new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } }); }
async function tg(env: Env, c: string, t: string, m = "Markdown"): Promise<void> { await fetch(`${env.TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: c, text: t.slice(0,4000), parse_mode: m }) }).catch(() => {}); }
async function tgKb(env: Env, c: string, t: string, kb: object, m = "Markdown"): Promise<void> { await fetch(`${env.TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: c, text: t.slice(0,4000), parse_mode: m, reply_markup: kb }) }).catch(() => {}); }

interface TelegramUpdate { update_id: number; message?: TelegramMessage; edited_message?: TelegramMessage; callback_query?: { id: string; from: { id: number; username?: string }; message?: { message_id: number; chat: { id: number } }; data?: string; chat_instance: string; }; }
interface TelegramMessage { message_id: number; from?: { id: number; username?: string }; chat: { id: number; type: string }; text?: string; caption?: string; photo?: Array<{ file_id: string }>; document?: { file_id: string }; voice?: { file_id: string }; }
interface NMsg { updateId: number; chatId: string; messageId: number; fromUserId: string; fromUsername: string; text?: string; contentType: "text"|"photo"|"document"|"voice"; mediaFileId?: string; caption?: string; }
