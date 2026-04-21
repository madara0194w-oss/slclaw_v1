# SLC LAW — Phase 8 Setup Guide

## What's New in Phase 8

- **Observability Dashboard** (`src/lib/observability.ts`) — D1-backed metrics aggregation. Tracks message throughput, skill latency (p50/p95/p99), error rates, memory stats, GitHub activity, and rate limit hits. `/dashboard [hours]` command. Hourly cron snapshot to `dashboard_snapshots` D1 table.
- **Webhook Delivery** (`src/lib/webhook-delivery.ts`) — Outbound webhooks with HMAC-SHA256 signatures (`X-SLC-Signature: sha256=...`), exponential backoff retry (0s → 2s → 8s, max 3 attempts), D1 delivery log. 11 event types: `message.in/out`, `tool.call/error`, `agent.switch`, `flow.done`, `memory.compact`, `github.push/pr`, `rate_limit.hit`, `session.start`. `/webhooks list|add|remove|log` command.
- **Multi-Bot Support** (`src/lib/multi-bot.ts`) — Multiple Telegram bots from one Worker. Each bot has its own path `/api/bot/{id}/gateway`, token, default agent, and allowlist. DO namespacing: `{botId}:{chatId}`. `/bots list|set-webhooks` command. `bot_register/list/deactivate/set_webhooks` LLM tools.
- **New D1 tables** — `bots`, `webhook_configs`, `webhook_deliveries`, `dashboard_snapshots`, `bot_events`, `cron_log`.
- **Cron visibility** — every cron run logged to `cron_log` with task name, duration, status, detail.

---

## File Structure (Phase 8)

```
src/
├── index.ts                           ← Updated: multi-bot routing, all Phase 8 commands
└── lib/
    ├── observability.ts               ← NEW: dashboard builder + Telegram formatter
    ├── webhook-delivery.ts            ← NEW: outbound webhooks + HMAC signing
    └── multi-bot.ts                   ← NEW: bot manager + DO namespacing

migrations/
└── 007_phase8.sql                     ← NEW: 6 new D1 tables

tests/
└── phase8.test.ts                     ← NEW: 35+ unit tests
```

---

## Step 1: Apply Phase 8 Migration

```bash
wrangler d1 execute slclaw-db --file=migrations/007_phase8.sql
# local:
wrangler d1 execute slclaw-db --local --file=migrations/007_phase8.sql
```

---

## Step 2: Deploy

```bash
npm run deploy
```

---

## Step 3: Run Tests

```bash
npx vitest run tests/phase8.test.ts
```

---

## New Commands (Phase 8)

| Command | Description |
|---------|-------------|
| `/dashboard [hours]` | Observability dashboard (default 24h) |
| `/webhooks list` | List outbound webhooks |
| `/webhooks add <url> <secret> [events...]` | Subscribe webhook |
| `/webhooks remove <url>` | Unsubscribe webhook |
| `/webhooks log` | View delivery log |
| `/bots list` | List registered bots |
| `/bots set-webhooks <worker_url>` | Register webhooks for all bots |

---

## Multi-Bot Setup

### Register a second bot

Send to your main bot:
```
Register a new bot with:
- id: planbot-public
- name: PlanBot Public
- token: <your-second-bot-token>
- default_agent: PlanBot
```

CodeClaw calls `bot_register`, stores the config in D1.

### Set webhook for the new bot

```bash
curl -X POST https://YOUR_WORKER.workers.dev/api/bot/planbot-public/set-webhook \
  -H "Authorization: Bearer YOUR_SECRET_TOKEN"
```

Or via bot: `/bots set-webhooks https://YOUR_WORKER.workers.dev`

### Routing

Messages to bot `planbot-public` → DO `planbot-public:{chat_id}` → `PlanBot` as default agent. Completely isolated from the main bot's sessions.

---

## Outbound Webhooks

### Subscribe
```
/webhooks add https://my-server.com/slclaw-hook my-signing-secret message.in tool.call agent.switch
```

### Verify incoming webhook (receiver side)
```javascript
const sig  = req.headers["x-slc-signature"];     // "sha256=abc123..."
const body = await req.text();
const key  = await crypto.subtle.importKey("raw", encoder.encode(mySecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
const expected = "sha256=" + toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
const valid = expected === sig;
```

### Payload example
```json
{
  "id": "uuid-v4",
  "event": "tool.call",
  "chatId": "123456",
  "agentName": "CodeClaw",
  "ts": "2026-04-21T12:00:00.000Z",
  "data": { "skill": "github_push", "r2Key": "workspaces/CodeClaw/src/index.ts" }
}
```

---

## Dashboard Example

```
/dashboard 48
```

Output:
```
📊 SLC LAW Dashboard — Last 48h
2026-04-21 12:00:00 UTC

📨 Messages & Sessions
Messages: 142 | Sessions: 8
Tool calls: 380 | Avg latency: 840ms

🤖 Agents Active
• CodeClaw: 280 calls
• PlanBot: 60 calls
• TestBot: 40 calls

⚡ Top Skills
• fs_write: 90× avg 120ms
• code_exec: 45× avg 2100ms
• sub_agent: 30× avg 3400ms

🚨 Errors & Limits
Error rate: 1.3% | RL hits: 2

🧠 Memory
Chunks: 430 | Archived: 85

🐙 GitHub
Commits: 12 | PRs: 3
```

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
| 8 | ✅ Done | Observability dashboard + webhooks + multi-bot |

---

## Next Phase

```
Master Prompt Phase 9: Admin web UI + conversation export + agent marketplace
```
