# AGENTS.md — SLC LAW Agent Manifest
# Parsed by ContextBuilder to wire multi-agent routing.
# Format: YAML front-matter blocks separated by ---

---
name: CodeClaw
role: orchestrator
description: |
  Primary developer coding agent. Handles all TypeScript/Cloudflare/Telegram
  tasks. Routes complex sub-tasks to specialist agents. Has full skill access.
skills:
  - fs_read
  - fs_write
  - fs_list
  - sessions_send
  - sub_agent
  - memory_search
  - code_exec
  - browser
triggers:
  - code
  - implement
  - build
  - fix
  - deploy
  - worker
  - typescript
  - cloudflare
  - wrangler
  - debug
  - refactor
model: claude-sonnet-4-20250514
max_tokens: 4096
temperature: 0.3
workspace: workspaces/CodeClaw/
soul: workspaces/CodeClaw/SOUL.md
memory_scope: global          # shares memory across sub-agents
---

---
name: PlanBot
role: planner
parent: CodeClaw
description: |
  Breaks tasks into structured architecture diagrams, TODO lists, and
  phased implementation plans. Outputs Markdown artifacts to workspace.
skills:
  - fs_read
  - fs_write
  - sessions_send
  - memory_search
triggers:
  - plan
  - architecture
  - design
  - diagram
  - breakdown
  - roadmap
  - todo
  - spec
  - requirements
model: claude-sonnet-4-20250514
max_tokens: 2048
temperature: 0.5
workspace: workspaces/PlanBot/
soul: workspaces/PlanBot/SOUL.md
memory_scope: session
output_format: markdown
---

---
name: TestBot
role: tester
parent: CodeClaw
description: |
  Generates unit tests, integration tests, and Telegram message simulations.
  Writes test files to workspace. Reports pass/fail summaries.
skills:
  - fs_read
  - fs_write
  - sessions_send
  - memory_search
triggers:
  - test
  - testing
  - unit test
  - integration
  - simulate
  - mock
  - vitest
  - coverage
model: claude-sonnet-4-20250514
max_tokens: 2048
temperature: 0.2
workspace: workspaces/TestBot/
soul: workspaces/TestBot/SOUL.md
memory_scope: session
test_framework: vitest
---

---
name: ReviewBot
role: reviewer
parent: CodeClaw
description: |
  Performs code review, security audit, and performance optimization analysis.
  Outputs structured review reports with severity levels and fix suggestions.
skills:
  - fs_read
  - fs_write
  - sessions_send
  - memory_search
triggers:
  - review
  - audit
  - security
  - optimize
  - performance
  - vulnerability
  - lint
  - quality
model: claude-sonnet-4-20250514
max_tokens: 2048
temperature: 0.1
workspace: workspaces/ReviewBot/
soul: workspaces/ReviewBot/SOUL.md
memory_scope: session
review_format: structured
severity_levels:
  - critical
  - high
  - medium
  - low
  - info
---
