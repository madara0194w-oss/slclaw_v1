// ============================================================
// SLC LAW — Workspace File Editor
// src/lib/workspace-editor.ts
//
// Phase 6: per-chat editor state machine.
//
// Flow:
//   open(r2Key)  → loads file, stores snapshot in D1 editor_sessions
//   patch(edits) → applies edit operations, marks dirty
//   save()       → writes to R2, computes diff, records file_diffs row
//   close()      → clears editor session
//
// Edit operations (LLM-addressable):
//   { op: "replace_block", startLine, endLine, newContent }
//   { op: "insert_after",  line, newContent }
//   { op: "delete_lines",  startLine, endLine }
//   { op: "full_replace",  newContent }
//   { op: "patch_hunks",   hunks: [...] }
// ============================================================

import { computeDiff, renderDiffForTelegram, renderDiffSummary } from "./diff-engine";

// ── Types ─────────────────────────────────────────────────────

export interface EditorEnv {
  DB: D1Database;
  R2: R2Bucket;
}

export interface EditorSession {
  chatId:      string;
  r2Key:       string;
  agentName:   string;
  contentSnap: string;
  currentContent: string;
  isDirty:     boolean;
  openedAt:    string;
}

export type EditOp =
  | { op: "replace_block"; startLine: number; endLine: number; newContent: string }
  | { op: "insert_after";  line: number; newContent: string }
  | { op: "delete_lines";  startLine: number; endLine: number }
  | { op: "full_replace";  newContent: string }
  | { op: "append";        newContent: string }
  | { op: "prepend";       newContent: string };

export interface SaveResult {
  r2Key:       string;
  diffSummary: string;
  diffText:    string;
  linesAdded:  number;
  linesRemoved: number;
  beforeSha:   string;
  afterSha:    string;
  unchanged:   boolean;
}

// ── WorkspaceEditor ───────────────────────────────────────────

export class WorkspaceEditor {
  private env: EditorEnv;

  constructor(env: EditorEnv) {
    this.env = env;
  }

  // ── Open ─────────────────────────────────────────────────

  async open(
    chatId:    string,
    r2Key:     string,
    agentName: string
  ): Promise<{ content: string; lineCount: number; size: number; alreadyOpen: boolean }> {
    // Check if already open
    const existing = await this.getSession(chatId);
    if (existing && existing.r2Key === r2Key) {
      return {
        content:      existing.currentContent,
        lineCount:    existing.currentContent.split("\n").length,
        size:         existing.currentContent.length,
        alreadyOpen:  true,
      };
    }

    // Load from R2
    const obj = await this.env.R2.get(r2Key);
    const content = obj ? await obj.text() : "";

    // Upsert editor session in D1
    await this.env.DB
      .prepare(
        `INSERT INTO editor_sessions (chat_id, r2_key, agent_name, content_snap, is_dirty, opened_at)
         VALUES (?, ?, ?, ?, 0, datetime('now'))
         ON CONFLICT(chat_id) DO UPDATE SET
           r2_key       = excluded.r2_key,
           agent_name   = excluded.agent_name,
           content_snap = excluded.content_snap,
           is_dirty     = 0,
           opened_at    = datetime('now'),
           saved_at     = NULL`
      )
      .bind(chatId, r2Key, agentName, content)
      .run();

    // Store live content in DO storage (accessed via session key in D1)
    await this.setLiveContent(chatId, content);

    return {
      content,
      lineCount:   content.split("\n").length,
      size:        content.length,
      alreadyOpen: false,
    };
  }

  // ── Patch (apply edit operations) ────────────────────────

  async patch(
    chatId: string,
    ops:    EditOp[]
  ): Promise<{ newContent: string; lineCount: number; preview: string }> {
    const session = await this.requireSession(chatId);
    let content   = await this.getLiveContent(chatId) ?? session.contentSnap;

    for (const op of ops) {
      content = applyOp(content, op);
    }

    await this.setLiveContent(chatId, content);
    await this.env.DB
      .prepare("UPDATE editor_sessions SET is_dirty = 1 WHERE chat_id = ?")
      .bind(chatId)
      .run();

    const lines  = content.split("\n");
    const prev   = (await this.getLiveContent(chatId)) ?? session.contentSnap;
    const diff   = await computeDiff(session.contentSnap, content, session.r2Key.split("/").pop() ?? "file");
    const preview = diff.isEmpty ? "_(no changes yet)_" : renderDiffForTelegram(diff, 30);

    return { newContent: content, lineCount: lines.length, preview };
  }

  // ── Show diff ─────────────────────────────────────────────

  async diff(chatId: string, full = false): Promise<string> {
    const session = await this.requireSession(chatId);
    const current = await this.getLiveContent(chatId) ?? session.contentSnap;
    const filePath = session.r2Key.split("/").pop() ?? "file";
    const diffResult = await computeDiff(session.contentSnap, current, filePath);

    if (diffResult.isEmpty) return "✅ No changes since file was opened.";
    return renderDiffForTelegram(diffResult, full ? 300 : 60);
  }

  // ── Save ─────────────────────────────────────────────────

  async save(
    chatId:    string,
    agentName: string,
    commitMsg?: string
  ): Promise<SaveResult> {
    const session = await this.requireSession(chatId);
    const content = await this.getLiveContent(chatId) ?? session.contentSnap;
    const filePath = session.r2Key.split("/").pop() ?? "file";

    // Compute diff before writing
    const diffResult = await computeDiff(session.contentSnap, content, filePath);

    if (!diffResult.isEmpty) {
      // Write to R2
      await this.env.R2.put(session.r2Key, content, {
        httpMetadata:   { contentType: inferMime(session.r2Key) },
        customMetadata: { saved_at: new Date().toISOString(), agent: agentName },
      });

      // Record diff in D1
      await this.env.DB
        .prepare(
          `INSERT INTO file_diffs
             (chat_id, r2_key, agent_name, before_sha, after_sha, diff_text, lines_added, lines_removed, commit_msg)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          chatId,
          session.r2Key,
          agentName,
          diffResult.beforeSha,
          diffResult.afterSha,
          diffResult.unified.slice(0, 8192),
          diffResult.stats.linesAdded,
          diffResult.stats.linesRemoved,
          commitMsg ?? null
        )
        .run();

      // Update workspace_files manifest
      await this.env.DB
        .prepare(
          `INSERT INTO workspace_files (agent_name, r2_key, filename, size_bytes, updated_at)
           VALUES (?, ?, ?, ?, datetime('now'))
           ON CONFLICT(r2_key) DO UPDATE SET size_bytes=excluded.size_bytes, updated_at=datetime('now')`
        )
        .bind(agentName, session.r2Key, filePath, content.length)
        .run();
    }

    // Update editor session — new snapshot = saved content
    await this.env.DB
      .prepare(
        "UPDATE editor_sessions SET content_snap=?, is_dirty=0, saved_at=datetime('now') WHERE chat_id=?"
      )
      .bind(content, chatId)
      .run();

    return {
      r2Key:        session.r2Key,
      diffSummary:  renderDiffSummary(diffResult),
      diffText:     diffResult.unified,
      linesAdded:   diffResult.stats.linesAdded,
      linesRemoved: diffResult.stats.linesRemoved,
      beforeSha:    diffResult.beforeSha,
      afterSha:     diffResult.afterSha,
      unchanged:    diffResult.isEmpty,
    };
  }

  // ── Close ─────────────────────────────────────────────────

  async close(chatId: string): Promise<{ wasDirty: boolean }> {
    const session = await this.getSession(chatId);
    const dirty   = session?.isDirty ?? false;
    await this.env.DB
      .prepare("DELETE FROM editor_sessions WHERE chat_id = ?")
      .bind(chatId)
      .run();
    await this.clearLiveContent(chatId);
    return { wasDirty: dirty };
  }

  // ── Status ────────────────────────────────────────────────

  async status(chatId: string): Promise<EditorSession | null> {
    return this.getSession(chatId);
  }

  // ── Diff history ──────────────────────────────────────────

  async diffHistory(
    chatId:  string,
    r2Key?:  string,
    limit    = 10
  ): Promise<Array<{ r2Key: string; linesAdded: number; linesRemoved: number; commitMsg: string | null; createdAt: string; githubSha: string | null }>> {
    const rows = r2Key
      ? await this.env.DB
          .prepare("SELECT r2_key, lines_added, lines_removed, commit_msg, created_at, github_sha FROM file_diffs WHERE chat_id=? AND r2_key=? ORDER BY created_at DESC LIMIT ?")
          .bind(chatId, r2Key, limit)
          .all<{ r2_key: string; lines_added: number; lines_removed: number; commit_msg: string | null; created_at: string; github_sha: string | null }>()
      : await this.env.DB
          .prepare("SELECT r2_key, lines_added, lines_removed, commit_msg, created_at, github_sha FROM file_diffs WHERE chat_id=? ORDER BY created_at DESC LIMIT ?")
          .bind(chatId, limit)
          .all<{ r2_key: string; lines_added: number; lines_removed: number; commit_msg: string | null; created_at: string; github_sha: string | null }>();

    return (rows.results ?? []).map((r) => ({
      r2Key:        r.r2_key,
      linesAdded:   r.lines_added,
      linesRemoved: r.lines_removed,
      commitMsg:    r.commit_msg,
      createdAt:    r.created_at,
      githubSha:    r.github_sha,
    }));
  }

  // ── D1 session helpers ────────────────────────────────────

  private async getSession(chatId: string): Promise<EditorSession | null> {
    const row = await this.env.DB
      .prepare("SELECT * FROM editor_sessions WHERE chat_id = ?")
      .bind(chatId)
      .first<{ chat_id: string; r2_key: string; agent_name: string; content_snap: string; is_dirty: number; opened_at: string }>();
    if (!row) return null;
    const live = await this.getLiveContent(chatId);
    return {
      chatId:         row.chat_id,
      r2Key:          row.r2_key,
      agentName:      row.agent_name,
      contentSnap:    row.content_snap,
      currentContent: live ?? row.content_snap,
      isDirty:        row.is_dirty === 1,
      openedAt:       row.opened_at,
    };
  }

  private async requireSession(chatId: string): Promise<EditorSession> {
    const s = await this.getSession(chatId);
    if (!s) throw new Error("No file is open. Use editor_open first.");
    return s;
  }

  // ── Live content — stored in R2 with a temp key ───────────
  // We use R2 as a fast KV for the live editor buffer
  // (DO storage would be ideal but requires DO context here).

  private liveKey(chatId: string): string {
    return `editor-live/${chatId}.tmp`;
  }

  private async getLiveContent(chatId: string): Promise<string | null> {
    try {
      const obj = await this.env.R2.get(this.liveKey(chatId));
      return obj ? await obj.text() : null;
    } catch { return null; }
  }

  private async setLiveContent(chatId: string, content: string): Promise<void> {
    await this.env.R2.put(this.liveKey(chatId), content, {
      customMetadata: { type: "editor-buffer", chat_id: chatId },
    });
  }

  private async clearLiveContent(chatId: string): Promise<void> {
    await this.env.R2.delete(this.liveKey(chatId)).catch(() => {});
  }
}

// ── Edit Operation Applier ────────────────────────────────────

function applyOp(content: string, op: EditOp): string {
  const lines = content.split("\n");

  switch (op.op) {
    case "full_replace":
      return op.newContent;

    case "append":
      return content + (content.endsWith("\n") ? "" : "\n") + op.newContent;

    case "prepend":
      return op.newContent + (op.newContent.endsWith("\n") ? "" : "\n") + content;

    case "replace_block": {
      const s = Math.max(0, op.startLine - 1);   // 1-indexed → 0-indexed
      const e = Math.min(lines.length, op.endLine);
      const newLines = op.newContent.split("\n");
      lines.splice(s, e - s, ...newLines);
      return lines.join("\n");
    }

    case "insert_after": {
      const idx = Math.min(op.line, lines.length); // insert after line N (1-indexed)
      const newLines = op.newContent.split("\n");
      lines.splice(idx, 0, ...newLines);
      return lines.join("\n");
    }

    case "delete_lines": {
      const s = Math.max(0, op.startLine - 1);
      const e = Math.min(lines.length, op.endLine);
      lines.splice(s, e - s);
      return lines.join("\n");
    }

    default:
      return content;
  }
}

// ── Mime inference ────────────────────────────────────────────

function inferMime(key: string): string {
  const ext = key.split(".").pop()?.toLowerCase() ?? "";
  const MAP: Record<string, string> = {
    ts: "text/plain", js: "text/javascript", md: "text/markdown",
    json: "application/json", sql: "text/plain", toml: "text/plain",
    html: "text/html", css: "text/css", sh: "text/x-shellscript",
  };
  return MAP[ext] ?? "text/plain";
}
