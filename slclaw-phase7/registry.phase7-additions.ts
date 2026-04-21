// ============================================================
// SLC LAW — Registry Phase 7 additions
// src/skills/registry.phase7-additions.ts
//
// Paste these into registry.ts (registry.p6.ts → rename to registry.ts):
//   1. Import the vault skill
//   2. Add VAULT_OPS set
//   3. Add vault dispatch case in executeSkill()
//   4. Add VAULT_TOOL_DEFS to buildToolDefs()
//   5. Add rate-limit middleware to skill execution hot path
// ============================================================

// ── 1. Add this import at top of registry.ts ─────────────────
// import { executeVaultSkill, VAULT_TOOL_DEFS } from "./vault";
// import { withRateLimit, RateLimiter }         from "../lib/rate-limiter";
// import { KVCache, cachedSkillDefs }           from "../lib/kv-cache";

// ── 2. Add VAULT_OPS set ─────────────────────────────────────
export const VAULT_OPS = new Set([
  "vault_set", "vault_get", "vault_list", "vault_delete", "vault_rotate",
  "rate_limit_check", "rate_limit_usage",
  "cache_stats", "cache_invalidate",
]);

// ── 3. Replace executeSkill() with rate-limit-wrapped version ─
// Copy-paste this full function into registry.ts:
export const REGISTRY_EXECUTE_SKILL_P7 = `
const RATE_EXEMPT = new Set([
  "memory_search", "memory_stats", "workspace_context", "sessions_send",
  "vault_list", "vault_get", "rate_limit_check", "rate_limit_usage",
  "cache_stats",
]);

export async function executeSkill(
  skillName:  string,
  input:      Record<string, unknown>,
  env:        Env,
  sessionCtx: { chatId: string; agentName: string }
): Promise<SkillResult> {
  // ── Rate limit check (skip exempt skills + vault ops) ──
  const rlEnabled = !RATE_EXEMPT.has(skillName) && !VAULT_OPS.has(skillName);
  if (rlEnabled && env.RATE_KV) {
    const limiter = new RateLimiter({ DB: env.DB, RATE_KV: env.RATE_KV });
    const result  = await limiter.check(sessionCtx.chatId, skillName);
    if (!result.allowed) {
      await env.DB
        .prepare("INSERT INTO rate_limit_hits (chat_id, skill, action) VALUES (?, ?, ?)")
        .bind(sessionCtx.chatId, skillName, result.action ?? "reject")
        .run()
        .catch(() => {});
      const msg = result.action === "degrade"
        ? \`⚠️ \${skillName} degraded (rate limit approaching). Retry in \${result.retryAfter}s.\`
        : \`🚫 Rate limit: \\\`\${skillName}\\\` — retry in \${result.retryAfter ?? 60}s\`;
      return { ok: false, output: { rate_limited: true, retry_after: result.retryAfter }, error: msg };
    }
  }

  try {
    // ── Vault ops ──
    if (VAULT_OPS.has(skillName)) {
      return await executeVaultSkill(skillName, input, env, sessionCtx);
    }

    // ── GitHub + editor ops ──
    if (GITHUB_OPS.has(skillName)) {
      return await executeGitHubSkill(skillName, input, env, sessionCtx);
    }

    switch (skillName) {
      case "fs_read":
      case "fs_write":
      case "fs_list":
      case "fs_delete":
        return await executeFsSkill(skillName, input, env);

      case "browser_fetch":
      case "browser_screenshot":
        return await executeBrowserSkill(skillName, input, env);

      case "code_exec":
        return await executeCodeExecSkill(input, env);

      case "sessions_send":
        return await executeSessionsSend(input, env);

      case "sub_agent":
        return await executeSubAgent(input, env, sessionCtx);

      case "memory_search":
        return await executeMemorySearch(input, env, sessionCtx.chatId);

      default:
        return { ok: false, output: null, error: \`Unknown skill: \${skillName}\` };
    }
  } catch (err) {
    console.error(\`[Registry] skill \${skillName} threw:\`, err);
    return { ok: false, output: null, error: (err as Error).message };
  }
}`;

// ── 4. Add to buildToolDefs() ─────────────────────────────────
// In buildToolDefs(), after injecting GITHUB_TOOL_DEFS, add:
//   for (const t of VAULT_TOOL_DEFS) {
//     if (!existing.has(t.name)) tools.push(t as AnthropicTool);
//   }

// ── 5. loadSkills() with KV cache ────────────────────────────
export const LOAD_SKILLS_CACHED = `
export async function loadSkills(
  env: Env,
  agentSkillNames: string[] | null = null
): Promise<SkillDef[]> {
  // Use KV cache if available
  if (env.CACHE_KV) {
    const cache = new KVCache({ DB: env.DB, CACHE_KV: env.CACHE_KV });
    const cached = await cache.get<SkillDef[]>("skill_def", "all");
    if (cached) return filterByAgent(cached, agentSkillNames);

    const fresh = await env.DB
      .prepare("SELECT name, description, handler_module, input_schema, is_builtin, active FROM skills WHERE active = 1")
      .all<SkillDef>();
    const skills = fresh.results ?? [];
    await cache.set("skill_def", "all", skills);
    return filterByAgent(skills, agentSkillNames);
  }

  // Fallback: in-process cache
  const now = Date.now();
  if (now - skillCacheAt < SKILL_CACHE_TTL && skillCacheData.length > 0) {
    return filterByAgent(skillCacheData, agentSkillNames);
  }
  const rows = await env.DB
    .prepare("SELECT name, description, handler_module, input_schema, is_builtin, active FROM skills WHERE active = 1")
    .all<SkillDef>();
  skillCacheData = rows.results ?? [];
  skillCacheAt   = now;
  return filterByAgent(skillCacheData, agentSkillNames);
}`;
