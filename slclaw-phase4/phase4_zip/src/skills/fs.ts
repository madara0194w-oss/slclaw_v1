// ============================================================
// SLC LAW — Skill: fs (R2 filesystem operations)
// src/skills/fs.ts
// ============================================================

import { Env } from "../durable-objects/session.do";
import { SkillResult } from "./registry";

export async function executeFsSkill(
  op: string,
  input: Record<string, unknown>,
  env: Env
): Promise<SkillResult> {
  switch (op) {
    case "fs_read":   return fsRead(input, env);
    case "fs_write":  return fsWrite(input, env);
    case "fs_list":   return fsList(input, env);
    case "fs_delete": return fsDelete(input, env);
    default:
      return { ok: false, output: null, error: `Unknown fs op: ${op}` };
  }
}

// ── fs_read ───────────────────────────────────────────────────

async function fsRead(
  input: Record<string, unknown>,
  env: Env
): Promise<SkillResult> {
  const key = String(input.key ?? "");
  if (!key) return { ok: false, output: null, error: "key is required" };

  const obj = await env.R2.get(key);
  if (!obj) {
    return { ok: false, output: null, error: `File not found: ${key}` };
  }

  const text = await obj.text();
  return {
    ok:     true,
    output: {
      key,
      content:   text,
      size:      obj.size,
      etag:      obj.etag,
      uploaded:  obj.uploaded?.toISOString(),
    },
  };
}

// ── fs_write ──────────────────────────────────────────────────

async function fsWrite(
  input: Record<string, unknown>,
  env: Env
): Promise<SkillResult> {
  const key     = String(input.key ?? "");
  const content = String(input.content ?? "");
  const mime    = String(input.mime ?? "text/plain");

  if (!key)     return { ok: false, output: null, error: "key is required" };
  if (!content) return { ok: false, output: null, error: "content is required" };

  // Guard against obviously dangerous keys
  if (key.includes("..")) {
    return { ok: false, output: null, error: "Path traversal not allowed" };
  }

  await env.R2.put(key, content, {
    httpMetadata: { contentType: mime },
    customMetadata: { writtenAt: new Date().toISOString() },
  });

  // Upsert workspace_files manifest in D1
  const agentName = key.startsWith("workspaces/")
    ? (key.split("/")[1] ?? "unknown")
    : "unknown";

  await env.DB
    .prepare(
      `INSERT INTO workspace_files (agent_name, r2_key, filename, mime_type, size_bytes, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(r2_key) DO UPDATE SET
         size_bytes = excluded.size_bytes,
         mime_type  = excluded.mime_type,
         updated_at = datetime('now')`
    )
    .bind(agentName, key, key.split("/").pop() ?? key, mime, content.length)
    .run();

  return {
    ok:     true,
    output: { key, bytes_written: content.length, mime },
  };
}

// ── fs_list ───────────────────────────────────────────────────

async function fsList(
  input: Record<string, unknown>,
  env: Env
): Promise<SkillResult> {
  const prefix = String(input.prefix ?? "");
  const limit  = Math.min(parseInt(String(input.limit ?? "50"), 10), 200);

  const listed = await env.R2.list({ prefix, limit });

  const files = listed.objects.map(o => ({
    key:      o.key,
    size:     o.size,
    etag:     o.etag,
    uploaded: o.uploaded?.toISOString(),
  }));

  return {
    ok:     true,
    output: {
      prefix,
      count:    files.length,
      truncated: listed.truncated,
      files,
    },
  };
}

// ── fs_delete ─────────────────────────────────────────────────

async function fsDelete(
  input: Record<string, unknown>,
  env: Env
): Promise<SkillResult> {
  const key = String(input.key ?? "");
  if (!key) return { ok: false, output: null, error: "key is required" };

  await env.R2.delete(key);

  // Remove from manifest
  await env.DB
    .prepare("DELETE FROM workspace_files WHERE r2_key = ?")
    .bind(key)
    .run();

  return { ok: true, output: { deleted: key } };
}
