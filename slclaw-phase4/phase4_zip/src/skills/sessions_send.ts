// ============================================================
// SLC LAW — Skill: sessions_send
// src/skills/sessions_send.ts
// ============================================================

import { Env } from "../durable-objects/session.do";
import { SkillResult } from "./registry";

export async function executeSessionsSend(
  input: Record<string, unknown>,
  env: Env
): Promise<SkillResult> {
  const chatId    = String(input.chat_id ?? "");
  const text      = String(input.text ?? "");
  const parseMode = String(input.parse_mode ?? "Markdown");

  if (!chatId) return { ok: false, output: null, error: "chat_id is required" };
  if (!text)   return { ok: false, output: null, error: "text is required" };

  const CHUNK = 4000;
  const chunks = [];
  for (let i = 0; i < text.length; i += CHUNK) chunks.push(text.slice(i, i + CHUNK));

  const results = [];
  for (const chunk of chunks) {
    const url = `${env.TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
    const res = await fetch(url, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: chunk, parse_mode: parseMode }),
    });
    const data = await res.json();
    results.push(data);
  }

  return {
    ok:     true,
    output: { sent_chunks: chunks.length, results },
  };
}
