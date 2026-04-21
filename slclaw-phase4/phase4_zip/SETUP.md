# SLC LAW — Phase 4 Setup Guide

## What's New in Phase 4

- **Multi-Agent Router** (`src/lib/multi-agent-router.ts`) — `runCodingFlow()`, `runSubAgent()`, `logRoutingEvent()`, `isCodingFlowRequest()`, `parseFlowCommand()`
- **Full Coding Flow** — auto-detected from message text → Plan (PlanBot) → Test (TestBot) → Review (ReviewBot), outputs saved to R2
- **`/flow` command** — explicit multi-agent fan-out: `/flow PlanBot,TestBot <task>`
- **Agent routing logging** — all auto-switches recorded to `routing_events` D1 table
- **Context snapshots** — debug logging to `context_snapshots` when `ENVIRONMENT=development`
- **`/stats` and `/compact` commands** — memory stats and manual compaction
- **Updated `index.ts`** — cleaner command routing, `/flow` forwarded to SessionDO
- **Phase 4 SOUL.md files** — CodeClaw, PlanBot, TestBot, ReviewBot workspace files

---

## File Structure (Phase 4 additions)

```
src/
├── index.ts                              ← Updated: /flow, /stats, /compact
├── durable-objects/
│   └── session.do.ts                     ← Updated: Phase 4 agent loop
├── lib/
│   ├── multi-agent-router.ts             ← NEW: coding flow + sub-agent runner
│   ├── context-builder.ts                ← Phase 2 (unchanged)
│   ├── agents-parser.ts                  ← Phase 2 (unchanged)
│   └── memory-manager.ts                 ← Phase 2 (unchanged)
└── skills/                               ← Phase 3 (unchanged)

workspaces/
├── CodeClaw/SOUL.md                      ← Updated: Phase 4
├── PlanBot/SOUL.md                       ← Phase 2 (present in uploads)
├── TestBot/SOUL.md                       ← NEW
└── ReviewBot/SOUL.md                     ← NEW

migrations/
└── 003_phase4.sql                        ← NEW: flow_runs table + config

tests/
└── phase4.test.ts                        ← NEW: router + flow tests
```

---

## Step 1: Apply Phase 4 Migration

```bash
# Production
wrangler d1 execute slclaw-db --file=migrations/003_phase4.sql

# Local
wrangler d1 execute slclaw-db --local --file=migrations/003_phase4.sql
```

## Step 2: Upload workspace SOULs to R2

```bash
./scripts/seed-r2.sh
# Or manually:
wrangler r2 object put slclaw-workspace/workspaces/CodeClaw/SOUL.md \
  --file workspaces/CodeClaw/SOUL.md
wrangler r2 object put slclaw-workspace/workspaces/TestBot/SOUL.md \
  --file workspaces/TestBot/SOUL.md
wrangler r2 object put slclaw-workspace/workspaces/ReviewBot/SOUL.md \
  --file workspaces/ReviewBot/SOUL.md
```

## Step 3: Deploy

```bash
npm run deploy
```

## Step 4: Run Tests

```bash
npm test
# or Phase 4 only:
npx vitest run tests/phase4.test.ts
```

---

## New Commands

| Command | Description |
|---------|-------------|
| `/flow PlanBot,ReviewBot <task>` | Run task through specified agents in order |
| `/stats` | Memory chunks + token budget |
| `/compact` | Manually trigger memory compaction |

---

## Coding Flow Auto-Detection

When a message matches patterns like "build the X", "implement a Y", "build and test Z", CodeClaw automatically runs:

1. **PlanBot** → detailed implementation plan → saved to `workspaces/CodeClaw/plans/`
2. **TestBot** → test suite for the plan → saved to `workspaces/CodeClaw/tests/`
3. **ReviewBot** → review of plan + tests → saved to `workspaces/CodeClaw/reviews/`
4. Summary sent to Telegram with all R2 paths.

To trigger manually: `/flow PlanBot,TestBot,ReviewBot build a rate limiter`

---

## Routing Logic

Auto-routing uses trigger keyword scoring from `AGENTS.md`. When a message better matches a sub-agent's triggers than the current agent, it switches automatically (with Telegram notification). All switches are logged to `routing_events`.

---

## Phase Roadmap

| Phase | Status | Description |
|-------|--------|-------------|
| 1 | ✅ Done | wrangler.toml + schema.sql + SessionDO + Gateway |
| 2 | ✅ Done | ContextBuilder + AGENTS.md parsing + memory RAG |
| 3 | ✅ Done | Skills registry + browser + code_exec sandbox |
| 4 | ✅ Done | Multi-agent routing + coding flows + /flow command |
| 5 | 🔜 Next | Telegram media handling + voice transcription + inline keyboards |

---

## Next Phase

```
Master Prompt Phase 5: Telegram media handling + voice transcription + inline keyboards
```
