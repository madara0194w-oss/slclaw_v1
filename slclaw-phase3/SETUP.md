# SLC LAW — Phase 3 Setup Guide

## What's New in Phase 3
- **Skills Registry** (`src/skills/registry.ts`) — D1-backed skill loader with 5-min cache
- **fs skill** (`src/skills/fs.ts`) — R2 read/write/list/delete with D1 manifest
- **browser skill** (`src/skills/browser.ts`) — `browser_fetch` (plain HTTP, free) + `browser_screenshot` (Browser Rendering, paid)
- **code_exec skill** (`src/skills/code_exec.ts`) — sandboxed JS/TS execution in Worker isolate
- **sessions_send / sub_agent / memory_search** — split into individual modules
- **session.do.ts** — multi-turn tool loop (max 6 turns), wired to registry

---

## File Structure (Phase 3)

```
src/
├── index.ts                          ← Gateway Worker (unchanged)
├── durable-objects/
│   └── session.do.ts                 ← Updated: uses registry, multi-turn loop
└── skills/
    ├── registry.ts                   ← NEW: loads skills from D1, dispatches
    ├── fs.ts                         ← NEW: R2 fs_read/write/list/delete
    ├── browser.ts                    ← NEW: browser_fetch + browser_screenshot
    ├── code_exec.ts                  ← NEW: sandboxed JS/TS eval
    ├── sessions_send.ts              ← NEW: Telegram message sender
    ├── sub_agent.ts                  ← NEW: AgentDO delegation
    └── memory_search.ts              ← NEW: BM25 memory search
```

---

## Step 1: Apply Phase 3 D1 Migration

```bash
# Production
wrangler d1 execute slclaw-db --file=schema_phase3.sql

# Local dev
wrangler d1 execute slclaw-db --local --file=schema_phase3.sql
```

---

## Step 2: Deploy

```bash
npm run deploy
```

---

## Step 3: (Optional) Enable Browser Screenshots

Browser screenshots require the **Workers paid plan** ($5/month).

1. Upgrade your Cloudflare account to the paid Workers plan.
2. Uncomment the `[[browser]]` binding in `wrangler.toml`:
   ```toml
   [[browser]]
   binding = "BROWSER"
   ```
3. Redeploy: `npm run deploy`

Without this, `browser_screenshot` returns a helpful message explaining how to enable it.
`browser_fetch` (plain HTTP) works on the free plan — no changes needed.

---

## Skill Reference

| Skill | Free Plan | Description |
|-------|-----------|-------------|
| `fs_read` | ✅ | Read file from R2 |
| `fs_write` | ✅ | Write file to R2 |
| `fs_list` | ✅ | List R2 prefix |
| `fs_delete` | ✅ | Delete R2 file |
| `browser_fetch` | ✅ | HTTP fetch → text |
| `browser_screenshot` | 💰 Paid | Screenshot → R2 PNG |
| `code_exec` | ✅ | Sandboxed JS/TS eval |
| `sessions_send` | ✅ | Send Telegram message |
| `sub_agent` | ✅ | Delegate to PlanBot/TestBot/ReviewBot |
| `memory_search` | ✅ | BM25 search memory |

---

## code_exec Security Model

- `fetch`, `WebSocket`, `XMLHttpRequest` are blocked
- `eval` and `new Function` are blocked inside the sandbox
- CPU timeout: default 5s, max 10s
- Output truncated at 16 KB
- TypeScript type annotations are stripped via regex before eval

---

## Testing Locally

```bash
# Start local dev server
wrangler dev

# Test health
curl http://localhost:8787/api/health

# Simulate a Telegram message (update_id must be unique)
curl -X POST http://localhost:8787/api/gateway \
  -H "Content-Type: application/json" \
  -H "X-Telegram-Bot-Api-Secret-Token: your_secret" \
  -d '{
    "update_id": 1001,
    "message": {
      "message_id": 1,
      "from": {"id": 123, "username": "testuser"},
      "chat": {"id": 123, "type": "private"},
      "text": "list my workspace files"
    }
  }'
```

---

## Phase Roadmap

| Phase | Status | Description |
|-------|--------|-------------|
| 1 | ✅ Done | wrangler.toml + schema.sql + SessionDO + Gateway |
| 2 | ✅ Done | Context builder, AGENTS.md parsing, memory RAG |
| 3 | ✅ Done | Skills registry, browser, code_exec sandbox |
| 4 | 🔜 Next | Multi-agent routing, CodeClaw workspace, coding flows |

---

## Next Phase

```
Master Prompt Phase 4: Multi-agent routing + CodeClaw workspace + full coding flows
```
