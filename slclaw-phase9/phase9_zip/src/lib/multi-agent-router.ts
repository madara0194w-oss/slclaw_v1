// ============================================================
// SLC LAW — Multi-Agent Router (Phase 4)
// src/lib/multi-agent-router.ts
//
// Handles:
//   1. Full coding flow: Plan → Code → Test → Review → Ship
//   2. Explicit /flow command routing
//   3. Sub-agent fan-out with result aggregation
//   4. Routing event logging to D1
// ============================================================

import { AgentDefinition, AgentManifest, routeToAgent } from "./agents-parser";

// ── Types ─────────────────────────────────────────────────────

export interface RouterEnv {
  DB:                 D1Database;
  AGENT_DO:           DurableObjectNamespace;
  ANTHROPIC_API_KEY:  string;
  ANTHROPIC_MODEL:    string;
  R2:                 R2Bucket;
}

export interface FlowStep {
  agent:   string;
  task:    string;
  context: string;
  saveTo?: string;       // optional R2 key to persist output
}

export interface FlowResult {
  agent:    string;
  output:   string;
  saved?:   string;
  durationMs: number;
}

export interface CodingFlowInput {
  chatId:    string;
  userText:  string;
  manifest:  AgentManifest;
  currentAgent: string;
}

export interface CodingFlowResult {
  steps:        FlowResult[];
  finalOutput:  string;
  agentsUsed:   string[];
}

// ── Full Coding Flow ──────────────────────────────────────────
// Orchestrates: Plan → Code (CodeClaw) → Test → Review

export async function runCodingFlow(
  input: CodingFlowInput,
  env:   RouterEnv
): Promise<CodingFlowResult> {
  const { chatId, userText, manifest } = input;
  const results:     FlowResult[] = [];
  const agentsUsed:  string[]     = [];

  // ── Step 1: Plan ──────────────────────────────────────────
  const planStep = await runSubAgent({
    env,
    chatId,
    parentAgent:   "CodeClaw",
    agentName:     "PlanBot",
    task:          `Create a detailed implementation plan for: ${userText}`,
    context:       `User request: ${userText}`,
    saveTo:        `workspaces/CodeClaw/plans/${slugify(userText)}.md`,
  });
  results.push(planStep);
  agentsUsed.push("PlanBot");

  // ── Step 2: CodeClaw implements based on plan ────────────
  // (CodeClaw is the main agent — this step runs in the caller's loop)
  // We return the plan so the main agent can use it as context.

  // ── Step 3: Test generation ─────────────────────────────
  const testStep = await runSubAgent({
    env,
    chatId,
    parentAgent: "CodeClaw",
    agentName:   "TestBot",
    task:        `Generate a Vitest test suite for the following implementation:\n${planStep.output}`,
    context:     `Plan:\n${planStep.output}`,
    saveTo:      `workspaces/CodeClaw/tests/${slugify(userText)}.test.ts`,
  });
  results.push(testStep);
  agentsUsed.push("TestBot");

  // ── Step 4: Review ──────────────────────────────────────
  const reviewStep = await runSubAgent({
    env,
    chatId,
    parentAgent: "CodeClaw",
    agentName:   "ReviewBot",
    task:        `Review the plan and test suite. Flag any issues:\n\nPlan:\n${planStep.output}\n\nTests:\n${testStep.output}`,
    context:     `Implementation plan for: ${userText}`,
    saveTo:      `workspaces/CodeClaw/reviews/${slugify(userText)}.md`,
  });
  results.push(reviewStep);
  agentsUsed.push("ReviewBot");

  // Compose final output summary
  const finalOutput = [
    `## 🦞 Coding Flow Complete`,
    ``,
    `**Task:** ${userText}`,
    ``,
    `### 📋 Plan (PlanBot)`,
    planStep.output.slice(0, 800),
    planStep.output.length > 800 ? `\n_[truncated — full plan saved to R2]_` : "",
    ``,
    `### 🧪 Tests (TestBot)`,
    testStep.output.slice(0, 600),
    testStep.output.length > 600 ? `\n_[truncated — full tests saved to R2]_` : "",
    ``,
    `### 🔍 Review (ReviewBot)`,
    reviewStep.output.slice(0, 600),
    ``,
    `**Files saved:**`,
    results
      .filter((r) => r.saved)
      .map((r) => `• \`${r.saved}\``)
      .join("\n"),
  ].filter(Boolean).join("\n");

  return { steps: results, finalOutput, agentsUsed };
}

// ── Single Sub-Agent Invocation ───────────────────────────────

interface SubAgentCall {
  env:         RouterEnv;
  chatId:      string;
  parentAgent: string;
  agentName:   string;
  task:        string;
  context:     string;
  saveTo?:     string;
}

export async function runSubAgent(call: SubAgentCall): Promise<FlowResult> {
  const { env, chatId, parentAgent, agentName, task, context, saveTo } = call;
  const start = Date.now();

  // Route to AgentDO (one DO per agent per chat)
  const doId   = env.AGENT_DO.idFromName(`${chatId}:${agentName}`);
  const doStub = env.AGENT_DO.get(doId);

  const res = await doStub.fetch("https://agent/task", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ parentAgent, agentName, chatId, task, context }),
  });

  const output = res.ok ? await res.text() : `Error ${res.status}: ${await res.text()}`;
  const ms     = Date.now() - start;

  // Optionally persist output to R2
  if (saveTo && res.ok) {
    await env.R2.put(saveTo, output, {
      httpMetadata:   { contentType: "text/markdown" },
      customMetadata: {
        agent:      agentName,
        parent:     parentAgent,
        chat_id:    chatId,
        created_at: new Date().toISOString(),
      },
    });
  }

  return { agent: agentName, output, saved: saveTo, durationMs: ms };
}

// ── Routing Event Logger ──────────────────────────────────────

export async function logRoutingEvent(
  db:          D1Database,
  sessionId:   string,
  fromAgent:   string,
  toAgent:     string,
  triggerText: string,
  method:      "trigger_score" | "manual" | "llm" | "flow",
  scoreFrom:   number,
  scoreTo:     number
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO routing_events
         (session_id, from_agent, to_agent, trigger_text, route_method, score_from, score_to)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      sessionId,
      fromAgent,
      toAgent,
      triggerText.slice(0, 200),
      method,
      scoreFrom,
      scoreTo
    )
    .run()
    .catch((e: unknown) => console.warn("[Router] logRoutingEvent failed:", e));
}

// ── Detect "full coding flow" intent ─────────────────────────
// Returns true if the message suggests a complete build request
// that warrants Plan → Code → Test → Review.

export function isCodingFlowRequest(text: string): boolean {
  const lower = text.toLowerCase();
  const FLOW_TRIGGERS = [
    "build the", "implement the", "create the", "write the",
    "build a ", "implement a ", "create a ", "write a ",
    "full flow", "build and test", "implement and test",
    "plan and implement", "build, test",
  ];
  return FLOW_TRIGGERS.some((t) => lower.includes(t));
}

// ── Parse /flow command ───────────────────────────────────────
// /flow <agent1,agent2> <task>
// e.g.: /flow PlanBot,TestBot build a rate limiter

export interface FlowCommand {
  agents: string[];
  task:   string;
}

export function parseFlowCommand(text: string): FlowCommand | null {
  const match = text.match(/^\/flow\s+([A-Za-z,]+)\s+(.+)$/s);
  if (!match) return null;
  const agents = match[1]!.split(",").map((s) => s.trim()).filter(Boolean);
  const task   = match[2]!.trim();
  return { agents, task };
}

// ── Utilities ─────────────────────────────────────────────────

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .slice(0, 60)
    + "-" + Date.now().toString(36);
}
