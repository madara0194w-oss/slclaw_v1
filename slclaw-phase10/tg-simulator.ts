// ============================================================
// SLC LAW — Telegram Message Simulator
// tests/helpers/tg-simulator.ts
//
// Phase 10: Simulates Telegram webhook updates for
// integration and E2E tests without a real bot token.
//
// Usage:
//   const sim = new TelegramSimulator(workerUrl, secretToken);
//   const res = await sim.sendMessage(123, "build a rate limiter");
//   expect(res.replies).toHaveLength(1);
//   expect(res.replies[0]).toContain("PlanBot");
// ============================================================

// ── Types ─────────────────────────────────────────────────────

export interface SimMessage {
  chatId:      number;
  text?:       string;
  caption?:    string;
  photo?:      boolean;
  document?:   { filename: string; content: string };
  voice?:      boolean;
  fromUserId?: number;
  username?:   string;
}

export interface SimCallbackQuery {
  chatId:     number;
  messageId:  number;
  data:       string;
  fromUserId?: number;
}

export interface SimResult {
  status:   number;
  ok:       boolean;
  /** Telegram sendMessage calls captured by mock */
  replies:  string[];
  /** SSE events emitted by session DO */
  events:   SimEvent[];
  error?:   string;
}

export interface SimEvent {
  type:    string;
  [key: string]: unknown;
}

// ── Counter for unique update_ids ─────────────────────────────
let _updateId = Date.now();
const nextUpdateId = () => ++_updateId;

// ── TelegramSimulator ─────────────────────────────────────────

export class TelegramSimulator {
  private workerUrl:   string;
  private secretToken: string;
  private capturedReplies: string[] = [];

  constructor(workerUrl: string, secretToken: string) {
    this.workerUrl   = workerUrl.replace(/\/$/, "");
    this.secretToken = secretToken;
  }

  // ── Send text message ────────────────────────────────────

  async sendMessage(chatId: number, text: string, opts: Partial<SimMessage> = {}): Promise<SimResult> {
    const update = buildTextUpdate({
      chatId,
      text,
      fromUserId: opts.fromUserId ?? chatId,
      username:   opts.username  ?? `user${chatId}`,
    });
    return this.postUpdate(update);
  }

  // ── Send command ─────────────────────────────────────────

  async sendCommand(chatId: number, command: string, args = ""): Promise<SimResult> {
    return this.sendMessage(chatId, args ? `${command} ${args}` : command, { chatId });
  }

  // ── Press inline button ──────────────────────────────────

  async pressButton(cb: SimCallbackQuery): Promise<SimResult> {
    const update: TelegramUpdate = {
      update_id: nextUpdateId(),
      callback_query: {
        id:            String(Date.now()),
        from:          { id: cb.fromUserId ?? cb.chatId, username: `user${cb.chatId}` },
        message:       { message_id: cb.messageId, chat: { id: cb.chatId } },
        data:          cb.data,
        chat_instance: String(cb.chatId),
      },
    };
    return this.postUpdate(update);
  }

  // ── Send photo ────────────────────────────────────────────

  async sendPhoto(chatId: number, caption?: string): Promise<SimResult> {
    const update: TelegramUpdate = {
      update_id: nextUpdateId(),
      message: {
        message_id: nextUpdateId(),
        from:       { id: chatId, username: `user${chatId}` },
        chat:       { id: chatId, type: "private" },
        photo:      [{ file_id: `test_photo_${Date.now()}`, file_size: 1024 }],
        caption,
      },
    };
    return this.postUpdate(update);
  }

  // ── Core poster ───────────────────────────────────────────

  async postUpdate(update: TelegramUpdate): Promise<SimResult> {
    const events: SimEvent[] = [];

    try {
      const res = await fetch(`${this.workerUrl}/api/gateway`, {
        method:  "POST",
        headers: {
          "Content-Type":                       "application/json",
          "X-Telegram-Bot-Api-Secret-Token":    this.secretToken,
        },
        body: JSON.stringify(update),
      });

      // Parse SSE stream if response is streaming
      let replies: string[] = [];
      const ct = res.headers.get("content-type") ?? "";

      if (ct.includes("text/event-stream")) {
        const reader = res.body?.getReader();
        const dec    = new TextDecoder();
        if (reader) {
          let buf = "";
          const timeout = setTimeout(() => reader.cancel(), 10_000);
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              const parts = buf.split("\n\n");
              buf = parts.pop() ?? "";
              for (const part of parts) {
                const dataLine = part.split("\n").find((l) => l.startsWith("data: "));
                if (!dataLine) continue;
                try {
                  const evt = JSON.parse(dataLine.slice(6)) as SimEvent;
                  events.push(evt);
                  if (evt.type === "text" && typeof evt.text === "string") {
                    replies.push(evt.text);
                  }
                  if (evt.type === "done") break;
                } catch {}
              }
            }
          } finally {
            clearTimeout(timeout);
            reader.cancel().catch(() => {});
          }
        }
      }

      return { status: res.status, ok: res.ok, replies, events };
    } catch (err) {
      return { status: 0, ok: false, replies: [], events, error: (err as Error).message };
    }
  }

  // ── Health check ──────────────────────────────────────────

  async health(): Promise<{ ok: boolean; version?: string }> {
    try {
      const res  = await fetch(`${this.workerUrl}/api/health`);
      const data = await res.json<{ status: string; version?: string }>();
      return { ok: data.status === "ok", version: data.version };
    } catch {
      return { ok: false };
    }
  }

  // ── Session state inspector ───────────────────────────────

  async getSessionState(chatId: number, adminToken: string): Promise<unknown> {
    const res = await fetch(`${this.workerUrl}/api/session/${chatId}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    return res.ok ? res.json() : null;
  }

  // ── Clear session memory ──────────────────────────────────

  async clearMemory(chatId: number, adminToken: string): Promise<boolean> {
    const res = await fetch(`${this.workerUrl}/api/session/${chatId}/memory`, {
      method:  "DELETE",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    return res.ok;
  }
}

// ── Update builders ───────────────────────────────────────────

export function buildTextUpdate(opts: {
  chatId:    number;
  text:      string;
  fromUserId?: number;
  username?:  string;
}): TelegramUpdate {
  return {
    update_id: nextUpdateId(),
    message: {
      message_id: nextUpdateId(),
      from:       { id: opts.fromUserId ?? opts.chatId, username: opts.username ?? `user${opts.chatId}` },
      chat:       { id: opts.chatId, type: "private" },
      text:       opts.text,
    },
  };
}

export function buildCallbackUpdate(opts: {
  chatId:    number;
  messageId: number;
  data:      string;
}): TelegramUpdate {
  return {
    update_id:     nextUpdateId(),
    callback_query: {
      id:            String(Date.now()),
      from:          { id: opts.chatId, username: `user${opts.chatId}` },
      message:       { message_id: opts.messageId, chat: { id: opts.chatId } },
      data:          opts.data,
      chat_instance: String(opts.chatId),
    },
  };
}

// ── D1 test fixture helpers ───────────────────────────────────

export interface D1TestFixture {
  db: D1Database;
}

export async function seedTestAgent(db: D1Database, name: string): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO agents (name, description, soul_r2_key, skills_json, model, active)
       VALUES (?, ?, ?, ?, ?, 1)`
    )
    .bind(
      name,
      `Test agent: ${name}`,
      `workspaces/${name}/SOUL.md`,
      JSON.stringify(["fs_read", "fs_write", "memory_search"]),
      "claude-sonnet-4-20250514"
    )
    .run();
}

export async function seedTestMemory(
  db:        D1Database,
  sessionId: string,
  chunks:    Array<{ role: string; content: string }>
): Promise<void> {
  const stmts = chunks.map((c) =>
    db
      .prepare(
        "INSERT INTO memory (session_id, agent_name, role, content, token_est, importance) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .bind(sessionId, "CodeClaw", c.role, c.content, Math.ceil(c.content.length / 4), 0.5)
  );
  await db.batch(stmts);
}

export async function cleanTestSession(db: D1Database, chatId: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE chat_id = ?").bind(chatId),
    db.prepare("DELETE FROM memory WHERE session_id = ?").bind(chatId),
    db.prepare("DELETE FROM tool_calls WHERE session_id = ?").bind(chatId),
    db.prepare("DELETE FROM messages WHERE chat_id = ?").bind(chatId),
  ]);
}

// ── Internal types ────────────────────────────────────────────

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: { id: number; username?: string };
    chat: { id: number; type: string };
    text?: string;
    caption?: string;
    photo?: Array<{ file_id: string; file_size?: number }>;
    document?: { file_id: string };
    voice?: { file_id: string };
  };
  callback_query?: {
    id:            string;
    from:          { id: number; username?: string };
    message?:      { message_id: number; chat: { id: number } };
    data?:         string;
    chat_instance: string;
  };
}
