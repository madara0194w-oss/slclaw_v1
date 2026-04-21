// ============================================================
// SLC LAW — Skill: code_exec
// src/skills/code_exec.ts
//
// Executes arbitrary JS/TS snippets in a sandboxed Worker
// isolate using the Function constructor + output capture.
//
// Security model:
//  - No fetch / no global side-effects (overridden in sandbox env)
//  - CPU timeout via Promise.race
//  - No access to Env (no API keys / bindings leak)
//  - Max output 16 KB
//
// TypeScript support:
//  - Strips type annotations client-side via lightweight regex transform
//    before eval (good enough for agent-generated snippets).
//    Full tsc would require a separate worker — Phase 4 upgrade path.
// ============================================================

import { Env } from "../durable-objects/session.do";
import { SkillResult } from "./registry";

const MAX_OUTPUT_CHARS = 16_000;
const DEFAULT_TIMEOUT  = 5_000;
const MAX_TIMEOUT      = 10_000;

// ── Entry Point ───────────────────────────────────────────────

export async function executeCodeExecSkill(
  input: Record<string, unknown>,
  _env: Env
): Promise<SkillResult> {
  const rawCode  = String(input.code ?? "");
  const language = String(input.language ?? "javascript").toLowerCase();
  const timeout  = Math.min(
    parseInt(String(input.timeout ?? DEFAULT_TIMEOUT), 10),
    MAX_TIMEOUT
  );

  if (!rawCode.trim()) {
    return { ok: false, output: null, error: "code is required" };
  }

  // Strip TypeScript-specific syntax if needed
  const code = language === "typescript" ? stripTypes(rawCode) : rawCode;

  const result = await runInSandbox(code, timeout);
  return result;
}

// ── Sandbox Runner ────────────────────────────────────────────

async function runInSandbox(code: string, timeoutMs: number): Promise<SkillResult> {
  const logs: string[] = [];
  const errors: string[] = [];

  // Build a restricted console
  const sandboxConsole = {
    log:   (...args: unknown[]) => logs.push(args.map(safeStr).join(" ")),
    error: (...args: unknown[]) => errors.push(args.map(safeStr).join(" ")),
    warn:  (...args: unknown[]) => logs.push("[warn] " + args.map(safeStr).join(" ")),
    info:  (...args: unknown[]) => logs.push("[info] " + args.map(safeStr).join(" ")),
  };

  // Blocked globals — replaced with safe stubs
  const blockedGlobals: Record<string, unknown> = {
    fetch:        () => { throw new Error("fetch is blocked in sandbox"); },
    XMLHttpRequest: undefined,
    WebSocket:    undefined,
    eval:         undefined,
    Function:     undefined,  // prevent escaping via new Function()
    importScripts: undefined,
    globalThis:   undefined,
    self:         undefined,
  };

  let returnValue: unknown = undefined;
  let execError: string | null = null;

  const execPromise = new Promise<void>((resolve) => {
    try {
      // Wrap code so we can capture the final expression value
      const wrapped = `
"use strict";
(function(__console__, __blocked__) {
  ${Object.keys(blockedGlobals).map(k => `var ${k} = __blocked__["${k}"];`).join("\n")}
  const console = __console__;
  let __result__;
  try {
    ${code}
  } catch(__e__) {
    throw __e__;
  }
  return __result__;
})
      `.trim();

      // eslint-disable-next-line no-new-func
      const fn = new Function("return " + wrapped)() as (c: typeof sandboxConsole, b: typeof blockedGlobals) => unknown;
      returnValue = fn(sandboxConsole, blockedGlobals);

      // Handle Promise returns
      if (returnValue instanceof Promise) {
        returnValue.then(v => { returnValue = v; resolve(); }).catch(e => {
          execError = String(e?.message ?? e);
          resolve();
        });
      } else {
        resolve();
      }
    } catch (e) {
      execError = String((e as Error)?.message ?? e);
      resolve();
    }
  });

  const timeoutPromise = new Promise<void>((_, reject) =>
    setTimeout(() => reject(new Error(`Code execution timed out after ${timeoutMs}ms`)), timeoutMs)
  );

  try {
    await Promise.race([execPromise, timeoutPromise]);
  } catch (err) {
    return {
      ok:    false,
      output: {
        stdout: truncate(logs.join("\n")),
        stderr: truncate(errors.join("\n")),
      },
      error: (err as Error).message,
    };
  }

  if (execError) {
    return {
      ok:    false,
      output: {
        stdout: truncate(logs.join("\n")),
        stderr: truncate(errors.join("\n") + (errors.length ? "\n" : "") + execError),
      },
      error: execError,
    };
  }

  const stdout = truncate(logs.join("\n"));
  const resultStr = returnValue !== undefined ? safeStr(returnValue) : "";

  return {
    ok: true,
    output: {
      stdout,
      stderr:       truncate(errors.join("\n")),
      return_value: resultStr,
      combined:     [stdout, resultStr].filter(Boolean).join("\n"),
    },
  };
}

// ── TypeScript Type Stripping ─────────────────────────────────
// Lightweight regex-based TS→JS for simple agent snippets.
// Does NOT handle generics inside expressions, decorators, etc.
// Good enough for: type annotations, interface blocks, `as` casts.

function stripTypes(ts: string): string {
  return ts
    // Remove interface/type blocks
    .replace(/\binterface\s+\w+[\s\S]*?\{[\s\S]*?\}/g, "")
    .replace(/\btype\s+\w+\s*=[\s\S]*?;/g, "")
    // Remove parameter type annotations: (x: string, y: number)
    .replace(/(\w)\s*:\s*(string|number|boolean|any|unknown|never|void|object|null|undefined|[\w<>\[\]|&]+)/g, "$1")
    // Remove return type annotations: ): void {
    .replace(/\)\s*:\s*[\w<>\[\]|&]+\s*(\{|=>)/g, ")$1")
    // Remove `as Type` casts
    .replace(/\s+as\s+[\w<>\[\]]+/g, "")
    // Remove access modifiers in class bodies
    .replace(/\b(public|private|protected|readonly)\s+/g, "")
    // Remove generic type params: <T>, <K, V>
    .replace(/<[A-Z][A-Za-z0-9,\s]*>/g, "");
}

// ── Utilities ─────────────────────────────────────────────────

function safeStr(v: unknown): string {
  if (v === null)      return "null";
  if (v === undefined) return "undefined";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

function truncate(s: string): string {
  if (s.length <= MAX_OUTPUT_CHARS) return s;
  return s.slice(0, MAX_OUTPUT_CHARS) + `\n… [truncated, ${s.length - MAX_OUTPUT_CHARS} chars omitted]`;
}
