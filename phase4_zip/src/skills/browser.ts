// ============================================================
// SLC LAW — Skill: browser
// src/skills/browser.ts
//
// Two modes:
//  1. browser_fetch    — HTTP fetch + HTML→text strip (no Puppeteer needed)
//  2. browser_screenshot — Cloudflare Browser Rendering API (Workers paid plan)
//     Falls back to plain fetch if BROWSER binding not available.
//
// Cloudflare Browser Rendering docs:
//   https://developers.cloudflare.com/browser-rendering/
// ============================================================

import { Env } from "../durable-objects/session.do";
import { SkillResult } from "./registry";

// Extend Env with optional Browser Rendering binding
interface EnvWithBrowser extends Env {
  BROWSER?: {
    fetch: (request: Request | string, options?: RequestInit) => Promise<Response>;
  };
}

// ── Dispatcher ────────────────────────────────────────────────

export async function executeBrowserSkill(
  op: string,
  input: Record<string, unknown>,
  env: Env
): Promise<SkillResult> {
  switch (op) {
    case "browser_fetch":       return browserFetch(input, env);
    case "browser_screenshot":  return browserScreenshot(input, env as EnvWithBrowser);
    default:
      return { ok: false, output: null, error: `Unknown browser op: ${op}` };
  }
}

// ── browser_fetch ─────────────────────────────────────────────
// Plain HTTP fetch — strips HTML tags, returns readable text.
// Works in all CF plans (no Puppeteer).

const FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CHARS = 8_000;

async function browserFetch(
  input: Record<string, unknown>,
  _env: Env
): Promise<SkillResult> {
  const url       = String(input.url ?? "");
  const maxChars  = Math.min(parseInt(String(input.max_chars ?? DEFAULT_MAX_CHARS), 10), 30_000);
  const selector  = input.selector ? String(input.selector) : null;

  if (!url) return { ok: false, output: null, error: "url is required" };

  // Safety: block private IPs / localhost
  if (isBlockedUrl(url)) {
    return { ok: false, output: null, error: "URL is blocked (private/localhost)" };
  }

  let response: Response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "SLC-LAW-Bot/1.0 (Cloudflare Worker)",
        "Accept":     "text/html,application/xhtml+xml,text/plain,*/*",
      },
      redirect: "follow",
    });
    clearTimeout(timer);
  } catch (err) {
    return { ok: false, output: null, error: `Fetch failed: ${(err as Error).message}` };
  }

  if (!response.ok) {
    return { ok: false, output: null, error: `HTTP ${response.status}: ${response.statusText}` };
  }

  const contentType = response.headers.get("content-type") ?? "";
  const rawText     = await response.text();

  let text: string;
  if (contentType.includes("text/html")) {
    text = htmlToText(rawText, selector);
  } else {
    text = rawText;
  }

  const truncated = text.length > maxChars;
  text = text.slice(0, maxChars);

  return {
    ok: true,
    output: {
      url,
      status:         response.status,
      content_type:   contentType,
      text:           text,
      truncated,
      chars_returned: text.length,
    },
  };
}

// ── browser_screenshot ────────────────────────────────────────
// Uses Cloudflare Browser Rendering binding if available.
// Falls back to a placeholder if BROWSER binding is absent (free plan).

async function browserScreenshot(
  input: Record<string, unknown>,
  env: EnvWithBrowser
): Promise<SkillResult> {
  const url    = String(input.url ?? "");
  const width  = parseInt(String(input.width  ?? "1280"), 10);
  const height = parseInt(String(input.height ?? "800"),  10);
  const r2Key  = input.r2_key
    ? String(input.r2_key)
    : `screenshots/${Date.now()}-${url.replace(/[^a-z0-9]/gi, "_").slice(0, 40)}.png`;

  if (!url) return { ok: false, output: null, error: "url is required" };
  if (isBlockedUrl(url)) {
    return { ok: false, output: null, error: "URL is blocked (private/localhost)" };
  }

  // ── Path A: Cloudflare Browser Rendering binding ─────────────
  if (env.BROWSER) {
    try {
      // The Browser Rendering REST API endpoint
      const apiUrl = "https://api.cloudflare.com/client/v4/accounts/screenshot";
      const res = await env.BROWSER.fetch(
        new Request("https://screenshot.browserworker.internal/screenshot", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, viewport: { width, height } }),
        })
      );

      if (!res.ok) {
        throw new Error(`Browser API ${res.status}: ${await res.text()}`);
      }

      const pngBuffer = await res.arrayBuffer();
      await env.R2.put(r2Key, pngBuffer, {
        httpMetadata: { contentType: "image/png" },
      });

      return {
        ok: true,
        output: {
          url,
          r2_key:   r2Key,
          width,
          height,
          size_bytes: pngBuffer.byteLength,
          method: "browser_rendering",
        },
      };
    } catch (err) {
      console.warn("[browser_screenshot] Browser Rendering failed, falling back:", err);
      // Fall through to fallback
    }
  }

  // ── Path B: Fallback — screenshot via external service ───────
  // Uses screenshotone.com-style API or similar. 
  // In free-plan deployments, returns a placeholder with instructions.
  return {
    ok: true,
    output: {
      url,
      r2_key:  null,
      method:  "fallback",
      message: `Browser Rendering binding not available. To enable screenshots, ` +
               `add [[browser]] binding in wrangler.toml (requires Workers paid plan). ` +
               `URL requested: ${url}`,
      docs: "https://developers.cloudflare.com/browser-rendering/",
    },
  };
}

// ── HTML → Text ───────────────────────────────────────────────

function htmlToText(html: string, selector: string | null): string {
  // Remove script/style blocks
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi,  " ")
    .replace(/<!--[\s\S]*?-->/g,            " ");

  // If selector given, try naive extraction (no DOM parser in Workers)
  if (selector) {
    // Try to find content by id or class heuristic
    const idMatch    = selector.match(/^#(.+)$/);
    const classMatch = selector.match(/^\.(.+)$/);
    if (idMatch) {
      const re = new RegExp(`id=["']${idMatch[1]}["'][^>]*>([\\s\\S]*?)<\/`, "i");
      const m  = text.match(re);
      if (m) text = m[1];
    } else if (classMatch) {
      const re = new RegExp(`class=["'][^"']*${classMatch[1]}[^"']*["'][^>]*>([\\s\\S]*?)<\/`, "i");
      const m  = text.match(re);
      if (m) text = m[1];
    }
  }

  // Strip remaining HTML tags
  text = text.replace(/<[^>]+>/g, " ");

  // Normalise whitespace
  text = text
    .replace(/&nbsp;/gi,  " ")
    .replace(/&amp;/gi,   "&")
    .replace(/&lt;/gi,    "<")
    .replace(/&gt;/gi,    ">")
    .replace(/&quot;/gi,  '"')
    .replace(/&#39;/gi,   "'")
    .replace(/\s{2,}/g,   " ")
    .trim();

  return text;
}

// ── URL Guard ─────────────────────────────────────────────────

function isBlockedUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    return (
      h === "localhost"       ||
      h === "127.0.0.1"      ||
      h === "0.0.0.0"        ||
      h.startsWith("192.168.") ||
      h.startsWith("10.")     ||
      h.startsWith("172.")    ||
      h === "[::1]"
    );
  } catch {
    return true;
  }
}
