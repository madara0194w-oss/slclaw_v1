// ============================================================
// SLC LAW — Phase 7 Env additions
// src/types/env.phase7.ts
//
// Merge these fields into the Env interface in session.do.ts.
// ============================================================

// Add to existing Env interface in src/durable-objects/session.do.ts:
//
//   VAULT_KV:          KVNamespace;   // encrypted secrets
//   RATE_KV:           KVNamespace;   // sliding-window rate limit counters
//   CACHE_KV:          KVNamespace;   // L1 KV cache in front of R2/D1
//   SECRET_MASTER_KEY: string;        // 32-byte hex KEK (Worker secret)

export interface Phase7EnvAdditions {
  VAULT_KV:          KVNamespace;
  RATE_KV:           KVNamespace;
  CACHE_KV:          KVNamespace;
  SECRET_MASTER_KEY: string;
}

// ── Usage in session.do.ts ────────────────────────────────────
// Replace:
//   export interface Env { ... }
// With:
//   export interface Env extends Phase7EnvAdditions { ... }
// Or simply add the four fields above to the existing Env block.
//
// The Phase7EnvAdditions fields are passed through to:
//   SecretsVault  ← VAULT_KV + SECRET_MASTER_KEY
//   RateLimiter   ← RATE_KV + DB
//   KVCache       ← CACHE_KV + DB
//   ContextBuilder ← CACHE_KV (for cachedR2Get replacement)
