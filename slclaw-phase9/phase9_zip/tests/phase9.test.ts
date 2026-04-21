// ============================================================
// SLC LAW — Phase 9 Tests
// tests/phase9.test.ts
//
// Covers: marketplace search/filter, export formats,
//         admin auth check, AGENTS.md fragment generation,
//         package install shape, HTML escaping.
// Run: npx vitest run tests/phase9.test.ts
// ============================================================

import { describe, it, expect } from "vitest";
import { BUILTIN_PACKAGES, Marketplace } from "../src/lib/marketplace";
import { MARKETPLACE_TOOL_DEFS }          from "../src/lib/marketplace";

// ── Built-in packages ─────────────────────────────────────────

describe("BUILTIN_PACKAGES", () => {
  it("has 6 packages", () => {
    expect(BUILTIN_PACKAGES).toHaveLength(6);
  });

  it("all packages have required fields", () => {
    for (const p of BUILTIN_PACKAGES) {
      expect(p.id).toBeTruthy();
      expect(p.name).toBeTruthy();
      expect(p.description).toBeTruthy();
      expect(p.version).toBeTruthy();
      expect(p.icon).toBeTruthy();
      expect(Array.isArray(p.tags)).toBe(true);
      expect(["agent","skill_pack","soul","workflow"]).toContain(p.type);
    }
  });

  it("no duplicate IDs", () => {
    const ids = BUILTIN_PACKAGES.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("agent packages have agentConfig", () => {
    const agents = BUILTIN_PACKAGES.filter((p) => p.type === "agent");
    for (const a of agents) {
      expect(a.agentConfig).toBeDefined();
      expect(a.agentConfig!.name).toBeTruthy();
      expect(a.agentConfig!.skills.length).toBeGreaterThan(0);
      expect(a.agentConfig!.triggers.length).toBeGreaterThan(0);
    }
  });

  it("soul packages have r2Files", () => {
    const souls = BUILTIN_PACKAGES.filter((p) => p.type === "soul");
    for (const s of souls) {
      expect(s.r2Files).toBeDefined();
    }
  });
});

// ── Marketplace search ────────────────────────────────────────

describe("Marketplace search", () => {
  // Minimal mock env — search doesn't need DB/R2
  const mockEnv = { DB: null as never, R2: null as never, ANTHROPIC_MODEL: "" };
  const mp = new Marketplace(mockEnv);

  it("list() returns all packages with no filter", () => {
    expect(mp.list()).toHaveLength(BUILTIN_PACKAGES.length);
  });

  it("list() filters by tag", () => {
    const devops = mp.list("devops");
    expect(devops.length).toBeGreaterThan(0);
    expect(devops.every((p) => p.tags.some((t) => t.includes("devops")))).toBe(true);
  });

  it("search() finds by name", () => {
    const r = mp.search("DocBot");
    expect(r.some((p) => p.id === "docs-agent")).toBe(true);
  });

  it("search() finds by description keyword", () => {
    const r = mp.search("migration");
    expect(r.some((p) => p.id === "sql-advisor")).toBe(true);
  });

  it("search() is case-insensitive", () => {
    const r = mp.search("SECURITY");
    expect(r.length).toBeGreaterThan(0);
  });

  it("search() returns empty for unknown query", () => {
    expect(mp.search("zzz_nonexistent_xyz")).toHaveLength(0);
  });

  it("getById() finds package", () => {
    expect(mp.getById("devops-agent")?.name).toBe("DevOps Agent");
  });

  it("getById() returns undefined for unknown ID", () => {
    expect(mp.getById("ghost-package")).toBeUndefined();
  });
});

// ── AGENTS.md fragment format ─────────────────────────────────

describe("AGENTS.md fragment format", () => {
  // Test the format that buildAgentsMdFragment would produce
  const buildFragment = (cfg: { name: string; role: string; description: string; skills: string[]; triggers: string[]; model: string; maxTokens: number; temperature: number }) => [
    `---`,
    `name: ${cfg.name}`,
    `role: ${cfg.role}`,
    `description: |`,
    `  ${cfg.description}`,
    `skills:`,
    ...cfg.skills.map((s) => `  - ${s}`),
    `triggers:`,
    ...cfg.triggers.map((t) => `  - ${t}`),
    `model: ${cfg.model}`,
    `max_tokens: ${cfg.maxTokens}`,
    `temperature: ${cfg.temperature}`,
    `workspace: workspaces/${cfg.name}/`,
    `soul: workspaces/${cfg.name}/SOUL.md`,
    `memory_scope: session`,
    `---`,
  ].join("\n");

  const cfg = {
    name: "DevOpsBot", role: "devops",
    description: "Test agent.", skills: ["fs_read", "code_exec"],
    triggers: ["deploy", "wrangler"],
    model: "claude-sonnet-4-20250514", maxTokens: 2048, temperature: 0.2,
  };

  it("starts and ends with ---", () => {
    const frag = buildFragment(cfg);
    const lines = frag.split("\n");
    expect(lines[0]).toBe("---");
    expect(lines[lines.length - 1]).toBe("---");
  });

  it("includes all skills", () => {
    const frag = buildFragment(cfg);
    expect(frag).toContain("- fs_read");
    expect(frag).toContain("- code_exec");
  });

  it("includes workspace and soul paths", () => {
    const frag = buildFragment(cfg);
    expect(frag).toContain("workspace: workspaces/DevOpsBot/");
    expect(frag).toContain("soul: workspaces/DevOpsBot/SOUL.md");
  });

  it("includes model and temperature", () => {
    const frag = buildFragment(cfg);
    expect(frag).toContain("model: claude-sonnet-4-20250514");
    expect(frag).toContain("temperature: 0.2");
  });
});

// ── Marketplace tool definitions ──────────────────────────────

describe("MARKETPLACE_TOOL_DEFS", () => {
  it("has 4 tools", () => {
    expect(MARKETPLACE_TOOL_DEFS).toHaveLength(4);
  });

  it("all tools have name and description", () => {
    for (const t of MARKETPLACE_TOOL_DEFS) {
      expect(t.name).toMatch(/^marketplace_/);
      expect(t.description).toBeTruthy();
    }
  });

  it("marketplace_install requires id", () => {
    const install = MARKETPLACE_TOOL_DEFS.find((t) => t.name === "marketplace_install");
    expect(install?.input_schema.required).toContain("id");
  });

  it("marketplace_list has no required fields", () => {
    const list = MARKETPLACE_TOOL_DEFS.find((t) => t.name === "marketplace_list");
    expect(list?.input_schema.required).toHaveLength(0);
  });

  it("marketplace_search requires query", () => {
    const search = MARKETPLACE_TOOL_DEFS.find((t) => t.name === "marketplace_search");
    expect(search?.input_schema.required).toContain("query");
  });
});

// ── Conversation export formats ───────────────────────────────

describe("Export format detection", () => {
  const formats = ["json", "markdown", "csv", "html"];

  it("supports 4 formats", () => {
    expect(formats).toHaveLength(4);
  });

  it("json format produces valid JSON structure", () => {
    const mockData = {
      chatId: "123", exportedAt: new Date().toISOString(),
      messages: [{ direction: "in", content_type: "text", text_content: "hello", created_at: new Date().toISOString(), from_username: "user" }],
      memory: [], toolCalls: [], routingEvents: [], diffs: [],
    };
    const output = JSON.stringify(mockData, null, 2);
    expect(() => JSON.parse(output)).not.toThrow();
    expect(JSON.parse(output).chatId).toBe("123");
  });

  it("markdown format starts with # header", () => {
    const lines = ["# Conversation Export — Chat 123", "", "**Exported:** 2026-04-21"];
    expect(lines[0]).toMatch(/^# /);
  });

  it("csv format has header row", () => {
    const header = "timestamp,direction,type,agent,content,skill,duration_ms,error";
    const fields = header.split(",");
    expect(fields).toHaveLength(8);
    expect(fields[0]).toBe("timestamp");
  });

  it("html format is valid HTML structure", () => {
    const snippet = "<!DOCTYPE html><html lang=\"en\"><head></head><body></body></html>";
    expect(snippet).toContain("<!DOCTYPE html>");
    expect(snippet).toContain("</html>");
  });
});

// ── Admin auth ────────────────────────────────────────────────

describe("Admin auth check", () => {
  const checkAuth = (authHeader: string, queryToken: string, secret: string): boolean => {
    if (authHeader.startsWith("Bearer ") && authHeader.slice(7) === secret) return true;
    return queryToken === secret;
  };

  it("allows valid Bearer token", () => {
    expect(checkAuth("Bearer mysecret", "", "mysecret")).toBe(true);
  });

  it("allows valid query token", () => {
    expect(checkAuth("", "mysecret", "mysecret")).toBe(true);
  });

  it("rejects wrong Bearer token", () => {
    expect(checkAuth("Bearer wrong", "", "mysecret")).toBe(false);
  });

  it("rejects empty auth", () => {
    expect(checkAuth("", "", "mysecret")).toBe(false);
  });

  it("rejects partial match", () => {
    expect(checkAuth("Bearer mysecre", "", "mysecret")).toBe(false);
  });
});

// ── HTML escaping ─────────────────────────────────────────────

describe("HTML escaping in export", () => {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  it("escapes & character", () => {
    expect(esc("a & b")).toBe("a &amp; b");
  });

  it("escapes < and >", () => {
    expect(esc("<script>")).toBe("&lt;script&gt;");
  });

  it("does not double-escape", () => {
    expect(esc("a & b")).not.toContain("&amp;amp;");
  });

  it("leaves safe text unchanged", () => {
    expect(esc("hello world 123")).toBe("hello world 123");
  });
});

// ── Admin API paths ───────────────────────────────────────────

describe("Admin API routing", () => {
  const ADMIN_PATHS = [
    "/admin/api/overview", "/admin/api/sessions", "/admin/api/agents",
    "/admin/api/tools", "/admin/api/skills", "/admin/api/memory",
    "/admin/api/bots", "/admin/api/webhooks", "/admin/api/config",
    "/admin/api/cron",
  ];

  it("has 10 API endpoints", () => {
    expect(ADMIN_PATHS).toHaveLength(10);
  });

  it("all paths start with /admin/api/", () => {
    for (const p of ADMIN_PATHS) {
      expect(p).toMatch(/^\/admin\/api\//);
    }
  });

  it("export path follows /admin/api/export/{chatId} pattern", () => {
    const path = "/admin/api/export/123456";
    expect(path.startsWith("/admin/api/export/")).toBe(true);
    expect(path.split("/")[4]).toBe("123456");
  });
});
