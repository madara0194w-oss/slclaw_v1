// ============================================================
// SLC LAW — D1 / KV / R2 Mock Factories
// tests/helpers/mocks.ts
//
// Phase 10: Lightweight in-memory mocks for unit tests that
// don't need the full Miniflare/Workers runtime.
//
// Use these in the "node" vitest pool to keep tests fast.
// Use real Miniflare bindings in the "workers" pool tests.
// ============================================================

import { vi } from "vitest";

// ── D1 Mock ───────────────────────────────────────────────────

type Row = Record<string, unknown>;

export class MockD1Database {
  private tables: Map<string, Row[]> = new Map();

  /** Pre-seed a table with rows for testing */
  seed(tableName: string, rows: Row[]): this {
    this.tables.set(tableName, [...rows]);
    return this;
  }

  /** Get all rows for a table */
  rows(tableName: string): Row[] {
    return this.tables.get(tableName) ?? [];
  }

  prepare(sql: string): MockD1Statement {
    return new MockD1Statement(sql, this.tables);
  }

  async batch(stmts: MockD1Statement[]): Promise<MockD1Result[]> {
    return Promise.all(stmts.map((s) => s.run()));
  }

  /** Clear all data */
  clear(): void {
    this.tables.clear();
  }
}

class MockD1Statement {
  private sql:    string;
  private tables: Map<string, Row[]>;
  private binds:  unknown[] = [];

  constructor(sql: string, tables: Map<string, Row[]>) {
    this.sql    = sql;
    this.tables = tables;
  }

  bind(...args: unknown[]): this {
    this.binds = args;
    return this;
  }

  async run(): Promise<MockD1Result> {
    // Parse INSERT / UPDATE / DELETE for basic mutation support
    const upper = this.sql.trimStart().toUpperCase();

    if (upper.startsWith("INSERT")) {
      return this.handleInsert();
    }
    if (upper.startsWith("UPDATE")) {
      return this.handleUpdate();
    }
    if (upper.startsWith("DELETE")) {
      return this.handleDelete();
    }

    return { results: [], meta: { changes: 0 }, success: true };
  }

  async all<T = Row>(): Promise<{ results: T[] }> {
    const table = this.extractTableName();
    const rows  = this.tables.get(table) ?? [];
    // Very simple filter: if SQL contains WHERE x = ?, filter by first bind
    const results = this.applyWhere(rows);
    return { results: results as T[] };
  }

  async first<T = Row>(): Promise<T | null> {
    const res = await this.all<T>();
    return res.results[0] ?? null;
  }

  // ── Minimal SQL parsing ────────────────────────────────────

  private extractTableName(): string {
    const m = this.sql.match(/FROM\s+([a-z_]+)/i) ?? this.sql.match(/INTO\s+([a-z_]+)/i);
    return m?.[1]?.toLowerCase() ?? "";
  }

  private applyWhere(rows: Row[]): Row[] {
    const whereMatch = this.sql.match(/WHERE\s+(.+?)(?:ORDER|LIMIT|GROUP|$)/is);
    if (!whereMatch) return rows;

    const cond  = whereMatch[1]!.trim();
    const parts = cond.match(/(\w+)\s*=\s*\?/g) ?? [];

    return rows.filter((row) => {
      return parts.every((p, i) => {
        const col = p.split("=")[0]!.trim().toLowerCase();
        return String(row[col] ?? row[Object.keys(row).find((k) => k.toLowerCase() === col) ?? ""])
          === String(this.binds[i] ?? "");
      });
    });
  }

  private handleInsert(): MockD1Result {
    const table = this.extractTableName();
    const rows  = this.tables.get(table) ?? [];

    // Extract column names from SQL
    const colMatch = this.sql.match(/\(([^)]+)\)\s+VALUES/i);
    if (colMatch) {
      const cols = colMatch[1]!.split(",").map((c) => c.trim().replace(/"/g, ""));
      const row: Row = { id: rows.length + 1, created_at: new Date().toISOString() };
      cols.forEach((col, i) => { row[col] = this.binds[i]; });

      // ON CONFLICT DO NOTHING / UPDATE
      if (this.sql.includes("OR IGNORE") || this.sql.includes("ON CONFLICT")) {
        const pkCol = cols[0]!;
        const dup = rows.find((r) => r[pkCol] === row[pkCol]);
        if (!dup) rows.push(row);
      } else {
        rows.push(row);
      }
      this.tables.set(table, rows);
    }

    return { results: [], meta: { changes: 1 }, success: true };
  }

  private handleUpdate(): MockD1Result {
    const table = this.extractTableName();
    const rows  = this.tables.get(table) ?? [];
    const whereRows = this.applyWhere(rows);
    let changes = 0;
    for (const row of whereRows) {
      row["updated_at"] = new Date().toISOString();
      changes++;
    }
    return { results: [], meta: { changes }, success: true };
  }

  private handleDelete(): MockD1Result {
    const table    = this.extractTableName();
    const rows     = this.tables.get(table) ?? [];
    const toDelete = new Set(this.applyWhere(rows).map((r) => r["id"]));
    const remaining = rows.filter((r) => !toDelete.has(r["id"]));
    this.tables.set(table, remaining);
    return { results: [], meta: { changes: toDelete.size }, success: true };
  }
}

interface MockD1Result {
  results: Row[];
  meta:    { changes: number };
  success: boolean;
}

// ── KV Mock ───────────────────────────────────────────────────

export class MockKVNamespace {
  private store: Map<string, { value: string; ttl?: number; setAt: number }> = new Map();

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.ttl && Date.now() - entry.setAt > entry.ttl * 1000) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> {
    this.store.set(key, { value, ttl: opts?.expirationTtl, setAt: Date.now() });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async list(opts?: { prefix?: string; limit?: number }): Promise<{ keys: Array<{ name: string }> }> {
    const prefix = opts?.prefix ?? "";
    const limit  = opts?.limit  ?? 1000;
    const keys   = Array.from(this.store.keys())
      .filter((k) => k.startsWith(prefix))
      .slice(0, limit)
      .map((name) => ({ name }));
    return { keys };
  }

  /** Test helper: inspect stored value */
  inspect(key: string): string | null {
    return this.store.get(key)?.value ?? null;
  }

  /** Test helper: count keys with prefix */
  countPrefix(prefix: string): number {
    return Array.from(this.store.keys()).filter((k) => k.startsWith(prefix)).length;
  }

  clear(): void {
    this.store.clear();
  }
}

// ── R2 Mock ───────────────────────────────────────────────────

export class MockR2Bucket {
  private store: Map<string, { body: string; meta: Record<string, unknown> }> = new Map();

  async get(key: string): Promise<MockR2Object | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    return new MockR2Object(key, entry.body, entry.meta);
  }

  async put(
    key:     string,
    value:   string | ArrayBuffer,
    opts?:   { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }
  ): Promise<void> {
    const body = typeof value === "string" ? value : new TextDecoder().decode(value);
    this.store.set(key, {
      body,
      meta: {
        contentType: opts?.httpMetadata?.contentType ?? "text/plain",
        ...opts?.customMetadata,
      },
    });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async list(opts?: { prefix?: string; limit?: number }): Promise<{ objects: MockR2ListObject[]; truncated: boolean }> {
    const prefix = opts?.prefix ?? "";
    const limit  = opts?.limit  ?? 200;
    const all    = Array.from(this.store.entries())
      .filter(([k]) => k.startsWith(prefix));
    const objects = all.slice(0, limit).map(([key, e]) => ({
      key,
      size:     e.body.length,
      etag:     `"${Buffer.from(key).toString("hex").slice(0, 8)}"`,
      uploaded: new Date(),
    }));
    return { objects, truncated: all.length > limit };
  }

  /** Test helper */
  has(key: string): boolean { return this.store.has(key); }
  getText(key: string): string | null { return this.store.get(key)?.body ?? null; }
  keys(): string[] { return Array.from(this.store.keys()); }
  clear(): void { this.store.clear(); }
}

class MockR2Object {
  constructor(
    public key:      string,
    private _body:   string,
    public metadata: Record<string, unknown>
  ) {}
  async text(): Promise<string> { return this._body; }
  async arrayBuffer(): Promise<ArrayBuffer> { return new TextEncoder().encode(this._body).buffer; }
  get size(): number { return this._body.length; }
  get etag(): string { return `"mock"`; }
  get uploaded(): Date { return new Date(); }
}

interface MockR2ListObject {
  key:      string;
  size:     number;
  etag:     string;
  uploaded: Date;
}

// ── Env mock factory ──────────────────────────────────────────

export function createMockEnv(overrides: Partial<MockEnv> = {}): MockEnv {
  return {
    DB:                new MockD1Database() as unknown as D1Database,
    R2:                new MockR2Bucket()   as unknown as R2Bucket,
    MEDIA:             new MockR2Bucket()   as unknown as R2Bucket,
    VAULT_KV:          new MockKVNamespace() as unknown as KVNamespace,
    RATE_KV:           new MockKVNamespace() as unknown as KVNamespace,
    CACHE_KV:          new MockKVNamespace() as unknown as KVNamespace,
    TELEGRAM_BOT_TOKEN:    "test_bot_token",
    TELEGRAM_SECRET_TOKEN: "test_secret_token",
    ANTHROPIC_API_KEY:     "test_anthropic_key",
    ANTHROPIC_MODEL:       "claude-sonnet-4-20250514",
    TELEGRAM_API_URL:      "https://api.telegram.org",
    MAX_TOKENS:            "4096",
    AGENT_DEFAULT:         "CodeClaw",
    WORKSPACE_PREFIX:      "workspaces/",
    MEMORY_CHUNK_LIMIT:    "20",
    ENVIRONMENT:           "test",
    SECRET_MASTER_KEY:     "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    SESSION_DO:            makeMockDONamespace() as unknown as DurableObjectNamespace,
    AGENT_DO:              makeMockDONamespace() as unknown as DurableObjectNamespace,
    ...overrides,
  };
}

interface MockEnv {
  DB:                    D1Database;
  R2:                    R2Bucket;
  MEDIA:                 R2Bucket;
  VAULT_KV:              KVNamespace;
  RATE_KV:               KVNamespace;
  CACHE_KV:              KVNamespace;
  TELEGRAM_BOT_TOKEN:    string;
  TELEGRAM_SECRET_TOKEN: string;
  ANTHROPIC_API_KEY:     string;
  ANTHROPIC_MODEL:       string;
  TELEGRAM_API_URL:      string;
  MAX_TOKENS:            string;
  AGENT_DEFAULT:         string;
  WORKSPACE_PREFIX:      string;
  MEMORY_CHUNK_LIMIT:    string;
  ENVIRONMENT:           string;
  SECRET_MASTER_KEY:     string;
  SESSION_DO:            DurableObjectNamespace;
  AGENT_DO:              DurableObjectNamespace;
}

function makeMockDONamespace(): Partial<DurableObjectNamespace> {
  const stubs = new Map<string, object>();
  return {
    idFromName: (name: string) => ({ toString: () => name } as DurableObjectId),
    get: (id: DurableObjectId) => {
      const key = id.toString();
      if (!stubs.has(key)) {
        stubs.set(key, { fetch: vi.fn().mockResolvedValue(new Response("{}")) });
      }
      return stubs.get(key) as DurableObjectStub;
    },
  };
}
