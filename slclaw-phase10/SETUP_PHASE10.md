# SLC LAW — Phase 10 Setup Guide

## What's New in Phase 10

- **Vitest Config** (`vitest.config.ts`) — Dual pool setup: `node` (fast, pure logic) and `workers` (Miniflare-backed integration). Coverage gates at 70%+. JSON output for CI artifact upload.
- **Telegram Simulator** (`tests/helpers/tg-simulator.ts`) — Full webhook simulation without a real bot. `sendMessage()`, `sendCommand()`, `pressButton()`, `sendPhoto()`. SSE stream parser captures agent events. Session state + memory inspection helpers. D1 fixture seeding + cleanup utilities.
- **Mock Factories** (`tests/helpers/mocks.ts`) — `MockD1Database` (CRUD + WHERE filtering), `MockKVNamespace` (TTL + prefix list), `MockR2Bucket` (get/put/list/delete). `createMockEnv()` — full typed Env mock with one call. All mocks are pure in-memory, zero deps.
- **Phase 10 Tests** (`tests/phase10.test.ts`) — 40+ unit tests: simulator helpers, mock correctness, HMAC signing, multi-bot DO scoping, export format shapes, observability data, CI env validation, skill dispatch routing completeness.
- **GitHub Actions CI/CD** (`.github/workflows/ci.yml`) — 8 jobs: TypeScript → Unit Tests → Integration Tests (Miniflare) → Lint → Security scan → Deploy Preview → Deploy Production → Nightly Schema Validation. Coverage gate, hardcoded secret scan, automatic webhook registration, health check, migration ordering check.
- **Deploy Script** (`scripts/deploy.sh`) — `--preview`, `--migrate-only`, `--dry-run`, `--rollback`, `--skip-tests`, `--skip-webhook`. Auto-applies all migrations in order, seeds R2, registers webhook, smoke tests health endpoint.
- **Updated `package.json`** — 20 scripts covering every deploy/test/migration combination.

---

## File Structure (Phase 10)

```
.github/
└── workflows/
    └── ci.yml                    ← NEW: 8-job CI/CD pipeline

tests/
├── helpers/
│   ├── tg-simulator.ts           ← NEW: Telegram webhook simulator
│   └── mocks.ts                  ← NEW: D1/KV/R2/Env mock factories
├── unit/                         ← Place new unit tests here
├── integration/                  ← Place Miniflare integration tests here
├── e2e/                          ← Place E2E tests here
└── phase10.test.ts               ← NEW: harness self-tests + routing coverage

vitest.config.ts                  ← NEW: dual-pool vitest config
scripts/deploy.sh                 ← NEW: full deploy automation
package.json                      ← UPDATED: v10.0.0 with all scripts
```

---

## Quick Start

### Run all unit tests
```bash
npm run test:unit
```

### Run with coverage
```bash
npm run test:coverage
# Report: coverage/index.html
```

### Run integration tests (requires wrangler + local D1)
```bash
npm run db:migrate:local
npm run test:workers
```

### Full deploy (production)
```bash
npm run deploy
```

### Preview deploy
```bash
npm run deploy:preview
```

### Dry run (see what would happen)
```bash
npm run deploy:dry
```

---

## GitHub Actions Setup

### Required Repository Secrets
Go to: GitHub → Settings → Secrets and Variables → Actions

| Secret | Value |
|--------|-------|
| `CF_API_TOKEN` | Cloudflare API token with Workers + D1 + R2 + KV permissions |
| `CF_ACCOUNT_ID` | Your Cloudflare account ID |
| `ANTHROPIC_API_KEY` | Anthropic API key (for integration tests) |
| `TELEGRAM_BOT_TOKEN` | Your bot token |
| `TELEGRAM_SECRET_TOKEN` | Webhook secret (from wrangler secret) |
| `TEST_SECRET_MASTER_KEY` | 32-byte hex key for test vault (can differ from prod) |

### Required Repository Environments
Create two environments in GitHub Settings → Environments:
- **preview** — no required reviewers
- **production** — require 1 reviewer + protection rules

### Cloudflare API Token Permissions
When creating `CF_API_TOKEN`, grant:
- Workers Scripts: Edit
- D1: Edit
- KV Storage: Edit
- R2 Storage: Edit
- Workers Routes: Edit
- Account Settings: Read

---

## CI Pipeline Flow

```
push/PR
  │
  ├── TypeScript (typecheck)
  │     ↓
  ├── Unit Tests  ←── node pool, fast (<30s)
  │     ↓
  ├── Integration Tests  ←── workers pool, Miniflare (~2min)
  │     ↓
  ├── Lint + Security scan
  │     ↓
  ├── Deploy Preview  ←── on PR or manual
  │     ↓
  └── Deploy Production  ←── on main push or manual
        ├── wrangler deploy
        ├── D1 migrations (all *.sql in order)
        ├── R2 seed (workspace files)
        ├── Telegram webhook registration
        └── Health check smoke test
```

---

## Writing Tests

### Unit test (fast, no Workers globals)
```typescript
// tests/unit/my-feature.test.ts
import { describe, it, expect } from "vitest";
import { createMockEnv } from "../helpers/mocks";
import { MyFeature }     from "../../src/lib/my-feature";

describe("MyFeature", () => {
  it("does the thing", async () => {
    const env = createMockEnv();
    const f   = new MyFeature({ DB: env.DB, R2: env.R2 });
    const res = await f.doThing("input");
    expect(res.ok).toBe(true);
  });
});
```

### Integration test (Miniflare, real D1/KV/R2)
```typescript
// tests/integration/session.test.ts
import { SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { buildTextUpdate } from "../helpers/tg-simulator";

describe("Session integration", () => {
  it("handles /start command", async () => {
    const update = buildTextUpdate({ chatId: 123, text: "/start" });
    const res = await SELF.fetch("http://localhost/api/gateway", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "test_secret_token",
      },
      body: JSON.stringify(update),
    });
    expect(res.status).toBe(200);
  });
});
```

### Simulate a full conversation
```typescript
const sim = new TelegramSimulator("http://localhost:8787", "test_secret_token");
await sim.sendCommand(123, "/start");
const res = await sim.sendMessage(123, "build a rate limiter");
expect(res.ok).toBe(true);
// Check agent events emitted
expect(res.events.some((e) => e.type === "agent_switch" || e.type === "text")).toBe(true);
```

---

## Coverage Thresholds

Configured in `vitest.config.ts`. CI will fail if below:

| Metric | Threshold |
|--------|-----------|
| Lines | 70% |
| Functions | 70% |
| Branches | 65% |
| Statements | 70% |

View coverage report:
```bash
npm run test:coverage
open coverage/index.html
```

---

## Local .env.deploy (for deploy.sh)

Create `.env.deploy` (gitignored) for local deploys:
```bash
TELEGRAM_SECRET_TOKEN=your_secret_token
CLOUDFLARE_API_TOKEN=your_cf_token
CLOUDFLARE_ACCOUNT_ID=your_account_id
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
| 8 | ✅ Done | Observability + webhooks + multi-bot |
| 9 | ✅ Done | Admin UI + export + marketplace |
| 10 | ✅ Done | Testing harness + CI/CD + deploy automation |
| 11 | 🔜 Next | Production hardening + DO hibernation + alarms |
| 12 | 🔜 | Full OpenClaw fidelity audit + 95% parity check |

---

## Next Phase

```
Master Prompt Phase 11: Production hardening + DO hibernation + alarms + error recovery
```
