# SLC LAW — Phase 6 Setup Guide

## What's New in Phase 6

- **Workspace File Editor** (`src/lib/workspace-editor.ts`) — Per-chat editor state machine. Open → patch (replace_block, insert_after, delete_lines, full_replace, append, prepend) → save with automatic diff. Live buffer in R2, snapshots + history in D1.
- **Diff Engine** (`src/lib/diff-engine.ts`) — Pure TypeScript Myers diff algorithm. Zero npm deps. Produces unified diffs, hunk objects, stats, SHA-256 fingerprints. Telegram-safe rendering with line truncation.
- **GitHub Integration Client** (`src/lib/github-client.ts`) — Full GitHub REST API v3 wrapper (no Octokit). File CRUD via Contents API, multi-file commits via Git Trees API, branch management, PR create/list/comment.
- **GitHub Skill** (`src/skills/github.ts`) — 15 LLM-callable tools: `github_config`, `github_read`, `github_push`, `github_commit_multi`, `github_pr_create`, `github_pr_list`, `github_branch_*`, `github_diff`, `editor_open`, `editor_patch`, `editor_save`, `editor_diff`, `editor_close`, `editor_history`.
- **Phase 6 Keyboards** (`src/lib/keyboards.phase6.ts`) — Editor controls (save/diff/close/push), PR actions, branch selector, diff hunk navigation, commit confirmation.
- **New Commands** — `/edit`, `/save`, `/diff`, `/close`, `/push`, `/pr`, `/git`.
- **D1 Migration** — `editor_sessions`, `file_diffs`, `github_configs`, `pull_requests`, `github_commits` tables.

---

## File Structure (Phase 6)

```
src/
├── index.ts                            ← Add Phase 6 commands from index.phase6-additions.ts
├── skills/
│   ├── registry.p6.ts                  ← Replace registry.ts content with this
│   └── github.ts                       ← NEW: 15 GitHub + editor tools
└── lib/
    ├── diff-engine.ts                  ← NEW: Myers diff, unified format, Telegram renderer
    ├── github-client.ts                ← NEW: GitHub REST v3 client
    ├── workspace-editor.ts             ← NEW: editor state machine
    └── keyboards.phase6.ts             ← NEW: editor/PR/branch keyboards

migrations/
└── 005_phase6.sql                      ← NEW: D1 tables

tests/
└── phase6.test.ts                      ← NEW: 40+ unit tests
```

---

## Step 1: Apply Migration

```bash
wrangler d1 execute slclaw-db --file=migrations/005_phase6.sql
# local:
wrangler d1 execute slclaw-db --local --file=migrations/005_phase6.sql
```

---

## Step 2: Add GitHub skills to D1

```bash
wrangler d1 execute slclaw-db --command="
INSERT OR IGNORE INTO skills (name, description, handler_module, input_schema, is_builtin) VALUES
  ('github_config',       'Configure GitHub integration',             'skills/github', '{}', 1),
  ('github_read',         'Read file from GitHub',                    'skills/github', '{}', 1),
  ('github_push',         'Push R2 file to GitHub',                   'skills/github', '{}', 1),
  ('github_commit_multi', 'Multi-file commit via Trees API',          'skills/github', '{}', 1),
  ('github_pr_create',    'Create pull request',                      'skills/github', '{}', 1),
  ('github_pr_list',      'List pull requests',                       'skills/github', '{}', 1),
  ('github_branch_create','Create branch',                            'skills/github', '{}', 1),
  ('github_branch_list',  'List branches',                            'skills/github', '{}', 1),
  ('github_diff',         'Diff R2 file vs GitHub HEAD',              'skills/github', '{}', 1),
  ('editor_open',         'Open file in workspace editor',            'skills/github', '{}', 1),
  ('editor_patch',        'Apply edit operations to open file',       'skills/github', '{}', 1),
  ('editor_save',         'Save file and generate diff',              'skills/github', '{}', 1),
  ('editor_diff',         'Show diff of unsaved changes',             'skills/github', '{}', 1),
  ('editor_close',        'Close editor',                             'skills/github', '{}', 1),
  ('editor_history',      'List recent diffs for a file',             'skills/github', '{}', 1);
"
```

---

## Step 3: Update CodeClaw skills_json in D1

```bash
wrangler d1 execute slclaw-db --command="
UPDATE agents SET skills_json = json_insert(
  skills_json, 
  '\$[#]', 'github_config', '\$[#]', 'github_read', '\$[#]', 'github_push',
  '\$[#]', 'github_commit_multi', '\$[#]', 'github_pr_create', '\$[#]', 'github_pr_list',
  '\$[#]', 'github_branch_create', '\$[#]', 'github_branch_list', '\$[#]', 'github_diff',
  '\$[#]', 'editor_open', '\$[#]', 'editor_patch', '\$[#]', 'editor_save',
  '\$[#]', 'editor_diff', '\$[#]', 'editor_close', '\$[#]', 'editor_history'
) WHERE name = 'CodeClaw';
"
```

---

## Step 4: Deploy

```bash
npm run deploy
```

---

## Step 5: Run Tests

```bash
npx vitest run tests/phase6.test.ts
```

---

## GitHub Setup

### 1. Get a Personal Access Token
1. Go to GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens
2. Permissions needed: `Contents: Read & Write`, `Pull requests: Read & Write`, `Metadata: Read`

### 2. Configure via bot
Send to your bot:
```
Configure GitHub with:
- owner: yourusername
- repo: your-repo-name
- token: ghp_xxxxxxxxxxxx
- branch: main
```

CodeClaw will call `github_config` and store your token securely in R2.

---

## Workflow Examples

### Push a workspace file to GitHub
```
Push workspaces/CodeClaw/src/index.ts to GitHub on branch feature/refactor
```

### Multi-file commit
```
Commit all changed files to GitHub:
- workspaces/CodeClaw/src/index.ts
- workspaces/CodeClaw/schema.sql
Commit message: "feat: phase 6 implementation"
```

### Open PR
```
Create a PR from feature/refactor to main titled "Phase 6: GitHub integration"
```

### Edit a file
```
/edit workspaces/CodeClaw/src/skills/registry.ts
```
Then: make edits via natural language → `/diff` to preview → `/save` → `/push`

---

## New Command Reference

| Command | Description |
|---------|-------------|
| `/edit <r2_key>` | Open file in editor |
| `/save [msg]` | Save + generate diff |
| `/diff [full]` | Show unsaved changes |
| `/close` | Close editor |
| `/push <r2_key> [branch]` | Push to GitHub |
| `/pr <head> <title>` | Create pull request |
| `/git config` | Show GitHub config |
| `/git branches` | List branches |
| `/git prs` | List open PRs |
| `/git log` | Commit history |
| `/git new-branch <n>` | Create branch |

---

## Phase Roadmap

| Phase | Status | Description |
|-------|--------|-------------|
| 1 | ✅ Done | Gateway + SessionDO + D1 schema |
| 2 | ✅ Done | ContextBuilder + AGENTS.md + memory RAG |
| 3 | ✅ Done | Skills registry + browser + code_exec |
| 4 | ✅ Done | Multi-agent routing + coding flows |
| 5 | ✅ Done | Media handling + voice + inline keyboards |
| 6 | ✅ Done | Workspace editor + diff viewer + GitHub integration |
| 7 | 🔜 Next | Secrets vault + rate limiting + Cloudflare KV caching |

---

## Next Phase

```
Master Prompt Phase 7: Secrets vault + rate limiting + Cloudflare KV caching
```
