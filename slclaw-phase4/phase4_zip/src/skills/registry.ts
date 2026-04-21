// ============================================================
// SLC LAW — Skills Registry
// src/skills/registry.ts
//
// Loads skill definitions from D1 (+ optional SKILL.md from R2).
// Returns the Anthropic tool definition array for the LLM and
// dispatches executeSkill() calls to the right handler module.
// ============================================================

import { Env } from "../durable-objects/session.do";
import { executeFsSkill }        from "./fs";
import { executeBrowserSkill }   from "./browser";
import { executeCodeExecSkill }  from "./code_exec";
import { executeSessionsSend }   from "./sessions_send";
import { executeSubAgent }       from "./sub_agent";
import { executeMemorySearch }   from "./memory_search";

// ── Types ─────────────────────────────────────────────────────

export interface SkillDef {
  name:           string;
  description:    string;
  handler_module: string;
  input_schema:   string;   // JSON string
  is_builtin:     number;
  active:         number;
}

export interface AnthropicTool {
  name:         string;
  description:  string;
  input_schema: {
    type:       "object";
    properties: Record<string, { type: string; description?: string; enum?: string[] }>;
    required?:  string[];
  };
}

export interface SkillResult {
  ok:     boolean;
  output: unknown;
  error?: string;
}

// ── Simple in-process LRU cache (avoids repeated D1 reads) ───

const SKILL_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
let skillCacheAt   = 0;
let skillCacheData: SkillDef[] = [];

// ── Registry ──────────────────────────────────────────────────

export async function loadSkills(
  env: Env,
  agentSkillNames: string[] | null = null   // null = all active
): Promise<SkillDef[]> {
  const now = Date.now();
  if (now - skillCacheAt < SKILL_CACHE_TTL_MS && skillCacheData.length > 0) {
    return filterByAgent(skillCacheData, agentSkillNames);
  }

  const rows = await env.DB
    .prepare("SELECT name, description, handler_module, input_schema, is_builtin, active FROM skills WHERE active = 1")
    .all<SkillDef>();

  skillCacheData = rows.results ?? [];
  skillCacheAt   = now;

  return filterByAgent(skillCacheData, agentSkillNames);
}

function filterByAgent(skills: SkillDef[], allowed: string[] | null): SkillDef[] {
  if (!allowed) return skills;
  const set = new Set(allowed);
  return skills.filter(s => set.has(s.name));
}

// ── Build Anthropic tool definitions ─────────────────────────

export function buildToolDefs(skills: SkillDef[]): AnthropicTool[] {
  const tools: AnthropicTool[] = [];

  for (const s of skills) {
    let schema: AnthropicTool["input_schema"];
    try {
      schema = JSON.parse(s.input_schema);
    } catch {
      schema = { type: "object", properties: {}, required: [] };
    }
    tools.push({ name: s.name, description: s.description, input_schema: schema });
  }

  // Always inject builtins that aren't in D1 yet (safety net)
  const existing = new Set(tools.map(t => t.name));
  for (const builtin of BUILTIN_TOOL_DEFS) {
    if (!existing.has(builtin.name)) tools.push(builtin);
  }

  return tools;
}

// ── Dispatcher ────────────────────────────────────────────────

export async function executeSkill(
  skillName: string,
  input: Record<string, unknown>,
  env: Env,
  sessionCtx: { chatId: string; agentName: string }
): Promise<SkillResult> {
  try {
    switch (skillName) {
      // ── File-system (R2) ──
      case "fs_read":
      case "fs_write":
      case "fs_list":
      case "fs_delete":
        return await executeFsSkill(skillName, input, env);

      // ── Browser (headless fetch fallback) ──
      case "browser_fetch":
      case "browser_screenshot":
        return await executeBrowserSkill(skillName, input, env);

      // ── Code execution sandbox ──
      case "code_exec":
        return await executeCodeExecSkill(input, env);

      // ── Telegram messaging ──
      case "sessions_send":
        return await executeSessionsSend(input, env);

      // ── Sub-agent delegation ──
      case "sub_agent":
        return await executeSubAgent(input, env, sessionCtx);

      // ── Memory search ──
      case "memory_search":
        return await executeMemorySearch(input, env, sessionCtx.chatId);

      default:
        return { ok: false, output: null, error: `Unknown skill: ${skillName}` };
    }
  } catch (err) {
    console.error(`[Registry] skill ${skillName} threw:`, err);
    return { ok: false, output: null, error: (err as Error).message };
  }
}

// ── Builtin tool definitions (fallback if D1 row missing) ─────

const BUILTIN_TOOL_DEFS: AnthropicTool[] = [
  {
    name: "fs_read",
    description: "Read a file from the R2 workspace. Returns text content.",
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string", description: "R2 object key, e.g. workspaces/CodeClaw/main.ts" },
      },
      required: ["key"],
    },
  },
  {
    name: "fs_write",
    description: "Write (create or overwrite) a file in the R2 workspace.",
    input_schema: {
      type: "object",
      properties: {
        key:     { type: "string", description: "R2 object key" },
        content: { type: "string", description: "File content (text)" },
        mime:    { type: "string", description: "MIME type (default text/plain)" },
      },
      required: ["key", "content"],
    },
  },
  {
    name: "fs_list",
    description: "List files in an R2 workspace prefix.",
    input_schema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "R2 key prefix, e.g. workspaces/CodeClaw/" },
        limit:  { type: "string", description: "Max results (default 50)" },
      },
      required: ["prefix"],
    },
  },
  {
    name: "fs_delete",
    description: "Delete a file from the R2 workspace.",
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string", description: "R2 object key to delete" },
      },
      required: ["key"],
    },
  },
  {
    name: "browser_fetch",
    description: "Fetch the text/HTML content of a URL. Returns truncated text.",
    input_schema: {
      type: "object",
      properties: {
        url:        { type: "string", description: "Full URL to fetch" },
        max_chars:  { type: "string", description: "Max characters to return (default 8000)" },
        selector:   { type: "string", description: "CSS selector to extract (optional)" },
      },
      required: ["url"],
    },
  },
  {
    name: "browser_screenshot",
    description: "Take a screenshot of a URL using Cloudflare Browser Rendering and save to R2.",
    input_schema: {
      type: "object",
      properties: {
        url:     { type: "string", description: "Full URL to screenshot" },
        r2_key:  { type: "string", description: "R2 key to store PNG (optional, auto-generated if omitted)" },
        width:   { type: "string", description: "Viewport width (default 1280)" },
        height:  { type: "string", description: "Viewport height (default 800)" },
      },
      required: ["url"],
    },
  },
  {
    name: "code_exec",
    description: "Execute a JavaScript/TypeScript snippet in a sandboxed Worker isolate. Returns stdout and result.",
    input_schema: {
      type: "object",
      properties: {
        code:     { type: "string", description: "JS/TS code to execute. Use console.log() for output. Must be self-contained." },
        language: { type: "string", description: "'javascript' or 'typescript' (default javascript)", enum: ["javascript", "typescript"] },
        timeout:  { type: "string", description: "Timeout in ms (default 5000, max 10000)" },
      },
      required: ["code"],
    },
  },
  {
    name: "sessions_send",
    description: "Send a Telegram message to a chat_id.",
    input_schema: {
      type: "object",
      properties: {
        chat_id:    { type: "string", description: "Telegram chat ID to send to" },
        text:       { type: "string", description: "Message text (Markdown supported)" },
        parse_mode: { type: "string", description: "'Markdown' or 'HTML' (default Markdown)" },
      },
      required: ["chat_id", "text"],
    },
  },
  {
    name: "sub_agent",
    description: "Delegate a task to a sub-agent (PlanBot, TestBot, ReviewBot). Returns the sub-agent's reply.",
    input_schema: {
      type: "object",
      properties: {
        agent:   { type: "string", description: "Target agent name", enum: ["PlanBot", "TestBot", "ReviewBot"] },
        task:    { type: "string", description: "Task description for the sub-agent" },
        context: { type: "string", description: "Additional context to pass (optional)" },
      },
      required: ["agent", "task"],
    },
  },
  {
    name: "memory_search",
    description: "BM25 search over past memory chunks for this session.",
    input_schema: {
      type: "object",
      properties: {
        query:   { type: "string", description: "Search query" },
        top_k:   { type: "string", description: "Number of results (default 5)" },
        agent:   { type: "string", description: "Filter by agent name (optional)" },
      },
      required: ["query"],
    },
  },
];
