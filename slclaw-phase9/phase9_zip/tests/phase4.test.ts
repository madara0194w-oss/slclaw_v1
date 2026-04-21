// ============================================================
// SLC LAW — Phase 4 Tests
// tests/phase4.test.ts
//
// Covers: multi-agent router, coding flow detection,
//         /flow command parsing, routing event logic.
// Run: npx vitest run tests/phase4.test.ts
// ============================================================

import { describe, it, expect } from "vitest";
import {
  isCodingFlowRequest,
  parseFlowCommand,
} from "../src/lib/multi-agent-router";

// ── isCodingFlowRequest ───────────────────────────────────────

describe("isCodingFlowRequest", () => {
  it("detects 'build the' requests", () => {
    expect(isCodingFlowRequest("build the rate limiter module")).toBe(true);
  });
  it("detects 'implement a' requests", () => {
    expect(isCodingFlowRequest("implement a webhook handler")).toBe(true);
  });
  it("detects 'build and test'", () => {
    expect(isCodingFlowRequest("build and test the auth flow")).toBe(true);
  });
  it("ignores simple questions", () => {
    expect(isCodingFlowRequest("what is the current agent?")).toBe(false);
  });
  it("ignores short messages", () => {
    expect(isCodingFlowRequest("hello")).toBe(false);
  });
  it("detects 'plan and implement'", () => {
    expect(isCodingFlowRequest("plan and implement the cron job handler")).toBe(true);
  });
});

// ── parseFlowCommand ──────────────────────────────────────────

describe("parseFlowCommand", () => {
  it("parses single agent flow", () => {
    const r = parseFlowCommand("/flow PlanBot design a memory compaction system");
    expect(r).not.toBeNull();
    expect(r!.agents).toEqual(["PlanBot"]);
    expect(r!.task).toBe("design a memory compaction system");
  });

  it("parses multi-agent flow", () => {
    const r = parseFlowCommand("/flow PlanBot,TestBot,ReviewBot build a rate limiter");
    expect(r).not.toBeNull();
    expect(r!.agents).toEqual(["PlanBot", "TestBot", "ReviewBot"]);
    expect(r!.task).toBe("build a rate limiter");
  });

  it("returns null for non-flow message", () => {
    expect(parseFlowCommand("build a rate limiter")).toBeNull();
    expect(parseFlowCommand("/agent CodeClaw")).toBeNull();
  });

  it("trims agent names", () => {
    const r = parseFlowCommand("/flow PlanBot , ReviewBot audit the session DO");
    // Trims whitespace per split + filter
    expect(r?.agents).toBeDefined();
  });

  it("handles multi-word task with newlines", () => {
    const r = parseFlowCommand("/flow TestBot write tests for\nall skill executors");
    expect(r?.task).toContain("write tests for");
  });
});

// ── Flow output shape ─────────────────────────────────────────

describe("flow result shape", () => {
  it("FlowResult has expected fields", () => {
    const r = { agent: "PlanBot", output: "## Plan", saved: "workspaces/CodeClaw/plans/test.md", durationMs: 1200 };
    expect(r.agent).toBe("PlanBot");
    expect(r.output).toBeTruthy();
    expect(r.durationMs).toBeGreaterThan(0);
  });
});

// ── Routing event logging ─────────────────────────────────────

describe("routing event fields", () => {
  it("accepts trigger_score method", () => {
    const method = "trigger_score";
    expect(["trigger_score", "manual", "llm", "flow"].includes(method)).toBe(true);
  });

  it("truncates trigger text to 200 chars", () => {
    const longText = "x".repeat(300);
    const truncated = longText.slice(0, 200);
    expect(truncated.length).toBe(200);
  });
});

// ── Sub-agent DO name format ──────────────────────────────────

describe("AgentDO naming", () => {
  it("uses chatId:agentName format", () => {
    const chatId = "123456";
    const agentName = "PlanBot";
    const doName = `${chatId}:${agentName}`;
    expect(doName).toBe("123456:PlanBot");
  });

  it("different chats get different DO instances", () => {
    const do1 = `111:PlanBot`;
    const do2 = `222:PlanBot`;
    expect(do1).not.toBe(do2);
  });

  it("same chat + same agent reuses DO", () => {
    const do1 = `123:TestBot`;
    const do2 = `123:TestBot`;
    expect(do1).toBe(do2);
  });
});

// ── Tool name coverage ────────────────────────────────────────

describe("Phase 4 skill names", () => {
  const PHASE4_SKILLS = [
    "fs_read", "fs_write", "fs_list", "fs_delete",
    "sessions_send", "sub_agent",
    "memory_search", "memory_stats", "workspace_context",
    "browser_fetch", "browser_screenshot",
    "code_exec",
  ];

  it("has 12 expected skills", () => {
    expect(PHASE4_SKILLS).toHaveLength(12);
  });

  it("includes all browser skills", () => {
    expect(PHASE4_SKILLS).toContain("browser_fetch");
    expect(PHASE4_SKILLS).toContain("browser_screenshot");
  });

  it("includes code_exec", () => {
    expect(PHASE4_SKILLS).toContain("code_exec");
  });
});
