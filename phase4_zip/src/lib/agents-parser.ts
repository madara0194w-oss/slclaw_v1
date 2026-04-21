// ============================================================
// SLC LAW — AGENTS.md Parser
// src/lib/agents-parser.ts
//
// Parses the YAML front-matter blocks in AGENTS.md into
// typed AgentDefinition objects. Used by ContextBuilder to
// wire multi-agent routing and build system prompts.
// ============================================================

// ── Types ─────────────────────────────────────────────────────

export interface AgentDefinition {
  name: string;
  role: "orchestrator" | "planner" | "tester" | "reviewer" | string;
  parent?: string;
  description: string;
  skills: string[];
  triggers: string[];
  model: string;
  maxTokens: number;
  temperature: number;
  workspace: string;
  soul: string;
  memoryScope: "global" | "session";
  /** extra fields preserved from YAML */
  extra: Record<string, unknown>;
}

export interface AgentManifest {
  agents: AgentDefinition[];
  /** raw source for debug */
  rawSource: string;
  parsedAt: number;
}

// ── Parser ────────────────────────────────────────────────────

/**
 * Parse the full text of an AGENTS.md file.
 * Format: one or more YAML blocks delimited by `---` on its own line.
 * Lines starting with `#` outside a block are comments and ignored.
 */
export function parseAgentsMd(source: string): AgentManifest {
  const agents: AgentDefinition[] = [];

  // Split into YAML front-matter blocks: content between --- delimiters
  // We look for ---\n...content...\n--- patterns (ignoring leading comment lines)
  const stripped = source
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#") || line.trim() === "---")
    .join("\n");

  // Extract blocks between --- markers
  const blockPattern = /^---\s*$([\s\S]*?)^---\s*$/gm;
  let match: RegExpExecArray | null;

  while ((match = blockPattern.exec(stripped)) !== null) {
    const blockText = match[1].trim();
    if (!blockText) continue;

    try {
      const agent = parseYamlBlock(blockText);
      if (agent) agents.push(agent);
    } catch (err) {
      console.warn("[AgentsParser] Failed to parse block:", err);
    }
  }

  return { agents, rawSource: source, parsedAt: Date.now() };
}

/**
 * Minimal YAML parser for our controlled AGENTS.md format.
 * Handles: string scalars, multi-line `|` literals, lists (`- item`),
 * and nested objects (one level deep).
 *
 * We deliberately avoid a full YAML library to keep the Worker bundle
 * small (no npm deps for this module).
 */
function parseYamlBlock(block: string): AgentDefinition | null {
  const lines = block.split("\n");
  const raw: Record<string, unknown> = {};
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) { i++; continue; }

    // Top-level key: value
    const kvMatch = line.match(/^(\w[\w_-]*):\s*(.*)/);
    if (!kvMatch) { i++; continue; }

    const key      = kvMatch[1];
    const valueRaw = kvMatch[2].trim();

    // Multi-line literal block scalar  `key: |`
    if (valueRaw === "|") {
      i++;
      const literalLines: string[] = [];
      // Collect indented lines
      while (i < lines.length && (lines[i].startsWith("  ") || lines[i].trim() === "")) {
        literalLines.push(lines[i].replace(/^  /, ""));
        i++;
      }
      raw[key] = literalLines.join("\n").trim();
      continue;
    }

    // Sequence (list): next lines are `  - item`
    if (valueRaw === "" && i + 1 < lines.length && lines[i + 1].match(/^\s+-\s/)) {
      i++;
      const items: string[] = [];
      while (i < lines.length && lines[i].match(/^\s+-\s/)) {
        items.push(lines[i].replace(/^\s+-\s*/, "").trim());
        i++;
      }
      raw[key] = items;
      continue;
    }

    // Nested mapping (one level deep): next lines are `  key: value`
    if (valueRaw === "" && i + 1 < lines.length && lines[i + 1].match(/^  \w/)) {
      i++;
      const nested: Record<string, unknown> = {};
      while (i < lines.length && lines[i].match(/^  \w/)) {
        const nestedMatch = lines[i].match(/^\s+(\w[\w_-]*):\s*(.*)/);
        if (nestedMatch) nested[nestedMatch[1]] = coerce(nestedMatch[2].trim());
        i++;
      }
      raw[key] = nested;
      continue;
    }

    // Inline list:  key: [a, b, c]
    if (valueRaw.startsWith("[") && valueRaw.endsWith("]")) {
      raw[key] = valueRaw
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ""));
      i++;
      continue;
    }

    // Scalar
    raw[key] = coerce(valueRaw);
    i++;
  }

  // Validate required fields
  if (!raw["name"] || typeof raw["name"] !== "string") return null;

  return {
    name:        String(raw["name"]),
    role:        String(raw["role"] ?? "agent"),
    parent:      raw["parent"] ? String(raw["parent"]) : undefined,
    description: String(raw["description"] ?? ""),
    skills:      asStringArray(raw["skills"]),
    triggers:    asStringArray(raw["triggers"]),
    model:       String(raw["model"] ?? "claude-sonnet-4-20250514"),
    maxTokens:   Number(raw["max_tokens"] ?? 2048),
    temperature: Number(raw["temperature"] ?? 0.5),
    workspace:   String(raw["workspace"] ?? `workspaces/${raw["name"]}/`),
    soul:        String(raw["soul"] ?? `workspaces/${raw["name"]}/SOUL.md`),
    memoryScope: (raw["memory_scope"] === "global" ? "global" : "session"),
    extra:       omit(raw, [
      "name","role","parent","description","skills","triggers",
      "model","max_tokens","temperature","workspace","soul","memory_scope",
    ]),
  };
}

// ── Routing ───────────────────────────────────────────────────

/**
 * Given user text, find the best-matching agent from the manifest
 * by scoring trigger word hits. Falls back to the orchestrator.
 */
export function routeToAgent(
  text: string,
  manifest: AgentManifest,
  currentAgentName: string
): AgentDefinition {
  const lower = text.toLowerCase();

  // Score each agent by trigger matches
  const scores = manifest.agents.map((agent) => {
    let score = 0;
    for (const trigger of agent.triggers) {
      if (lower.includes(trigger.toLowerCase())) {
        score += trigger.split(" ").length; // multi-word triggers score higher
      }
    }
    // Bias toward current agent (sticky routing)
    if (agent.name === currentAgentName) score += 0.5;
    // Orchestrator always has fallback weight
    if (agent.role === "orchestrator") score += 0.1;
    return { agent, score };
  });

  scores.sort((a, b) => b.score - a.score);
  return scores[0]!.agent;
}

/**
 * Find agent definition by name (case-insensitive).
 */
export function findAgent(
  name: string,
  manifest: AgentManifest
): AgentDefinition | undefined {
  return manifest.agents.find(
    (a) => a.name.toLowerCase() === name.toLowerCase()
  );
}

// ── Serialise for context injection ──────────────────────────

/**
 * Renders the manifest as a compact Markdown table for inclusion in
 * system prompts (so the LLM knows what agents are available).
 */
export function manifestToMarkdown(manifest: AgentManifest): string {
  const rows = manifest.agents
    .map(
      (a) =>
        `| **${a.name}** | ${a.role} | ${a.parent ?? "—"} | ${a.description.split("\n")[0]?.trim() ?? ""} |`
    )
    .join("\n");

  return [
    "## Available Agents",
    "",
    "| Agent | Role | Parent | Description |",
    "|-------|------|--------|-------------|",
    rows,
    "",
    "_Use the `sub_agent` tool to delegate tasks to a named agent._",
  ].join("\n");
}

// ── Utilities ─────────────────────────────────────────────────

function coerce(val: string): string | number | boolean {
  if (val === "true")  return true;
  if (val === "false") return false;
  if (val === "null" || val === "~") return "";
  const n = Number(val);
  if (!isNaN(n) && val !== "") return n;
  // Strip surrounding quotes
  return val.replace(/^['"]|['"]$/g, "");
}

function asStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map(String);
  if (typeof val === "string") return [val];
  return [];
}

function omit(
  obj: Record<string, unknown>,
  keys: string[]
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const k of Object.keys(obj)) {
    if (!keys.includes(k)) result[k] = obj[k];
  }
  return result;
}
