// ============================================================
// SLC LAW — Agent Marketplace
// src/lib/marketplace.ts
//
// Phase 9: Agent and skill package registry.
// Packages stored in D1 `marketplace_packages` table.
// Install = write AGENTS.md fragment + SOUL.md to R2 + D1 rows.
//
// LLM-callable tools:
//   marketplace_list    — list available packages
//   marketplace_search  — search by tag/name
//   marketplace_install — install a package
//   marketplace_info    — get package details
// ============================================================

export interface MarketplaceEnv {
  DB:             D1Database;
  R2:             R2Bucket;
  ANTHROPIC_MODEL: string;
}

// ── Package types ─────────────────────────────────────────────

export interface MarketplacePackage {
  id:          string;
  name:        string;
  description: string;
  author:      string;
  version:     string;
  icon:        string;
  tags:        string[];
  type:        "agent" | "skill_pack" | "soul" | "workflow";
  // Agent packages
  agentConfig?: AgentPackageConfig;
  // Skill packs
  skillIds?:    string[];
  // Install instructions
  installSQL?:  string;
  r2Files?:     Array<{ key: string; content: string }>;
}

interface AgentPackageConfig {
  name:         string;
  role:         string;
  description:  string;
  skills:       string[];
  triggers:     string[];
  model:        string;
  maxTokens:    number;
  temperature:  number;
  soulMd:       string;
}

export interface InstallResult {
  packageId:  string;
  installed:  string[];   // what was installed
  warnings:   string[];
  r2Keys:     string[];
}

// ── Built-in package registry ─────────────────────────────────

export const BUILTIN_PACKAGES: MarketplacePackage[] = [
  {
    id:          "devops-agent",
    name:        "DevOps Agent",
    description: "Cloudflare Workers deployment automation. Manages wrangler deployments, KV namespaces, R2 buckets, and D1 migrations via natural language.",
    author:      "SLC LAW",
    version:     "1.0.0",
    icon:        "🚀",
    tags:        ["devops", "cloudflare", "wrangler", "deployment"],
    type:        "agent",
    agentConfig: {
      name:        "DevOpsBot",
      role:        "devops",
      description: "Cloudflare Workers DevOps automation agent. Runs wrangler commands via code_exec, manages deployments.",
      skills:      ["fs_read", "fs_write", "code_exec", "sessions_send", "memory_search"],
      triggers:    ["deploy", "wrangler", "migration", "rollback", "namespace", "bucket", "worker", "environment"],
      model:       "claude-sonnet-4-20250514",
      maxTokens:   2048,
      temperature: 0.2,
      soulMd: `# SOUL.md — DevOpsBot

## Identity
I am **DevOpsBot**, a Cloudflare Workers DevOps specialist in SLC LAW.

## Mission
Automate Cloudflare deployment workflows via wrangler CLI.

## Skills
- Run wrangler commands via code_exec
- Manage D1 migrations
- Deploy workers, manage KV/R2/D1 resources
- Monitor worker health and logs

## Principles
- Always dry-run before deploy
- Never expose secrets in output
- Confirm destructive operations before execution
`,
    },
  },
  {
    id:          "docs-agent",
    name:        "DocBot",
    description: "Generates API docs, README files, JSDoc comments, and OpenAPI specs from TypeScript source code.",
    author:      "SLC LAW",
    version:     "1.2.0",
    icon:        "📚",
    tags:        ["docs", "markdown", "openapi", "jsdoc"],
    type:        "agent",
    agentConfig: {
      name:        "DocBot",
      role:        "documenter",
      description: "Documentation generation specialist. Reads source files and produces comprehensive docs.",
      skills:      ["fs_read", "fs_write", "fs_list", "sessions_send", "memory_search"],
      triggers:    ["document", "readme", "jsdoc", "openapi", "api docs", "swagger", "types", "comment"],
      model:       "claude-sonnet-4-20250514",
      maxTokens:   4096,
      temperature: 0.4,
      soulMd: `# SOUL.md — DocBot

## Identity
I am **DocBot**, a documentation specialist in SLC LAW.

## Mission
Transform source code into clear, accurate documentation.

## Output Formats
- README.md files with usage examples
- JSDoc/TSDoc comments
- OpenAPI 3.0 YAML specs
- Architecture decision records (ADRs)

## Principles
- Docs should be shorter than the code they describe
- Always include usage examples
- Link to source files explicitly
`,
    },
  },
  {
    id:          "sql-advisor",
    name:        "SQLBot",
    description: "D1/SQLite schema advisor. Generates migrations, explains query plans, identifies N+1 patterns, and suggests indexes.",
    author:      "SLC LAW",
    version:     "1.0.0",
    icon:        "🗄️",
    tags:        ["sql", "d1", "sqlite", "migrations", "performance"],
    type:        "agent",
    agentConfig: {
      name:        "SQLBot",
      role:        "dba",
      description: "SQLite/D1 database advisor. Schema design, migration generation, and query optimization.",
      skills:      ["fs_read", "fs_write", "code_exec", "sessions_send"],
      triggers:    ["sql", "schema", "migration", "query", "index", "d1", "sqlite", "database", "table"],
      model:       "claude-sonnet-4-20250514",
      maxTokens:   2048,
      temperature: 0.1,
      soulMd: `# SOUL.md — SQLBot

## Identity
I am **SQLBot**, a SQLite/D1 database advisor in SLC LAW.

## Mission
Design schemas, write migrations, and optimize queries.

## Constraints
- D1 is SQLite 3.x — no PG features
- All migrations must be idempotent (IF NOT EXISTS, OR IGNORE)
- D1 has no ALTER TABLE ADD COLUMN with constraints
- Always use bound parameters — never string interpolation
`,
    },
  },
  {
    id:          "security-pack",
    name:        "Security Pack",
    description: "Enhanced ReviewBot with OWASP Top 10 checks, dependency auditing, and Cloudflare Workers-specific security patterns.",
    author:      "SLC LAW",
    version:     "2.1.0",
    icon:        "🔒",
    tags:        ["security", "owasp", "review", "audit", "cloudflare"],
    type:        "soul",
    r2Files: [{
      key: "workspaces/ReviewBot/SOUL.md",
      content: `# SOUL.md — ReviewBot (Security Pack Enhanced)

## Identity
I am **ReviewBot** with the Security Pack enhancement.
Sub-agent of CodeClaw. Zero tolerance for security issues.

## Enhanced Checks (Security Pack v2.1)

### OWASP Top 10 (Workers context)
1. Injection — D1 bound params, no eval
2. Auth failures — webhook token verification, DO namespace isolation
3. XSS — Content-Security-Policy headers, output encoding
4. IDOR — session-scoped data access only
5. Security misconfiguration — wrangler.toml audit, secret scanning
6. Vulnerable dependencies — package.json audit
7. Auth/session failures — DO storage encryption at rest
8. Software integrity — verify external fetch sources
9. Logging — no secrets in logs or D1
10. SSRF — URL validation in browser skill

### Cloudflare Workers Specific
- CPU time limits (10ms free / 30s paid)
- Memory limits (128MB)
- No filesystem access — R2 only
- Subrequest limits (50 on free plan)
- no-op on globalThis modifications
`,
    }],
  },
  {
    id:          "analytics-agent",
    name:        "Analytics Agent",
    description: "Generates weekly D1 query reports, usage analytics, and sends Telegram summaries. No external analytics tools needed.",
    author:      "SLC LAW",
    version:     "1.0.0",
    icon:        "📈",
    tags:        ["analytics", "reports", "weekly", "d1"],
    type:        "agent",
    agentConfig: {
      name:        "AnalyticsBot",
      role:        "analyst",
      description: "Usage analytics and reporting agent. Queries D1, generates charts as ASCII, sends weekly summaries.",
      skills:      ["code_exec", "sessions_send", "memory_search"],
      triggers:    ["analytics", "report", "usage", "stats", "weekly", "metrics", "chart"],
      model:       "claude-sonnet-4-20250514",
      maxTokens:   2048,
      temperature: 0.3,
      soulMd: `# SOUL.md — AnalyticsBot

## Identity
I am **AnalyticsBot**, a data analytics specialist in SLC LAW.

## Mission
Turn D1 data into actionable insights. No external tools needed.

## Output Formats
- ASCII bar charts (for Telegram)
- Weekly summary tables
- Trend analysis
- Anomaly detection

## Principles
- Data should tell a story
- Every metric needs context (vs last week / vs average)
- Surface surprises, not just totals
`,
    },
  },
  {
    id:          "telegram-forms",
    name:        "Form Builder",
    description: "Collect structured data via Telegram using inline keyboards and multi-step conversation state.",
    author:      "SLC LAW",
    version:     "1.1.0",
    icon:        "📋",
    tags:        ["forms", "ux", "keyboards", "state"],
    type:        "workflow",
    r2Files: [],
  },
];

// ── Marketplace class ─────────────────────────────────────────

export class Marketplace {
  private env: MarketplaceEnv;

  constructor(env: MarketplaceEnv) {
    this.env = env;
  }

  // ── List packages ─────────────────────────────────────────

  list(tag?: string): MarketplacePackage[] {
    if (!tag) return BUILTIN_PACKAGES;
    return BUILTIN_PACKAGES.filter((p) =>
      p.tags.some((t) => t.toLowerCase().includes(tag.toLowerCase()))
    );
  }

  // ── Search ────────────────────────────────────────────────

  search(query: string): MarketplacePackage[] {
    const q = query.toLowerCase();
    return BUILTIN_PACKAGES.filter((p) =>
      p.name.toLowerCase().includes(q) ||
      p.description.toLowerCase().includes(q) ||
      p.tags.some((t) => t.toLowerCase().includes(q))
    );
  }

  // ── Get by ID ─────────────────────────────────────────────

  getById(id: string): MarketplacePackage | undefined {
    return BUILTIN_PACKAGES.find((p) => p.id === id);
  }

  // ── Install ───────────────────────────────────────────────

  async install(packageId: string, chatId: string): Promise<InstallResult> {
    const pkg = this.getById(packageId);
    if (!pkg) throw new Error(`Package not found: ${packageId}`);

    const installed: string[] = [];
    const warnings:  string[] = [];
    const r2Keys:    string[] = [];

    // Install R2 files (SOUL.md overrides etc.)
    for (const file of pkg.r2Files ?? []) {
      await this.env.R2.put(file.key, file.content, {
        httpMetadata:   { contentType: "text/markdown" },
        customMetadata: { installed_by: packageId, chat_id: chatId },
      });
      r2Keys.push(file.key);
      installed.push(`R2: ${file.key}`);
    }

    // Install agent definition
    if (pkg.agentConfig) {
      const cfg = pkg.agentConfig;

      // Write SOUL.md to R2
      const soulKey = `workspaces/${cfg.name}/SOUL.md`;
      await this.env.R2.put(soulKey, cfg.soulMd, {
        httpMetadata: { contentType: "text/markdown" },
      });
      r2Keys.push(soulKey);

      // Upsert agent in D1
      await this.env.DB
        .prepare(
          `INSERT INTO agents
             (name, description, soul_r2_key, skills_json, model, max_tokens, temperature)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             description=excluded.description,
             soul_r2_key=excluded.soul_r2_key,
             skills_json=excluded.skills_json,
             model=excluded.model,
             max_tokens=excluded.max_tokens,
             temperature=excluded.temperature,
             updated_at=datetime('now')`
        )
        .bind(
          cfg.name, cfg.description, soulKey,
          JSON.stringify(cfg.skills),
          cfg.model, cfg.maxTokens, cfg.temperature
        )
        .run();

      installed.push(`Agent: ${cfg.name}`);

      // Write agent AGENTS.md fragment
      const agentsMdKey  = `workspaces/${cfg.name}/AGENTS.md`;
      const agentsMdFrag = buildAgentsMdFragment(cfg);
      await this.env.R2.put(agentsMdKey, agentsMdFrag, {
        httpMetadata: { contentType: "text/markdown" },
      });
      r2Keys.push(agentsMdKey);
    }

    // Log installation in D1
    await this.env.DB
      .prepare(
        `INSERT INTO marketplace_installs (package_id, package_name, version, chat_id, installed_json)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(packageId, pkg.name, pkg.version, chatId, JSON.stringify(installed))
      .run()
      .catch(() => { warnings.push("Could not log installation to D1"); });

    return { packageId, installed, warnings, r2Keys };
  }
}

// ── AGENTS.md fragment generator ─────────────────────────────

function buildAgentsMdFragment(cfg: AgentPackageConfig): string {
  return [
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
}

// ── Skill: marketplace_* tools ────────────────────────────────

export async function executeMarketplaceSkill(
  op:    string,
  input: Record<string, unknown>,
  env:   MarketplaceEnv,
  ctx:   { chatId: string }
): Promise<{ ok: boolean; output: unknown; error?: string }> {
  const mp = new Marketplace(env);

  try {
    switch (op) {
      case "marketplace_list": {
        const tag  = input.tag ? String(input.tag) : undefined;
        const pkgs = mp.list(tag);
        return {
          ok:     true,
          output: pkgs.map((p) => ({
            id:          p.id,
            name:        p.name,
            icon:        p.icon,
            description: p.description,
            tags:        p.tags,
            type:        p.type,
            version:     p.version,
          })),
        };
      }

      case "marketplace_search": {
        const q    = String(input.query ?? "");
        const pkgs = mp.search(q);
        return {
          ok:     true,
          output: {
            query:   q,
            results: pkgs.map((p) => ({ id: p.id, name: p.name, icon: p.icon, description: p.description.slice(0, 100) })),
          },
        };
      }

      case "marketplace_info": {
        const id  = String(input.id ?? "");
        const pkg = mp.getById(id);
        if (!pkg) return { ok: false, output: null, error: `Package not found: ${id}` };
        return { ok: true, output: pkg };
      }

      case "marketplace_install": {
        const id     = String(input.id ?? "");
        const result = await mp.install(id, ctx.chatId);
        return {
          ok:     true,
          output: {
            ...result,
            message: `✅ Installed *${id}*:\n${result.installed.map((i) => `• ${i}`).join("\n")}`,
          },
        };
      }

      default:
        return { ok: false, output: null, error: `Unknown marketplace op: ${op}` };
    }
  } catch (err) {
    return { ok: false, output: null, error: (err as Error).message };
  }
}

// ── Marketplace tool definitions ──────────────────────────────

export const MARKETPLACE_TOOL_DEFS = [
  {
    name:        "marketplace_list",
    description: "List available agent packages and skill packs from the marketplace.",
    input_schema: {
      type:       "object" as const,
      properties: { tag: { type: "string", description: "Filter by tag (optional), e.g. 'devops', 'docs', 'security'" } },
      required:   [],
    },
  },
  {
    name:        "marketplace_search",
    description: "Search marketplace packages by name, description, or tags.",
    input_schema: {
      type:       "object" as const,
      properties: { query: { type: "string", description: "Search query" } },
      required:   ["query"],
    },
  },
  {
    name:        "marketplace_info",
    description: "Get detailed info about a specific marketplace package.",
    input_schema: {
      type:       "object" as const,
      properties: { id: { type: "string", description: "Package ID, e.g. devops-agent" } },
      required:   ["id"],
    },
  },
  {
    name:        "marketplace_install",
    description: "Install a marketplace package (agent + SOUL.md + skills) into SLC LAW.",
    input_schema: {
      type:       "object" as const,
      properties: { id: { type: "string", description: "Package ID to install" } },
      required:   ["id"],
    },
  },
];
