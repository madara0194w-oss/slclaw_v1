// ============================================================
// SLC LAW — Rate Limiter
// src/lib/rate-limiter.ts
//
// Phase 7: Sliding-window rate limiting via KV counters.
//
// Architecture:
//   - Rules stored in D1 `rate_limit_rules` table.
//   - Counters stored in KV with TTL = window_sec.
//   - Each counter key: "rl:{scope}:{scope_id}:{skill}:{window_bucket}"
//   - Window bucket = Math.floor(Date.now() / (window_sec * 1000))
//     → creates a new bucket each window, KV TTL auto-expires old ones.
//
// Check flow:
//   1. Load applicable rules (global → chat-specific → skill-specific)
//   2. For each rule: KV.get(counter_key) → compare to max_calls
//   3. If any rule exceeded: return { allowed: false, reason, retryAfter }
//   4. If allowed: KV.put(counter_key, count+1, { expirationTtl: window_sec })
//
// Burst: allows `burst` extra calls above max_calls in the same window.
// ============================================================

// ── Types ─────────────────────────────────────────────────────

export interface RateLimiterEnv {
  DB:      D1Database;
  RATE_KV: KVNamespace;
}

export interface RateCheckResult {
  allowed:     boolean;
  rule?:       string;          // which rule triggered
  remaining?:  number;          // calls remaining in window
  retryAfter?: number;          // seconds until next window
  action?:     "reject" | "queue" | "degrade";
}

export interface RuleRow {
  id:         number;
  scope:      string;
  scope_id:   string | null;
  skill:      string | null;
  max_calls:  number;
  window_sec: number;
  burst:      number;
  action:     string;
}

// ── Rate Limiter ──────────────────────────────────────────────

export class RateLimiter {
  private env:   RateLimiterEnv;
  private cache: Map<string, RuleRow[]> = new Map();  // in-memory rule cache
  private cacheAt = 0;
  private readonly RULE_CACHE_TTL = 5 * 60 * 1000;   // 5 min

  constructor(env: RateLimiterEnv) {
    this.env = env;
  }

  // ── Check + Increment ─────────────────────────────────────

  /**
   * Check if a call is allowed, and if so, increment the counter.
   * Returns immediately without incrementing if not allowed.
   */
  async check(
    chatId:    string,
    skillName: string | null,
    agentName: string | null = null
  ): Promise<RateCheckResult> {
    const rules = await this.loadRules(chatId, skillName);

    for (const rule of rules) {
      const key     = this.counterKey(rule, chatId, skillName);
      const current = await this.getCount(key);
      const limit   = rule.max_calls + rule.burst;

      if (current >= limit) {
        const retryAfter = this.windowRetryAfter(rule.window_sec);
        return {
          allowed:    false,
          rule:       ruleLabel(rule),
          remaining:  0,
          retryAfter,
          action:     rule.action as "reject" | "queue" | "degrade",
        };
      }
    }

    // All rules passed — increment all counters
    await Promise.all(
      rules.map((rule) => {
        const key = this.counterKey(rule, chatId, skillName);
        return this.increment(key, rule.window_sec);
      })
    );

    // Return remaining from the tightest rule
    const tightest = rules.reduce(
      (min, r) => r.max_calls < (min?.max_calls ?? Infinity) ? r : min,
      rules[0]
    );
    let remaining: number | undefined;
    if (tightest) {
      const current = await this.getCount(this.counterKey(tightest, chatId, skillName));
      remaining = Math.max(0, tightest.max_calls - current);
    }

    return { allowed: true, remaining };
  }

  // ── Peek (check without incrementing) ────────────────────

  async peek(chatId: string, skillName: string | null): Promise<RateCheckResult> {
    const rules = await this.loadRules(chatId, skillName);
    for (const rule of rules) {
      const current = await this.getCount(this.counterKey(rule, chatId, skillName));
      if (current >= rule.max_calls + rule.burst) {
        return {
          allowed:    false,
          rule:       ruleLabel(rule),
          remaining:  0,
          retryAfter: this.windowRetryAfter(rule.window_sec),
          action:     rule.action as "reject" | "queue" | "degrade",
        };
      }
    }
    return { allowed: true };
  }

  // ── Get current count ─────────────────────────────────────

  async getSkillUsage(
    chatId:    string,
    skillName: string,
    windowSec: number
  ): Promise<{ count: number; limit: number; windowSec: number }> {
    const rules   = await this.loadRules(chatId, skillName);
    const rule    = rules.find((r) => r.skill === skillName) ?? rules[0];
    const count   = rule ? await this.getCount(this.counterKey(rule, chatId, skillName)) : 0;
    return { count, limit: rule?.max_calls ?? 0, windowSec };
  }

  // ── Reset counters (admin / test) ────────────────────────

  async reset(chatId: string, skillName?: string): Promise<void> {
    const rules = await this.loadRules(chatId, skillName ?? null);
    await Promise.all(
      rules.map((r) => this.env.RATE_KV.delete(this.counterKey(r, chatId, skillName ?? null)))
    );
  }

  // ── Rule loading ──────────────────────────────────────────

  private async loadRules(chatId: string, skill: string | null): Promise<RuleRow[]> {
    const cacheKey = `${chatId}:${skill ?? "*"}`;
    const now = Date.now();

    if (this.cache.has(cacheKey) && now - this.cacheAt < this.RULE_CACHE_TTL) {
      return this.cache.get(cacheKey)!;
    }

    // Load: global rules + chat-specific + skill-specific
    const rows = await this.env.DB
      .prepare(
        `SELECT id, scope, scope_id, skill, max_calls, window_sec, burst, action
         FROM rate_limit_rules
         WHERE active = 1 AND (
           scope = 'global'
           OR (scope = 'chat'  AND scope_id = ?)
           OR (scope = 'skill' AND skill = ?)
         )
         ORDER BY scope DESC, max_calls ASC`   -- tightest first
      )
      .bind(chatId, skill ?? "")
      .all<RuleRow>();

    // Filter to rules matching this specific skill (or global rules with NULL skill)
    const applicable = (rows.results ?? []).filter((r) =>
      r.skill === null || r.skill === skill || r.skill === ""
    );

    this.cache.set(cacheKey, applicable);
    this.cacheAt = now;
    return applicable;
  }

  // ── KV counter helpers ────────────────────────────────────

  private counterKey(rule: RuleRow, chatId: string, skill: string | null): string {
    const bucket = Math.floor(Date.now() / (rule.window_sec * 1000));
    const scope  = rule.scope === "global" ? "g" : `c:${chatId}`;
    const sk     = skill ?? "all";
    return `rl:${scope}:${sk}:${bucket}`;
  }

  private async getCount(key: string): Promise<number> {
    const val = await this.env.RATE_KV.get(key);
    return val ? parseInt(val, 10) : 0;
  }

  private async increment(key: string, windowSec: number): Promise<void> {
    const current = await this.getCount(key);
    // expirationTtl: auto-expire the counter after 2 windows to handle clock drift
    await this.env.RATE_KV.put(
      key,
      String(current + 1),
      { expirationTtl: windowSec * 2 }
    );
  }

  private windowRetryAfter(windowSec: number): number {
    const bucket    = Math.floor(Date.now() / (windowSec * 1000));
    const nextReset = (bucket + 1) * windowSec * 1000;
    return Math.ceil((nextReset - Date.now()) / 1000);
  }
}

// ── Middleware wrapper ─────────────────────────────────────────

/**
 * Wraps a skill execution call with rate limit check.
 * Logs hits to D1 when rejected.
 */
export async function withRateLimit<T>(
  limiter:   RateLimiter,
  db:        D1Database,
  chatId:    string,
  skillName: string,
  fn:        () => Promise<T>
): Promise<T | { ok: false; error: string; retryAfter?: number }> {
  const result = await limiter.check(chatId, skillName);

  if (!result.allowed) {
    // Log hit
    await db
      .prepare(
        "INSERT INTO rate_limit_hits (chat_id, skill, action) VALUES (?, ?, ?)"
      )
      .bind(chatId, skillName, result.action ?? "reject")
      .run()
      .catch(() => {});

    const msg = result.action === "degrade"
      ? `⚠️ ${skillName} running in degraded mode (rate limit approaching)`
      : `🚫 Rate limit: \`${skillName}\` — retry in ${result.retryAfter ?? 60}s\n_Rule: ${result.rule}_`;

    return { ok: false, error: msg, retryAfter: result.retryAfter };
  }

  return fn();
}

// ── Utilities ─────────────────────────────────────────────────

function ruleLabel(rule: RuleRow): string {
  const scope = rule.scope === "global" ? "global" : `chat:${rule.scope_id}`;
  const skill = rule.skill ? `/${rule.skill}` : "";
  return `${scope}${skill} [${rule.max_calls}/${rule.window_sec}s]`;
}
