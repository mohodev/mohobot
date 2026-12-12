/**
 * TOTP two-factor store (RFC 4226 HOTP / RFC 6238 TOTP, HMAC-SHA1,
 * 30s period, 6 digits) for the AstrBot-compatible /api/v1 surface.
 * Implemented on node:crypto only; no new dependency.
 *
 * Storage & secret-protection design:
 * - State lives in a dedicated SQLite file (<dataDir>/totp.db, mode
 *   0600), mirroring api-keys.db. One row per admin user id.
 * - A TOTP secret cannot be hashed: verification recomputes HMACs from
 *   the secret, so it must be recoverable. It is therefore encrypted at
 *   rest with AES-256-GCM (random 96-bit IV per write, user id as AAD so
 *   a ciphertext cannot be transplanted between accounts). The wrapping
 *   key never lives in the database: it comes from the
 *   MOHO_TOTP_ENCRYPTION_KEY env var (base64/base64url/hex, 32 bytes)
 *   when set, otherwise from <secretsDir>/totp.key, created on first use
 *   with mode 0600 inside the 0700 .secrets directory (resolveSecretsDir,
 *   the same place setup.ts already treats as the secrets home). A
 *   database leak alone therefore yields no usable secrets; a key-file
 *   leak alone yields nothing without the database. There is no existing
 *   key-management service in the codebase to reuse (secrets elsewhere
 *   are env placeholders), so this file key is the minimal equivalent.
 *   If the key file exists but is corrupt/wrong-length we fail closed
 *   (throw) instead of silently generating a new key and orphaning
 *   every enrolled secret.
 * - Recovery codes are the opposite: verification only needs equality,
 *   so only SHA-256 hashes are stored (like API keys). Plaintext codes
 *   are returned exactly once, at enable/regenerate time.
 * - Pending (not yet verified) secrets are stored encrypted the same
 *   way with a 10-minute expiry; TOTP only becomes `enabled` after the
 *   user proves possession with a valid code, so a half-finished setup
 *   can never lock anyone out.
 * - Replay/rate-limit state is persisted with the credential:
 *   last_used_step (a code whose step is <= it is a replay) and a
 *   failed-attempt counter with lockout, shared by login, setup-confirm
 *   and disable/recovery verification so no entry point is softer.
 */

import {
  createCipheriv, createDecipheriv, createHash, createHmac,
  randomBytes, timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { resolveDataDir, resolveSecretsDir } from '../../../core/data-dir.js';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW_STEPS = 1;
export const TOTP_ISSUER = 'MohoBot';
const SECRET_BYTES = 20; // 160-bit secret, RFC 4226 recommended minimum.
const PENDING_TTL_MS = 10 * 60_000;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60_000;
const RECOVERY_CODE_COUNT = 8;
// Crockford-ish alphabet without I/L/O/U lookalikes.
const RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export class TotpStoreError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'TotpStoreError';
    this.status = status;
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* Pure RFC 4226/6238 primitives (exported for vector tests)           */
/* ------------------------------------------------------------------ */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new TotpStoreError(400, 'invalid_secret', 'invalid base32 secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** RFC 4226 HOTP: HMAC-SHA1 over the 8-byte big-endian counter. */
export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secret).update(msg).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = ((digest[offset]! & 0x7f) << 24)
    | (digest[offset + 1]! << 16)
    | (digest[offset + 2]! << 8)
    | digest[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / (TOTP_PERIOD_SECONDS * 1000));
}

export function totpCode(secret: Buffer, nowMs: number, digits = TOTP_DIGITS): string {
  return hotp(secret, totpStep(nowMs), digits);
}

/**
 * Match a presented 6-digit code against steps [now-window, now+window].
 * Returns the matched step (for replay bookkeeping) or null. Comparison
 * is constant-time per candidate.
 */
export function matchTotpStep(
  secret: Buffer,
  code: string,
  nowMs: number,
  window = TOTP_WINDOW_STEPS,
): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const presented = Buffer.from(code, 'utf8');
  const current = totpStep(nowMs);
  for (let step = current - window; step <= current + window; step += 1) {
    if (step < 0) continue;
    const expected = Buffer.from(hotp(secret, step), 'utf8');
    if (expected.length === presented.length && timingSafeEqual(expected, presented)) {
      return step;
    }
  }
  return null;
}

export function otpauthUri(account: string, secretBase32: string, issuer = TOTP_ISSUER): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** Normalize a recovery code for hashing: uppercase alphanumerics only. */
export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^0-9A-Z]/g, '');
}

function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(normalizeRecoveryCode(code), 'utf8').digest('hex');
}

function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes: string[] = [];
  while (codes.length < count) {
    const raw = randomBytes(12);
    let chars = '';
    for (const byte of raw) chars += RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length];
    const code = `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
    if (!codes.includes(code)) codes.push(code);
  }
  return codes;
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

export interface TotpStoreOptions {
  rootDir?: string;
  dataDir?: string;
  /** Explicit SQLite path. Defaults to <dataDir>/totp.db. */
  dbPath?: string;
  /** Explicit key-file path. Defaults to <secretsDir>/totp.key. */
  keyPath?: string;
  /** Explicit 32-byte wrapping key (tests); wins over env/file. */
  encryptionKey?: Buffer;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

export interface TotpStatus {
  enabled: boolean;
  pending: boolean;
  recoveryRemaining: number;
  lockedUntil: number | null;
}

export type TotpVerifyResult =
  | { ok: true; method: 'totp' | 'recovery' }
  | { ok: false; reason: 'not_enabled' | 'invalid' | 'replay' | 'locked'; lockedUntil?: number };

interface TotpRow {
  user_id: string;
  username: string;
  secret_enc: string | null;
  pending_secret_enc: string | null;
  pending_expires_at: number | null;
  enabled: number;
  recovery_hashes: string;
  last_used_step: number | null;
  failed_count: number;
  locked_until: number | null;
  created_at: number;
  updated_at: number;
  enabled_at: number | null;
}

function parseKeyMaterial(raw: string): Buffer | undefined {
  const trimmed = raw.trim();
  for (const encoding of ['base64', 'base64url', 'hex'] as const) {
    try {
      const buf = Buffer.from(trimmed, encoding);
      if (buf.length === 32) return buf;
    } catch { /* try next */ }
  }
  return undefined;
}

export class TotpStore {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly keyPath: string;
  readonly #db: Database.Database;
  readonly #now: () => number;
  readonly #key: Buffer;

  constructor(opts: TotpStoreOptions = {}) {
    this.dataDir = resolveDataDir({ dataDir: opts.dataDir, rootDir: opts.rootDir, env: opts.env });
    this.#now = opts.now ?? Date.now;
    this.dbPath = opts.dbPath ?? path.join(this.dataDir, 'totp.db');
    this.keyPath = opts.keyPath
      ?? path.join(resolveSecretsDir({ dataDir: opts.dataDir, rootDir: opts.rootDir, env: opts.env }), 'totp.key');
    this.#key = opts.encryptionKey ?? this.#loadOrCreateKey(opts.env ?? process.env);
    if (this.#key.length !== 32) {
      throw new TotpStoreError(500, 'invalid_key', 'TOTP encryption key must be 32 bytes');
    }
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    }
    this.#db = new Database(this.dbPath);
    this.#db.pragma('journal_mode = WAL');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS totp_credentials (
        user_id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        secret_enc TEXT,
        pending_secret_enc TEXT,
        pending_expires_at INTEGER,
        enabled INTEGER NOT NULL DEFAULT 0,
        recovery_hashes TEXT NOT NULL DEFAULT '[]',
        last_used_step INTEGER,
        failed_count INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        enabled_at INTEGER
      );
    `);
    if (this.dbPath !== ':memory:') {
      try { fs.chmodSync(this.dbPath, 0o600); } catch { /* best effort */ }
    }
  }

  close(): void {
    this.#db.close();
  }

  #loadOrCreateKey(env: Record<string, string | undefined>): Buffer {
    const fromEnv = env['MOHO_TOTP_ENCRYPTION_KEY'];
    if (fromEnv && fromEnv.trim()) {
      const parsed = parseKeyMaterial(fromEnv);
      if (!parsed) {
        throw new TotpStoreError(500, 'invalid_key',
          'MOHO_TOTP_ENCRYPTION_KEY must decode to 32 bytes (base64/base64url/hex)');
      }
      return parsed;
    }
    try {
      const existing = fs.readFileSync(this.keyPath, 'utf8');
      const parsed = parseKeyMaterial(existing);
      if (!parsed) {
        // Fail closed: regenerating would orphan every enrolled secret.
        throw new TotpStoreError(500, 'invalid_key',
          'TOTP key file exists but is not a valid 32-byte key; refusing to overwrite it');
      }
      return parsed;
    } catch (error) {
      if (error instanceof TotpStoreError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const key = randomBytes(32);
    fs.mkdirSync(path.dirname(this.keyPath), { recursive: true, mode: 0o700 });
    try { fs.chmodSync(path.dirname(this.keyPath), 0o700); } catch { /* best effort */ }
    try {
      fs.writeFileSync(this.keyPath, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // Lost a creation race: use the winner's key.
      const parsed = parseKeyMaterial(fs.readFileSync(this.keyPath, 'utf8'));
      if (!parsed) throw new TotpStoreError(500, 'invalid_key', 'TOTP key file is invalid');
      return parsed;
    }
  }

  #encrypt(userId: string, secret: Buffer): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    cipher.setAAD(Buffer.from(userId, 'utf8'));
    const ct = Buffer.concat([cipher.update(secret), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
  }

  #decrypt(userId: string, encoded: string): Buffer {
    const parts = encoded.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') {
      throw new TotpStoreError(500, 'corrupt_secret', 'stored TOTP secret is corrupt');
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#key, Buffer.from(parts[1]!, 'base64url'));
      decipher.setAAD(Buffer.from(userId, 'utf8'));
      decipher.setAuthTag(Buffer.from(parts[2]!, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(parts[3]!, 'base64url')), decipher.final()]);
    } catch {
      // Wrong key / tampered ciphertext: fail closed, never guess.
      throw new TotpStoreError(500, 'corrupt_secret',
        'stored TOTP secret cannot be decrypted (key changed or data corrupt)');
    }
  }

  #row(userId: string): TotpRow | undefined {
    return this.#db.prepare('SELECT * FROM totp_credentials WHERE user_id = ?')
      .get(userId) as TotpRow | undefined;
  }

  #save(row: TotpRow): void {
    row.updated_at = this.#now();
    this.#db.prepare(`
      INSERT INTO totp_credentials (user_id, username, secret_enc, pending_secret_enc,
        pending_expires_at, enabled, recovery_hashes, last_used_step, failed_count,
        locked_until, created_at, updated_at, enabled_at)
      VALUES (@user_id, @username, @secret_enc, @pending_secret_enc, @pending_expires_at,
        @enabled, @recovery_hashes, @last_used_step, @failed_count, @locked_until,
        @created_at, @updated_at, @enabled_at)
      ON CONFLICT(user_id) DO UPDATE SET username=@username, secret_enc=@secret_enc,
        pending_secret_enc=@pending_secret_enc, pending_expires_at=@pending_expires_at,
        enabled=@enabled, recovery_hashes=@recovery_hashes,
        last_used_step=@last_used_step, failed_count=@failed_count,
        locked_until=@locked_until, updated_at=@updated_at, enabled_at=@enabled_at
    `).run(row);
  }

  #blankRow(userId: string, username: string): TotpRow {
    const now = this.#now();
    return {
      user_id: userId, username, secret_enc: null, pending_secret_enc: null,
      pending_expires_at: null, enabled: 0, recovery_hashes: '[]',
      last_used_step: null, failed_count: 0, locked_until: null,
      created_at: now, updated_at: now, enabled_at: null,
    };
  }

  status(userId: string): TotpStatus {
    const row = this.#row(userId);
    if (!row) return { enabled: false, pending: false, recoveryRemaining: 0, lockedUntil: null };
    return {
      enabled: row.enabled === 1 && row.secret_enc !== null,
      pending: row.pending_secret_enc !== null
        && row.pending_expires_at !== null && row.pending_expires_at > this.#now(),
      recoveryRemaining: (JSON.parse(row.recovery_hashes) as string[]).length,
      lockedUntil: row.locked_until !== null && row.locked_until > this.#now()
        ? row.locked_until : null,
    };
  }

  isEnabled(userId: string): boolean {
    return this.status(userId).enabled;
  }

  /**
   * Step 1 of setup/rotation: mint a pending secret. Any previous
   * pending secret is replaced; an already-enabled secret keeps working
   * until confirmSetup promotes the pending one.
   */
  beginSetup(userId: string, username: string): {
    secret: string; otpauthUri: string; expiresAt: number; alreadyEnabled: boolean;
  } {
    const row = this.#row(userId) ?? this.#blankRow(userId, username);
    row.username = username;
    const secret = randomBytes(SECRET_BYTES);
    row.pending_secret_enc = this.#encrypt(userId, secret);
    row.pending_expires_at = this.#now() + PENDING_TTL_MS;
    this.#save(row);
    const secretBase32 = base32Encode(secret);
    return {
      secret: secretBase32,
      otpauthUri: otpauthUri(username, secretBase32),
      expiresAt: row.pending_expires_at,
      alreadyEnabled: row.enabled === 1,
    };
  }

  /**
   * Step 2: prove possession of the pending secret. On success TOTP is
   * enabled (or rotated), fresh recovery codes are issued (plaintext
   * returned once, hashes stored) and the matched step is recorded so
   * the confirming code cannot be replayed at login.
   */
  confirmSetup(userId: string, code: unknown): TotpVerifyResult & { recoveryCodes?: string[] } {
    const row = this.#row(userId);
    if (!row || row.pending_secret_enc === null
      || row.pending_expires_at === null || row.pending_expires_at <= this.#now()) {
      return { ok: false, reason: 'invalid' };
    }
    const locked = this.#lockedResult(row);
    if (locked) return locked;
    const secret = this.#decrypt(userId, row.pending_secret_enc);
    const step = typeof code === 'string' ? matchTotpStep(secret, code.trim(), this.#now()) : null;
    if (step === null) {
      this.#recordFailure(row);
      return { ok: false, reason: 'invalid' };
    }
    const recoveryCodes = generateRecoveryCodes();
    row.secret_enc = row.pending_secret_enc;
    row.pending_secret_enc = null;
    row.pending_expires_at = null;
    row.enabled = 1;
    row.enabled_at = this.#now();
    row.recovery_hashes = JSON.stringify(recoveryCodes.map(hashRecoveryCode));
    row.last_used_step = step;
    row.failed_count = 0;
    row.locked_until = null;
    this.#save(row);
    return { ok: true, method: 'totp', recoveryCodes };
  }

  /**
   * Verify a second factor for an enabled credential: a 6-digit TOTP
   * code (window +/-1 step, replay rejected) or a one-time recovery
   * code (consumed on use). Failures feed the shared lockout.
   */
  verifyCode(userId: string, code: unknown): TotpVerifyResult {
    const row = this.#row(userId);
    if (!row || row.enabled !== 1 || row.secret_enc === null) {
      return { ok: false, reason: 'not_enabled' };
    }
    const locked = this.#lockedResult(row);
    if (locked) return locked;
    if (typeof code !== 'string' || code.trim() === '') {
      return { ok: false, reason: 'invalid' };
    }
    const presented = code.trim();
    if (/^\d{6}$/.test(presented)) {
      const secret = this.#decrypt(userId, row.secret_enc);
      const step = matchTotpStep(secret, presented, this.#now());
      if (step === null) {
        this.#recordFailure(row);
        return { ok: false, reason: 'invalid' };
      }
      if (row.last_used_step !== null && step <= row.last_used_step) {
        this.#recordFailure(row);
        return { ok: false, reason: 'replay' };
      }
      row.last_used_step = step;
      row.failed_count = 0;
      row.locked_until = null;
      this.#save(row);
      return { ok: true, method: 'totp' };
    }
    // Recovery code path.
    const hashes = JSON.parse(row.recovery_hashes) as string[];
    const digest = Buffer.from(hashRecoveryCode(presented), 'hex');
    const index = hashes.findIndex((hash) => {
      const expected = Buffer.from(hash, 'hex');
      return expected.length === digest.length && timingSafeEqual(expected, digest);
    });
    if (index === -1) {
      this.#recordFailure(row);
      return { ok: false, reason: 'invalid' };
    }
    hashes.splice(index, 1); // one-time: consumed even though TOTP stays on
    row.recovery_hashes = JSON.stringify(hashes);
    row.failed_count = 0;
    row.locked_until = null;
    this.#save(row);
    return { ok: true, method: 'recovery' };
  }

  /** Replace all recovery codes; old ones stop working immediately. */
  regenerateRecoveryCodes(userId: string): string[] | null {
    const row = this.#row(userId);
    if (!row || row.enabled !== 1) return null;
    const codes = generateRecoveryCodes();
    row.recovery_hashes = JSON.stringify(codes.map(hashRecoveryCode));
    this.#save(row);
    return codes;
  }

  /** Remove the credential entirely (disable). Returns whether one existed. */
  disable(userId: string): boolean {
    const result = this.#db.prepare('DELETE FROM totp_credentials WHERE user_id = ?').run(userId);
    return result.changes > 0;
  }

  #lockedResult(row: TotpRow): TotpVerifyResult | null {
    if (row.locked_until !== null && row.locked_until > this.#now()) {
      return { ok: false, reason: 'locked', lockedUntil: row.locked_until };
    }
    return null;
  }

  #recordFailure(row: TotpRow): void {
    row.failed_count += 1;
    if (row.failed_count >= MAX_FAILED_ATTEMPTS) {
      row.locked_until = this.#now() + LOCKOUT_MS;
      row.failed_count = 0;
    }
    this.#save(row);
  }
}

/* ------------------------------------------------------------------ */
/* Deps wiring shared by the account/auth domains and legacy login     */
/* ------------------------------------------------------------------ */

export interface TotpDeps {
  totpStore?: TotpStore;
  dataDir?: string;
  rootDir?: string;
  now?: () => number;
}

const storeCache = new Map<string, TotpStore>();

/**
 * Resolve the shared store for a deps object. Returns undefined when the
 * caller wired neither a store nor a data/root dir (unit tests, partial
 * embeddings): TOTP then reads as "not enabled" and setup routes refuse
 * as unwired, instead of silently creating files under the process cwd.
 * Production wiring (AdminServer #v1Deps + legacy login) always passes
 * dataDir/rootDir, and the per-dataDir cache makes every entry point
 * share one instance (one lockout/replay state).
 */
export function totpStoreFor(deps: TotpDeps | undefined): TotpStore | undefined {
  if (deps?.totpStore) return deps.totpStore;
  if (!deps?.dataDir && !deps?.rootDir) return undefined;
  const key = resolveDataDir({ dataDir: deps.dataDir, rootDir: deps.rootDir });
  let store = storeCache.get(key);
  if (!store) {
    store = new TotpStore({ dataDir: deps.dataDir, rootDir: deps.rootDir, now: deps.now });
    storeCache.set(key, store);
  }
  return store;
}

export type SecondFactorResult =
  | { required: false }
  | { required: true; ok: true; method: 'totp' | 'recovery' }
  | { required: true; ok: false; reason: 'missing' | 'invalid' | 'replay' | 'locked'; lockedUntil?: number };

/** Login gate: no-op for users without TOTP, strict check otherwise. */
export function verifyLoginSecondFactor(
  deps: TotpDeps | undefined,
  userId: string,
  code: unknown,
): SecondFactorResult {
  const store = totpStoreFor(deps);
  if (!store || !store.isEnabled(userId)) return { required: false };
  if (typeof code !== 'string' || code.trim() === '') {
    // Missing code is a prompt, not a failure: do not feed the lockout.
    return { required: true, ok: false, reason: 'missing' };
  }
  const result = store.verifyCode(userId, code);
  if (result.ok) return { required: true, ok: true, method: result.method };
  return {
    required: true,
    ok: false,
    reason: result.reason === 'not_enabled' ? 'invalid' : result.reason,
    lockedUntil: result.lockedUntil,
  };
}
