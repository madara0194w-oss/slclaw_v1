// ============================================================
// SLC LAW — Gateway Worker (Phase 8)
// src/index.ts
// Phase 8: multi-bot routing, observability, webhooks
// ============================================================

import { SessionDurableObject, AgentDurableObject, Env } from "./durable-objects/session.do";
import { handleCallbackQuery, TelegramCallbackQuery }     from "./lib/callback-handler";
import { agentSwitcherKeyboard, skillQuickLaunchKeyboard, fileBrowserKeyboard } from "./lib/keyboards";
import { handleTelegramMedia }                            from "./lib/media-handler";
import { ObservabilityDashboard }                        from "./lib/observability";
import { WebhookDelivery }                               from "./lib/webhook-delivery";
import { BotManager }                                     from "./lib/multi-bot";

export { SessionDurableObject, AgentDurableObject };

// ── Main Export ───────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url); const path = url.pathname;
    if (path === "/api/health" && request.method === "GET")
      return json({ status: "ok", version: "8.0.0-slclaw", ts: Date.now() });
    if (path === "/api/set-webhook" && request.method === "POST") return handleSetWebhook(request, env, url);
    if (path.match(/^\/api\/bot\/[^/]+\/gateway$/) && request.method === "POST") return handleBotWebhook(request, env, ctx, path);
    if (path.match(/^\/api\/bot\/[^/]+\/set-webhook$/) && request.method === "POST") return handleBotSetWebhook(request, env, url);
    if (path === "/api/bots" && request.method === "GET") return handleBotsAdmin(request, env);
    if (path.startsWith("/api/session/")) return handleAdminSession(request, env, path);
    if (path === "/api/gateway" && request.method === "POST") return handleWebhook(request, env, ctx);
    return new Response("Not Found", { status: 404 });
  },
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCron(event, env));
  },
};

// ── Webhook handlers ──────────────────────────────────────────

async function handleWebhook(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const secret = req.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (env.TELEGRAM_SECRET_TOKEN && secret !== env.TELEGRAM_SECRET_TOKEN) return new Response("Unauthorized", { status: 401 });
  let u: TgUpdate; try { u = await req.json<TgUpdate>(); } catch { return new Response("Bad Request", { status: 400 }); }
  ctx.waitUntil(processUpdate(u, env, "default"));
  return new Response("OK", { status: 200 });
}

async function handleBotWebhook(req: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  const botId = path.split("/")[3]!;
  const mgr   = new BotManager({ DB: env.DB, SESSION_DO: env.SESSION_DO });
  const bot   = await mgr.getBot(botId);
  if (!bot) return new Response("Bot not found", { status: 404 });
  const secret = req.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (secret !== bot.secretToken) return new Response("Unauthorized", { status: 401 });
  let u: TgUpdate; try { u = await req.json<TgUpdate>(); } catch { return new Response("Bad Request", { status: 400 }); }
  const botEnv: Env = { ...env, TELEGRAM_BOT_TOKEN: bot.token, AGENT_DEFAULT: bot.defaultAgent };
  ctx.waitUntil(processUpdate(u, botEnv, botId));
  return new Response("OK", { status: 200 });
}

async function handleBotSetWebhook(req: Request, env: Env, url: URL): Promise<Response> {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ") || auth.slice(7) !== env.TELEGRAM_SECRET_TOKEN) return new Response("Unauthorized", { status: 401 });
  const botId = url.pathname.split("/")[3]!;
  const mgr   = new BotManager({ DB: env.DB, SESSION_DO: env.SESSION_DO });
  const bot   = await mgr.getBot(botId);
  if (!bot) return json({ error: "Bot not found" }, 404);
  const workerUrl = "https://" + url.hostname;
  const ok = await mgr.setWebhook(bot, workerUrl);
  return json({ botId, ok, webhookUrl: workerUrl + bot.webhookPath });
}

async function handleBotsAdmin(req: Request, env: Env): Promise<Response> {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ") || auth.slice(7) !== env.TELEGRAM_SECRET_TOKEN) return new Response("Unauthorized", { status: 401 });
  const mgr  = new BotManager({ DB: env.DB, SESSION_DO: env.SESSION_DO });
  const bots = await mgr.listBots();
  return json(bots.map((b) => ({ ...b, token: "..." + b.tokenHint })));
}

// ── Update processor ──────────────────────────────────────────

async function processUpdate(u: TgUpdate, env: Env, botId: string): Promise<void> {
  if (u.callback_query) {
    await handleCallbackQuery(u.callback_query as TelegramCallbackQuery, {
      DB: env.DB, R2: env.R2, SESSION_DO: env.SESSION_DO,
      TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN, TELEGRAM_API_URL: env.TELEGRAM_API_URL,
    });
    return;
  }
  const msg = u.message ?? u.edited_message;
  if (!msg) return;
  const chatId  = String(msg.chat.id);
  const textRaw = msg.text ?? msg.caption ?? "";

  logBotEvent(env, botId, chatId, "message.in", null, { text: textRaw.slice(0, 100) }).catch(() => {});

  if (textRaw.startsWith("/") && !textRaw.startsWith("/flow")) {
    const handled = await handleCommand(textRaw, chatId, env, botId);
    if (handled) return;
  }

  let overrideText: string | undefined = msg.text;
  if (msg.photo || msg.document || msg.voice) {
    const mediaType = msg.photo ? "photo" : msg.document ? "document" : "voice";
    const fileId    = msg.photo ? msg.photo[msg.photo.length-1]!.file_id : msg.document ? msg.document.file_id : msg.voice!.file_id;
    try {
      const r = await handleTelegramMedia(fileId, mediaType, msg.caption, chatId, {
        MEDIA: env.MEDIA, R2: env.R2, TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
        TELEGRAM_API_URL: env.TELEGRAM_API_URL, ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY, ANTHROPIC_MODEL: env.ANTHROPIC_MODEL,
      });
      overrideText = r.textForLLM;
    } catch { overrideText = msg.caption ?? "[media]"; }
  }

  const normalized = normMsg(msg, u.update_id, chatId, overrideText);
  if (!normalized) return;

  const doName = botId === "default" ? chatId : (botId + ":" + chatId);
  try {
    await env.SESSION_DO.get(env.SESSION_DO.idFromName(doName)).fetch("https://session/message", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(normalized),
    });
    const wh = new WebhookDelivery({ DB: env.DB });
    wh.dispatch("message.in", chatId, env.AGENT_DEFAULT ?? "CodeClaw", { text: textRaw.slice(0, 500) }).catch(() => {});
  } catch (err) {
    console.error("[Gateway] DO error:", err);
    await tg(env, chatId, "Error. Please try again.");
  }
}

// ── Command handler ───────────────────────────────────────────

async function handleCommand(text: string, chatId: string, env: Env, botId: string): Promise<boolean> {
  const [cmd, ...args] = text.split(/\s+/);
  const doName = botId === "default" ? chatId : (botId + ":" + chatId);
  const stub   = () => env.SESSION_DO.get(env.SESSION_DO.idFromName(doName));
  const fwd    = () => stub().fetch("https://session/message", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text, contentType: "text" }) });

  switch (cmd?.toLowerCase()) {
    case "/start":   await tgKb(env, chatId, "🦞 *SLC LAW v8*\nCodeClaw + PlanBot · TestBot · ReviewBot\nSend any message to begin.", skillQuickLaunchKeyboard()); return true;
    case "/help":    await tg(env, chatId, "*Commands:*\n\n/start /help /agents /menu /agent /skills /memory /forget /status /stats /compact /flow /ls /edit /save /diff /close /push /pr /git /vault /rl /cache /dashboard /webhooks /bots"); return true;
    case "/agents":  { const s = await stub().fetch("https://session/state").then((r) => r.json<{ agentName: string }>()).catch(() => ({ agentName: "CodeClaw" })); await tgKb(env, chatId, "Select agent:", agentSwitcherKeyboard(s.agentName)); return true; }
    case "/menu":    await tgKb(env, chatId, "Quick actions:", skillQuickLaunchKeyboard()); return true;
    case "/ls":      { const prefix = args.join("/").replace(/^\//, "") || "workspaces/CodeClaw/"; const l = await env.R2.list({ prefix, limit: 50 }); const files = l.objects.map((o) => ({ path: o.key, size: o.size })); if (!files.length) { await tg(env, chatId, "No files at " + prefix); return true; } await tgKb(env, chatId, "Files in " + prefix, fileBrowserKeyboard({ files, prefix, page: 0, pageSize: 8, totalFiles: files.length })); return true; }
    case "/agent":   { if (!args[0]) { const s = await stub().fetch("https://session/state").then((r) => r.json<{ agentName: string }>()).catch(() => ({ agentName: "CodeClaw" })); await tgKb(env, chatId, "Select:", agentSwitcherKeyboard(s.agentName)); return true; } await stub().fetch("https://session/agent", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentName: args[0] }) }); await tg(env, chatId, "Switched to *" + args[0] + "*"); return true; }
    case "/forget":  await stub().fetch("https://session/memory", { method: "DELETE" }); await tg(env, chatId, "Memory cleared."); return true;
    case "/memory":  { const r = await stub().fetch("https://session/memory").then((r) => r.json<{ memory: Array<{ role: string; content: string }> }>()); const c = (r.memory ?? []).slice(0, 5); await tg(env, chatId, c.length ? "*Memory:*\n\n" + c.map((x) => "[" + x.role + "] " + x.content.slice(0,80)).join("\n\n") : "No memory."); return true; }
    case "/status":  { const s = await stub().fetch("https://session/state").then((r) => r.json<{ agentName: string; contextWindow: unknown[]; lastActiveAt: number }>()); await tgKb(env, chatId, "*Status*\nAgent: *" + s.agentName + "*\nContext: " + (s.contextWindow?.length ?? 0) + " msgs", agentSwitcherKeyboard(s.agentName)); return true; }
    case "/stats":   { const d = await stub().fetch("https://session/stats").then((r) => r.json<{ memory: { totalChunks: number }; tokens: { totalEstimate: number; maxBudget: number } }>()); await tg(env, chatId, "*Memory*\nChunks: " + (d.memory?.totalChunks ?? 0) + "\n\n*Budget*\nUsed: " + (d.tokens?.totalEstimate ?? 0) + "/" + (d.tokens?.maxBudget ?? 12000)); return true; }
    case "/compact": { const d = await stub().fetch("https://session/compact", { method: "POST" }).then((r) => r.json<{ summarised: number }>()); await tg(env, chatId, "Compacted " + (d.summarised ?? 0) + " chunks."); return true; }
    case "/skills":  { const r = await env.DB.prepare("SELECT name,description FROM skills WHERE active=1 ORDER BY name").all<{ name: string; description: string }>(); await tg(env, chatId, "*Skills:*\n\n" + (r.results ?? []).map((s) => "* " + s.name + "*: " + s.description).join("\n")); return true; }

    // Phase 6 — editor + git (forward to agent loop)
    case "/edit": case "/save": case "/diff": case "/close": case "/push": case "/pr": case "/git":
      await fwd(); return true;

    // Phase 7 — vault
    case "/vault": {
      const sub = args[0] ?? "list";
      if (sub === "list") {
        const rows = await env.DB.prepare("SELECT name,hint,expires_at FROM secrets WHERE chat_id=? ORDER BY name").bind(chatId).all<{ name: string; hint: string; expires_at: string | null }>();
        const list = rows.results ?? [];
        await tg(env, chatId, list.length ? "Vault (" + list.length + "):\n\n" + list.map((s) => "* " + s.name + "* (..."+s.hint+")").join("\n") : "No secrets.");
        return true;
      }
      await fwd(); return true;
    }
    case "/rl": {
      const hits = await env.DB.prepare("SELECT skill,action,created_at FROM rate_limit_hits WHERE chat_id=? ORDER BY created_at DESC LIMIT 10").bind(chatId).all<{ skill: string; action: string }>();
      await tg(env, chatId, "*Rate Limits*\n\n" + ((hits.results ?? []).length ? (hits.results ?? []).map((h) => "* " + (h.skill ?? "global") + "* -> " + h.action).join("\n") : "No hits."));
      return true;
    }
    case "/cache": {
      if ((args[0] ?? "stats") === "stats") { const p = await env.DB.prepare("SELECT cache_type,ttl_sec FROM kv_cache_policies WHERE active=1").all<{ cache_type: string; ttl_sec: number }>(); await tg(env, chatId, "*Cache Policies:*\n\n" + (p.results ?? []).map((x) => "* " + x.cache_type + "*: " + x.ttl_sec + "s").join("\n")); return true; }
      await fwd(); return true;
    }

    // Phase 8 — dashboard + webhooks + bots
    case "/dashboard": {
      const hours = args[0] ? parseInt(args[0], 10) : 24;
      await tg(env, chatId, "Building dashboard...");
      try {
        const dash = new ObservabilityDashboard({ DB: env.DB, CACHE_KV: env.CACHE_KV });
        const data = await dash.buildDashboard(chatId, isNaN(hours) ? 24 : hours);
        await tg(env, chatId, ObservabilityDashboard.formatForTelegram(data));
      } catch (err) { await tg(env, chatId, "Dashboard error: " + (err as Error).message); }
      return true;
    }
    case "/webhooks": {
      const sub = args[0] ?? "list";
      const wh  = new WebhookDelivery({ DB: env.DB });
      if (sub === "list") { const hooks = await wh.listHooks(chatId); await tg(env, chatId, hooks.length ? "*Webhooks (" + hooks.length + "):*\n\n" + hooks.map((h) => "* " + h.url + "*\nEvents: " + h.events.join(", ")).join("\n\n") : "No webhooks."); return true; }
      if (sub === "add")  { const [,wurl,wsecret,...evts] = args; if (!wurl || !wsecret) { await tg(env, chatId, "Usage: /webhooks add <url> <secret> [events...]"); return true; } try { await wh.subscribe(chatId, wurl, wsecret, (evts.length ? evts : ["*"]) as never); await tg(env, chatId, "Webhook added: " + wurl); } catch (e) { await tg(env, chatId, "Error: " + (e as Error).message); } return true; }
      if (sub === "remove") { const ok = await wh.unsubscribe(chatId, args[1] ?? ""); await tg(env, chatId, ok ? "Removed." : "Not found."); return true; }
      if (sub === "log")  { const log = await wh.deliveryLog(chatId, 10); const rows = log.results ?? []; await tg(env, chatId, rows.length ? "*Log:*\n\n" + rows.map((r) => r.event + " -> " + r.status + " (" + r.attempts + "x)").join("\n") : "No deliveries."); return true; }
      return true;
    }
    case "/bots": {
      const sub = args[0] ?? "list";
      const mgr = new BotManager({ DB: env.DB, SESSION_DO: env.SESSION_DO });
      if (sub === "list") { const bots = await mgr.listBots(); await tg(env, chatId, bots.length ? "*Bots (" + bots.length + "):*\n\n" + bots.map((b) => "*" + b.name + "* (" + b.id + ")\nAgent: " + b.defaultAgent).join("\n\n") : "No bots registered."); return true; }
      if (sub === "set-webhooks" && args[1]) { const results = await mgr.setAllWebhooks(args[1]); await tg(env, chatId, "*Webhooks set:*\n" + results.map((r) => r.id + ": " + (r.ok ? "ok" : "fail")).join("\n")); return true; }
      await fwd(); return true;
    }

    default: return false;
  }
}

function normMsg(msg: TgMsg, updateId: number, chatId: string, textOverride?: string): NMsg | null {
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
  const body = await req.json<{ webhook_url?: string }>().catch(() => ({} as Record<string,string>));
  const wh   = (body as { webhook_url?: string }).webhook_url ?? ("https://" + url.hostname + "/api/gateway");
  const res  = await fetch(env.TELEGRAM_API_URL + "/bot" + env.TELEGRAM_BOT_TOKEN + "/setWebhook", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: wh, secret_token: env.TELEGRAM_SECRET_TOKEN, allowed_updates: ["message","edited_message","callback_query"] }) });
  return json(await res.json());
}

async function runCron(event: ScheduledEvent, env: Env): Promise<void> {
  const start = Date.now(); let task = "unknown"; let status = "ok"; let detail = "";
  try {
    if (event.cron === "*/15 * * * *") {
      task = "memory_compaction";
      const rows = await env.DB.prepare("SELECT session_id FROM memory WHERE r2_key IS NULL GROUP BY session_id HAVING COUNT(*) > 50").all<{ session_id: string }>();
      for (const r of rows.results ?? []) env.SESSION_DO.get(env.SESSION_DO.idFromName(r.session_id)).fetch("https://session/compact", { method: "POST" }).catch(() => {});
      detail = (rows.results?.length ?? 0) + " sessions";
    }
    if (event.cron === "0 * * * *") {
      task = "hourly";
      if (env.CACHE_KV) { const skills = await env.DB.prepare("SELECT name,description,input_schema FROM skills WHERE active=1").all(); await env.CACHE_KV.put("slclaw:skill_def:all", JSON.stringify(skills.results ?? []), { expirationTtl: 3600 }); }
      const dash = new ObservabilityDashboard({ DB: env.DB, CACHE_KV: env.CACHE_KV });
      const data = await dash.buildDashboard(undefined, 24);
      await env.DB.prepare("INSERT INTO dashboard_snapshots (scope,period_hours,snapshot_json) VALUES ('global',24,?)").bind(JSON.stringify(data)).run().catch(() => {});
      await env.DB.prepare("DELETE FROM webhook_deliveries WHERE created_at < datetime('now','-30 days')").run().catch(() => {});
      detail = "cache+snapshot+prune";
    }
    if (event.cron === "0 0 * * *") {
      task = "daily";
      await env.DB.prepare("DELETE FROM bot_events WHERE created_at < datetime('now','-30 days')").run().catch(() => {});
      await env.DB.prepare("DELETE FROM cron_log WHERE created_at < datetime('now','-7 days')").run().catch(() => {});
    }
  } catch (err) { status = "error"; detail = (err as Error).message; }
  await env.DB.prepare("INSERT INTO cron_log(cron,task,duration_ms,status,detail) VALUES(?,?,?,?,?)").bind(event.cron, task, Date.now()-start, status, detail).run().catch(() => {});
}

async function logBotEvent(env: Env, botId: string, chatId: string, eventType: string, agentName: string | null, payload: unknown): Promise<void> {
  await env.DB.prepare("INSERT INTO bot_events(bot_id,chat_id,event_type,agent_name,payload) VALUES(?,?,?,?,?)").bind(botId, chatId, eventType, agentName, JSON.stringify(payload).slice(0, 2000)).run().catch(() => {});
}

function json(d: unknown, s = 200): Response { return new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } }); }
async function tg(env: Env, c: string, t: string, m = "Markdown"): Promise<void> { await fetch(env.TELEGRAM_API_URL + "/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: c, text: t.slice(0,4000), parse_mode: m }) }).catch(() => {}); }
async function tgKb(env: Env, c: string, t: string, kb: object, m = "Markdown"): Promise<void> { await fetch(env.TELEGRAM_API_URL + "/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: c, text: t.slice(0,4000), parse_mode: m, reply_markup: kb }) }).catch(() => {}); }

interface TgUpdate { update_id: number; message?: TgMsg; edited_message?: TgMsg; callback_query?: { id: string; from: { id: number; username?: string }; message?: { message_id: number; chat: { id: number } }; data?: string; chat_instance: string; }; }
interface TgMsg { message_id: number; from?: { id: number; username?: string }; chat: { id: number; type: string }; text?: string; caption?: string; photo?: Array<{ file_id: string }>; document?: { file_id: string }; voice?: { file_id: string }; }
interface NMsg { updateId: number; chatId: string; messageId: number; fromUserId: string; fromUsername: string; text?: string; contentType: "text"|"photo"|"document"|"voice"; mediaFileId?: string; caption?: string; }
