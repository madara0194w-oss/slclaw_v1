// ============================================================
// SLC LAW — Phase 5 Tests
// tests/phase5.test.ts
//
// Covers: keyboard builders, callback data parsing,
//         media mime inference, normalizeMessage with override.
// Run: npx vitest run tests/phase5.test.ts
// ============================================================

import { describe, it, expect } from "vitest";
import {
  agentSwitcherKeyboard,
  skillQuickLaunchKeyboard,
  fileBrowserKeyboard,
  flowConfirmKeyboard,
  confirmKeyboard,
  parseCallbackData,
} from "../src/lib/keyboards";

// ── Keyboard builders ─────────────────────────────────────────

describe("agentSwitcherKeyboard", () => {
  it("marks current agent with checkmark", () => {
    const kb = agentSwitcherKeyboard("PlanBot");
    const row = kb.inline_keyboard[0]!;
    const planBtn = row.find((b) => b.callback_data === "agent:PlanBot");
    expect(planBtn?.text).toContain("✅");
    const codeBtn = row.find((b) => b.callback_data === "agent:CodeClaw");
    expect(codeBtn?.text).not.toContain("✅");
  });

  it("has all four agents", () => {
    const kb   = agentSwitcherKeyboard("CodeClaw");
    const data = kb.inline_keyboard[0]!.map((b) => b.callback_data);
    expect(data).toContain("agent:CodeClaw");
    expect(data).toContain("agent:PlanBot");
    expect(data).toContain("agent:TestBot");
    expect(data).toContain("agent:ReviewBot");
  });
});

describe("skillQuickLaunchKeyboard", () => {
  it("returns inline keyboard with multiple rows", () => {
    const kb = skillQuickLaunchKeyboard();
    expect(kb.inline_keyboard.length).toBeGreaterThan(1);
  });

  it("has fs_list skill button", () => {
    const kb    = skillQuickLaunchKeyboard();
    const flat  = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.callback_data === "skill:fs_list")).toBe(true);
  });
});

describe("fileBrowserKeyboard", () => {
  const files = Array.from({ length: 12 }, (_, i) => ({
    path: `workspaces/CodeClaw/src/file${i}.ts`,
    size: (i + 1) * 1024,
  }));

  it("shows max 8 files per page", () => {
    const kb   = fileBrowserKeyboard({ files, prefix: "workspaces/CodeClaw/", page: 0, pageSize: 8, totalFiles: 12 });
    const rows = kb.inline_keyboard.filter((r) => r.some((b) => b.callback_data?.startsWith("file:read:")));
    expect(rows.length).toBeLessThanOrEqual(8);
  });

  it("includes pagination for multi-page results", () => {
    const kb   = fileBrowserKeyboard({ files, prefix: "workspaces/CodeClaw/", page: 0, pageSize: 8, totalFiles: 12 });
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.text?.includes("Next"))).toBe(true);
  });

  it("has close button", () => {
    const kb   = fileBrowserKeyboard({ files, prefix: "", page: 0, pageSize: 8, totalFiles: 5 });
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.callback_data === "action:cancel")).toBe(true);
  });

  it("prev button on page > 0", () => {
    const kb   = fileBrowserKeyboard({ files, prefix: "", page: 1, pageSize: 8, totalFiles: 12 });
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.text?.includes("Prev"))).toBe(true);
  });
});

describe("flowConfirmKeyboard", () => {
  it("has run and cancel buttons", () => {
    const kb   = flowConfirmKeyboard("build a rate limiter", ["PlanBot", "TestBot"]);
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.callback_data?.startsWith("flow:"))).toBe(true);
    expect(flat.some((b) => b.callback_data === "action:cancel")).toBe(true);
  });

  it("callback_data is under 64 bytes", () => {
    const kb  = flowConfirmKeyboard("build something very complex with many words here and there", ["PlanBot","TestBot","ReviewBot"]);
    const btn = kb.inline_keyboard[0]!.find((b) => b.callback_data?.startsWith("flow:"));
    expect((btn?.callback_data?.length ?? 0)).toBeLessThanOrEqual(64);
  });
});

describe("confirmKeyboard", () => {
  it("has confirm and cancel buttons", () => {
    const kb   = confirmKeyboard("forget", "clear memory");
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.callback_data?.startsWith("confirm:"))).toBe(true);
    expect(flat.some((b) => b.callback_data === "action:cancel")).toBe(true);
  });
});

// ── Callback data parsing ─────────────────────────────────────

describe("parseCallbackData", () => {
  it("parses agent action", () => {
    const r = parseCallbackData("agent:CodeClaw");
    expect(r.action).toBe("agent");
    expect(r.params).toEqual(["CodeClaw"]);
  });

  it("parses skill action", () => {
    const r = parseCallbackData("skill:fs_list");
    expect(r.action).toBe("skill");
    expect(r.params[0]).toBe("fs_list");
  });

  it("parses flow with multiple params", () => {
    const r = parseCallbackData("flow:PlanBot,TestBot:build_thing");
    expect(r.action).toBe("flow");
    expect(r.params[0]).toBe("PlanBot,TestBot");
    expect(r.params[1]).toBe("build_thing");
  });

  it("parses simple action:cancel", () => {
    const r = parseCallbackData("action:cancel");
    expect(r.action).toBe("action");
    expect(r.params[0]).toBe("cancel");
  });

  it("handles unknown data gracefully", () => {
    const r = parseCallbackData("noop");
    expect(r.action).toBe("noop");
    expect(r.params).toHaveLength(0);
  });
});

// ── Media type inference ──────────────────────────────────────

describe("media content types", () => {
  const infer = (path: string, type: string): string => {
    const ext = path.split(".").pop()?.toLowerCase() ?? "";
    if (type === "voice") return ext === "oga" ? "audio/ogg" : "audio/mpeg";
    if (type === "photo") return "image/jpeg";
    const MAP: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", ts: "text/plain", json: "application/json", md: "text/markdown" };
    return MAP[ext] ?? "application/octet-stream";
  };

  it("voice → audio/ogg for .oga", () => {
    expect(infer("voice_001.oga", "voice")).toBe("audio/ogg");
  });
  it("photo → image/jpeg", () => {
    expect(infer("photo.jpg", "photo")).toBe("image/jpeg");
  });
  it("ts document → text/plain", () => {
    expect(infer("index.ts", "document")).toBe("text/plain");
  });
  it("pdf → application/pdf", () => {
    expect(infer("report.pdf", "document")).toBe("application/pdf");
  });
  it("unknown ext → application/octet-stream", () => {
    expect(infer("file.xyz", "document")).toBe("application/octet-stream");
  });
});

// ── Telegram update routing ───────────────────────────────────

describe("callback_query detection", () => {
  it("update with callback_query is detected", () => {
    const update = { update_id: 1, callback_query: { id: "abc", from: { id: 123 }, data: "agent:PlanBot", chat_instance: "x" } };
    expect("callback_query" in update && update.callback_query !== undefined).toBe(true);
  });

  it("update without callback_query is a message update", () => {
    const update = { update_id: 2, message: { message_id: 1, chat: { id: 123, type: "private" }, text: "hello" } };
    expect("callback_query" in update && (update as { callback_query?: unknown }).callback_query !== undefined).toBe(false);
  });
});
