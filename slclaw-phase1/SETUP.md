# SLC LAW — Phase 1 Setup Guide

## Prerequisites
- Cloudflare account (free tier sufficient)
- Node.js ≥ 18
- `npm install -g wrangler` (or `npx wrangler`)
- Telegram bot token from @BotFather
- Anthropic API key (free tier)

---

## Step 1: Install dependencies

```bash
npm install
```

---

## Step 2: Create Cloudflare resources

```bash
# Create D1 database
wrangler d1 create slclaw-db
# → Copy the database_id into wrangler.toml

# Create R2 buckets
wrangler r2 bucket create slclaw-workspace
wrangler r2 bucket create slclaw-media
```

---

## Step 3: Apply D1 schema

```bash
# Production
npm run db:init

# Local dev
npm run db:local
```

---

## Step 4: Set secrets

```bash
wrangler secret put TELEGRAM_BOT_TOKEN
# → paste your bot token

wrangler secret put TELEGRAM_SECRET_TOKEN
# → paste any random string (e.g. openssl rand -hex 16)

wrangler secret put ANTHROPIC_API_KEY
# → paste your Anthropic API key
```

---

## Step 5: Upload workspace files to R2

```bash
# Upload SOUL.md for CodeClaw
wrangler r2 object put slclaw-workspace/workspaces/CodeClaw/SOUL.md \
  --file workspaces/CodeClaw/SOUL.md

# Repeat for PlanBot/TestBot/ReviewBot as you create their SOUL.md files
```

---

## Step 6: Deploy

```bash
# Preview deployment
npm run preview

# Production
npm run deploy
```

---

## Step 7: Register Telegram webhook

```bash
curl -X POST https://YOUR_WORKER.workers.dev/api/set-webhook \
  -H "Content-Type: application/json" \
  -d '{"webhook_url": "https://YOUR_WORKER.workers.dev/api/gateway"}'
```

---

## Step 8: Test

Send `/start` to your bot in Telegram.

---

## Architecture Summary

```
Telegram → POST /api/gateway
              │
              ▼ (verify secret token)
         normalizeMessage()
              │
              ▼ (command? → handle inline)
         SESSION_DO.idFromName(chat_id)
              │
              ▼
         SessionDurableObject
              │
         ┌────┴────────────────────────────┐
         │ buildContext()                  │
         │   R2: SOUL.md + AGENTS.md       │
         │   D1: memory chunks (RAG)       │
         │   in-memory: context window     │
         └────┬────────────────────────────┘
              │
         ┌────┴────────────────────────────┐
         │ Anthropic API (streaming SSE)   │
         │   tools: fs_read/write/list     │
         │           sessions_send         │
         │           sub_agent             │
         │           memory_search         │
         └────┬────────────────────────────┘
              │
         executeSkill() → R2 / D1 / AGENT_DO
              │
         sendTelegramMessage()
              │
         flushMemoryToD1()
```

---

## Phase Roadmap

| Phase | Status | Description |
|-------|--------|-------------|
| 1 | ✅ Done | wrangler.toml + schema.sql + SessionDO + Gateway |
| 2 | 🔜 Next | Context builder, AGENTS.md parsing, memory RAG |
| 3 | 📋 Planned | Skills registry, browser (Puppeteer Workers), code_exec |
| 4 | 📋 Planned | Multi-agent full routing, CodeClaw workspace, coding flows |

---

## Continuing

Use the master prompt:

```
Master Prompt Phase 2: Agent context builder + AGENTS.md parsing + memory RAG
```
