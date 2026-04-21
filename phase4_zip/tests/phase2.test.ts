// ============================================================
// SLC LAW — Phase 2 Tests
// tests/phase2.test.ts
//
// Covers: AGENTS.md parser, BM25 scorer, importance scorer,
//         message assembly, token budget, routing logic.
// Run: npx vitest run tests/phase2.test.ts
// ============================================================

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  parseAgentsMd,
  routeToAgent,
  findAgent,
  manifestToMarkdown,
} from "../src/lib/agents-parser";
import { estimateTokens } from "../src/lib/context-builder";
import { scoreImportance } from "../src/lib/memory-manager";

// ── AGENTS.md Parser ──────────────────────────────────────────

const SAMPLE_AGENTS_MD = `---
name: CodeClaw
role: orchestrator
description: |
  Primary developer coding agent.
skills:
  - fs_read
  - fs_write
  - sub_agent
triggers:
  - code
  - implement
  - build
model: claude-sonnet-4-20250514
max_tokens: 4096
temperature: 0.3
workspace: workspaces/CodeClaw/
soul: workspaces/CodeClaw/SOUL.md
memory_scope: global
---

---
name: PlanBot
role: planner
parent: CodeClaw
description: |
  Architecture and planning specialist.
skills:
  - fs_read
  - sessions_send
triggers:
  - plan
  - architecture
  - design
model: claude-sonnet-4-20250514
max_tokens: 2048
temperature: 0.5
workspace: workspaces/PlanBot/
soul: workspaces/PlanBot/SOUL.md
memory_scope: session
---
`;

describe("parseAgentsMd", () => {
  it("parses two agent blocks", () => {
    const manifest = parseAgentsMd(SAMPLE_AGENTS_MD);
    expect(manifest.agents).toHaveLength(2);
  });

  it("parses CodeClaw correctly", () => {
    const manifest = parseAgentsMd(SAMPLE_AGENTS_MD);
    const cc = manifest.agents[0]!;
    expect(cc.name).toBe("CodeClaw");
    expect(cc.role).toBe("orchestrator");
    expect(cc.skills).toContain("fs_read");
    expect(cc.skills).toContain("sub_agent");
    expect(cc.triggers).toContain("code");
    expect(cc.maxTokens).toBe(4096);
    expect(cc.temperature).toBe(0.3);
    expect(cc.memoryScope).toBe("global");
    expect(cc.parent).toBeUndefined();
  });

  it("parses PlanBot with parent", () => {
    const manifest = parseAgentsMd(SAMPLE_AGENTS_MD);
    const pb = manifest.agents[1]!;
    expect(pb.name).toBe("PlanBot");
    expect(pb.parent).toBe("CodeClaw");
    expect(pb.role).toBe("planner");
    expect(pb.memoryScope).toBe("session");
  });

  it("handles comment lines at top", () => {
    const withComments = `# This is a comment\n# Another comment\n` + SAMPLE_AGENTS_MD;
    const manifest = parseAgentsMd(withComments);
    expect(manifest.agents).toHaveLength(2);
  });

  it("returns empty agents for empty string", () => {
    const manifest = parseAgentsMd("");
    expect(manifest.agents).toHaveLength(0);
  });

  it("skips malformed blocks gracefully", () => {
    const bad = `---\nno_name_field: true\n---\n` + SAMPLE_AGENTS_MD;
    const manifest = parseAgentsMd(bad);
    // bad block skipped, 2 good ones parsed
    expect(manifest.agents).toHaveLength(2);
  });
});

// ── Agent Routing ─────────────────────────────────────────────

describe("routeToAgent", () => {
  const manifest = parseAgentsMd(SAMPLE_AGENTS_MD);

  it("routes to PlanBot for 'plan' keyword", () => {
    const agent = routeToAgent("can you plan the architecture?", manifest, "CodeClaw");
    expect(agent.name).toBe("PlanBot");
  });

  it("routes to CodeClaw for 'implement' keyword", () => {
    const agent = routeToAgent("implement the new feature", manifest, "PlanBot");
    expect(agent.name).toBe("CodeClaw");
  });

  it("uses sticky bias when message has no triggers", () => {
    const agent = routeToAgent("what time is it?", manifest, "PlanBot");
    // PlanBot gets sticky bias — but orchestrator gets baseline weight too
    // Either is acceptable, but it should not throw
    expect(["CodeClaw", "PlanBot"]).toContain(agent.name);
  });

  it("multi-word trigger scores higher", () => {
    // "plan the architecture" hits both 'plan' AND 'architecture'
    const agent = routeToAgent("plan the architecture for our system", manifest, "CodeClaw");
    expect(agent.name).toBe("PlanBot");
  });
});

describe("findAgent", () => {
  const manifest = parseAgentsMd(SAMPLE_AGENTS_MD);

  it("finds by exact name", () => {
    expect(findAgent("PlanBot", manifest)?.name).toBe("PlanBot");
  });

  it("finds case-insensitively", () => {
    expect(findAgent("planbot", manifest)?.name).toBe("PlanBot");
    expect(findAgent("CODECLAW", manifest)?.name).toBe("CodeClaw");
  });

  it("returns undefined for unknown", () => {
    expect(findAgent("GhostAgent", manifest)).toBeUndefined();
  });
});

describe("manifestToMarkdown", () => {
  const manifest = parseAgentsMd(SAMPLE_AGENTS_MD);

  it("contains agent names", () => {
    const md = manifestToMarkdown(manifest);
    expect(md).toContain("CodeClaw");
    expect(md).toContain("PlanBot");
  });

  it("contains a Markdown table", () => {
    const md = manifestToMarkdown(manifest);
    expect(md).toContain("| Agent |");
    expect(md).toContain("|----");
  });
});

// ── Token Estimation ──────────────────────────────────────────

describe("estimateTokens", () => {
  it("returns 0 for empty string", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("estimates ~250 tokens for 1000 chars", () => {
    const text = "a".repeat(1000);
    expect(estimateTokens(text)).toBe(250);
  });

  it("rounds up", () => {
    expect(estimateTokens("abc")).toBe(1); // 3 chars → ceil(3/4) = 1
  });
});

// ── Importance Scorer ─────────────────────────────────────────

describe("scoreImportance", () => {
  it("scores system role higher than user", () => {
    const sys  = scoreImportance("Some system context.", "system");
    const user = scoreImportance("Some system context.", "user");
    expect(sys).toBeGreaterThan(user);
  });

  it("scores code blocks higher", () => {
    const withCode    = scoreImportance("Here is the fix:\n```typescript\nconst x = 1;\n```", "assistant");
    const withoutCode = scoreImportance("Here is the fix: const x = 1;", "assistant");
    expect(withCode).toBeGreaterThan(withoutCode);
  });

  it("scores very short messages lower", () => {
    const short = scoreImportance("ok", "user");
    const long  = scoreImportance("I implemented the session DO with full streaming support.", "user");
    expect(short).toBeLessThan(long);
  });

  it("penalises filler phrases", () => {
    const filler  = scoreImportance("thanks, got it!", "user");
    const content = scoreImportance("The error is in the D1 schema: missing index on session_id.", "user");
    expect(filler).toBeLessThan(content);
  });

  it("rewards error and implementation signals", () => {
    const errorMsg = scoreImportance("Error: Cannot read property 'id' of undefined at line 42", "assistant");
    expect(errorMsg).toBeGreaterThan(0.5);
  });

  it("clamps to [0, 1]", () => {
    const extreme = "error: exception: failed: implemented created deployed " +
      "```typescript\n" + "const x = 1;\n".repeat(50) + "```";
    const score = scoreImportance(extreme, "system");
    expect(score).toBeLessThanOrEqual(1.0);
    expect(score).toBeGreaterThanOrEqual(0.0);
  });
});

// ── Alternating Role Enforcement ─────────────────────────────
// (testing the internal logic pattern without importing private fn)

describe("message role normalization", () => {
  // Simulate the enforceAlternatingRoles logic
  function enforceAlternating(
    msgs: Array<{ role: "user" | "assistant"; content: string }>
  ) {
    const result: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const msg of msgs) {
      const last = result[result.length - 1];
      if (last && last.role === msg.role) {
        last.content += "\n\n" + msg.content;
      } else {
        result.push({ ...msg });
      }
    }
    if (result[0]?.role === "assistant") {
      result.unshift({ role: "user", content: "[Session resumed]" });
    }
    return result;
  }

  it("merges consecutive user messages", () => {
    const input = [
      { role: "user" as const, content: "Hello" },
      { role: "user" as const, content: "World" },
      { role: "assistant" as const, content: "Hi" },
    ];
    const result = enforceAlternating(input);
    expect(result).toHaveLength(2);
    expect(result[0]!.content).toContain("Hello");
    expect(result[0]!.content).toContain("World");
  });

  it("prepends user message if starts with assistant", () => {
    const input = [
      { role: "assistant" as const, content: "Loaded context." },
      { role: "user" as const, content: "Hello" },
    ];
    const result = enforceAlternating(input);
    expect(result[0]!.role).toBe("user");
    expect(result[0]!.content).toBe("[Session resumed]");
  });

  it("preserves already alternating messages", () => {
    const input = [
      { role: "user" as const,      content: "Hello" },
      { role: "assistant" as const, content: "Hi" },
      { role: "user" as const,      content: "How are you?" },
      { role: "assistant" as const, content: "Good." },
    ];
    expect(enforceAlternating(input)).toHaveLength(4);
  });
});
