// ============================================================
// SLC LAW — Conversation Exporter
// src/lib/conversation-export.ts
//
// Phase 9: Exports full conversation history for a chat_id
// in multiple formats: JSON, Markdown, CSV, HTML.
//
// Data sources:
//   - messages (D1): inbound + outbound Telegram messages
//   - memory (D1): agent memory chunks with importance scores
//   - tool_calls (D1): every skill invocation log
//   - routing_events (D1): agent switch history
//   - file_diffs (D1): file edit history
// ============================================================

export interface ExportEnv {
  DB: D1Database;
}

export type ExportFormat = "json" | "markdown" | "csv" | "html";

export interface ExportData {
  chatId:        string;
  exportedAt:    string;
  messages:      MessageRow[];
  memory:        MemoryRow[];
  toolCalls:     ToolCallRow[];
  routingEvents: RoutingRow[];
  diffs:         DiffRow[];
}

interface MessageRow {
  direction:    string;
  content_type: string;
  text_content: string | null;
  created_at:   string;
  from_username: string | null;
}

interface MemoryRow {
  role:       string;
  content:    string;
  importance: number;
  created_at: string;
}

interface ToolCallRow {
  agent_name:  string;
  skill_name:  string;
  duration_ms: number | null;
  error:       string | null;
  created_at:  string;
}

interface RoutingRow {
  from_agent:  string;
  to_agent:    string;
  route_method: string;
  created_at:  string;
}

interface DiffRow {
  r2_key:       string;
  lines_added:  number;
  lines_removed: number;
  commit_msg:   string | null;
  created_at:   string;
}

// ── Exporter ──────────────────────────────────────────────────

export class ConversationExporter {
  private env: ExportEnv;

  constructor(env: ExportEnv) {
    this.env = env;
  }

  async export(chatId: string, format: ExportFormat = "json"): Promise<string> {
    const data = await this.loadData(chatId);

    switch (format) {
      case "json":     return this.toJSON(data);
      case "markdown": return this.toMarkdown(data);
      case "csv":      return this.toCSV(data);
      case "html":     return this.toHTML(data);
      default:         return this.toJSON(data);
    }
  }

  // ── Data loader ───────────────────────────────────────────

  private async loadData(chatId: string): Promise<ExportData> {
    const [msgs, mem, tools, routes, diffs] = await Promise.all([
      this.env.DB
        .prepare(
          `SELECT direction, content_type, text_content, created_at, from_username
           FROM messages WHERE chat_id=? ORDER BY created_at ASC LIMIT 2000`
        )
        .bind(chatId)
        .all<MessageRow>(),

      this.env.DB
        .prepare(
          `SELECT role, content, importance, created_at
           FROM memory WHERE session_id=? AND r2_key IS NULL
           ORDER BY created_at ASC LIMIT 1000`
        )
        .bind(chatId)
        .all<MemoryRow>(),

      this.env.DB
        .prepare(
          `SELECT agent_name, skill_name, duration_ms, error, created_at
           FROM tool_calls WHERE session_id=? ORDER BY created_at ASC LIMIT 1000`
        )
        .bind(chatId)
        .all<ToolCallRow>(),

      this.env.DB
        .prepare(
          `SELECT from_agent, to_agent, route_method, created_at
           FROM routing_events WHERE session_id=? ORDER BY created_at ASC`
        )
        .bind(chatId)
        .all<RoutingRow>()
        .catch(() => ({ results: [] })),

      this.env.DB
        .prepare(
          `SELECT r2_key, lines_added, lines_removed, commit_msg, created_at
           FROM file_diffs WHERE chat_id=? ORDER BY created_at ASC`
        )
        .bind(chatId)
        .all<DiffRow>()
        .catch(() => ({ results: [] })),
    ]);

    return {
      chatId,
      exportedAt:    new Date().toISOString(),
      messages:      msgs.results   ?? [],
      memory:        mem.results    ?? [],
      toolCalls:     tools.results  ?? [],
      routingEvents: routes.results ?? [],
      diffs:         diffs.results  ?? [],
    };
  }

  // ── JSON ──────────────────────────────────────────────────

  private toJSON(data: ExportData): string {
    return JSON.stringify(data, null, 2);
  }

  // ── Markdown ──────────────────────────────────────────────

  private toMarkdown(data: ExportData): string {
    const lines: string[] = [
      `# Conversation Export — Chat ${data.chatId}`,
      ``,
      `**Exported:** ${data.exportedAt}`,
      `**Messages:** ${data.messages.length}`,
      `**Memory chunks:** ${data.memory.length}`,
      `**Tool calls:** ${data.toolCalls.length}`,
      ``,
      `---`,
      ``,
      `## Messages`,
      ``,
    ];

    for (const m of data.messages) {
      const dir  = m.direction === "in" ? "👤 User" : "🤖 Bot";
      const time = m.created_at.slice(0, 19).replace("T", " ");
      const text = m.text_content ?? `[${m.content_type}]`;
      lines.push(`### ${dir} — ${time}`);
      lines.push(``);
      lines.push(text.slice(0, 2000));
      lines.push(``);
    }

    if (data.toolCalls.length > 0) {
      lines.push(`---`, ``, `## Tool Calls`, ``);
      lines.push(`| Time | Agent | Skill | Duration | Status |`);
      lines.push(`|------|-------|-------|----------|--------|`);
      for (const t of data.toolCalls) {
        const time   = t.created_at.slice(11, 19);
        const status = t.error ? "❌ Error" : "✅ OK";
        lines.push(`| ${time} | ${t.agent_name} | \`${t.skill_name}\` | ${t.duration_ms ?? 0}ms | ${status} |`);
      }
      lines.push(``);
    }

    if (data.routingEvents.length > 0) {
      lines.push(`---`, ``, `## Agent Routing`, ``);
      for (const r of data.routingEvents) {
        lines.push(`- ${r.created_at.slice(11, 19)} — **${r.from_agent}** → **${r.to_agent}** (${r.route_method})`);
      }
      lines.push(``);
    }

    if (data.diffs.length > 0) {
      lines.push(`---`, ``, `## File Edits`, ``);
      for (const d of data.diffs) {
        const file = d.r2_key.split("/").pop() ?? d.r2_key;
        lines.push(`- ${d.created_at.slice(0, 10)} — \`${file}\` +${d.lines_added}/-${d.lines_removed}${d.commit_msg ? ` "${d.commit_msg}"` : ""}`);
      }
    }

    return lines.join("\n");
  }

  // ── CSV ───────────────────────────────────────────────────

  private toCSV(data: ExportData): string {
    const rows: string[] = [
      "timestamp,direction,type,agent,content,skill,duration_ms,error",
    ];

    for (const m of data.messages) {
      rows.push(csvRow([
        m.created_at, m.direction, m.content_type, "",
        m.text_content ?? "", "", "", "",
      ]));
    }

    for (const t of data.toolCalls) {
      rows.push(csvRow([
        t.created_at, "tool", "tool_call", t.agent_name,
        "", t.skill_name, String(t.duration_ms ?? 0), t.error ?? "",
      ]));
    }

    return rows.join("\n");
  }

  // ── HTML ──────────────────────────────────────────────────

  private toHTML(data: ExportData): string {
    const messages = data.messages.map((m) => {
      const isUser = m.direction === "in";
      const time   = m.created_at.slice(11, 19);
      const text   = esc(m.text_content ?? `[${m.content_type}]`).replace(/\n/g, "<br>");
      return `
        <div class="msg ${isUser ? "user" : "bot"}">
          <div class="meta">${isUser ? "👤 User" : "🤖 Bot"} · ${time}</div>
          <div class="bubble">${text}</div>
        </div>`;
    }).join("");

    const toolRows = data.toolCalls.map((t) =>
      `<tr>
        <td>${t.created_at.slice(11, 19)}</td>
        <td>${esc(t.agent_name)}</td>
        <td><code>${esc(t.skill_name)}</code></td>
        <td>${t.duration_ms ?? 0}ms</td>
        <td>${t.error ? `<span class="err">❌ ${esc(t.error.slice(0, 50))}</span>` : "✅"}</td>
      </tr>`
    ).join("");

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Export — ${esc(data.chatId)}</title>
<style>
body{font-family:system-ui,sans-serif;background:#f5f5f5;margin:0;padding:2rem}
.container{max-width:800px;margin:0 auto}
h1{font-size:20px;margin-bottom:.5rem}
.meta-bar{color:#666;font-size:13px;margin-bottom:2rem;padding-bottom:1rem;border-bottom:1px solid #ddd}
.msg{margin-bottom:1rem;display:flex;flex-direction:column}
.msg.user .bubble{background:#0084ff;color:#fff;align-self:flex-end;border-radius:12px 12px 2px 12px}
.msg.bot .bubble{background:#fff;border:1px solid #ddd;align-self:flex-start;border-radius:2px 12px 12px 12px}
.bubble{padding:10px 14px;max-width:80%;font-size:14px;line-height:1.5;white-space:pre-wrap;word-break:break-word}
.meta{font-size:11px;color:#888;margin-bottom:4px}
.msg.user .meta{text-align:right}
h2{margin-top:2rem;font-size:16px;border-bottom:1px solid #ddd;padding-bottom:8px}
table{width:100%;border-collapse:collapse;margin-top:1rem;font-size:13px}
th{background:#eee;text-align:left;padding:8px;border:1px solid #ddd}
td{padding:8px;border:1px solid #ddd}
.err{color:#c00}
code{background:#eee;padding:2px 6px;border-radius:3px;font-size:12px}
</style>
</head>
<body>
<div class="container">
<h1>💬 Conversation Export</h1>
<div class="meta-bar">
  Chat ID: <strong>${esc(data.chatId)}</strong> ·
  Exported: ${esc(data.exportedAt.slice(0, 19).replace("T", " "))} UTC ·
  ${data.messages.length} messages · ${data.toolCalls.length} tool calls
</div>

<h2>Messages</h2>
${messages}

${data.toolCalls.length > 0 ? `
<h2>Tool Calls (${data.toolCalls.length})</h2>
<table>
  <thead><tr><th>Time</th><th>Agent</th><th>Skill</th><th>Duration</th><th>Status</th></tr></thead>
  <tbody>${toolRows}</tbody>
</table>` : ""}
</div>
</body>
</html>`;
  }
}

// ── Utilities ─────────────────────────────────────────────────

function csvRow(fields: string[]): string {
  return fields
    .map((f) => `"${f.replace(/"/g, '""').replace(/\n/g, " ").slice(0, 500)}"`)
    .join(",");
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
