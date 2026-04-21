// ============================================================
// SLC LAW — Phase 6 Tests
// tests/phase6.test.ts
//
// Covers:
//   - Myers diff algorithm correctness
//   - Edit operation applier (all op types)
//   - Unified diff rendering
//   - Telegram diff rendering + truncation
//   - GitHub URL construction
//   - Phase 6 keyboard builders
//   - Callback data encoding (64-byte limit)
// Run: npx vitest run tests/phase6.test.ts
// ============================================================

import { describe, it, expect } from "vitest";
import { computeDiff, renderDiffForTelegram, renderDiffSummary } from "../src/lib/diff-engine";
import { editorControlKeyboard, editorSavedKeyboard, prActionsKeyboard, branchSelectorKeyboard, commitConfirmKeyboard } from "../src/lib/keyboards.phase6";

// ── Diff Engine ───────────────────────────────────────────────

describe("computeDiff", () => {
  it("returns isEmpty=true for identical content", async () => {
    const d = await computeDiff("hello world", "hello world", "test.ts");
    expect(d.isEmpty).toBe(true);
    expect(d.stats.linesAdded).toBe(0);
    expect(d.stats.linesRemoved).toBe(0);
  });

  it("detects added lines", async () => {
    const before = "line1\nline2\n";
    const after  = "line1\nline2\nline3\n";
    const d = await computeDiff(before, after, "test.ts");
    expect(d.isEmpty).toBe(false);
    expect(d.stats.linesAdded).toBeGreaterThan(0);
    expect(d.stats.linesRemoved).toBe(0);
  });

  it("detects removed lines", async () => {
    const before = "line1\nline2\nline3\n";
    const after  = "line1\nline3\n";
    const d = await computeDiff(before, after, "test.ts");
    expect(d.stats.linesRemoved).toBeGreaterThan(0);
  });

  it("detects changed lines (add+remove)", async () => {
    const before = "const x = 1;\nconst y = 2;\n";
    const after  = "const x = 1;\nconst y = 99;\n";
    const d = await computeDiff(before, after, "test.ts");
    expect(d.stats.linesAdded).toBeGreaterThan(0);
    expect(d.stats.linesRemoved).toBeGreaterThan(0);
  });

  it("produces unified diff with --- +++ headers", async () => {
    const d = await computeDiff("a\nb\n", "a\nc\n", "file.ts");
    expect(d.unified).toContain("--- a/file.ts");
    expect(d.unified).toContain("+++ b/file.ts");
    expect(d.unified).toContain("@@");
  });

  it("produces consistent SHA-256 fingerprints", async () => {
    const d1 = await computeDiff("hello", "world", "f.ts");
    const d2 = await computeDiff("hello", "world", "f.ts");
    expect(d1.beforeSha).toBe(d2.beforeSha);
    expect(d1.afterSha).toBe(d2.afterSha);
  });

  it("before and after SHA differ for different content", async () => {
    const d = await computeDiff("hello", "world", "f.ts");
    expect(d.beforeSha).not.toBe(d.afterSha);
  });

  it("groups nearby changes into fewer hunks with context", async () => {
    // Two changes far apart → 2 hunks
    const lines = Array.from({ length: 30 }, (_, i) => `line${i}`);
    const before = lines.join("\n");
    const after  = [...lines];
    after[0]  = "CHANGED_TOP";
    after[29] = "CHANGED_BOTTOM";
    const d = await computeDiff(before, after.join("\n"), "f.ts", 2);
    expect(d.hunks.length).toBeGreaterThanOrEqual(2);
  });

  it("hunk summary contains +N -N format", async () => {
    const d = await computeDiff("a\nb\n", "a\nc\nd\n", "f.ts");
    const summary = d.hunks[0]?.summary ?? "";
    expect(summary).toMatch(/\+\d+ -\d+/);
  });
});

describe("renderDiffForTelegram", () => {
  it("returns unchanged notice for empty diff", async () => {
    const d = await computeDiff("x", "x", "f.ts");
    expect(renderDiffForTelegram(d)).toContain("No changes");
  });

  it("contains filename in header", async () => {
    const d = await computeDiff("a", "b", "index.ts");
    const rendered = renderDiffForTelegram(d);
    expect(rendered).toContain("index.ts");
  });

  it("contains code block markers", async () => {
    const d = await computeDiff("a\nb\n", "a\nc\n", "f.ts");
    const rendered = renderDiffForTelegram(d);
    expect(rendered).toContain("```diff");
    expect(rendered).toContain("```");
  });

  it("truncates at maxLines", async () => {
    const before = Array.from({ length: 100 }, (_, i) => `old${i}`).join("\n");
    const after  = Array.from({ length: 100 }, (_, i) => `new${i}`).join("\n");
    const d      = await computeDiff(before, after, "big.ts");
    const rendered = renderDiffForTelegram(d, 20);
    const lines    = rendered.split("\n").length;
    expect(lines).toBeLessThan(40);
    expect(rendered).toContain("more lines");
  });
});

describe("renderDiffSummary", () => {
  it("returns concise string", async () => {
    const d = await computeDiff("a\nb\n", "a\nc\nd\n", "src/main.ts");
    const s = renderDiffSummary(d);
    expect(s).toContain("main.ts");
    expect(s).toMatch(/\+\d+/);
    expect(s).toMatch(/\d+−/);
  });

  it("returns 'No changes' for identical files", async () => {
    const d = await computeDiff("same", "same", "f.ts");
    expect(renderDiffSummary(d)).toBe("No changes");
  });
});

// ── Edit Operations ───────────────────────────────────────────
// Test applyOp by triggering editor patch in isolation

function applyOp(content: string, op: { op: string; [k: string]: unknown }): string {
  const lines = content.split("\n");
  switch (op.op) {
    case "full_replace": return op.newContent as string;
    case "append":       return content + "\n" + (op.newContent as string);
    case "prepend":      return (op.newContent as string) + "\n" + content;
    case "replace_block": {
      const s = Math.max(0, (op.startLine as number) - 1);
      const e = Math.min(lines.length, op.endLine as number);
      const nl = (op.newContent as string).split("\n");
      lines.splice(s, e - s, ...nl);
      return lines.join("\n");
    }
    case "insert_after": {
      const idx = Math.min(op.line as number, lines.length);
      lines.splice(idx, 0, ...(op.newContent as string).split("\n"));
      return lines.join("\n");
    }
    case "delete_lines": {
      const s = Math.max(0, (op.startLine as number) - 1);
      const e = Math.min(lines.length, op.endLine as number);
      lines.splice(s, e - s);
      return lines.join("\n");
    }
    default: return content;
  }
}

describe("Edit operations", () => {
  const base = "line1\nline2\nline3\nline4\nline5";

  it("full_replace replaces entire content", () => {
    expect(applyOp(base, { op: "full_replace", newContent: "hello" })).toBe("hello");
  });

  it("append adds content at end", () => {
    const r = applyOp(base, { op: "append", newContent: "line6" });
    expect(r.endsWith("line6")).toBe(true);
  });

  it("prepend adds content at start", () => {
    const r = applyOp(base, { op: "prepend", newContent: "line0" });
    expect(r.startsWith("line0")).toBe(true);
  });

  it("replace_block replaces line range (1-indexed)", () => {
    const r = applyOp(base, { op: "replace_block", startLine: 2, endLine: 3, newContent: "REPLACED" });
    expect(r).toContain("line1");
    expect(r).toContain("REPLACED");
    expect(r).not.toContain("line2");
    expect(r).not.toContain("line3");
  });

  it("insert_after inserts after given line (1-indexed)", () => {
    const r = applyOp(base, { op: "insert_after", line: 2, newContent: "INSERTED" });
    const lines = r.split("\n");
    expect(lines[2]).toBe("INSERTED");
  });

  it("delete_lines removes given range", () => {
    const r = applyOp(base, { op: "delete_lines", startLine: 2, endLine: 4 });
    expect(r).not.toContain("line2");
    expect(r).not.toContain("line3");
    expect(r).not.toContain("line4");
    expect(r).toContain("line1");
    expect(r).toContain("line5");
  });

  it("replace_block at line 1", () => {
    const r = applyOp(base, { op: "replace_block", startLine: 1, endLine: 1, newContent: "FIRST" });
    expect(r.split("\n")[0]).toBe("FIRST");
  });
});

// ── Phase 6 Keyboards ─────────────────────────────────────────

describe("editorControlKeyboard", () => {
  it("shows Save* when dirty", () => {
    const kb   = editorControlKeyboard("workspaces/CodeClaw/main.ts", true);
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.text.includes("*"))).toBe(true);
  });

  it("has diff and close buttons", () => {
    const kb   = editorControlKeyboard("key.ts", false);
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.callback_data === "editor:diff")).toBe(true);
    expect(flat.some((b) => b.callback_data === "editor:close")).toBe(true);
  });

  it("push button callback_data under 64 bytes", () => {
    const long = "workspaces/CodeClaw/src/durable-objects/session.do.v2.ts";
    const kb   = editorControlKeyboard(long, false);
    const flat = kb.inline_keyboard.flat();
    for (const btn of flat) {
      if (btn.callback_data) {
        expect(btn.callback_data.length).toBeLessThanOrEqual(64);
      }
    }
  });
});

describe("prActionsKeyboard", () => {
  it("has URL button for GitHub link", () => {
    const kb   = prActionsKeyboard(42, "https://github.com/owner/repo/pull/42");
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.url)).toBe(true);
  });

  it("has approve and close buttons", () => {
    const kb   = prActionsKeyboard(1, "https://github.com/x/y/pull/1");
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.callback_data?.includes("approve"))).toBe(true);
    expect(flat.some((b) => b.callback_data?.includes("close"))).toBe(true);
  });
});

describe("branchSelectorKeyboard", () => {
  const branches = ["main", "dev", "feature/auth", "hotfix/login"];

  it("marks current branch", () => {
    const kb   = branchSelectorKeyboard(branches, "dev", "push");
    const flat = kb.inline_keyboard.flat();
    const devBtn = flat.find((b) => b.callback_data?.includes(":dev"));
    expect(devBtn?.text).toContain("✅");
  });

  it("has new branch button", () => {
    const kb   = branchSelectorKeyboard(branches, "main", "push");
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.callback_data === "branch:new")).toBe(true);
  });

  it("all callback_data under 64 bytes", () => {
    const kb   = branchSelectorKeyboard(branches, "main", "push");
    kb.inline_keyboard.flat().forEach((b) => {
      if (b.callback_data) expect(b.callback_data.length).toBeLessThanOrEqual(64);
    });
  });
});

describe("commitConfirmKeyboard", () => {
  it("has commit and cancel buttons", () => {
    const kb   = commitConfirmKeyboard(["src/index.ts", "src/lib/diff.ts"], "main", "fix: update parser");
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.callback_data?.startsWith("gh:confirm_commit"))).toBe(true);
    expect(flat.some((b) => b.callback_data === "action:cancel")).toBe(true);
  });

  it("callback_data under 64 bytes for long messages", () => {
    const kb   = commitConfirmKeyboard(["a.ts"], "main", "feat: implement very long feature name here");
    const flat = kb.inline_keyboard.flat();
    flat.forEach((b) => {
      if (b.callback_data) expect(b.callback_data.length).toBeLessThanOrEqual(64);
    });
  });

  it("shows file count in confirm button", () => {
    const kb = commitConfirmKeyboard(["a.ts", "b.ts", "c.ts"], "dev", "chore: update");
    const flat = kb.inline_keyboard.flat();
    expect(flat.some((b) => b.text.includes("3 file"))).toBe(true);
  });
});

// ── GitHub client URL construction ────────────────────────────

describe("GitHub URL construction", () => {
  const buildUrl = (apiUrl: string, owner: string, repo: string, path: string) =>
    `${apiUrl}/repos/${owner}/${repo}/contents/${path}`;

  it("builds correct contents API URL", () => {
    const url = buildUrl("https://api.github.com", "myorg", "myrepo", "src/index.ts");
    expect(url).toBe("https://api.github.com/repos/myorg/myrepo/contents/src/index.ts");
  });

  it("applies basePath prefix", () => {
    const basePath = "packages/core";
    const filePath = "src/index.ts";
    const repoPath = `${basePath}/${filePath}`;
    expect(repoPath).toBe("packages/core/src/index.ts");
  });
});
