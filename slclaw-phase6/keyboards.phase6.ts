// ============================================================
// SLC LAW — Phase 6 Keyboard Extensions
// src/lib/keyboards.phase6.ts
//
// Additional inline keyboards for:
//   - Editor status (save/diff/close/push)
//   - GitHub PR actions (review, merge, close)
//   - Branch selector
//   - Diff navigation
// Merge these exports into keyboards.ts at deploy time.
// ============================================================

import type { InlineKeyboardMarkup } from "./keyboards";

// ── Editor Controls ───────────────────────────────────────────

export function editorControlKeyboard(
  r2Key:   string,
  isDirty: boolean
): InlineKeyboardMarkup {
  const fileSlug = r2Key.split("/").pop()?.slice(0, 20) ?? r2Key.slice(0, 20);
  return {
    inline_keyboard: [
      [
        { text: isDirty ? "💾 Save*" : "💾 Save",   callback_data: "editor:save"     },
        { text: "📊 Diff",                            callback_data: "editor:diff"     },
        { text: "✖ Close",                            callback_data: "editor:close"    },
      ],
      [
        { text: "⬆️ Push to GitHub",                  callback_data: `gh:push:${r2Key}`.slice(0, 64) },
        { text: "🔀 PR",                               callback_data: "gh:pr_create"                  },
      ],
    ],
  };
}

export function editorSavedKeyboard(
  r2Key:   string,
  hasDiff: boolean
): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        hasDiff
          ? { text: "📄 View diff",      callback_data: "editor:diff:full" }
          : { text: "✅ No changes",      callback_data: "noop"             },
        { text: "⬆️ Push to GitHub",     callback_data: `gh:push:${r2Key}`.slice(0, 64) },
      ],
      [
        { text: "🔀 Create PR",          callback_data: "gh:pr_create" },
        { text: "📁 Continue editing",   callback_data: "editor:reopen"  },
      ],
    ],
  };
}

// ── GitHub PR Actions ─────────────────────────────────────────

export function prActionsKeyboard(
  prNumber: number,
  prUrl:    string
): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "🔗 Open on GitHub", url: prUrl },
        { text: "🤖 ReviewBot",      callback_data: `review:pr:${prNumber}` },
      ],
      [
        { text: "✅ Approve",        callback_data: `pr:approve:${prNumber}` },
        { text: "❌ Close",          callback_data: `pr:close:${prNumber}`   },
      ],
    ],
  };
}

// ── Branch Selector ───────────────────────────────────────────

export function branchSelectorKeyboard(
  branches:      string[],
  currentBranch: string,
  action:        "push" | "pr_head" | "pr_base" = "push"
): InlineKeyboardMarkup {
  const rows = branches.slice(0, 8).map((b) => [{
    text:          b === currentBranch ? `✅ ${b}` : b,
    callback_data: `branch:${action}:${b}`.slice(0, 64),
  }]);
  rows.push([{ text: "➕ New branch", callback_data: "branch:new" }]);
  return { inline_keyboard: rows };
}

// ── Diff Navigation ───────────────────────────────────────────

export function diffNavKeyboard(
  r2Key:    string,
  hunkIdx:  number,
  total:    number
): InlineKeyboardMarkup {
  const prev = Math.max(0, hunkIdx - 1);
  const next = Math.min(total - 1, hunkIdx + 1);
  return {
    inline_keyboard: [[
      hunkIdx > 0
        ? { text: `◀ Hunk ${prev + 1}`, callback_data: `diff:hunk:${r2Key.slice(0,20)}:${prev}` }
        : { text: "◀",                  callback_data: "noop" },
      { text: `${hunkIdx + 1}/${total}`, callback_data: "noop" },
      hunkIdx < total - 1
        ? { text: `Hunk ${next + 1} ▶`,  callback_data: `diff:hunk:${r2Key.slice(0,20)}:${next}` }
        : { text: "▶",                   callback_data: "noop" },
    ]],
  };
}

// ── Commit confirmation ───────────────────────────────────────

export function commitConfirmKeyboard(
  files:   string[],
  branch:  string,
  message: string
): InlineKeyboardMarkup {
  const msgSlug = message.slice(0, 20).replace(/\s+/g, "_");
  return {
    inline_keyboard: [
      [
        { text: `✅ Commit ${files.length} file${files.length !== 1 ? "s" : ""} → ${branch}`,
          callback_data: `gh:confirm_commit:${branch}:${msgSlug}`.slice(0, 64) },
      ],
      [
        { text: "❌ Cancel", callback_data: "action:cancel" },
      ],
    ],
  };
}

// ── Phase 6 callback handler additions ───────────────────────
// (merge into callback-handler.ts)

export const PHASE6_CALLBACK_CASES = `
// ── Editor callbacks ──
case "editor": {
  const sub = params[0];
  if (sub === "save") {
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));
    await stub.fetch("https://session/message", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updateId: Date.now(), chatId, messageId: msgId ?? 0, fromUserId: String(cq.from.id), fromUsername: cq.from.username ?? "", text: "editor_save", contentType: "text" })
    });
    alertText = "Saving…";
  }
  if (sub === "diff") {
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));
    await stub.fetch("https://session/message", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updateId: Date.now(), chatId, messageId: msgId ?? 0, fromUserId: String(cq.from.id), fromUsername: cq.from.username ?? "", text: \`editor_diff\${params[1] === "full" ? " full" : ""}\`, contentType: "text" })
    });
    alertText = "Loading diff…";
  }
  if (sub === "close") {
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));
    await stub.fetch("https://session/message", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updateId: Date.now(), chatId, messageId: msgId ?? 0, fromUserId: String(cq.from.id), fromUsername: cq.from.username ?? "", text: "editor_close", contentType: "text" })
    });
    alertText = "Editor closed";
  }
  break;
}
// ── GitHub callbacks ──
case "gh": {
  const sub = params[0];
  if (sub === "push") {
    const r2Key = params.slice(1).join(":");
    const stub  = env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId));
    await stub.fetch("https://session/message", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updateId: Date.now(), chatId, messageId: msgId ?? 0, fromUserId: String(cq.from.id), fromUsername: cq.from.username ?? "", text: \`github_push \${r2Key}\`, contentType: "text" })
    });
    alertText = "Pushing to GitHub…";
  }
  if (sub === "pr_create") {
    await sendMessage(env, chatId, "To create a PR, send:\\n/pr <head-branch> <title>");
    alertText = "See instructions above";
  }
  break;
}`;
