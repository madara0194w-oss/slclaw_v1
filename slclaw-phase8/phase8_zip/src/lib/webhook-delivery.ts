// ============================================================
// SLC LAW — Webhook Delivery
// src/lib/webhook-delivery.ts
//
// Phase 8: Outbound webhook system.
// Delivers agent events to external URLs with:
//   - HMAC-SHA256 signatures (X-SLC-Signature)
//   - Exponential backoff retry (max 3 attempts)
//   - D1 delivery log with status
//   - Event types: message, tool_call, agent_switch, flow_done, error
//   - Per-chat webhook configuration stored in D1
// ============================================================

export interface WebhookEnv {
  DB: D1Database;
}

// ── Types ─────────────────────────────────────────────────────

export type WebhookEventType =
  | "message.in"
  | "message.out"
  | "tool.call"
  | "tool.error"
  | "agent.switch"
  | "flow.done"
  | "memory.compact"
  | "github.push"
  | "github.pr"
  | "rate_limit.hit"
  | "session.start";

export interface WebhookPayload {
  id:        string;          // unique delivery ID
  event:     WebhookEventType;
  chatId:    string;
  agentName: string;
  ts:        string;          // ISO timestamp
  data:      Record<string, unknown>;
}

export interface WebhookConfig {
  chatId:    string;
  url:       string;
  secret:    string;          // HMAC signing secret (stored in D1 — user-supplied)
  events:    WebhookEventType[];
  active:    boolean;
  createdAt: string;
}

export interface DeliveryResult {
  deliveryId: string;
  status:     "ok" | "failed" | "skipped";
  attempts:   number;
  httpStatus?: number;
  error?:     string;
}

// ── WebhookDelivery ───────────────────────────────────────────

export class WebhookDelivery {
  private env: WebhookEnv;

  constructor(env: WebhookEnv) {
    this.env = env;
  }

  // ── Dispatch event ────────────────────────────────────────

  async dispatch(
    event:     WebhookEventType,
    chatId:    string,
    agentName: string,
    data:      Record<string, unknown>
  ): Promise<void> {
    // Load subscribed webhooks for this chat + event
    const hooks = await this.loadHooks(chatId, event);
    if (hooks.length === 0) return;

    const payload: WebhookPayload = {
      id:        crypto.randomUUID(),
      event,
      chatId,
      agentName,
      ts:        new Date().toISOString(),
      data,
    };

    // Deliver to all hooks (parallel, fire-and-forget errors)
    await Promise.all(hooks.map((h) => this.deliver(h, payload).catch((e) =>
      console.error(`[Webhook] delivery error to ${h.url}:`, e)
    )));
  }

  // ── Single delivery with retry ────────────────────────────

  async deliver(
    hook:    WebhookConfig,
    payload: WebhookPayload
  ): Promise<DeliveryResult> {
    const deliveryId = `${payload.id}-${Date.now().toString(36)}`;
    const body       = JSON.stringify(payload);
    const sig        = await hmacSign(body, hook.secret);

    let lastStatus: number | undefined;
    let lastError:  string | undefined;
    let attempts    = 0;

    const DELAYS = [0, 2000, 8000];  // immediate, 2s, 8s

    for (const delay of DELAYS) {
      if (delay > 0) await sleep(delay);
      attempts++;

      try {
        const res = await fetch(hook.url, {
          method:  "POST",
          headers: {
            "Content-Type":     "application/json",
            "X-SLC-Signature":  `sha256=${sig}`,
            "X-SLC-Event":      payload.event,
            "X-SLC-Delivery":   deliveryId,
            "X-SLC-Chat-Id":    payload.chatId,
            "User-Agent":       "SLC-LAW-Webhook/8.0",
          },
          body,
          // Short timeout to avoid blocking agent loop
          signal: AbortSignal.timeout(8000),
        });

        lastStatus = res.status;

        if (res.ok) {
          await this.logDelivery(deliveryId, hook.chatId, payload.event, hook.url, "ok", attempts, res.status, null);
          return { deliveryId, status: "ok", attempts, httpStatus: res.status };
        }

        lastError = `HTTP ${res.status}: ${await res.text().catch(() => res.statusText)}`.slice(0, 200);
      } catch (err) {
        lastError = (err as Error).message.slice(0, 200);
      }
    }

    // All attempts exhausted
    await this.logDelivery(deliveryId, hook.chatId, payload.event, hook.url, "failed", attempts, lastStatus, lastError ?? null);
    return { deliveryId, status: "failed", attempts, httpStatus: lastStatus, error: lastError };
  }

  // ── Config management ─────────────────────────────────────

  async subscribe(
    chatId: string,
    url:    string,
    secret: string,
    events: WebhookEventType[]
  ): Promise<void> {
    // Validate URL
    try { new URL(url); } catch { throw new Error(`Invalid URL: ${url}`); }
    if (!secret || secret.length < 8) throw new Error("Secret must be at least 8 chars");

    await this.env.DB
      .prepare(
        `INSERT INTO webhook_configs (chat_id, url, secret, events_json, active)
         VALUES (?, ?, ?, ?, 1)
         ON CONFLICT(chat_id, url) DO UPDATE SET
           secret=excluded.secret,
           events_json=excluded.events_json,
           active=1,
           updated_at=datetime('now')`
      )
      .bind(chatId, url, secret, JSON.stringify(events))
      .run();
  }

  async unsubscribe(chatId: string, url: string): Promise<boolean> {
    const res = await this.env.DB
      .prepare("UPDATE webhook_configs SET active=0, updated_at=datetime('now') WHERE chat_id=? AND url=?")
      .bind(chatId, url)
      .run();
    return (res.meta?.changes ?? 0) > 0;
  }

  async listHooks(chatId: string): Promise<WebhookConfig[]> {
    const rows = await this.env.DB
      .prepare(
        "SELECT chat_id, url, secret, events_json, active, created_at FROM webhook_configs WHERE chat_id=? AND active=1"
      )
      .bind(chatId)
      .all<{ chat_id: string; url: string; secret: string; events_json: string; active: number; created_at: string }>();

    return (rows.results ?? []).map((r) => ({
      chatId:    r.chat_id,
      url:       r.url,
      secret:    r.secret,
      events:    safeParseJSON(r.events_json, []),
      active:    r.active === 1,
      createdAt: r.created_at,
    }));
  }

  async deliveryLog(chatId: string, limit = 20) {
    return this.env.DB
      .prepare(
        `SELECT delivery_id, event, url, status, attempts, http_status, error, created_at
         FROM webhook_deliveries WHERE chat_id=? ORDER BY created_at DESC LIMIT ?`
      )
      .bind(chatId, limit)
      .all<{
        delivery_id: string; event: string; url: string;
        status: string; attempts: number; http_status: number | null;
        error: string | null; created_at: string;
      }>();
  }

  // ── Helpers ───────────────────────────────────────────────

  private async loadHooks(chatId: string, event: WebhookEventType): Promise<WebhookConfig[]> {
    const rows = await this.env.DB
      .prepare(
        "SELECT url, secret, events_json FROM webhook_configs WHERE chat_id=? AND active=1"
      )
      .bind(chatId)
      .all<{ url: string; secret: string; events_json: string }>();

    return (rows.results ?? [])
      .map((r) => ({
        chatId,
        url:       r.url,
        secret:    r.secret,
        events:    safeParseJSON<WebhookEventType[]>(r.events_json, []),
        active:    true,
        createdAt: "",
      }))
      .filter((h) => h.events.includes(event) || h.events.includes("*" as WebhookEventType));
  }

  private async logDelivery(
    id:      string, chatId: string, event: string,
    url:     string, status: string, attempts: number,
    http:    number | undefined, error: string | null
  ): Promise<void> {
    await this.env.DB
      .prepare(
        `INSERT INTO webhook_deliveries
           (delivery_id, chat_id, event, url, status, attempts, http_status, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(id, chatId, event, url, status, attempts, http ?? null, error)
      .run()
      .catch(() => {});
  }
}

// ── HMAC-SHA256 Signing ───────────────────────────────────────

async function hmacSign(body: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ── Signature verification (for incoming webhook test pings) ──

export async function verifyWebhookSignature(
  body:      string,
  sigHeader: string,
  secret:    string
): Promise<boolean> {
  try {
    const expected = `sha256=${await hmacSign(body, secret)}`;
    // Constant-time comparison
    if (expected.length !== sigHeader.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) {
      diff |= expected.charCodeAt(i) ^ sigHeader.charCodeAt(i);
    }
    return diff === 0;
  } catch { return false; }
}

// ── Utilities ─────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function safeParseJSON<T>(s: string, fallback: T): T {
  try { return JSON.parse(s) as T; } catch { return fallback; }
}
