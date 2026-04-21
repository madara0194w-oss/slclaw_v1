// ============================================================
// SLC LAW — Skills Registry (Phase 6)
// src/skills/registry.ts
//
// Phase 6 additions:
//   - GitHub skill dispatcher (github_*, editor_*)
//   - GITHUB_TOOL_DEFS injected into buildToolDefs()
//   - D1 schema updated via 005_phase6.sql migration
// ============================================================

import { Env }                       from "../durable-objects/session.do";
import { executeFsSkill }            from "./fs";
import { executeBrowserSkill }       from "./browser";
import { executeCodeExecSkill }      from "./code_exec";
import { executeSessionsSend }       from "./sessions_send";
import { executeSubAgent }           from "./sub_agent";
import { executeMemorySearch }       from "./memory_search";
import { executeGitHubSkill, GITHUB_TOOL_DEFS } from "./github";

// ── Types ─────────────────────────────────────────────────────

export interface SkillDef {
  name:           string;
  description:    string;
  handler_module: string;
  input_schema:   string;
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

// ── Cache ─────────────────────────────────────────────────────

const SKILL_CACHE_TTL = 5 * 60 * 1000;
let skillCacheAt   = 0;
let skillCacheData: SkillDef[] = [];

// ── Loader ────────────────────────────────────────────────────

export async function loadSkills(
  env: Env,
  agentSkillNames: string[] | null = null
): Promise<SkillDef[]> {
  const now = Date.now();
  if (now - skillCacheAt < SKILL_CACHE_TTL && skillCacheData.length > 0) {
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
  return skills.filter((s) => set.has(s.name));
}

// ── Tool Definition Builder ───────────────────────────────────

export function buildToolDefs(skills: SkillDef[]): AnthropicTool[] {
  const tools: AnthropicTool[] = [];
  const existing = new Set<string>();

  for (const s of skills) {
    let schema: AnthropicTool["input_schema"];
    try { schema = JSON.parse(s.input_schema); }
    catch { schema = { type: "object", properties: {}, required: [] }; }
    tools.push({ name: s.name, description: s.description, input_schema: schema });
    existing.add(s.name);
  }

  // Inject builtin fallbacks not yet in D1
  for (const builtin of [...BUILTIN_TOOL_DEFS, ...GITHUB_TOOL_DEFS]) {
    if (!existing.has(builtin.name)) tools.push(builtin as AnthropicTool);
  }

  return tools;
}

// ── Dispatcher ────────────────────────────────────────────────

const GITHUB_OPS = new Set([
  "github_config", "github_read", "github_push", "github_commit_multi",
  "github_pr_create", "github_pr_list", "github_branch_create", "github_branch_list",
  "github_diff",
  "editor_open", "editor_patch", "editor_save", "editor_diff", "editor_close", "editor_history",
]);

export async function executeSkill(
  skillName:  string,
  input:      Record<string, unknown>,
  env:        Env,
  sessionCtx: { chatId: string; agentName: string }
): Promise<SkillResult> {
  try {
    // GitHub + editor ops
    if (GITHUB_OPS.has(skillName)) {
      return await executeGitHubSkill(skillName, input, env, sessionCtx);
    }

    switch (skillName) {
      case "fs_read":
      case "fs_write":
      case "fs_list":
      case "fs_delete":
        return await executeFsSkill(skillName, input, env);

      case "browser_fetch":
      case "browser_screenshot":
        return await executeBrowserSkill(skillName, input, env);

      case "code_exec":
        return await executeCodeExecSkill(input, env);

      case "sessions_send":
        return await executeSessionsSend(input, env);

      case "sub_agent":
        return await executeSubAgent(input, env, sessionCtx);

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

// ── Builtin fallback tool definitions ─────────────────────────

const BUILTIN_TOOL_DEFS: AnthropicTool[] = [
  { name:"fs_read",         description:"Read a file from the R2 workspace.",           input_schema:{ type:"object", properties:{ key:{type:"string"} }, required:["key"] } },
  { name:"fs_write",        description:"Write a file to the R2 workspace.",            input_schema:{ type:"object", properties:{ key:{type:"string"}, content:{type:"string"}, mime:{type:"string"} }, required:["key","content"] } },
  { name:"fs_list",         description:"List files in an R2 workspace prefix.",        input_schema:{ type:"object", properties:{ prefix:{type:"string"}, limit:{type:"string"} }, required:["prefix"] } },
  { name:"fs_delete",       description:"Delete a file from the R2 workspace.",         input_schema:{ type:"object", properties:{ key:{type:"string"} }, required:["key"] } },
  { name:"browser_fetch",   description:"Fetch text/HTML from a URL.",                  input_schema:{ type:"object", properties:{ url:{type:"string"}, max_chars:{type:"string"}, selector:{type:"string"} }, required:["url"] } },
  { name:"browser_screenshot", description:"Screenshot a URL to R2 PNG.",              input_schema:{ type:"object", properties:{ url:{type:"string"}, r2_key:{type:"string"} }, required:["url"] } },
  { name:"code_exec",       description:"Execute sandboxed JS/TS in Worker isolate.",   input_schema:{ type:"object", properties:{ code:{type:"string"}, language:{type:"string",enum:["javascript","typescript"]}, timeout:{type:"string"} }, required:["code"] } },
  { name:"sessions_send",   description:"Send a Telegram message to a chat_id.",        input_schema:{ type:"object", properties:{ chat_id:{type:"string"}, text:{type:"string"}, parse_mode:{type:"string"} }, required:["chat_id","text"] } },
  { name:"sub_agent",       description:"Delegate task to a sub-agent.",                input_schema:{ type:"object", properties:{ agent:{type:"string",enum:["PlanBot","TestBot","ReviewBot"]}, task:{type:"string"}, context:{type:"string"} }, required:["agent","task"] } },
  { name:"memory_search",   description:"BM25 search over past memory chunks.",         input_schema:{ type:"object", properties:{ query:{type:"string"}, top_k:{type:"string"}, agent:{type:"string"} }, required:["query"] } },
];
