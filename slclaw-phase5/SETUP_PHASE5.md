# SLC LAW — Phase 5 Setup Guide

## What's New in Phase 5

- **Media Handler** (`src/lib/media-handler.ts`) — Downloads Telegram photos, documents, and voice messages to R2. Voice → Anthropic transcription. Photos → vision description. Text/code documents → UTF-8 decode injected into LLM context.
- **Inline Keyboards** (`src/lib/keyboards.ts`) — Agent switcher, skill quick-launch, file browser with pagination, flow confirm, yes/no dialogs.
- **Callback Query Handler** (`src/lib/callback-handler.ts`) — Routes button presses to agent switches, skill launches, flow execution, file reads, and memory compaction.
- **Updated `index.ts`** — `callback_query` updates handled. `/menu`, `/agents`, `/ls` commands with interactive keyboards. Media preprocessed before SessionDO. `allowed_updates` includes `callback_query`.

---

## File Structure (Phase 5 additions)

```
src/
├── index.ts                         ← Updated: keyboards, media, callback_query
└── lib/
    ├── media-handler.ts             ← NEW: photo/document/voice → R2 + LLM text
    ├── keyboards.ts                 ← NEW: InlineKeyboard builders
    └── callback-handler.ts         ← NEW: callback_query router

migrations/
└── 004_phase5.sql                   ← NEW: media_uploads + callback_log tables

tests/
└── phase5.test.ts                   ← NEW: keyboard + callback tests
```

---

## Step 1: Apply Phase 5 Migration

```bash
wrangler d1 execute slclaw-db --file=migrations/004_phase5.sql
# local:
wrangler d1 execute slclaw-db --local --file=migrations/004_phase5.sql
```

## Step 2: Re-register Webhook

The webhook must now include `callback_query` in `allowed_updates`:

```bash
curl -X POST https://YOUR_WORKER.workers.dev/api/set-webhook \
  -H "Content-Type: application/json" \
  -d '{"webhook_url": "https://YOUR_WORKER.workers.dev/api/gateway"}'
```

This is done automatically by `/api/set-webhook` in Phase 5.

## Step 3: Deploy

```bash
npm run deploy
```

## Step 4: Run Tests

```bash
npm test
npx vitest run tests/phase5.test.ts
```

---

## New Commands

| Command | Description |
|---------|-------------|
| `/menu` | Show skill quick-launch keyboard |
| `/agents` | Show interactive agent switcher |
| `/ls [prefix]` | Browse R2 workspace files with pagination |
| `/status` | Now shows agent switcher keyboard inline |
| `/start` | Now shows quick-launch keyboard |

---

## Sending Media

Just send any of these to your bot — they're automatically processed before reaching CodeClaw:

| Type | Processing |
|------|-----------|
| 📸 Photo | Anthropic vision → description injected as text |
| 🎤 Voice | Anthropic audio → transcript injected as text |
| 📄 .ts/.py/.json/etc. | UTF-8 decoded → injected as code block |
| 📄 Binary docs | Size + mime type description injected |

All media stored permanently in the `MEDIA` R2 bucket at `media/{chat_id}/{type}/{timestamp}.{ext}`.

---

## Inline Keyboard Reference

| Keyboard | Triggered by |
|----------|-------------|
| Agent switcher | `/agents`, `/agent` (no arg), `/status` |
| Skill quick-launch | `/menu`, `/start` |
| File browser | `/ls [prefix]` |
| Flow confirm | `flowConfirmKeyboard()` (future: auto-prompt) |

---

## Phase Roadmap

| Phase | Status | Description |
|-------|--------|-------------|
| 1 | ✅ Done | Gateway + SessionDO + D1 schema |
| 2 | ✅ Done | ContextBuilder + AGENTS.md + memory RAG |
| 3 | ✅ Done | Skills registry + browser + code_exec |
| 4 | ✅ Done | Multi-agent routing + coding flows |
| 5 | ✅ Done | Media handling + voice + inline keyboards |
| 6 | 🔜 Next | Workspace file editor + diff viewer + GitHub integration |

---

## Next Phase

```
Master Prompt Phase 6: Workspace file editor + diff viewer + GitHub integration
```
