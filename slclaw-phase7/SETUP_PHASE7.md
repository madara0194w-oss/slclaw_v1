# SLC LAW — Phase 7 Setup Guide

## What's New in Phase 7

- **Secrets Vault** (`src/lib/secrets-vault.ts`) — AES-GCM-256 envelope encryption. Plaintext never touches D1. Ciphertext in `VAULT_KV`, metadata (name, hint, expiry) in D1. HKDF key derivation from `SECRET_MASTER_KEY` Worker secret. Supports expiry, rotation, and cron-based sweep.
- **Rate Limiter** (`src/lib/rate-limiter.ts`) — Sliding-window counters in `RATE_KV` with auto-expiring TTLs. Rules loaded from D1 `rate_limit_rules` table. Per-skill + per-chat + global rules. Actions: `reject | queue | degrade`. Burst allowance support.
- **KV Cache Layer** (`src/lib/kv-cache.ts`) — L1 cache in front of R2 and D1. 7 cache types with D1-configured TTLs. `getOrSet()` cache-aside pattern. Pattern invalidation. `cachedR2Get()` / `cachedSkillDefs()` / `cachedBM25Pool()` drop-in helpers. Size guard (skip cache for values over policy max).
- **Vault Skill** (`src/skills/vault.ts`) — 9 LLM-callable tools: `vault_set/get/list/delete/rotate`, `rate_limit_check/usage`, `cache_stats/invalidate`.
- **3 KV Namespaces** — `VAULT_KV`, `RATE_KV`, `CACHE_KV` added to `wrangler.toml`.
- **New Commands** — `/vault`, `/rl`, `/cache`.
- **Daily cron** — secret expiry notifications. Hourly — sweep expired secrets + cache warm.

---

## File Structure (Phase 7)

```
src/
├── lib/
│   ├── secrets-vault.ts              ← NEW: AES-GCM-256 vault
│   ├── rate-limiter.ts               ← NEW: sliding-window KV limiter
│   └── kv-cache.ts                   ← NEW: KV cache layer + helpers
├── skills/
│   ├── vault.ts                      ← NEW: 9 vault + RL + cache tools
│   └── registry.phase7-additions.ts  ← Paste instructions for registry.ts
├── types/
│   └── env.phase7.ts                 ← Env interface additions
└── index.phase7-additions.ts         ← /vault /rl /cache commands + cron

migrations/
└── 006_phase7.sql                    ← secrets + rate_limit + kv_cache tables

tests/
└── phase7.test.ts                    ← 35+ unit tests
```

---

## Step 1: Create KV Namespaces

```bash
wrangler kv namespace create VAULT_KV
# → Paste the returned id into wrangler.toml [[kv_namespaces]] binding = "VAULT_KV"

wrangler kv namespace create RATE_KV
# → Paste id into binding = "RATE_KV"

wrangler kv namespace create CACHE_KV
# → Paste id into binding = "CACHE_KV"
```

---

## Step 2: Set SECRET_MASTER_KEY

```bash
# Generate a cryptographically random 32-byte key:
openssl rand -hex 32

# Store it as a Worker secret:
wrangler secret put SECRET_MASTER_KEY
# Paste the hex output when prompted.
```

**Never commit this key. Never log it. Store it only as a Worker secret.**

---

## Step 3: Apply Phase 7 Migration

```bash
wrangler d1 execute slclaw-db --file=migrations/006_phase7.sql
# local:
wrangler d1 execute slclaw-db --local --file=migrations/006_phase7.sql
```

---

## Step 4: Update Source Files

### 4a. Env interface (`src/durable-objects/session.do.ts`)
Add to the `Env` interface:
```typescript
VAULT_KV:          KVNamespace;
RATE_KV:           KVNamespace;
CACHE_KV:          KVNamespace;
SECRET_MASTER_KEY: string;
```

### 4b. Registry (`src/skills/registry.ts` or `registry.p6.ts`)
- Import `executeVaultSkill`, `VAULT_TOOL_DEFS` from `./vault`
- Import `withRateLimit`, `RateLimiter` from `../lib/rate-limiter`
- Import `KVCache`, `cachedSkillDefs` from `../lib/kv-cache`
- Replace `executeSkill()` with the rate-limit-wrapped version from `registry.phase7-additions.ts`
- Add `VAULT_TOOL_DEFS` to `buildToolDefs()`
- Replace `loadSkills()` with the KV-cached version

### 4c. Index (`src/index.ts`)
Paste from `index.phase7-additions.ts`:
- `/vault`, `/rl`, `/cache` command cases into `handleCommand()`
- Cron handlers into `runCron()`
- Imports at top of file

### 4d. Update CodeClaw skills in D1
```bash
wrangler d1 execute slclaw-db --command="
INSERT OR IGNORE INTO skills (name, description, handler_module, input_schema, is_builtin) VALUES
  ('vault_set',         'Store encrypted secret in vault',          'skills/vault', '{}', 1),
  ('vault_get',         'Retrieve secret from vault',               'skills/vault', '{}', 1),
  ('vault_list',        'List vault secret names and hints',        'skills/vault', '{}', 1),
  ('vault_delete',      'Delete a vault secret',                    'skills/vault', '{}', 1),
  ('vault_rotate',      'Re-encrypt vault secret with fresh IV',    'skills/vault', '{}', 1),
  ('rate_limit_check',  'Check rate limit status for a skill',      'skills/vault', '{}', 1),
  ('rate_limit_usage',  'Show rate limit usage across skills',      'skills/vault', '{}', 1),
  ('cache_stats',       'Show KV cache policies and stats',         'skills/vault', '{}', 1),
  ('cache_invalidate',  'Bust KV cache by key pattern',             'skills/vault', '{}', 1);
"
```

---

## Step 5: Deploy

```bash
npm run deploy
```

---

## Step 6: Run Tests

```bash
npx vitest run tests/phase7.test.ts
```

---

## Vault Usage

### Store a secret (via bot)
```
Store my GitHub token: ghp_xxxxxxxxxxxxxxxxxxxx
```
CodeClaw calls `vault_set { name: "GITHUB_TOKEN", value: "ghp_xxx..." }`.

### Use a stored secret in a tool call
CodeClaw will automatically call `vault_get { name: "GITHUB_TOKEN" }` then use the value in `github_config` or `github_push`.

### List secrets
```
/vault list
```

### Rotate a secret (re-encrypt with fresh IV)
```
/vault rotate GITHUB_TOKEN
```

### Delete a secret
```
/vault delete GITHUB_TOKEN
```

---

## Rate Limits Reference

| Skill | Limit | Window |
|-------|-------|--------|
| All skills (global) | 1000 | 1 hour |
| `code_exec` | 30 + 5 burst | 60s |
| `browser_fetch` | 60 + 10 burst | 60s |
| `browser_screenshot` | 10 + 2 burst | 60s |
| `github_push` | 20 + 3 burst | 60s |
| `github_commit_multi` | 10 + 2 burst | 60s |
| `sub_agent` | 50 + 5 burst | 60s |

Custom rules can be added to D1 `rate_limit_rules` without redeploying.

---

## KV Cache Reference

| Cache Type | TTL | Max Size | What's cached |
|-----------|-----|----------|---------------|
| `r2_file` | 5m | 512KB | SOUL.md, AGENTS.md, workspace files |
| `agent_context` | 10m | 128KB | Assembled LLM context |
| `skill_def` | 1hr | 64KB | D1 skills table |
| `session_snap` | 1m | 256KB | D1 session row |
| `memory_rag` | 2m | 256KB | BM25 search results |
| `github_file` | 3m | 512KB | GitHub file reads |
| `bm25_index` | 5m | 1MB | BM25 candidate pool |

---

## Security Notes

- `SECRET_MASTER_KEY` is a Cloudflare Worker secret — never accessible via the API, never in logs.
- AES-GCM uses a fresh random 12-byte IV per `vault_set` call — re-encrypting the same plaintext produces different ciphertext.
- `vault_get` returns plaintext to the LLM. The LLM should use it immediately in tool calls and not include it in response text.
- Secrets are scoped per `chat_id` — users cannot access each other's secrets.
- The D1 `secrets` table stores only: name, KV key path, hint (last 4 chars), expiry, created/rotated timestamps. Zero plaintext.

---

## Phase Roadmap

| Phase | Status | Description |
|-------|--------|-------------|
| 1 | ✅ Done | Gateway + SessionDO + D1 schema |
| 2 | ✅ Done | ContextBuilder + AGENTS.md + memory RAG |
| 3 | ✅ Done | Skills registry + browser + code_exec |
| 4 | ✅ Done | Multi-agent routing + coding flows |
| 5 | ✅ Done | Media handling + voice + inline keyboards |
| 6 | ✅ Done | Workspace editor + diff viewer + GitHub |
| 7 | ✅ Done | Secrets vault + rate limiting + KV caching |
| 8 | 🔜 Next | Observability dashboard + webhook delivery + multi-bot |

---

## Next Phase

```
Master Prompt Phase 8: Observability dashboard + webhook delivery + multi-bot support
```
