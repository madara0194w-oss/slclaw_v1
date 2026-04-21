// ============================================================
// SLC LAW — KV Cache Layer
// src/lib/kv-cache.ts
//
// Phase 7: Cloudflare KV as L1 cache in front of R2 + D1.
//
// Cache hierarchy:
//   DO in-memory (sub-second) → KV (ms, global) → R2/D1 (origin)
//
// Cache types and TTLs (configured in D1 kv_cache_policies):
//   r2_file       300s   — SOUL.md, AGENTS.md, workspace files
//   agent_context 600s   — assembled context for an agent
//   skill_def     3600s  — D1 skills table snapshot
//   session_snap  60s    — D1 session row
//   memory_rag    120s   — BM25 candidate pool for a session
//   github_file   180s   — GitHub file reads
//   bm25_index    300s   — BM25 document corpus for a session
//
// Key format: "slclaw:{type}:{hash_or_id}"
// Max value size: 25MB (KV limit). We cap at policy max_size_kb.
// ============================================================

// ── Types ─────────────────────────────────────────────────────

export interface KVCacheEnv {
  DB:         D1Database;
  CACHE_KV:   KVNamespace;
}

export type CacheType =
  | "r2_file"
  | "agent_context"
  | "skill_def"
  | "session_snap"
  | "memory_rag"
  | "github_file"
  | "bm25_index";

export interface CachePolicy {
  ttlSec:    number;
  maxSizeKb: number;
}

export interface CacheStats {
  hits:   number;
  misses: number;
  sets:   number;
  dels:   number;
}

// ── KVCache ───────────────────────────────────────────────────

export class KVCache {
  private env:      KVCacheEnv;
  private policies: Map<CacheType, CachePolicy> = new Map();
  private polsAt    = 0;
  private readonly PREFIX = "slclaw:";
  private readonly POLICY_TTL = 10 * 60 * 1000;  // refresh policies every 10 min
  private stats: CacheStats = { hits: 0, misses: 0, sets: 0, dels: 0 };

  // Default fallback policies (overridden by D1 on first load)
  private static DEFAULTS: Record<CacheType, CachePolicy> = {
    r2_file:       { ttlSec: 300,  maxSizeKb: 512  },
    agent_context: { ttlSec: 600,  maxSizeKb: 128  },
    skill_def:     { ttlSec: 3600, maxSizeKb: 64   },
    session_snap:  { ttlSec: 60,   maxSizeKb: 256  },
    memory_rag:    { ttlSec: 120,  maxSizeKb: 256  },
    github_file:   { ttlSec: 180,  maxSizeKb: 512  },
    bm25_index:    { ttlSec: 300,  maxSizeKb: 1024 },
  };

  constructor(env: KVCacheEnv) {
    this.env = env;
  }

  // ── Get ────────────────────────────────────────────────────

  async get<T>(type: CacheType, id: string): Promise<T | null> {
    const key = this.buildKey(type, id);
    const raw = await this.env.CACHE_KV.get(key);
    if (raw === null) {
      this.stats.misses++;
      return null;
    }
    this.stats.hits++;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return raw as unknown as T;
    }
  }

  // ── Set ────────────────────────────────────────────────────

  async set<T>(type: CacheType, id: string, value: T): Promise<boolean> {
    const policy = await this.getPolicy(type);
    const serialised = typeof value === "string" ? value : JSON.stringify(value);

    // Size guard
    const sizeKb = serialised.length / 1024;
    if (sizeKb > policy.maxSizeKb) {
      console.warn(`[KVCache] ${type}:${id} too large (${sizeKb.toFixed(1)}KB > ${policy.maxSizeKb}KB), skipping cache`);
      return false;
    }

    const key = this.buildKey(type, id);
    await this.env.CACHE_KV.put(key, serialised, {
      expirationTtl: policy.ttlSec,
    });
    this.stats.sets++;
    return true;
  }

  // ── Delete ─────────────────────────────────────────────────

  async delete(type: CacheType, id: string): Promise<void> {
    const key = this.buildKey(type, id);
    await this.env.CACHE_KV.delete(key);
    this.stats.dels++;
    // Log invalidation
    await this.env.DB
      .prepare(
        "INSERT INTO cache_invalidations (kv_key, reason, triggered_by) VALUES (?, ?, ?)"
      )
      .bind(key, "explicit_delete", type)
      .run()
      .catch(() => {});
  }

  // ── Get-or-set (cache-aside pattern) ─────────────────────

  async getOrSet<T>(
    type:    CacheType,
    id:      string,
    loader:  () => Promise<T>
  ): Promise<T> {
    const cached = await this.get<T>(type, id);
    if (cached !== null) return cached;

    const fresh = await loader();
    await this.set(type, id, fresh);
    return fresh;
  }

  // ── Pattern delete (invalidate all keys of a type+prefix) ─

  async deletePattern(type: CacheType, prefix: string): Promise<number> {
    const kvPrefix = this.buildKey(type, prefix);
    const listed   = await this.env.CACHE_KV.list({ prefix: kvPrefix, limit: 100 });
    const keys     = listed.keys.map((k) => k.name);

    await Promise.all(keys.map((k) => this.env.CACHE_KV.delete(k)));
    this.stats.dels += keys.length;

    if (keys.length > 0) {
      const stmts = keys.map((k) =>
        this.env.DB
          .prepare("INSERT INTO cache_invalidations (kv_key, reason, triggered_by) VALUES (?, ?, ?)")
          .bind(k, "pattern_delete", `${type}:${prefix}`)
      );
      await this.env.DB.batch(stmts).catch(() => {});
    }

    return keys.length;
  }

  // ── Warm (pre-populate cache) ─────────────────────────────

  async warm(entries: Array<{ type: CacheType; id: string; loader: () => Promise<unknown> }>): Promise<void> {
    await Promise.all(
      entries.map(async (e) => {
        const existing = await this.get(e.type, e.id);
        if (existing === null) {
          const val = await e.loader();
          await this.set(e.type, e.id, val);
        }
      })
    );
  }

  // ── Stats ──────────────────────────────────────────────────

  getStats(): CacheStats & { hitRate: string } {
    const total = this.stats.hits + this.stats.misses;
    const hitRate = total > 0 ? `${((this.stats.hits / total) * 100).toFixed(1)}%` : "N/A";
    return { ...this.stats, hitRate };
  }

  resetStats(): void {
    this.stats = { hits: 0, misses: 0, sets: 0, dels: 0 };
  }

  // ── Key builder ────────────────────────────────────────────

  buildKey(type: CacheType, id: string): string {
    // Normalise id: replace spaces and slashes that KV doesn't handle well
    const normId = id.replace(/[^a-zA-Z0-9_\-:.]/g, "_").slice(0, 200);
    return `${this.PREFIX}${type}:${normId}`;
  }

  // ── Policy loading ─────────────────────────────────────────

  private async getPolicy(type: CacheType): Promise<CachePolicy> {
    const now = Date.now();
    if (this.policies.size === 0 || now - this.polsAt > this.POLICY_TTL) {
      await this.refreshPolicies();
    }
    return this.policies.get(type) ?? KVCache.DEFAULTS[type];
  }

  private async refreshPolicies(): Promise<void> {
    try {
      const rows = await this.env.DB
        .prepare("SELECT cache_type, ttl_sec, max_size_kb FROM kv_cache_policies WHERE active=1")
        .all<{ cache_type: string; ttl_sec: number; max_size_kb: number }>();

      for (const r of rows.results ?? []) {
        this.policies.set(r.cache_type as CacheType, {
          ttlSec:    r.ttl_sec,
          maxSizeKb: r.max_size_kb,
        });
      }
      this.polsAt = Date.now();
    } catch {
      // D1 unavailable — use defaults
    }
  }
}

// ── Cached R2 reader (replaces direct env.R2.get() calls) ────

export async function cachedR2Get(
  cache:    KVCache,
  r2:       R2Bucket,
  r2Key:    string
): Promise<string | null> {
  return cache.getOrSet("r2_file", r2Key, async () => {
    const obj = await r2.get(r2Key);
    return obj ? await obj.text() : null;
  });
}

// ── Cached D1 skills loader ───────────────────────────────────

export async function cachedSkillDefs(
  cache: KVCache,
  db:    D1Database
): Promise<Array<{ name: string; description: string; input_schema: string; active: number }>> {
  return cache.getOrSet("skill_def", "all", async () => {
    const rows = await db
      .prepare("SELECT name, description, input_schema, active FROM skills WHERE active=1 ORDER BY name")
      .all<{ name: string; description: string; input_schema: string; active: number }>();
    return rows.results ?? [];
  });
}

// ── Cached BM25 candidate pool ────────────────────────────────

export async function cachedBM25Pool(
  cache:     KVCache,
  db:        D1Database,
  sessionId: string,
  limit:     number
): Promise<Array<{ id: number; role: string; content: string; importance: number; created_at: string }>> {
  const cacheId = `${sessionId}:${limit}`;
  return cache.getOrSet("bm25_index", cacheId, async () => {
    const rows = await db
      .prepare(
        `SELECT id, role, content, importance, created_at
         FROM memory WHERE session_id=?
         ORDER BY created_at DESC LIMIT ?`
      )
      .bind(sessionId, limit)
      .all<{ id: number; role: string; content: string; importance: number; created_at: string }>();
    return rows.results ?? [];
  });
}
