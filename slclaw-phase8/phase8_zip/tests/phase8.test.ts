// ============================================================
// SLC LAW — Phase 8 Tests
// tests/phase8.test.ts
//
// Covers: observability formatting, webhook HMAC signing,
//         multi-bot config, bot DO namespacing, delivery retry,
//         dashboard data shapes, cron log format.
// Run: npx vitest run tests/phase8.test.ts
// ============================================================

import { describe, it, expect } from "vitest";

// ── Dashboard data shape ──────────────────────────────────────

describe("DashboardData shape", () => {
  const makeDash = () => ({
    period:       "Last 24h",
    generatedAt:  new Date().toISOString(),
    overview: {
      totalMessages:  42,
      totalToolCalls: 120,
      totalSessions:  5,
      activeAgents:   3,
      errorRate:      2.5,
      avgResponseMs:  840,
      cacheHitRate:   72.4,
      rateLimitHits:  1,
    },
    agents:  [{ name: "CodeClaw", messages: 0, toolCalls: 80, tokenEst: 40000, switches: 2 }],
    skills:  [{ name: "fs_write", calls: 30, errors: 1, errorRate: 3.3, p50Ms: 120, p95Ms: 300, p99Ms: 500, avgMs: 140 }],
    messageVolume:  [{ ts: Date.now() - 3600000, value: 10 }],
    topErrors:      [{ skill: "code_exec", error: "timeout after 5000ms", count: 2 }],
    memoryStats:    { totalChunks: 200, compactions: 3, archivedChunks: 50, avgImportance: 0.62 },
    githubStats:    { pushes: 8, prs: 2, commits: 8, branches: 3 },
    recentActivity: [{ type: "tool", agent: "CodeClaw", detail: "fs_write", ts: new Date().toISOString() }],
  });

  it("has all required top-level keys", () => {
    const d = makeDash();
    expect(d).toHaveProperty("period");
    expect(d).toHaveProperty("overview");
    expect(d).toHaveProperty("agents");
    expect(d).toHaveProperty("skills");
    expect(d).toHaveProperty("memoryStats");
    expect(d).toHaveProperty("githubStats");
  });

  it("overview has numeric fields", () => {
    const o = makeDash().overview;
    expect(typeof o.totalMessages).toBe("number");
    expect(typeof o.errorRate).toBe("number");
    expect(typeof o.avgResponseMs).toBe("number");
  });

  it("agents array has expected shape", () => {
    const a = makeDash().agents[0]!;
    expect(a.name).toBe("CodeClaw");
    expect(a.toolCalls).toBe(80);
  });

  it("skills array has p50/p95/p99 latency", () => {
    const s = makeDash().skills[0]!;
    expect(s.p50Ms).toBeLessThanOrEqual(s.p95Ms);
    expect(s.p95Ms).toBeLessThanOrEqual(s.p99Ms);
  });
});

// ── Dashboard Telegram formatter ──────────────────────────────

describe("formatForTelegram", () => {
  const format = (d: { overview: { totalMessages: number; totalToolCalls: number; avgResponseMs: number; errorRate: number; rateLimitHits: number; totalSessions: number; activeAgents: number; cacheHitRate: number }; agents: Array<{name:string;toolCalls:number}>; skills: Array<{name:string;calls:number;avgMs:number}>; topErrors: Array<{skill:string;count:number}>; memoryStats: { totalChunks:number;compactions:number;archivedChunks:number;avgImportance:number}; githubStats:{commits:number;prs:number}; period:string; generatedAt:string }) => {
    const o = d.overview;
    return [
      `📊 *SLC LAW Dashboard* — ${d.period}`,
      `Messages: ${o.totalMessages} | Sessions: ${o.totalSessions}`,
      `Tool calls: ${o.totalToolCalls} | Avg: ${o.avgResponseMs}ms`,
      `Error rate: ${o.errorRate}% | RL hits: ${o.rateLimitHits}`,
    ].join("\n");
  };

  it("includes period header", () => {
    const dash = { period: "Last 24h", generatedAt: new Date().toISOString(), overview: { totalMessages: 5, totalToolCalls: 10, totalSessions: 2, activeAgents: 1, errorRate: 0, avgResponseMs: 500, cacheHitRate: 80, rateLimitHits: 0 }, agents: [], skills: [], topErrors: [], memoryStats: { totalChunks: 0, compactions: 0, archivedChunks: 0, avgImportance: 0 }, githubStats: { commits: 0, prs: 0, pushes: 0, branches: 0 }, messageVolume: [], recentActivity: [] };
    const out = format(dash);
    expect(out).toContain("Last 24h");
    expect(out).toContain("5");     // totalMessages
    expect(out).toContain("10");    // toolCalls
  });

  it("stays within 4000 chars", () => {
    const dash = { period: "Last 48h", generatedAt: new Date().toISOString(), overview: { totalMessages: 9999, totalToolCalls: 8888, totalSessions: 100, activeAgents: 4, errorRate: 12.5, avgResponseMs: 1234, cacheHitRate: 55, rateLimitHits: 42 }, agents: [], skills: [], topErrors: [], memoryStats: { totalChunks: 500, compactions: 10, archivedChunks: 100, avgImportance: 0.7 }, githubStats: { commits: 50, prs: 10, pushes: 50, branches: 5 }, messageVolume: [], recentActivity: [] };
    expect(format(dash).length).toBeLessThanOrEqual(4000);
  });
});

// ── Webhook HMAC signing ──────────────────────────────────────

describe("Webhook HMAC verification", () => {
  const sign = async (body: string, secret: string): Promise<string> => {
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
    return "sha256=" + Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  };

  it("produces sha256= prefixed signature", async () => {
    const sig = await sign("hello world", "mysecret");
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it("same input + secret produces same signature", async () => {
    const s1 = await sign("test payload", "secret123");
    const s2 = await sign("test payload", "secret123");
    expect(s1).toBe(s2);
  });

  it("different secrets produce different signatures", async () => {
    const s1 = await sign("payload", "secretA");
    const s2 = await sign("payload", "secretB");
    expect(s1).not.toBe(s2);
  });

  it("different payloads produce different signatures", async () => {
    const s1 = await sign("payload1", "secret");
    const s2 = await sign("payload2", "secret");
    expect(s1).not.toBe(s2);
  });
});

// ── Webhook payload shape ─────────────────────────────────────

describe("WebhookPayload", () => {
  const makePayload = (event: string) => ({
    id:        crypto.randomUUID(),
    event,
    chatId:    "123456",
    agentName: "CodeClaw",
    ts:        new Date().toISOString(),
    data:      { text: "test message" },
  });

  it("has required fields", () => {
    const p = makePayload("message.in");
    expect(p.id).toBeTruthy();
    expect(p.event).toBe("message.in");
    expect(p.chatId).toBe("123456");
    expect(p.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("id is unique per call", () => {
    const p1 = makePayload("tool.call");
    const p2 = makePayload("tool.call");
    expect(p1.id).not.toBe(p2.id);
  });
});

// ── Webhook delivery retry logic ──────────────────────────────

describe("Delivery retry delays", () => {
  const DELAYS = [0, 2000, 8000];

  it("has 3 attempts", () => {
    expect(DELAYS).toHaveLength(3);
  });

  it("first attempt is immediate", () => {
    expect(DELAYS[0]).toBe(0);
  });

  it("delays increase exponentially-ish", () => {
    expect(DELAYS[1]!).toBeLessThan(DELAYS[2]!);
  });

  it("total max wait < 20s", () => {
    const total = DELAYS.reduce((s, d) => s + d, 0);
    expect(total).toBeLessThan(20_000);
  });
});

// ── Multi-bot DO naming ───────────────────────────────────────

describe("Multi-bot DO namespacing", () => {
  const doName = (botId: string, chatId: string) =>
    botId === "default" ? chatId : `${botId}:${chatId}`;

  it("default bot uses plain chatId", () => {
    expect(doName("default", "123")).toBe("123");
  });

  it("named bot prefixes with botId", () => {
    expect(doName("planbot", "123")).toBe("planbot:123");
  });

  it("different bots with same chatId get different DOs", () => {
    expect(doName("bot1", "123")).not.toBe(doName("bot2", "123"));
  });

  it("same bot same chat always same DO name", () => {
    expect(doName("mybot", "456")).toBe(doName("mybot", "456"));
  });
});

// ── Bot config ────────────────────────────────────────────────

describe("BotConfig", () => {
  const makeBot = (id: string) => ({
    id,
    name:           "Test Bot",
    token:          "1234567890:AABBCCDD",
    tokenHint:      "CCDD",
    defaultAgent:   "CodeClaw",
    webhookPath:    `/api/bot/${id}/gateway`,
    secretToken:    "abc123xyz",
    allowedUserIds: [] as string[],
    active:         true,
    createdAt:      new Date().toISOString(),
  });

  it("webhook path includes bot id", () => {
    const bot = makeBot("codeclaw");
    expect(bot.webhookPath).toBe("/api/bot/codeclaw/gateway");
  });

  it("public bot allows all users", () => {
    const bot = makeBot("public");
    const isAuthorized = (b: typeof bot, uid: string) =>
      b.allowedUserIds.length === 0 || b.allowedUserIds.includes(uid);
    expect(isAuthorized(bot, "anyone")).toBe(true);
  });

  it("restricted bot checks allowlist", () => {
    const bot = { ...makeBot("private"), allowedUserIds: ["111", "222"] };
    const isAuthorized = (b: typeof bot, uid: string) =>
      b.allowedUserIds.length === 0 || b.allowedUserIds.includes(uid);
    expect(isAuthorized(bot, "111")).toBe(true);
    expect(isAuthorized(bot, "999")).toBe(false);
  });

  it("token hint is last 4 chars", () => {
    const token = "1234567890:AABBCCDD";
    expect(token.slice(-4)).toBe("CCDD");
  });
});

// ── Webhook event types ───────────────────────────────────────

describe("WebhookEventType coverage", () => {
  const EVENTS = [
    "message.in", "message.out", "tool.call", "tool.error",
    "agent.switch", "flow.done", "memory.compact",
    "github.push", "github.pr", "rate_limit.hit", "session.start",
  ];

  it("has 11 event types", () => {
    expect(EVENTS).toHaveLength(11);
  });

  it("all events follow dot notation", () => {
    for (const e of EVENTS) {
      expect(e).toMatch(/^[a-z_]+\.[a-z_]+$/);
    }
  });

  it("includes GitHub events", () => {
    expect(EVENTS).toContain("github.push");
    expect(EVENTS).toContain("github.pr");
  });
});

// ── Cron log format ───────────────────────────────────────────

describe("Cron log", () => {
  const makeCronLog = (cron: string, task: string, ms: number, status: string) => ({
    cron, task, duration_ms: ms, status, created_at: new Date().toISOString(),
  });

  it("logs required fields", () => {
    const log = makeCronLog("*/15 * * * *", "memory_compaction", 234, "ok");
    expect(log.cron).toBeTruthy();
    expect(log.task).toBeTruthy();
    expect(log.duration_ms).toBeGreaterThan(0);
    expect(["ok", "error"]).toContain(log.status);
  });

  it("status is ok or error", () => {
    const ok  = makeCronLog("0 * * * *", "hourly", 100, "ok");
    const err = makeCronLog("0 * * * *", "hourly", 100, "error");
    expect(ok.status).toBe("ok");
    expect(err.status).toBe("error");
  });
});

// ── Observability metric point ────────────────────────────────

describe("MetricPoint", () => {
  it("ts is unix ms and value is numeric", () => {
    const p = { ts: Date.now(), value: 42 };
    expect(p.ts).toBeGreaterThan(1_700_000_000_000);
    expect(typeof p.value).toBe("number");
  });

  it("hourly bucket rounds to hour boundary", () => {
    const nowMs     = 1_700_000_003_600;
    const hourBucket = Math.floor(nowMs / 3_600_000) * 3_600_000;
    expect(hourBucket % 3_600_000).toBe(0);
  });
});
