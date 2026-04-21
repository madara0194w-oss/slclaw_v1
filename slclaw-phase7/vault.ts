// ============================================================
// SLC LAW — Skill: vault + rate_limit (Phase 7)
// src/skills/vault.ts
//
// LLM-callable tools for:
//   vault_set       — store an encrypted secret
//   vault_get       — retrieve a secret (returns value to LLM)
//   vault_list      — list secret names + hints (no values)
//   vault_delete    — delete a secret
//   vault_rotate    — re-encrypt a secret with fresh IV
//   rate_limit_check — peek at rate limit status for a skill
//   rate_limit_usage — show current window usage across skills
//   cache_stats     — KV cache hit/miss rates
//   cache_invalidate — bust KV cache for a key pattern
// ============================================================

import { Env }          from "../durable-objects/session.do";
import { SkillResult }  from "./registry";
import { SecretsVault } from "../lib/secrets-vault";
import { RateLimiter }  from "../lib/rate-limiter";
import { KVCache }      from "../lib/kv-cache";

// ── Entry Point ───────────────────────────────────────────────

export async function executeVaultSkill(
  op:         string,
  input:      Record<string, unknown>,
  env:        Env,
  sessionCtx: { chatId: string; agentName: string }
): Promise<SkillResult> {
  try {
    switch (op) {
      case "vault_set":        return vaultSet(input, env, sessionCtx);
      case "vault_get":        return vaultGet(input, env, sessionCtx);
      case "vault_list":       return vaultList(input, env, sessionCtx);
      case "vault_delete":     return vaultDelete(input, env, sessionCtx);
      case "vault_rotate":     return vaultRotate(input, env, sessionCtx);
      case "rate_limit_check": return rlCheck(input, env, sessionCtx);
      case "rate_limit_usage": return rlUsage(input, env, sessionCtx);
      case "cache_stats":      return cacheStats(env);
      case "cache_invalidate": return cacheInvalidate(input, env);
      default:
        return { ok: false, output: null, error: `Unknown vault op: ${op}` };
    }
  } catch (err) {
    return { ok: false, output: null, error: (err as Error).message };
  }
}

// ── vault_set ─────────────────────────────────────────────────

async function vaultSet(
  input: Record<string, unknown>,
  env:   Env,
  ctx:   { chatId: string }
): Promise<SkillResult> {
  const name      = String(input.name   ?? "").trim();
  const value     = String(input.value  ?? "").trim();
  const expiresIn = input.expires_in ? parseInt(String(input.expires_in), 10) : undefined;

  if (!name)  return { ok: false, output: null, error: "name is required" };
  if (!value) return { ok: false, output: null, error: "value is required" };

  const vault  = mkVault(env);
  const result = await vault.set(ctx.chatId, name, value, expiresIn);

  return {
    ok: true,
    output: {
      name:    result.name,
      hint:    `…${result.hint}`,
      created: result.created,
      message: result.created
        ? `🔐 Secret \`${result.name}\` stored.`
        : `🔄 Secret \`${result.name}\` rotated.`,
    },
  };
}

// ── vault_get ─────────────────────────────────────────────────

async function vaultGet(
  input: Record<string, unknown>,
  env:   Env,
  ctx:   { chatId: string }
): Promise<SkillResult> {
  const name = String(input.name ?? "").trim();
  if (!name) return { ok: false, output: null, error: "name is required" };

  const vault   = mkVault(env);
  const value   = await vault.get(ctx.chatId, name.toUpperCase());

  if (value === null) {
    return { ok: false, output: null, error: `Secret not found: ${name}` };
  }

  // ⚠️ Returns plaintext to the LLM — use only when necessary
  return {
    ok:     true,
    output: {
      name:  name.toUpperCase(),
      value,
      note:  "Secret retrieved. Do not log or display this value to users.",
    },
  };
}

// ── vault_list ────────────────────────────────────────────────

async function vaultList(
  input: Record<string, unknown>,
  env:   Env,
  ctx:   { chatId: string }
): Promise<SkillResult> {
  const vault   = mkVault(env);
  const secrets = await vault.list(ctx.chatId);

  return {
    ok: true,
    output: {
      count:   secrets.length,
      secrets: secrets.map((s) => ({
        name:      s.name,
        hint:      s.hint,
        expires:   s.expiresAt ?? "never",
        rotated:   s.rotatedAt ?? "never",
        expired:   s.expired,
      })),
    },
  };
}

// ── vault_delete ──────────────────────────────────────────────

async function vaultDelete(
  input: Record<string, unknown>,
  env:   Env,
  ctx:   { chatId: string }
): Promise<SkillResult> {
  const name = String(input.name ?? "").trim();
  if (!name) return { ok: false, output: null, error: "name is required" };

  const vault   = mkVault(env);
  const deleted = await vault.delete(ctx.chatId, name);

  return {
    ok:     true,
    output: {
      name:    name.toUpperCase(),
      deleted,
      message: deleted ? `🗑️ Secret \`${name.toUpperCase()}\` deleted.` : `Secret not found.`,
    },
  };
}

// ── vault_rotate ──────────────────────────────────────────────

async function vaultRotate(
  input: Record<string, unknown>,
  env:   Env,
  ctx:   { chatId: string }
): Promise<SkillResult> {
  const name = String(input.name ?? "").trim();
  if (!name) return { ok: false, output: null, error: "name is required" };

  const vault   = mkVault(env);
  const rotated = await vault.rotate(ctx.chatId, name);

  return {
    ok:     true,
    output: {
      name:    name.toUpperCase(),
      rotated,
      message: rotated
        ? `🔄 Secret \`${name.toUpperCase()}\` re-encrypted with fresh IV.`
        : `Secret not found.`,
    },
  };
}

// ── rate_limit_check ──────────────────────────────────────────

async function rlCheck(
  input: Record<string, unknown>,
  env:   Env,
  ctx:   { chatId: string }
): Promise<SkillResult> {
  const skill    = input.skill ? String(input.skill) : null;
  const limiter  = mkLimiter(env);
  const result   = await limiter.peek(ctx.chatId, skill);

  return {
    ok: true,
    output: {
      skill:      skill ?? "all",
      allowed:    result.allowed,
      remaining:  result.remaining,
      retry_in:   result.retryAfter,
      rule:       result.rule,
      status:     result.allowed ? "✅ Under limit" : `🚫 Rate limited — retry in ${result.retryAfter}s`,
    },
  };
}

// ── rate_limit_usage ──────────────────────────────────────────

async function rlUsage(
  input: Record<string, unknown>,
  env:   Env,
  ctx:   { chatId: string }
): Promise<SkillResult> {
  const TRACKED_SKILLS = [
    "code_exec", "browser_fetch", "browser_screenshot",
    "github_push", "github_commit_multi", "sub_agent",
  ];

  const limiter = mkLimiter(env);
  const usage   = await Promise.all(
    TRACKED_SKILLS.map(async (s) => {
      const r = await limiter.peek(ctx.chatId, s);
      return {
        skill:     s,
        allowed:   r.allowed,
        remaining: r.remaining,
        retry_in:  r.retryAfter,
      };
    })
  );

  // Recent hit log
  const hits = await env.DB
    .prepare(
      "SELECT skill, action, created_at FROM rate_limit_hits WHERE chat_id=? ORDER BY created_at DESC LIMIT 10"
    )
    .bind(ctx.chatId)
    .all<{ skill: string; action: string; created_at: string }>();

  return {
    ok: true,
    output: {
      usage,
      recent_hits: hits.results ?? [],
    },
  };
}

// ── cache_stats ───────────────────────────────────────────────

async function cacheStats(env: Env): Promise<SkillResult> {
  // We can't access the per-DO cache instance here, so read D1 policy info
  const policies = await env.DB
    .prepare("SELECT cache_type, ttl_sec, max_size_kb, active FROM kv_cache_policies")
    .all<{ cache_type: string; ttl_sec: number; max_size_kb: number; active: number }>();

  const recent = await env.DB
    .prepare(
      "SELECT kv_key, reason, triggered_by, created_at FROM cache_invalidations ORDER BY created_at DESC LIMIT 10"
    )
    .all<{ kv_key: string; reason: string; triggered_by: string; created_at: string }>();

  return {
    ok: true,
    output: {
      policies:     policies.results ?? [],
      recent_invalidations: recent.results ?? [],
    },
  };
}

// ── cache_invalidate ──────────────────────────────────────────

async function cacheInvalidate(
  input: Record<string, unknown>,
  env:   Env
): Promise<SkillResult> {
  const pattern = String(input.pattern ?? "").trim();
  if (!pattern) return { ok: false, output: null, error: "pattern is required" };

  // List and delete matching KV keys
  const prefix  = `slclaw:${pattern}`;
  const listed  = await env.CACHE_KV.list({ prefix, limit: 100 });
  const keys    = listed.keys.map((k) => k.name);

  await Promise.all(keys.map((k) => env.CACHE_KV.delete(k)));

  // Log
  if (keys.length > 0) {
    const stmts = keys.map((k) =>
      env.DB
        .prepare("INSERT INTO cache_invalidations (kv_key, reason, triggered_by) VALUES (?, ?, 'cache_invalidate')")
        .bind(k, `manual:${pattern}`)
    );
    await env.DB.batch(stmts).catch(() => {});
  }

  return {
    ok: true,
    output: {
      pattern,
      keys_deleted: keys.length,
      keys,
    },
  };
}

// ── Factories ─────────────────────────────────────────────────

function mkVault(env: Env): SecretsVault {
  return new SecretsVault({
    DB:                env.DB,
    VAULT_KV:          env.VAULT_KV,
    SECRET_MASTER_KEY: env.SECRET_MASTER_KEY,
  });
}

function mkLimiter(env: Env): RateLimiter {
  return new RateLimiter({ DB: env.DB, RATE_KV: env.RATE_KV });
}

// ── Tool definitions (exported for registry) ──────────────────

export const VAULT_TOOL_DEFS = [
  {
    name: "vault_set",
    description: "Store an encrypted secret in the vault. Values are AES-GCM-256 encrypted and never stored in D1.",
    input_schema: {
      type: "object" as const,
      properties: {
        name:       { type: "string", description: "Secret name, e.g. GITHUB_TOKEN (auto-uppercased)" },
        value:      { type: "string", description: "Secret value (plaintext)" },
        expires_in: { type: "string", description: "Seconds until expiry (optional, omit = never)" },
      },
      required: ["name", "value"],
    },
  },
  {
    name: "vault_get",
    description: "Retrieve a secret value from the vault. Returns plaintext to the LLM for use in tool calls.",
    input_schema: {
      type: "object" as const,
      properties: {
        name: { type: "string", description: "Secret name to retrieve" },
      },
      required: ["name"],
    },
  },
  {
    name: "vault_list",
    description: "List all stored secrets (names and hints only — no values).",
    input_schema: { type: "object" as const, properties: {}, required: [] },
  },
  {
    name: "vault_delete",
    description: "Permanently delete a secret from the vault.",
    input_schema: {
      type: "object" as const,
      properties: {
        name: { type: "string", description: "Secret name to delete" },
      },
      required: ["name"],
    },
  },
  {
    name: "vault_rotate",
    description: "Re-encrypt a secret with a fresh IV (same value, new ciphertext).",
    input_schema: {
      type: "object" as const,
      properties: {
        name: { type: "string", description: "Secret name to rotate" },
      },
      required: ["name"],
    },
  },
  {
    name: "rate_limit_check",
    description: "Check current rate limit status for a skill. Returns remaining calls and retry time if limited.",
    input_schema: {
      type: "object" as const,
      properties: {
        skill: { type: "string", description: "Skill name to check (optional — checks global if omitted)" },
      },
      required: [],
    },
  },
  {
    name: "rate_limit_usage",
    description: "Show rate limit usage across all tracked skills for this session.",
    input_schema: { type: "object" as const, properties: {}, required: [] },
  },
  {
    name: "cache_stats",
    description: "Show KV cache policies and recent invalidation events.",
    input_schema: { type: "object" as const, properties: {}, required: [] },
  },
  {
    name: "cache_invalidate",
    description: "Bust KV cache entries matching a key pattern.",
    input_schema: {
      type: "object" as const,
      properties: {
        pattern: { type: "string", description: "KV key prefix pattern, e.g. 'r2_file:workspaces/CodeClaw'" },
      },
      required: ["pattern"],
    },
  },
];
