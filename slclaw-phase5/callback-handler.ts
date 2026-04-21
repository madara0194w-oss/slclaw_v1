// ============================================================
// SLC LAW — Callback Query Handler (Phase 5)
// src/lib/callback-handler.ts
//
// Handles Telegram callback_query updates (inline button presses).
// Routes actions to appropriate responses and answerCallbackQuery.
// ============================================================

import { parseCallbackData, agentSwitcherKeyboard, skillQuickLaunchKeyboard } from "./keyboards";

export interface CallbackEnv {
  DB:                 D1Database;
  R2:                 R2Bucket;
  SESSION_DO:         DurableObjectNamespace;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_API_URL:   string;
}

export interface TelegramCallbackQuery {
  id:           string;
  from:         { id: number; username?: string };
  message?:     { message_id: number; chat: { id: number } };
  data?:        string;
  chat_instance: string;
}

// ── Main Handler ──────────────────────────────────────────────

export async function handleCallbackQuery(
  cq:  TelegramCallbackQuery,
  env: CallbackEnv
): Promise<void> {
  const chatId    = String(cq.message?.chat.id ?? cq.from.id);
  const msgId     = cq.message?.message_id;
  const data      = cq.data ?? "";
  const { action, params } = parseCallbackData(data);

  let alertText = "";

  try {
    switch (action) {
      // ── Agent switch ──────────────────────────────────────
      case "agent": {
        const agentName = params[0] ?? "";
        if (!agentName) { alertText = "Invalid agent"; break; }

        const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));
        await stub.fetch("https://session/agent", {
          method:  "POST",
          headers: { "Content-Type": "application/json" },
          body:    JSON.stringify({ agentName }),
        });

        alertText = `Switched to ${agentName}`;

        // Edit the original message to reflect new selection
        if (msgId) {
          await editMessageReplyMarkup(env, chatId, msgId, agentSwitcherKeyboard(agentName));
        }
        break;
      }

      // ── Skill quick-launch ────────────────────────────────
      case "skill": {
        const skillName = params[0] ?? "";
        alertText = `Launching ${skillName}…`;

        // Send a message that triggers the skill via the agent loop
        const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));
        await stub.fetch("https://session/message", {
          method:  "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            updateId:    Date.now(),
            chatId,
            messageId:   msgId ?? 0,
            fromUserId:  String(cq.from.id),
            fromUsername: cq.from.username ?? "",
            text:        skillCommandText(skillName),
            contentType: "text",
          }),
        });
        break;
      }

      // ── Flow execution ────────────────────────────────────
      case "flow": {
        const agentStr = params[0] ?? "";
        const taskSlug = params.slice(1).join(":").replace(/_/g, " ");
        alertText      = `Starting flow: ${agentStr}`;

        const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));
        await stub.fetch("https://session/message", {
          method:  "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            updateId:    Date.now(),
            chatId,
            messageId:   msgId ?? 0,
            fromUserId:  String(cq.from.id),
            fromUsername: cq.from.username ?? "",
            text:        `/flow ${agentStr} ${taskSlug}`,
            contentType: "text",
          }),
        });
        break;
      }

      // ── File read ─────────────────────────────────────────
      case "file": {
        const subAction = params[0];
        if (subAction === "read") {
          const key = params.slice(1).join(":");
          const obj = await env.R2.get(key);
          if (!obj) { alertText = "File not found"; break; }
          const text = await obj.text();
          const preview = text.slice(0, 3500);
          await sendMessage(env, chatId, `📄 \`${key.split("/").pop()}\`\n\n\`\`\`\n${preview}\n\`\`\``);
          alertText = "File loaded";
        }
        if (subAction === "page") {
          // Re-list with new page — forward as a message
          const prefix = params[1] ?? "";
          const page   = parseInt(params[2] ?? "0", 10);
          const stub   = env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));
          await stub.fetch("https://session/message", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ updateId: Date.now(), chatId, messageId: msgId ?? 0, fromUserId: String(cq.from.id), fromUsername: cq.from.username ?? "", text: `/ls ${prefix} page:${page}`, contentType: "text" }),
          });
        }
        break;
      }

      // ── Memory compaction ─────────────────────────────────
      case "action": {
        const sub = params[0];
        if (sub === "compact") {
          const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));
          const res  = await stub.fetch("https://session/compact", { method: "POST" });
          const d    = await res.json<{ summarised: number }>();
          await sendMessage(env, chatId, `🗜️ Compacted ${d.summarised ?? 0} chunks.`);
          alertText = "Compaction done";
        }
        if (sub === "cancel") {
          alertText = "Cancelled";
          if (msgId) await deleteMessage(env, chatId, msgId);
        }
        break;
      }

      // ── Review actions ────────────────────────────────────
      case "review": {
        if (params[0] === "approve") {
          await sendMessage(env, chatId, "✅ Approved. Ready to deploy.");
          alertText = "Approved";
        }
        if (params[0] === "redo") {
          const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));
          await stub.fetch("https://session/message", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ updateId: Date.now(), chatId, messageId: msgId ?? 0, fromUserId: String(cq.from.id), fromUsername: cq.from.username ?? "", text: "ReviewBot please re-review with stricter security checks", contentType: "text" }),
          });
          alertText = "Re-review started";
        }
        break;
      }

      case "noop":
        alertText = "";
        break;

      default:
        alertText = `Unknown action: ${action}`;
    }
  } catch (err) {
    console.error("[CallbackHandler] error:", err);
    alertText = "Error processing action";
  }

  // Always answer the callback query (required by Telegram)
  await answerCallbackQuery(env, cq.id, alertText);
}

// ── Telegram API Helpers ──────────────────────────────────────

async function answerCallbackQuery(env: CallbackEnv, id: string, text = ""): Promise<void> {
  await fetch(`${env.TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: id, text: text.slice(0, 200), show_alert: false }),
  }).catch(() => {});
}

async function sendMessage(env: CallbackEnv, chatId: string, text: string): Promise<void> {
  await fetch(`${env.TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000), parse_mode: "Markdown" }),
  }).catch(() => {});
}

async function editMessageReplyMarkup(
  env:       CallbackEnv,
  chatId:    string,
  messageId: number,
  markup:    object
): Promise<void> {
  await fetch(`${env.TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/editMessageReplyMarkup`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: markup }),
  }).catch(() => {});
}

async function deleteMessage(env: CallbackEnv, chatId: string, messageId: number): Promise<void> {
  await fetch(`${env.TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/deleteMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
  }).catch(() => {});
}

// ── Skill → text command mapping ──────────────────────────────

function skillCommandText(skill: string): string {
  const MAP: Record<string, string> = {
    fs_list:        "List all files in my workspace",
    memory_search:  "Search my memory for recent important items",
    browser_fetch:  "Fetch the Cloudflare Workers docs at https://developers.cloudflare.com/workers/",
    code_exec:      "Run this JS snippet: console.log('Hello from SLC LAW v4', new Date().toISOString())",
    memory_stats:   "Show memory statistics for this session",
  };
  return MAP[skill] ?? `Use the ${skill} skill`;
}
