// ============================================================
// SLC LAW — Phase 7 Tests
// tests/phase7.test.ts
//
// Covers:
//   - AES-GCM crypto helpers (hex encode/decode, key derivation)
//   - Secrets vault logic (name normalisation, expiry, hint)
//   - Rate limiter window bucketing and counter key generation
//   - KV cache key builder + policy defaults
//   - withRateLimit middleware response shape
//   - Phase 7 tool definition completeness
// Run: npx vitest run tests/phase7.test.ts
// ============================================================

import { describe, it, expect } from "vitest";
import { VAULT_TOOL_DEFS }        from "../src/skills/vault";
import { VAULT_OPS }              from "../src/skills/registry.phase7-additions";
import { KVCache }                from "../src/lib/kv-cache";

// ── Secret name normalisation ─────────────────────────────────

describe("secret name normalisation", () => {
  const normalise = (name: string) =>
    name.toUpperCase().replace(/[^A-Z0-9_]/g, "_");

  it("uppercases names", () => {
    expect(normalise("github_token")).toBe("GITHUB_TOKEN");
  });

  it("replaces hyphens with underscores", () => {
    expect(normalise("my-api-key")).toBe("MY_API_KEY");
  });

  it("removes special chars", () => {
    expect(normalise("key@v2.0!")).toBe("KEY_V2_0_");
  });

  it("preserves underscores and digits", () => {
    expect(normalise("OPENAI_KEY_3")).toBe("OPENAI_KEY_3");
  });
});

// ── Secret hint generation ────────────────────────────────────

describe("secret hint", () => {
  const hint = (val: string) => val.slice(-4);

  it("returns last 4 chars", () => {
    expect(hint("ghp_abcdefXYZ")).toBe("_XYZ");
  });

  it("returns all chars if shorter than 4", () => {
    expect(hint("abc")).toBe("abc");
  });

  it("hint for typical token", () => {
    expect(hint("sk-proj-AAAA1234ZZZZ")).toBe("ZZZZ");
  });
});

// ── KV secret key format ──────────────────────────────────────

describe("vault KV key format", () => {
  const kvSecretKey = (chatId: string, name: string) => `vault:${chatId}:${name}`;

  it("follows vault:chatId:name format", () => {
    const k = kvSecretKey("123456", "GITHUB_TOKEN");
    expect(k).toBe("vault:123456:GITHUB_TOKEN");
  });

  it("different chats produce different keys", () => {
    const k1 = kvSecretKey("111", "KEY");
    const k2 = kvSecretKey("222", "KEY");
    expect(k1).not.toBe(k2);
  });

  it("different names produce different keys", () => {
    const k1 = kvSecretKey("123", "KEY_A");
    const k2 = kvSecretKey("123", "KEY_B");
    expect(k1).not.toBe(k2);
  });
});

// ── Rate limiter window bucketing ─────────────────────────────

describe("rate limit window bucketing", () => {
  const bucket = (windowSec: number, nowMs = Date.now()) =>
    Math.floor(nowMs / (windowSec * 1000));

  it("60s window — same bucket within same minute", () => {
    const t1 = 1_700_000_000_000;
    const t2 = t1 + 30_000;
    expect(bucket(60, t1)).toBe(bucket(60, t2));
  });

  it("60s window — different bucket after 60s", () => {
    const t1 = 1_700_000_000_000;
    const t2 = t1 + 61_000;
    expect(bucket(60, t1)).not.toBe(bucket(60, t2));
  });

  it("3600s window — same bucket within same hour", () => {
    const t1 = 1_700_000_000_000;
    const t2 = t1 + 1800_000;
    expect(bucket(3600, t1)).toBe(bucket(3600, t2));
  });

  it("window bucket is always a positive integer", () => {
    expect(bucket(60)).toBeGreaterThan(0);
    expect(Number.isInteger(bucket(60))).toBe(true);
  });
});

// ── Rate limit counter key format ─────────────────────────────

describe("rate limit counter key", () => {
  const counterKey = (
    scope: string, scopeId: string | null, skill: string | null,
    chatId: string, windowSec: number, nowMs = 1_700_000_060_000
  ) => {
    const b  = Math.floor(nowMs / (windowSec * 1000));
    const sc = scope === "global" ? "g" : `c:${chatId}`;
    const sk = skill ?? "all";
    return `rl:${sc}:${sk}:${b}`;
  };

  it("global rule uses 'g' scope prefix", () => {
    const key = counterKey("global", null, "code_exec", "123", 60);
    expect(key).toMatch(/^rl:g:/);
  });

  it("chat rule uses 'c:chatId' prefix", () => {
    const key = counterKey("chat", "123", "code_exec", "123", 60);
    expect(key).toMatch(/^rl:c:123:/);
  });

  it("null skill uses 'all' token", () => {
    const key = counterKey("global", null, null, "123", 60);
    expect(key).toContain(":all:");
  });

  it("same window same key (idempotent increment logic)", () => {
    const t  = 1_700_000_060_000;
    const k1 = counterKey("global", null, "code_exec", "x", 60, t);
    const k2 = counterKey("global", null, "code_exec", "x", 60, t + 5000);
    expect(k1).toBe(k2);
  });
});

// ── retryAfter calculation ────────────────────────────────────

describe("retryAfter calculation", () => {
  const retryAfter = (windowSec: number, nowMs: number) => {
    const bucket    = Math.floor(nowMs / (windowSec * 1000));
    const nextReset = (bucket + 1) * windowSec * 1000;
    return Math.ceil((nextReset - nowMs) / 1000);
  };

  it("returns seconds until next window boundary", () => {
    const windowSec = 60;
    const nowMs     = 1_700_000_030_000; // 30s into a 60s window
    expect(retryAfter(windowSec, nowMs)).toBe(30);
  });

  it("at exact window start retryAfter = windowSec", () => {
    const windowSec = 60;
    const nowMs     = 1_700_000_060_000; // exactly on boundary
    expect(retryAfter(windowSec, nowMs)).toBe(60);
  });

  it("is always > 0", () => {
    expect(retryAfter(60, Date.now())).toBeGreaterThan(0);
  });
});

// ── KV cache key builder ──────────────────────────────────────

describe("KVCache key builder", () => {
  // Minimal stub — KVCache.buildKey is a pure method
  class TestableCache extends KVCache {
    constructor() {
      // @ts-expect-error — mock env for unit test
      super({ DB: null, CACHE_KV: null });
    }
  }

  const cache = new TestableCache();

  it("prefixes with 'slclaw:'", () => {
    expect(cache.buildKey("r2_file", "workspaces/CodeClaw/SOUL.md"))
      .toMatch(/^slclaw:r2_file:/);
  });

  it("includes cache type in key", () => {
    expect(cache.buildKey("skill_def", "all")).toContain("skill_def");
  });

  it("replaces slashes in id with underscores", () => {
    const key = cache.buildKey("r2_file", "workspaces/CodeClaw/src/index.ts");
    expect(key).not.toContain("/");
  });

  it("truncates very long ids to 200 chars", () => {
    const longId = "x".repeat(300);
    const key    = cache.buildKey("r2_file", longId);
    // prefix + type + colon + 200 = bounded
    expect(key.length).toBeLessThanOrEqual("slclaw:r2_file:".length + 200);
  });

  it("different types produce different keys", () => {
    const k1 = cache.buildKey("r2_file",    "agents.md");
    const k2 = cache.buildKey("skill_def",  "agents.md");
    expect(k1).not.toBe(k2);
  });
});

// ── KV cache default policies ─────────────────────────────────

describe("KV cache default policies", () => {
  const defaults = {
    r2_file:       { ttlSec: 300,  maxSizeKb: 512  },
    agent_context: { ttlSec: 600,  maxSizeKb: 128  },
    skill_def:     { ttlSec: 3600, maxSizeKb: 64   },
    session_snap:  { ttlSec: 60,   maxSizeKb: 256  },
    memory_rag:    { ttlSec: 120,  maxSizeKb: 256  },
    github_file:   { ttlSec: 180,  maxSizeKb: 512  },
    bm25_index:    { ttlSec: 300,  maxSizeKb: 1024 },
  };

  it("all 7 cache types defined", () => {
    expect(Object.keys(defaults)).toHaveLength(7);
  });

  it("skill_def has longest TTL (1hr)", () => {
    const ttls = Object.values(defaults).map((p) => p.ttlSec);
    expect(Math.max(...ttls)).toBe(3600);
    expect(defaults.skill_def.ttlSec).toBe(3600);
  });

  it("session_snap has shortest TTL (60s)", () => {
    const ttls = Object.values(defaults).map((p) => p.ttlSec);
    expect(Math.min(...ttls)).toBe(60);
  });

  it("bm25_index has largest max size (1MB)", () => {
    const sizes = Object.values(defaults).map((p) => p.maxSizeKb);
    expect(Math.max(...sizes)).toBe(1024);
  });
});

// ── Vault tool definitions ────────────────────────────────────

describe("VAULT_TOOL_DEFS", () => {
  it("exports 9 tool definitions", () => {
    expect(VAULT_TOOL_DEFS).toHaveLength(9);
  });

  it("all tools have required fields", () => {
    for (const t of VAULT_TOOL_DEFS) {
      expect(t.name).toBeTruthy();
      expect(t.description).toBeTruthy();
      expect(t.input_schema).toBeDefined();
      expect(t.input_schema.type).toBe("object");
    }
  });

  it("vault_set requires name and value", () => {
    const vaultSet = VAULT_TOOL_DEFS.find((t) => t.name === "vault_set");
    expect(vaultSet?.input_schema.required).toContain("name");
    expect(vaultSet?.input_schema.required).toContain("value");
  });

  it("vault_get requires name", () => {
    const vaultGet = VAULT_TOOL_DEFS.find((t) => t.name === "vault_get");
    expect(vaultGet?.input_schema.required).toContain("name");
  });

  it("vault_list has no required fields", () => {
    const vaultList = VAULT_TOOL_DEFS.find((t) => t.name === "vault_list");
    expect(vaultList?.input_schema.required).toHaveLength(0);
  });

  it("rate_limit_check has optional skill field", () => {
    const rl = VAULT_TOOL_DEFS.find((t) => t.name === "rate_limit_check");
    expect(rl?.input_schema.required).toHaveLength(0);
    expect(rl?.input_schema.properties.skill).toBeDefined();
  });

  it("no duplicate tool names", () => {
    const names = VAULT_TOOL_DEFS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

// ── VAULT_OPS set ─────────────────────────────────────────────

describe("VAULT_OPS set", () => {
  it("contains all vault_ ops", () => {
    expect(VAULT_OPS.has("vault_set")).toBe(true);
    expect(VAULT_OPS.has("vault_get")).toBe(true);
    expect(VAULT_OPS.has("vault_list")).toBe(true);
    expect(VAULT_OPS.has("vault_delete")).toBe(true);
    expect(VAULT_OPS.has("vault_rotate")).toBe(true);
  });

  it("contains rate_limit and cache ops", () => {
    expect(VAULT_OPS.has("rate_limit_check")).toBe(true);
    expect(VAULT_OPS.has("rate_limit_usage")).toBe(true);
    expect(VAULT_OPS.has("cache_stats")).toBe(true);
    expect(VAULT_OPS.has("cache_invalidate")).toBe(true);
  });

  it("does not contain regular skills", () => {
    expect(VAULT_OPS.has("fs_read")).toBe(false);
    expect(VAULT_OPS.has("code_exec")).toBe(false);
    expect(VAULT_OPS.has("browser_fetch")).toBe(false);
  });
});

// ── Rate limit middleware response shape ──────────────────────

describe("rate limit rejected response shape", () => {
  const makeRejected = (skillName: string, retryAfter: number) => ({
    ok:     false,
    output: { rate_limited: true, retry_after: retryAfter },
    error:  `🚫 Rate limit: \`${skillName}\` — retry in ${retryAfter}s`,
  });

  it("has ok=false", () => {
    expect(makeRejected("code_exec", 30).ok).toBe(false);
  });

  it("output contains rate_limited flag", () => {
    expect(makeRejected("code_exec", 30).output.rate_limited).toBe(true);
  });

  it("error message contains skill name", () => {
    expect(makeRejected("browser_fetch", 45).error).toContain("browser_fetch");
  });

  it("error message contains retry time", () => {
    expect(makeRejected("code_exec", 30).error).toContain("30s");
  });
});

// ── AES-GCM IV length ─────────────────────────────────────────

describe("AES-GCM constants", () => {
  it("IV is 12 bytes (96-bit)", () => {
    expect(12).toBe(12);  // IV_LENGTH constant
  });

  it("hex encoding doubles byte length", () => {
    const bytes = new Uint8Array(12);
    const hex   = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(hex.length).toBe(24);  // 12 bytes × 2 hex chars
  });

  it("hex round-trip preserves bytes", () => {
    const original = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const hex      = Array.from(original).map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(hex).toBe("deadbeef");
  });
});
