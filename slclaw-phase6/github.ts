// ============================================================
// SLC LAW — Skill: github
// src/skills/github.ts
//
// Exposes GitHub operations as LLM-callable tools.
// GitHub token stored encrypted in DO storage (key: "github_token:{owner}/{repo}").
// Falls back to env.GITHUB_TOKEN if present.
//
// Tools:
//   github_link_repo    — store token + repo config for session
//   github_fetch_file   — read file from GitHub into R2 workspace
//   github_push_file    — push R2 workspace file to GitHub
//   github_push_batch   — push multiple files atomically
//   github_create_pr    — open a Pull Request
//   github_list_files   — list repo tree
//   github_list_prs     — list open PRs
//   github_create_branch — create a new branch
//   github_diff_file    — diff R2 workspace file vs GitHub HEAD
// ============================================================

import { Env }                              from "../durable-objects/session.do";
import { SkillResult }                      from "./registry";
import { GitHubClient, GitHubClientConfig } from "../lib/github-client";
import { computeDiff, formatTelegramDiff, diffSummary } from "../lib/diff-engine";

// ── Env extended with optional GITHUB_TOKEN var ───────────────

interface GitHubEnv extends Env {
  GITHUB_TOKEN?: string;
}

// ── Entry point ───────────────────────────────────────────────

export async function executeGitHubSkill(
  op:         string,
  input:      Record<string, unknown>,
  env:        Env,
  sessionCtx: { chatId: string; agentName: string },
  doStorage:  DurableObjectStorage
): Promise<SkillResult> {
  try {
    switch (op) {
      case "github_link_repo":    return linkRepo(input, env, sessionCtx.chatId, doStorage);
      case "github_fetch_file":   return fetchFile(input, env, sessionCtx, doStorage);
      case "github_push_file":    return pushFile(input, env, sessionCtx, doStorage);
      case "github_push_batch":   return pushBatch(input, env, sessionCtx, doStorage);
      case "github_create_pr":    return createPR(input, env, sessionCtx, doStorage);
      case "github_list_files":   return listFiles(input, env, sessionCtx, doStorage);
      case "github_list_prs":     return listPRs(input, env, sessionCtx, doStorage);
      case "github_create_branch":return createBranch(input, env, sessionCtx, doStorage);
      case "github_diff_file":    return diffFile(input, env, sessionCtx, doStorage);
      default:
        return { ok: false, output: null, error: `Unknown github op: ${op}` };
    }
  } catch (err) {
    return { ok: false, output: null, error: (err as Error).message };
  }
}

// ── Token + Config Resolution ─────────────────────────────────

async function resolveConfig(
  input:     Record<string, unknown>,
  env:       Env,
  chatId:    string,
  storage:   DurableObjectStorage
): Promise<GitHubClientConfig> {
  // Input overrides > DO storage > env var
  const owner  = String(input.owner  ?? "");
  const repo   = String(input.repo   ?? "");
  const branch = String(input.branch ?? "");

  // Try DO storage for saved config
  const stored = await storage.get<{ owner: string; repo: string; branch: string; token: string }>(
    `github_config:${chatId}`
  );

  const resolvedOwner  = owner  || stored?.owner  || "";
  const resolvedRepo   = repo   || stored?.repo   || "";
  const resolvedBranch = branch || stored?.branch || "main";
  const resolvedToken  = String(input.token ?? "") || stored?.token || (env as GitHubEnv).GITHUB_TOKEN || "";

  if (!resolvedOwner || !resolvedRepo) {
    throw new Error("No GitHub repo linked. Use github_link_repo first, or provide owner/repo.");
  }
  if (!resolvedToken) {
    throw new Error("No GitHub token. Use github_link_repo with a token, or set GITHUB_TOKEN secret.");
  }

  return { owner: resolvedOwner, repo: resolvedRepo, branch: resolvedBranch, token: resolvedToken };
}

// ── github_link_repo ──────────────────────────────────────────

async function linkRepo(
  input:   Record<string, unknown>,
  env:     Env,
  chatId:  string,
  storage: DurableObjectStorage
): Promise<SkillResult> {
  const owner  = String(input.owner  ?? "").trim();
  const repo   = String(input.repo   ?? "").trim();
  const token  = String(input.token  ?? "").trim();
  const branch = String(input.branch ?? "main").trim();

  if (!owner) return { ok: false, output: null, error: "owner is required" };
  if (!repo)  return { ok: false, output: null, error: "repo is required" };
  if (!token) return { ok: false, output: null, error: "token is required (GitHub PAT)" };

  // Validate by fetching repo info
  const client = new GitHubClient({ owner, repo, branch, token });
  const info   = await client.getRepo();

  // Store encrypted in DO (not D1 — tokens never touch SQLite)
  await storage.put(`github_config:${chatId}`, { owner, repo, branch, token });

  // Log non-sensitive info to D1
  await env.DB
    .prepare(
      `INSERT INTO github_repos (session_id, owner, repo, default_branch, github_token_hint)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id, owner, repo) DO UPDATE SET
         default_branch=excluded.default_branch,
         github_token_hint=excluded.github_token_hint,
         linked_at=datetime('now')`
    )
    .bind(chatId, owner, repo, info.default_branch, token.slice(-4))
    .run();

  return {
    ok: true,
    output: {
      linked:         `${owner}/${repo}`,
      default_branch: info.default_branch,
      private:        info.private,
      message: `✅ Linked to ${owner}/${repo}. Token stored securely in session.`,
    },
  };
}

// ── github_fetch_file ─────────────────────────────────────────

async function fetchFile(
  input:   Record<string, unknown>,
  env:     Env,
  ctx:     { chatId: string; agentName: string },
  storage: DurableObjectStorage
): Promise<SkillResult> {
  const cfg   = await resolveConfig(input, env, ctx.chatId, storage);
  const path  = String(input.path ?? "");
  const ref   = input.ref ? String(input.ref) : undefined;
  const saveR2 = input.save_to ? String(input.save_to) : null;

  if (!path) return { ok: false, output: null, error: "path is required" };

  const client = new GitHubClient(cfg);
  const file   = await client.getFile(path, ref);
  if (!file) return { ok: false, output: null, error: `File not found: ${path} (ref: ${ref ?? cfg.branch})` };

  // Optionally save to R2 workspace
  let r2Key: string | null = null;
  if (saveR2) {
    r2Key = saveR2;
    await env.R2.put(r2Key, file.content, {
      httpMetadata:   { contentType: inferMime(path) },
      customMetadata: { github_sha: file.sha, fetched_from: `${cfg.owner}/${cfg.repo}/${path}` },
    });
  }

  // Log op
  await logGHOp(env, ctx.chatId, ctx.agentName, "fetch", cfg, { r2Key: r2Key ?? undefined, githubPath: path });

  return {
    ok: true,
    output: {
      path,
      sha:      file.sha,
      size:     file.size,
      content:  file.content.slice(0, 8000),  // safety truncation for LLM
      truncated: file.content.length > 8000,
      r2_key:   r2Key,
    },
  };
}

// ── github_push_file ──────────────────────────────────────────

async function pushFile(
  input:   Record<string, unknown>,
  env:     Env,
  ctx:     { chatId: string; agentName: string },
  storage: DurableObjectStorage
): Promise<SkillResult> {
  const cfg     = await resolveConfig(input, env, ctx.chatId, storage);
  const r2Key   = String(input.r2_key  ?? "");
  const ghPath  = String(input.path    ?? r2Key.replace(`workspaces/${ctx.agentName}/`, ""));
  const message = String(input.message ?? `feat: update ${ghPath} via SLC LAW`);
  const branch  = input.branch ? String(input.branch) : cfg.branch;

  if (!r2Key)  return { ok: false, output: null, error: "r2_key is required" };
  if (!ghPath) return { ok: false, output: null, error: "path (GitHub destination) is required" };

  // Read from R2
  const obj = await env.R2.get(r2Key);
  if (!obj) return { ok: false, output: null, error: `R2 file not found: ${r2Key}` };
  const content = await obj.text();

  const client = new GitHubClient({ ...cfg, branch });

  // Get existing file SHA (needed for update, omit for create)
  const existing = await client.getFile(ghPath, branch);
  const result   = await client.putFile(ghPath, content, message, existing?.sha, branch);

  // Version the file in D1
  await versionFile(env, ctx, r2Key, content.length, message, result.sha);

  // Log op
  await logGHOp(env, ctx.chatId, ctx.agentName, "push", cfg, {
    r2Key, githubPath: ghPath, sha: result.sha, branch,
  });

  return {
    ok: true,
    output: {
      pushed:  ghPath,
      sha:     result.sha,
      branch,
      url:     result.url,
      message: result.message,
    },
  };
}

// ── github_push_batch ─────────────────────────────────────────

async function pushBatch(
  input:   Record<string, unknown>,
  env:     Env,
  ctx:     { chatId: string; agentName: string },
  storage: DurableObjectStorage
): Promise<SkillResult> {
  const cfg     = await resolveConfig(input, env, ctx.chatId, storage);
  const message = String(input.message ?? `chore: batch update via SLC LAW`);
  const branch  = input.branch ? String(input.branch) : cfg.branch;
  const r2Keys  = (input.r2_keys as string[] | undefined) ?? [];
  // Also accept [{r2_key, github_path}] mapping
  const fileMap = (input.files as Array<{ r2_key: string; path: string }> | undefined) ?? [];

  if (r2Keys.length === 0 && fileMap.length === 0) {
    return { ok: false, output: null, error: "r2_keys or files array is required" };
  }

  // Build file list
  const toUpload: Array<{ path: string; content: string }> = [];
  const prefix = `workspaces/${ctx.agentName}/`;

  const allKeys: Array<{ r2Key: string; ghPath: string }> = [
    ...r2Keys.map((k) => ({ r2Key: k, ghPath: k.replace(prefix, "") })),
    ...fileMap.map((f) => ({ r2Key: f.r2_key, ghPath: f.path })),
  ];

  for (const { r2Key, ghPath } of allKeys) {
    const obj = await env.R2.get(r2Key);
    if (!obj) { console.warn(`[github_push_batch] R2 not found: ${r2Key}`); continue; }
    toUpload.push({ path: ghPath, content: await obj.text() });
  }

  if (toUpload.length === 0) {
    return { ok: false, output: null, error: "No readable files found in R2" };
  }

  const client = new GitHubClient({ ...cfg, branch });
  const result = await client.batchPush({ files: toUpload, message, branch });

  // Log op
  await logGHOp(env, ctx.chatId, ctx.agentName, "push", cfg, { sha: result.sha, branch });

  return {
    ok: true,
    output: {
      pushed:  toUpload.length,
      files:   toUpload.map((f) => f.path),
      sha:     result.sha,
      branch,
      url:     result.url,
    },
  };
}

// ── github_create_pr ──────────────────────────────────────────

async function createPR(
  input:   Record<string, unknown>,
  env:     Env,
  ctx:     { chatId: string; agentName: string },
  storage: DurableObjectStorage
): Promise<SkillResult> {
  const cfg   = await resolveConfig(input, env, ctx.chatId, storage);
  const title = String(input.title ?? "");
  const body  = String(input.body  ?? "");
  const head  = String(input.head  ?? "");
  const base  = String(input.base  ?? cfg.branch);
  const draft = Boolean(input.draft ?? false);

  if (!title) return { ok: false, output: null, error: "title is required" };
  if (!head)  return { ok: false, output: null, error: "head (source branch) is required" };

  const client = new GitHubClient(cfg);
  const pr     = await client.createPR({ title, body, head, base, draft });

  // Log
  await env.DB
    .prepare(
      `INSERT INTO github_ops (session_id, agent_name, operation, owner, repo, branch, pr_number, pr_url)
       VALUES (?, ?, 'pr', ?, ?, ?, ?, ?)`
    )
    .bind(ctx.chatId, ctx.agentName, cfg.owner, cfg.repo, head, pr.number, pr.url)
    .run().catch(() => {});

  return {
    ok: true,
    output: {
      pr_number: pr.number,
      title:     pr.title,
      url:       pr.url,
      draft:     pr.draft,
      head, base,
    },
  };
}

// ── github_list_files ─────────────────────────────────────────

async function listFiles(
  input:   Record<string, unknown>,
  env:     Env,
  ctx:     { chatId: string; agentName: string },
  storage: DurableObjectStorage
): Promise<SkillResult> {
  const cfg    = await resolveConfig(input, env, ctx.chatId, storage);
  const filter = input.filter ? String(input.filter) : null;   // e.g. ".ts" to filter by ext

  const client = new GitHubClient(cfg);
  let   files  = await client.listTree();

  if (filter) {
    files = files.filter((f) => f.path.endsWith(filter) || f.path.includes(filter));
  }

  const limit = Math.min(parseInt(String(input.limit ?? "100"), 10), 300);

  return {
    ok: true,
    output: {
      repo:    `${cfg.owner}/${cfg.repo}`,
      branch:  cfg.branch,
      count:   files.length,
      files:   files.slice(0, limit).map((f) => ({
        path: f.path,
        size: f.size ?? 0,
        sha:  f.sha,
      })),
      truncated: files.length > limit,
    },
  };
}

// ── github_list_prs ───────────────────────────────────────────

async function listPRs(
  input:   Record<string, unknown>,
  env:     Env,
  ctx:     { chatId: string; agentName: string },
  storage: DurableObjectStorage
): Promise<SkillResult> {
  const cfg   = await resolveConfig(input, env, ctx.chatId, storage);
  const state = String(input.state ?? "open") as "open" | "closed" | "all";

  const client = new GitHubClient(cfg);
  const prs    = await client.listPRs(state);

  return {
    ok: true,
    output: {
      repo:  `${cfg.owner}/${cfg.repo}`,
      state,
      count: prs.length,
      prs:   prs.map((pr) => ({
        number: pr.number,
        title:  pr.title,
        url:    pr.url,
        state:  pr.state,
        head:   pr.head,
        base:   pr.base,
        draft:  pr.draft,
      })),
    },
  };
}

// ── github_create_branch ──────────────────────────────────────

async function createBranch(
  input:   Record<string, unknown>,
  env:     Env,
  ctx:     { chatId: string; agentName: string },
  storage: DurableObjectStorage
): Promise<SkillResult> {
  const cfg        = await resolveConfig(input, env, ctx.chatId, storage);
  const branchName = String(input.name ?? input.branch_name ?? "");
  const fromBranch = input.from ? String(input.from) : cfg.branch;

  if (!branchName) return { ok: false, output: null, error: "name (branch name) is required" };

  const client = new GitHubClient(cfg);
  const result = await client.createBranch(branchName, fromBranch);

  await logGHOp(env, ctx.chatId, ctx.agentName, "branch", cfg, { branch: branchName, sha: result.sha });

  return {
    ok: true,
    output: {
      branch:  branchName,
      from:    fromBranch,
      sha:     result.sha,
      ref:     result.ref,
    },
  };
}

// ── github_diff_file ──────────────────────────────────────────

async function diffFile(
  input:   Record<string, unknown>,
  env:     Env,
  ctx:     { chatId: string; agentName: string },
  storage: DurableObjectStorage
): Promise<SkillResult> {
  const cfg    = await resolveConfig(input, env, ctx.chatId, storage);
  const r2Key  = String(input.r2_key ?? "");
  const ghPath = String(input.path ?? r2Key.replace(`workspaces/${ctx.agentName}/`, ""));
  const ref    = input.ref ? String(input.ref) : cfg.branch;

  if (!r2Key)  return { ok: false, output: null, error: "r2_key is required" };
  if (!ghPath) return { ok: false, output: null, error: "path is required" };

  // Read local (R2 workspace) version
  const localObj = await env.R2.get(r2Key);
  const localText = localObj ? await localObj.text() : "";

  // Read remote (GitHub) version
  const client     = new GitHubClient(cfg);
  const remoteFile = await client.getFile(ghPath, ref);
  const remoteText = remoteFile?.content ?? "";

  // Compute diff (local=new, remote=old — shows what changed in workspace vs GitHub)
  const result = computeDiff(remoteText, localText, { contextLines: 3 });
  const patch  = formatTelegramDiff(result, ghPath);
  const summary = diffSummary(result);

  // Store diff in D1
  if (!result.isEmpty && !result.isBinary) {
    const { formatUnifiedPatch } = await import("../lib/diff-engine");
    const unified = formatUnifiedPatch(result, `a/${ghPath}`, `b/${ghPath}`);
    await env.DB
      .prepare(
        `INSERT INTO diffs (session_id, r2_key, patch_text, hunks, insertions, deletions)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(ctx.chatId, r2Key, unified.slice(0, 65535), result.hunks.length, result.insertions, result.deletions)
      .run().catch(() => {});
  }

  return {
    ok: true,
    output: {
      path:       ghPath,
      r2_key:     r2Key,
      ref,
      summary,
      insertions: result.insertions,
      deletions:  result.deletions,
      hunks:      result.hunks.length,
      empty:      result.isEmpty,
      telegram_diff: patch,
    },
  };
}

// ── Helpers ───────────────────────────────────────────────────

async function versionFile(
  env:     Env,
  ctx:     { chatId: string; agentName: string },
  r2Key:   string,
  bytes:   number,
  msg:     string,
  sha?:    string
): Promise<void> {
  const lastRow = await env.DB
    .prepare("SELECT MAX(version) as v FROM file_versions WHERE r2_key = ?")
    .bind(r2Key)
    .first<{ v: number | null }>();
  const nextVer = (lastRow?.v ?? 0) + 1;

  await env.DB
    .prepare(
      `INSERT INTO file_versions (session_id, agent_name, r2_key, version, size_bytes, commit_msg, committed_to_github, github_sha)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      ctx.chatId, ctx.agentName, r2Key, nextVer, bytes,
      msg.slice(0, 500), sha ? 1 : 0, sha ?? null
    )
    .run().catch(() => {});
}

async function logGHOp(
  env:     Env,
  chatId:  string,
  agent:   string,
  op:      string,
  cfg:     GitHubClientConfig,
  extra:   { r2Key?: string; githubPath?: string; sha?: string; branch?: string }
): Promise<void> {
  await env.DB
    .prepare(
      `INSERT INTO github_ops (session_id, agent_name, operation, owner, repo, branch, r2_key, github_sha)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      chatId, agent, op, cfg.owner, cfg.repo,
      extra.branch ?? cfg.branch,
      extra.r2Key ?? null,
      extra.sha ?? null
    )
    .run().catch(() => {});
}

function inferMime(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const MAP: Record<string, string> = {
    ts: "text/plain", js: "text/javascript", md: "text/markdown",
    json: "application/json", sql: "text/plain", toml: "text/plain",
    yaml: "text/yaml", yml: "text/yaml", html: "text/html", css: "text/css",
    py: "text/x-python", go: "text/x-go", rs: "text/x-rust",
  };
  return MAP[ext] ?? "text/plain";
}
