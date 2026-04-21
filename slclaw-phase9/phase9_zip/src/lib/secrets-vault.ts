// ============================================================
// SLC LAW — Secrets Vault
// src/lib/secrets-vault.ts
//
// Phase 7: Per-chat encrypted secret storage.
//
// Architecture:
//   - Each secret is AES-GCM-256 encrypted using a DEK
//     (Data Encryption Key) derived from a KEK (Key Encryption
//     Key) stored as a Cloudflare Worker secret: SECRET_MASTER_KEY.
//   - Ciphertext + IV stored in KV namespace (VAULT_KV).
//   - Metadata (name, kv_key, hint, expiry) stored in D1.
//   - Zero plaintext in D1 — only KV.
//
// Usage (LLM callable via vault_set / vault_get / vault_list / vault_delete):
//   vault_set("GITHUB_TOKEN", "ghp_xxx")  → encrypts + stores
//   vault_get("GITHUB_TOKEN")             → decrypts + returns
//   vault_list()                          → names + hints only
//   vault_delete("GITHUB_TOKEN")          → removes KV + D1 row
// ============================================================

// ── Types ─────────────────────────────────────────────────────

export interface VaultEnv {
  DB:               D1Database;
  VAULT_KV:         KVNamespace;
  SECRET_MASTER_KEY: string;   // hex-encoded 32-byte key from wrangler secret
}

export interface SecretMeta {
  name:       string;
  hint:       string;
  expiresAt:  string | null;
  createdAt:  string;
  rotatedAt:  string | null;
  expired:    boolean;
}

export interface VaultSetResult {
  name:    string;
  hint:    string;
  kvKey:   string;
  created: boolean;   // false = updated existing
}

// ── Constants ─────────────────────────────────────────────────

const ALGO = "AES-GCM";
const KEY_USAGE: KeyUsage[] = ["encrypt", "decrypt"];
const KV_TTL_SECONDS = 0;   // 0 = no TTL (secrets are permanent unless deleted)
const IV_LENGTH = 12;        // 96-bit IV for AES-GCM

// ── SecretsVault ──────────────────────────────────────────────

export class SecretsVault {
  private env: VaultEnv;

  constructor(env: VaultEnv) {
    this.env = env;
  }

  // ── Set ────────────────────────────────────────────────────

  async set(
    chatId:    string,
    name:      string,
    plaintext: string,
    expiresIn?: number   // seconds from now; undefined = never
  ): Promise<VaultSetResult> {
    const normName  = name.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
    const kvKey     = kvSecretKey(chatId, normName);
    const hint      = plaintext.slice(-4);
    const expiresAt = expiresIn
      ? new Date(Date.now() + expiresIn * 1000).toISOString()
      : null;

    // Encrypt
    const cipherBundle = await this.encrypt(plaintext);
    const stored       = JSON.stringify(cipherBundle);

    // Write to KV (no TTL — D1 controls expiry logic)
    await this.env.VAULT_KV.put(kvKey, stored);

    // Upsert D1 metadata
    const existing = await this.env.DB
      .prepare("SELECT id FROM secrets WHERE chat_id=? AND name=?")
      .bind(chatId, normName)
      .first<{ id: number }>();

    if (existing) {
      await this.env.DB
        .prepare(
          "UPDATE secrets SET hint=?, expires_at=?, rotated_at=datetime('now') WHERE chat_id=? AND name=?"
        )
        .bind(hint, expiresAt, chatId, normName)
        .run();
    } else {
      await this.env.DB
        .prepare(
          "INSERT INTO secrets (chat_id, name, kv_key, algorithm, hint, expires_at) VALUES (?,?,?,?,?,?)"
        )
        .bind(chatId, normName, kvKey, "AES-GCM-256", hint, expiresAt)
        .run();
    }

    return { name: normName, hint, kvKey, created: !existing };
  }

  // ── Get ────────────────────────────────────────────────────

  async get(chatId: string, name: string): Promise<string | null> {
    const normName = name.toUpperCase().replace(/[^A-Z0-9_]/g, "_");

    // Check D1 for metadata (expiry)
    const row = await this.env.DB
      .prepare("SELECT kv_key, expires_at FROM secrets WHERE chat_id=? AND name=?")
      .bind(chatId, normName)
      .first<{ kv_key: string; expires_at: string | null }>();

    if (!row) return null;

    // Expiry check
    if (row.expires_at && new Date(row.expires_at) < new Date()) {
      // Auto-delete expired secret
      await this.delete(chatId, normName);
      return null;
    }

    // Fetch ciphertext from KV
    const stored = await this.env.VAULT_KV.get(row.kv_key);
    if (!stored) return null;

    const bundle = JSON.parse(stored) as CipherBundle;
    return this.decrypt(bundle);
  }

  // ── List ───────────────────────────────────────────────────

  async list(chatId: string): Promise<SecretMeta[]> {
    const rows = await this.env.DB
      .prepare(
        "SELECT name, hint, expires_at, created_at, rotated_at FROM secrets WHERE chat_id=? ORDER BY name"
      )
      .bind(chatId)
      .all<{ name: string; hint: string; expires_at: string | null; created_at: string; rotated_at: string | null }>();

    return (rows.results ?? []).map((r) => ({
      name:      r.name,
      hint:      `…${r.hint}`,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      rotatedAt: r.rotated_at,
      expired:   !!r.expires_at && new Date(r.expires_at) < new Date(),
    }));
  }

  // ── Delete ─────────────────────────────────────────────────

  async delete(chatId: string, name: string): Promise<boolean> {
    const normName = name.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
    const row = await this.env.DB
      .prepare("SELECT kv_key FROM secrets WHERE chat_id=? AND name=?")
      .bind(chatId, normName)
      .first<{ kv_key: string }>();

    if (!row) return false;

    await Promise.all([
      this.env.VAULT_KV.delete(row.kv_key),
      this.env.DB.prepare("DELETE FROM secrets WHERE chat_id=? AND name=?").bind(chatId, normName).run(),
    ]);
    return true;
  }

  // ── Rotate ─────────────────────────────────────────────────
  // Re-encrypt with fresh IV (same plaintext, new ciphertext).

  async rotate(chatId: string, name: string): Promise<boolean> {
    const plaintext = await this.get(chatId, name);
    if (!plaintext) return false;
    await this.set(chatId, name, plaintext);
    return true;
  }

  // ── Bulk expiry sweep (called from cron) ──────────────────

  async sweepExpired(): Promise<number> {
    const now = new Date().toISOString();
    const rows = await this.env.DB
      .prepare("SELECT chat_id, name, kv_key FROM secrets WHERE expires_at IS NOT NULL AND expires_at < ?")
      .bind(now)
      .all<{ chat_id: string; name: string; kv_key: string }>();

    const expired = rows.results ?? [];
    for (const r of expired) {
      await this.env.VAULT_KV.delete(r.kv_key).catch(() => {});
    }
    if (expired.length > 0) {
      await this.env.DB
        .prepare(
          `DELETE FROM secrets WHERE expires_at IS NOT NULL AND expires_at < ?`
        )
        .bind(now)
        .run();
    }
    return expired.length;
  }

  // ── Crypto ─────────────────────────────────────────────────

  private async deriveKey(): Promise<CryptoKey> {
    // Import master key (hex) then derive a stable AES-GCM key via PBKDF2-like HKDF
    const raw = hexToBytes(this.env.SECRET_MASTER_KEY.padEnd(64, "0").slice(0, 64));
    const baseKey = await crypto.subtle.importKey("raw", raw, { name: "HKDF" }, false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      {
        name:   "HKDF",
        hash:   "SHA-256",
        salt:   new TextEncoder().encode("slclaw-vault-v1"),
        info:   new TextEncoder().encode("aes-gcm-enc"),
      },
      baseKey,
      { name: ALGO, length: 256 },
      false,
      KEY_USAGE
    );
  }

  private async encrypt(plaintext: string): Promise<CipherBundle> {
    const key = await this.deriveKey();
    const iv  = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
    const enc = new TextEncoder().encode(plaintext);
    const ct  = await crypto.subtle.encrypt({ name: ALGO, iv }, key, enc);
    return {
      iv:         bytesToHex(iv),
      ciphertext: bytesToHex(new Uint8Array(ct)),
      v:          1,
    };
  }

  private async decrypt(bundle: CipherBundle): Promise<string> {
    const key = await this.deriveKey();
    const iv  = hexToBytes(bundle.iv);
    const ct  = hexToBytes(bundle.ciphertext);
    const pt  = await crypto.subtle.decrypt({ name: ALGO, iv }, key, ct);
    return new TextDecoder().decode(pt);
  }
}

// ── Helpers ───────────────────────────────────────────────────

function kvSecretKey(chatId: string, name: string): string {
  return `vault:${chatId}:${name}`;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ── Internal types ────────────────────────────────────────────

interface CipherBundle {
  iv:         string;   // hex IV
  ciphertext: string;   // hex ciphertext
  v:          number;   // schema version
}
