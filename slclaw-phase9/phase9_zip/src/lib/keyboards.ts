// ============================================================
// SLC LAW — Inline Keyboard Builder (Phase 5)
// src/lib/keyboards.ts
//
// Builds Telegram InlineKeyboardMarkup for:
//   - Agent switcher
//   - Skill quick-launch
//   - Flow confirmation
//   - Paginated file browser
//   - Yes/No confirm dialogs
// ============================================================

// ── Types ─────────────────────────────────────────────────────

export interface InlineKeyboardButton {
  text:           string;
  callback_data?: string;
  url?:           string;
}

export type InlineKeyboardRow    = InlineKeyboardButton[];
export type InlineKeyboardMarkup = { inline_keyboard: InlineKeyboardRow[] };

// ── Callback data format: "action:param1:param2" ─────────────
// Max 64 bytes per button per Telegram spec.

// ── Agent Switcher ────────────────────────────────────────────

export function agentSwitcherKeyboard(currentAgent: string): InlineKeyboardMarkup {
  const agents = ["CodeClaw", "PlanBot", "TestBot", "ReviewBot"];
  const row: InlineKeyboardRow = agents.map((a) => ({
    text:          a === currentAgent ? `✅ ${a}` : a,
    callback_data: `agent:${a}`,
  }));
  return { inline_keyboard: [row] };
}

// ── Skill Quick-Launch ────────────────────────────────────────

export function skillQuickLaunchKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "📄 List files",    callback_data: "skill:fs_list" },
        { text: "🔍 Search memory", callback_data: "skill:memory_search" },
      ],
      [
        { text: "🌐 Fetch URL",     callback_data: "skill:browser_fetch" },
        { text: "⚡ Run code",      callback_data: "skill:code_exec" },
      ],
      [
        { text: "📊 Memory stats",  callback_data: "skill:memory_stats" },
        { text: "🗜️ Compact",       callback_data: "action:compact" },
      ],
    ],
  };
}

// ── Flow Confirmation ─────────────────────────────────────────

export function flowConfirmKeyboard(task: string, agents: string[]): InlineKeyboardMarkup {
  const agentStr = agents.join(",");
  // Truncate task to keep callback_data under 64 bytes
  const taskSlug = task.slice(0, 20).replace(/\s+/g, "_");
  return {
    inline_keyboard: [
      [
        { text: `▶️ Run (${agents.join("→")})`, callback_data: `flow:${agentStr}:${taskSlug}` },
        { text: "❌ Cancel",                    callback_data: "action:cancel" },
      ],
    ],
  };
}

// ── Yes/No Confirm ────────────────────────────────────────────

export function confirmKeyboard(action: string, label: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [[
      { text: `✅ Yes — ${label}`, callback_data: `confirm:${action}` },
      { text: "❌ No",             callback_data: "action:cancel"      },
    ]],
  };
}

// ── File Browser ──────────────────────────────────────────────

export interface FileBrowserPage {
  files:     Array<{ path: string; size: number }>;
  prefix:    string;
  page:      number;
  pageSize:  number;
  totalFiles: number;
}

export function fileBrowserKeyboard(page: FileBrowserPage): InlineKeyboardMarkup {
  const { files, prefix, page: p, pageSize, totalFiles } = page;
  const rows: InlineKeyboardRow[] = [];

  // File buttons (max 8 shown)
  const shown = files.slice(0, 8);
  for (const f of shown) {
    const name = f.path.split("/").pop() ?? f.path;
    const kb   = Math.round(f.size / 1024);
    rows.push([{
      text:          `📄 ${name} (${kb}KB)`,
      callback_data: `file:read:${f.path}`.slice(0, 64),
    }]);
  }

  // Pagination row
  const totalPages = Math.ceil(totalFiles / pageSize);
  if (totalPages > 1) {
    const nav: InlineKeyboardButton[] = [];
    if (p > 0) nav.push({ text: "◀ Prev", callback_data: `file:page:${prefix}:${p - 1}`.slice(0, 64) });
    nav.push({ text: `${p + 1}/${totalPages}`, callback_data: "noop" });
    if (p < totalPages - 1) nav.push({ text: "Next ▶", callback_data: `file:page:${prefix}:${p + 1}`.slice(0, 64) });
    rows.push(nav);
  }

  // Close button
  rows.push([{ text: "✖ Close", callback_data: "action:cancel" }]);

  return { inline_keyboard: rows };
}

// ── Review Result Keyboard ────────────────────────────────────

export function reviewResultKeyboard(r2Key: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [[
      { text: "📋 Full report",   callback_data: `file:read:${r2Key}`.slice(0, 64) },
      { text: "✅ Approve",       callback_data: "review:approve"  },
      { text: "🔁 Re-review",     callback_data: "review:redo"     },
    ]],
  };
}

// ── Parse callback_data ───────────────────────────────────────

export interface ParsedCallback {
  action:  string;
  params:  string[];
}

export function parseCallbackData(data: string): ParsedCallback {
  const parts  = data.split(":");
  const action = parts[0] ?? "";
  const params = parts.slice(1);
  return { action, params };
}
