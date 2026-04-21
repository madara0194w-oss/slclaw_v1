// ============================================================
// SLC LAW — Phase 7 Gateway Additions
// src/index.phase7-additions.ts
//
// Paste into index.ts:
//   1. Import SecretsVault for /vault commands
//   2. Add command cases for /vault, /rl, /cache
//   3. Add Phase 7 cron handlers to runCron()
//   4. Add SECRET_MASTER_KEY, VAULT_KV, RATE_KV, CACHE_KV to COMMANDS
// ============================================================

// ── New commands to add to COMMANDS map ───────────────────────
export const PHASE7_COMMANDS: Record<string, string> = {
  "/vault":  "Secrets vault. Usage: /vault list|delete <name>|rotate <name>",
  "/rl":     "Rate limit status. Usage: /rl [skill]",
  "/cache":  "Cache management. Usage: /cache stats|clear <pattern>",
};

// ── Command handler additions (paste into handleCommand switch) ──
export const PHASE7_COMMAND_HANDLERS = `
    case "/vault": {
      const sub  = args[0] ?? "list";
      const name = args.slice(1).join("_").toUpperCase();

      if (sub === "list") {
        const rows = await env.DB
          .prepare("SELECT name, hint, expires_at, rotated_at FROM secrets WHERE chat_id=? ORDER BY name")
          .bind(chatId)
          .all<{ name: string; hint: string; expires_at: string | null; rotated_at: string | null }>();
        const list = (rows.results ?? []);
        if (!list.length) { await tg(env, chatId, "🔐 No secrets stored."); return true; }
        const text = list.map((s) =>
          \`• *\${s.name}* (\`…\${s.hint}\`) — expires: \${s.expires_at ?? "never"}\`
        ).join("\\n");
        await tg(env, chatId, \`🔐 *Vault secrets (\${list.length}):*\\n\\n\${text}\`);
        return true;
      }

      if (sub === "delete" && name) {
        await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: \`vault_delete \${name}\`, contentType: "text" }),
        });
        return true;
      }

      if (sub === "rotate" && name) {
        await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: \`vault_rotate \${name}\`, contentType: "text" }),
        });
        return true;
      }

      await tg(env, chatId, "Usage: /vault list | /vault delete <NAME> | /vault rotate <NAME>");
      return true;
    }

    case "/rl": {
      const skill = args[0] ?? null;
      const rows  = await env.DB
        .prepare(
          "SELECT skill, action, created_at FROM rate_limit_hits WHERE chat_id=? ORDER BY created_at DESC LIMIT 10"
        )
        .bind(chatId)
        .all<{ skill: string | null; action: string; created_at: string }>();

      const hits = (rows.results ?? []);
      const statusLine = skill
        ? \`Checking \\\`\${skill}\\\`...\`
        : "Checking all tracked skills...";

      await tg(env, chatId,
        \`*Rate Limit Status*\\n\${statusLine}\\n\\n\` +
        (hits.length
          ? \`*Recent hits:*\\n\${hits.map((h) => \`• \${h.skill ?? "global"} → \${h.action} at \${h.created_at.slice(11,19)}\`).join("\\n")}\`
          : "✅ No rate limit hits recorded.")
      );

      // Also trigger agent to show live remaining counts
      await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: "rate_limit_usage", contentType: "text" }),
      });
      return true;
    }

    case "/cache": {
      const sub     = args[0] ?? "stats";
      const pattern = args.slice(1).join(":");

      if (sub === "stats") {
        const policies = await env.DB
          .prepare("SELECT cache_type, ttl_sec, max_size_kb FROM kv_cache_policies WHERE active=1")
          .all<{ cache_type: string; ttl_sec: number; max_size_kb: number }>();
        const lines = (policies.results ?? [])
          .map((p) => \`• \${p.cache_type}: \${p.ttl_sec}s TTL, max \${p.max_size_kb}KB\`)
          .join("\\n");
        await tg(env, chatId, \`📊 *KV Cache Policies:*\\n\\n\${lines || "No policies found."}\`);
        return true;
      }

      if (sub === "clear" && pattern) {
        await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: \`cache_invalidate \${pattern}\`, contentType: "text" }),
        });
        return true;
      }

      await tg(env, chatId, "Usage: /cache stats | /cache clear <pattern>");
      return true;
    }
`;

// ── Cron additions (merge into runCron() in index.ts) ─────────
export const PHASE7_CRON_HANDLERS = `
  // Secret expiry sweep (hourly)
  if (event.cron === "0 * * * *") {
    const vault = new SecretsVault({
      DB:                env.DB,
      VAULT_KV:          env.VAULT_KV,
      SECRET_MASTER_KEY: env.SECRET_MASTER_KEY,
    });
    const swept = await vault.sweepExpired().catch(() => 0);
    if (swept > 0) console.log(\`[Cron] Swept \${swept} expired secrets\`);

    // KV cache warm: pre-load skill defs
    if (env.CACHE_KV) {
      const cache = new KVCache({ DB: env.DB, CACHE_KV: env.CACHE_KV });
      await cache.getOrSet("skill_def", "all", async () => {
        const r = await env.DB.prepare("SELECT name,description,input_schema,active FROM skills WHERE active=1").all();
        return r.results ?? [];
      }).catch(() => {});
    }
  }

  // Daily: log rotation reminders for secrets approaching expiry
  if (event.cron === "0 0 * * *") {
    const soon = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const rows = await env.DB
      .prepare("SELECT chat_id, name, expires_at FROM secrets WHERE expires_at IS NOT NULL AND expires_at < ?")
      .bind(soon)
      .all<{ chat_id: string; name: string; expires_at: string }>();

    // Group by chat_id and notify
    const byChatMap = new Map<string, string[]>();
    for (const r of rows.results ?? []) {
      const curr = byChatMap.get(r.chat_id) ?? [];
      curr.push(\`\\\`\${r.name}\\\` (expires \${r.expires_at.slice(0,10)})\`);
      byChatMap.set(r.chat_id, curr);
    }
    for (const [chatId, names] of byChatMap) {
      await fetch(\`\${env.TELEGRAM_API_URL}/bot\${env.TELEGRAM_BOT_TOKEN}/sendMessage\`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id:    chatId,
          text:       \`⚠️ *Secrets expiring soon:*\\n\${names.join("\\n")}\\n\\nUse /vault rotate <NAME> to renew.\`,
          parse_mode: "Markdown",
        }),
      }).catch(() => {});
    }
  }
`;

// ── Imports to add at top of index.ts ────────────────────────
export const PHASE7_IMPORTS = `
import { SecretsVault } from "./lib/secrets-vault";
import { KVCache }       from "./lib/kv-cache";
`;
