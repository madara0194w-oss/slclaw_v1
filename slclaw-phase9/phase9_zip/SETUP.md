# SLC LAW — Phase 9 Setup Guide

## What's New in Phase 9

- **Admin Web UI** (`src/lib/admin-ui.ts`) — Full single-page dashboard served directly from the Worker. Dark GitHub-style theme. Tabs: Overview, Sessions, Agents, Tool Calls, Skills, Memory, Multi-Bot, Webhooks, Config, Cron Log, Export, Marketplace. No external hosting or CDN needed.
- **Conversation Export** (`src/lib/conversation-export.ts`) — Export full chat history in 4 formats: **JSON** (structured, all data), **Markdown** (readable with message bubbles + tool call table), **CSV** (importable to spreadsheets), **HTML** (styled chat view with download). Includes messages, memory, tool calls, routing events, and file diffs.
- **Agent Marketplace** (`src/lib/marketplace.ts`) — Built-in package registry with 6 agents/packs. LLM-callable tools: `marketplace_list/search/info/install`. Install = writes SOUL.md + AGENTS.md fragment to R2, upserts agent row in D1. Packages: DevOps Agent, DocBot, SQLBot, Security Pack, Analytics Agent, Form Builder.

---

## File Structure (Phase 9)

```
src/
├── lib/
│   ├── admin-ui.ts              ← NEW: single-page admin dashboard
│   ├── conversation-export.ts   ← NEW: JSON/MD/CSV/HTML export
│   └── marketplace.ts           ← NEW: package registry + install

migrations/
└── 008_phase9.sql               ← NEW: marketplace_installs, export_log, admin_access_log

tests/
└── phase9.test.ts               ← NEW: 35+ unit tests
```

---

## Step 1: Wire into index.ts

Add to the `fetch()` handler in `src/index.ts`:

```typescript
import { handleAdminAPI, checkAdminAuth, serveAdminUI } from "./lib/admin-ui";
import { ConversationExporter }                          from "./lib/conversation-export";

// In fetch():
if (path === "/admin" || path === "/admin/") {
  if (!checkAdminAuth(request, env)) return new Response("Unauthorized", { status: 401 });
  return serveAdminUI(url.hostname);
}
if (path.startsWith("/admin/api/export/") && request.method === "GET") {
  if (!checkAdminAuth(request, env)) return new Response("Unauthorized", { status: 401 });
  const chatId = path.split("/")[4] ?? "";
  const fmt    = url.searchParams.get("format") ?? "json";
  const exporter = new ConversationExporter({ DB: env.DB });
  const output   = await exporter.export(chatId, fmt as never);
  return new Response(output, { headers: { "Content-Type": fmt === "html" ? "text/html" : "text/plain" } });
}
if (path.startsWith("/admin/api/") && request.method !== "POST" || path.startsWith("/admin/api/agent/")) {
  if (!checkAdminAuth(request, env)) return new Response("Unauthorized", { status: 401 });
  return handleAdminAPI(request, { DB: env.DB, TELEGRAM_SECRET_TOKEN: env.TELEGRAM_SECRET_TOKEN }, path);
}
```

### Also add marketplace tools to registry.ts:
```typescript
import { executeMarketplaceSkill, MARKETPLACE_TOOL_DEFS } from "../lib/marketplace";

// In executeSkill():
const MARKETPLACE_OPS = new Set(["marketplace_list","marketplace_search","marketplace_info","marketplace_install"]);
if (MARKETPLACE_OPS.has(skillName)) {
  return executeMarketplaceSkill(skillName, input, { DB: env.DB, R2: env.R2, ANTHROPIC_MODEL: env.ANTHROPIC_MODEL }, sessionCtx);
}

// In buildToolDefs():
for (const t of MARKETPLACE_TOOL_DEFS) {
  if (!existing.has(t.name)) tools.push(t);
}
```

---

## Step 2: Apply Migration

```bash
wrangler d1 execute slclaw-db --file=migrations/008_phase9.sql
# local:
wrangler d1 execute slclaw-db --local --file=migrations/008_phase9.sql
```

## Step 3: Deploy

```bash
npm run deploy
```

## Step 4: Access Admin UI

```
https://YOUR_WORKER.workers.dev/admin?token=YOUR_TELEGRAM_SECRET_TOKEN
```

Or use the Authorization header:
```bash
curl https://YOUR_WORKER.workers.dev/admin/api/overview \
  -H "Authorization: Bearer YOUR_SECRET_TOKEN"
```

---

## Admin UI Tabs

| Tab | Shows |
|-----|-------|
| Overview | Message count, tool calls, latency, error rate, agents |
| Sessions | All chat sessions with last-active timestamp |
| Agents | Agent configs, skills, model settings |
| Tool Calls | Recent skill invocations with latency and errors |
| Skills | Full skill registry |
| Memory | Inspect memory chunks for a specific chat |
| Multi-Bot | Registered bot configurations |
| Webhooks | Webhook configs + recent delivery log |
| Config | D1 config key-value pairs |
| Cron Log | Background task execution history |
| Export | Export conversations to JSON/MD/CSV/HTML |
| Marketplace | Install agent packages with one click |

---

## Marketplace Packages

| Package | Type | Description |
|---------|------|-------------|
| DevOps Agent 🚀 | agent | Cloudflare deployment automation |
| DocBot 📚 | agent | API docs + README generation |
| SQLBot 🗄️ | agent | D1 schema advisor + migrations |
| Security Pack 🔒 | soul | Enhanced ReviewBot + OWASP Top 10 |
| Analytics Agent 📈 | agent | Weekly D1 usage reports |
| Form Builder 📋 | workflow | Multi-step Telegram forms |

### Install via bot:
```
Install the DevOps Agent from the marketplace
```
CodeClaw calls `marketplace_install { id: "devops-agent" }` → writes SOUL.md to R2, upserts agent in D1.

---

## Export Formats

| Format | Use case |
|--------|----------|
| JSON | Full structured data, API integrations |
| Markdown | Human-readable, archive, documentation |
| CSV | Excel/Sheets analysis, pivot tables |
| HTML | Shareable chat view, client reports |

### Export via admin UI
Go to `/admin?token=...` → Export tab → enter chat_id → select format → Export

### Export via API
```bash
curl "https://YOUR_WORKER.workers.dev/admin/api/export/123456?format=markdown&token=SECRET" \
  -o conversation.md
```

---

## Phase Roadmap

| Phase | Status | Description |
|-------|--------|-------------|
| 1–8 | ✅ Done | Foundation → Observability |
| 9 | ✅ Done | Admin UI + Export + Marketplace |
| 10 | 🔜 Next | Testing harness + CI/CD pipeline |
| 11 | 🔜 | Production hardening + DO hibernation |
| 12 | 🔜 | Full OpenClaw fidelity audit |

---

## Next Phase

```
Master Prompt Phase 10: Testing harness + CI/CD pipeline + wrangler deploy automation
```
