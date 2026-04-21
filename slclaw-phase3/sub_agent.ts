// ============================================================
// SLC LAW — Skill: sub_agent
// src/skills/sub_agent.ts
//
// Delegates a task to a named AgentDurableObject.
// Phase 4 will add full multi-turn sub-agent sessions.
// ============================================================

import { Env } from "../durable-objects/session.do";
import { SkillResult } from "./registry";

interface SubAgentCtx {
  chatId:    string;
  agentName: string;
}

export async function executeSubAgent(
  input: Record<string, unknown>,
  env: Env,
  sessionCtx: SubAgentCtx
): Promise<SkillResult> {
  const targetAgent = String(input.agent ?? "");
  const task        = String(input.task  ?? "");
  const context     = String(input.context ?? "");

  if (!targetAgent) return { ok: false, output: null, error: "agent is required" };
  if (!task)        return { ok: false, output: null, error: "task is required" };

  // Validate agent exists
  const agentRow = await env.DB
    .prepare("SELECT name FROM agents WHERE name = ? AND active = 1")
    .bind(targetAgent)
    .first<{ name: string }>();

  if (!agentRow) {
    return { ok: false, output: null, error: `Agent not found or inactive: ${targetAgent}` };
  }

  // Route to AgentDO using agent name as DO id
  const doId   = env.AGENT_DO.idFromName(targetAgent);
  const doStub = env.AGENT_DO.get(doId);

  const res = await doStub.fetch("https://agent/task", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      parentAgent: sessionCtx.agentName,
      agentName:   targetAgent,
      chatId:      sessionCtx.chatId,
      task,
      context,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    return { ok: false, output: null, error: `Sub-agent error (${res.status}): ${errText}` };
  }

  const reply = await res.text();
  return {
    ok:     true,
    output: { agent: targetAgent, reply },
  };
}
