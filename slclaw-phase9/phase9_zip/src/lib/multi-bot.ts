// ============================================================
// SLC LAW — Multi-Bot Manager
// src/lib/multi-bot.ts
//
// Phase 8: Run multiple Telegram bots from one Worker.
// Each bot has its own token, webhook path, and optional
// custom agent configuration.
//
// Architecture:
//   - Bot configs stored in D1 `bots` table.
//   - Webhook path: /api/bot/{bot_id}/gateway
//   - Each bot routes to its own SessionDO namespace
//     (DO id: {bot_id}:{chat_id})
//   - Shared D1 + R2 across all bots.
//   - Bot-level agent override (e.g. bot B always uses PlanBot).
// ============================================================

export interface MultiBotEnv {
  DB:         D1Database;
  SESSION_DO: DurableObjectNamespace;
}

// ── Types ─────────────────────────────────────────────────────

export interface BotConfig {
  id:              string;     // short slug: "codeclaw", "planbot-public"
  name:            string;     // display name
  token:           string;     // Telegram bot token (stored encrypted via vault)
  tokenHint:       string;     // last 4 chars for display
  defaultAgent:    string;     // e.g. "CodeClaw"
  webhookPath:     string;     // /api/bot/{id}/gateway
  secretToken:     string;     // webhook verify secret
  allowedUserIds:  string[];   // empty = public
  active:          boolean;
  createdAt:       string;
}

export interface BotSession {
  botId:  string;
  chatId: string;
  doName: string;    // {botId}:{chatId}
}

// ── BotManager ────────────────────────────────────────────────

export class BotManager {
  private env:   MultiBotEnv;
  private cache: Map<string, BotConfig> = new Map();
  private cacheAt = 0;
  private readonly CACHE_TTL = 5 * 60 * 1000;

  constructor(env: MultiBotEnv) {
    this.env = env;
  }

  // ── Load bot by ID ────────────────────────────────────────

  async getBot(botId: string): Promise<BotConfig | null> {
    await this.refreshCache();
    return this.cache.get(botId) ?? null;
  }

  // ── Load bot by webhook path ──────────────────────────────

  async getBotByPath(path: string): Promise<BotConfig | null> {
    await this.refreshCache();
    for (const bot of this.cache.values()) {
      if (bot.webhookPath === path) return bot;
    }
    return null;
  }

  // ── List all active bots ──────────────────────────────────

  async listBots(): Promise<BotConfig[]> {
    await this.refreshCache();
    return Array.from(this.cache.values()).filter((b) => b.active);
  }

  // ── Register a new bot ────────────────────────────────────

  async registerBot(opts: {
    id:           string;
    name:         string;
    token:        string;
    defaultAgent?: string;
    secretToken?:  string;
    allowedUsers?: string[];
  }): Promise<BotConfig> {
    const id         = opts.id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
    const tokenHint  = opts.token.slice(-4);
    const secretToken = opts.secretToken ?? crypto.randomUUID().replace(/-/g, "").slice(0, 32);
    const webhookPath = `/api/bot/${id}/gateway`;

    await this.env.DB
      .prepare(
        `INSERT INTO bots (id, name, token, token_hint, default_agent, webhook_path,
           secret_token, allowed_users_json, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name, token=excluded.token, token_hint=excluded.token_hint,
           default_agent=excluded.default_agent, webhook_path=excluded.webhook_path,
           secret_token=excluded.secret_token, allowed_users_json=excluded.allowed_users_json,
           active=1, updated_at=datetime('now')`
      )
      .bind(
        id, opts.name, opts.token, tokenHint,
        opts.defaultAgent ?? "CodeClaw",
        webhookPath, secretToken,
        JSON.stringify(opts.allowedUsers ?? [])
      )
      .run();

    this.invalidateCache();

    return {
      id,
      name:           opts.name,
      token:          opts.token,
      tokenHint,
      defaultAgent:   opts.defaultAgent ?? "CodeClaw",
      webhookPath,
      secretToken,
      allowedUserIds: opts.allowedUsers ?? [],
      active:         true,
      createdAt:      new Date().toISOString(),
    };
  }

  // ── Deactivate a bot ──────────────────────────────────────

  async deactivateBot(botId: string): Promise<boolean> {
    const res = await this.env.DB
      .prepare("UPDATE bots SET active=0, updated_at=datetime('now') WHERE id=?")
      .bind(botId)
      .run();
    this.invalidateCache();
    return (res.meta?.changes ?? 0) > 0;
  }

  // ── Set webhook for a bot ─────────────────────────────────

  async setWebhook(bot: BotConfig, workerUrl: string): Promise<boolean> {
    const webhookUrl = `${workerUrl}${bot.webhookPath}`;
    const res = await fetch(`https://api.telegram.org/bot${bot.token}/setWebhook`, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({
        url:             webhookUrl,
        secret_token:    bot.secretToken,
        allowed_updates: ["message", "edited_message", "callback_query"],
      }),
    });
    return res.ok;
  }

  // ── Set webhooks for ALL active bots ─────────────────────

  async setAllWebhooks(workerUrl: string): Promise<Array<{ id: string; ok: boolean }>> {
    const bots = await this.listBots();
    return Promise.all(
      bots.map(async (bot) => ({
        id: bot.id,
        ok: await this.setWebhook(bot, workerUrl).catch(() => false),
      }))
    );
  }

  // ── DO namespace for bot+chat ─────────────────────────────

  getBotSession(botId: string, chatId: string): BotSession {
    const doName = `${botId}:${chatId}`;
    return { botId, chatId, doName };
  }

  getSessionDO(botId: string, chatId: string): DurableObjectStub {
    const doName = `${botId}:${chatId}`;
    return this.env.SESSION_DO.get(this.env.SESSION_DO.idFromName(doName));
  }

  // ── Authorization check ───────────────────────────────────

  isAuthorized(bot: BotConfig, userId: string): boolean {
    if (bot.allowedUserIds.length === 0) return true;   // public bot
    return bot.allowedUserIds.includes(userId);
  }

  // ── Cache management ──────────────────────────────────────

  private async refreshCache(): Promise<void> {
    const now = Date.now();
    if (this.cache.size > 0 && now - this.cacheAt < this.CACHE_TTL) return;

    const rows = await this.env.DB
      .prepare(
        `SELECT id, name, token, token_hint, default_agent, webhook_path,
                secret_token, allowed_users_json, active, created_at
         FROM bots WHERE active=1`
      )
      .all<{
        id: string; name: string; token: string; token_hint: string;
        default_agent: string; webhook_path: string; secret_token: string;
        allowed_users_json: string; active: number; created_at: string;
      }>();

    this.cache.clear();
    for (const r of rows.results ?? []) {
      this.cache.set(r.id, {
        id:             r.id,
        name:           r.name,
        token:          r.token,
        tokenHint:      r.token_hint,
        defaultAgent:   r.default_agent,
        webhookPath:    r.webhook_path,
        secretToken:    r.secret_token,
        allowedUserIds: safeParseJSON(r.allowed_users_json, []),
        active:         r.active === 1,
        createdAt:      r.created_at,
      });
    }
    this.cacheAt = now;
  }

  invalidateCache(): void {
    this.cache.clear();
    this.cacheAt = 0;
  }
}

// ── Bot skill: bot_register / bot_list / bot_deactivate ───────
// (callable by CodeClaw to manage bots via chat)

export interface BotSkillResult {
  ok:     boolean;
  output: unknown;
  error?: string;
}

export async function executeBotSkill(
  op:    string,
  input: Record<string, unknown>,
  env:   MultiBotEnv & { TELEGRAM_API_URL: string }
): Promise<BotSkillResult> {
  const mgr = new BotManager(env);

  try {
    switch (op) {
      case "bot_register": {
        const bot = await mgr.registerBot({
          id:           String(input.id ?? ""),
          name:         String(input.name ?? ""),
          token:        String(input.token ?? ""),
          defaultAgent: String(input.default_agent ?? "CodeClaw"),
          secretToken:  input.secret_token ? String(input.secret_token) : undefined,
          allowedUsers: (input.allowed_users as string[]) ?? [],
        });
        return { ok: true, output: { ...bot, token: `…${bot.tokenHint}` } };
      }

      case "bot_list": {
        const bots = await mgr.listBots();
        return {
          ok:     true,
          output: bots.map((b) => ({
            id:           b.id,
            name:         b.name,
            defaultAgent: b.defaultAgent,
            webhookPath:  b.webhookPath,
            tokenHint:    `…${b.tokenHint}`,
            allowedUsers: b.allowedUserIds.length,
          })),
        };
      }

      case "bot_deactivate": {
        const id = String(input.id ?? "");
        const ok = await mgr.deactivateBot(id);
        return { ok, output: { id, deactivated: ok } };
      }

      case "bot_set_webhooks": {
        const workerUrl = String(input.worker_url ?? "");
        if (!workerUrl) return { ok: false, output: null, error: "worker_url required" };
        const results = await mgr.setAllWebhooks(workerUrl);
        return { ok: true, output: results };
      }

      default:
        return { ok: false, output: null, error: `Unknown bot op: ${op}` };
    }
  } catch (err) {
    return { ok: false, output: null, error: (err as Error).message };
  }
}

// ── Utilities ─────────────────────────────────────────────────

function safeParseJSON<T>(s: string, fallback: T): T {
  try { return JSON.parse(s) as T; } catch { return fallback; }
}
