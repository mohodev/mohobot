/**
 * OpenAPI key storage for the AstrBot-compatible /api/v1 surface.
 *
 * Persistence: a dedicated SQLite file (<dataDir>/api-keys.db), mirroring
 * files-store.ts. No JSON persistence is introduced; scopes are stored
 * comma-joined in a TEXT column.
 *
 * Security policy:
 * - Plaintext keys (`moho_sk_<base64url>`) are returned exactly once, from
 *   create(). Only the SHA-256 hash and a short display prefix are stored,
 *   so a database leak does not leak usable keys and list() can only ever
 *   expose the masked prefix.
 * - verify() looks up by hash, constant-time compares, and rejects revoked
 *   or expired keys. last_used_at is updated at most once a minute so a
 *   hot key does not turn every request into a write.
 * - Revoke is a soft state (row kept for audit/listing); delete removes
 *   the row entirely. Both make verify() fail immediately.
 *
 * Read/write access (orthogonal to the domain scopes above):
 * - Every key carries an `access` level: 'read' keys may only call
 *   read routes (see apiKeyAccessAllows), 'write' keys may also call
 *   write routes within their scopes. Access is a ceiling: a read key
 *   holding a sensitive scope (config:edit_admin, chat:admin) still
 *   cannot write.
 * - Creation defaults to 'read' (least privilege); 'write' must be
 *   requested explicitly.
 * - Legacy compatibility: keys created before the read/write split
 *   have no stored access (NULL after the column migration). They keep
 *   their previous behaviour -- treated as 'write' -- and are flagged
 *   `legacy: true` in listings so operators can rotate them into an
 *   explicit read/write key. New keys always store an explicit level.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { resolveDataDir } from '../../../core/data-dir.js';

/** Scope vocabulary from the frontend generated client (CreateApiKeyRequest). */
export const API_KEY_SCOPES = [
  'bot', 'provider', 'persona', 'im', 'config', 'config:edit_admin',
  'chat', 'chat:admin', 'data', 'file', 'plugin', 'mcp', 'skill',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Read/write access level, orthogonal to the domain scopes. */
export const API_KEY_ACCESS_LEVELS = ['read', 'write'] as const;
export type ApiKeyAccess = (typeof API_KEY_ACCESS_LEVELS)[number];
/** Least-privilege default when creation omits `access`. */
export const DEFAULT_API_KEY_ACCESS: ApiKeyAccess = 'read';

const SCOPE_SET = new Set<string>(API_KEY_SCOPES);
export const API_KEY_PREFIX = 'moho_sk_';
const LAST_USED_THROTTLE_MS = 60_000;

export type ApiKeyStatus = 'active' | 'revoked' | 'expired';

export interface ApiKeyRecord {
  id: string;
  name: string;
  /** Display prefix of the plaintext, e.g. `moho_sk_ab12cd34`. */
  keyPrefix: string;
  scopes: ApiKeyScope[];
  /** Effective access; legacy (pre-split) keys report 'write'. */
  access: ApiKeyAccess;
  /** True for pre-split keys with no stored access (see header). */
  legacy: boolean;
  createdBy: string | null;
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  status: ApiKeyStatus;
}

export interface ApiKeysStoreOptions {
  /** Repository root; the db lives under `<rootDir>/data`. */
  rootDir?: string;
  /** Explicit data directory. Wins over rootDir. */
  dataDir?: string;
  /** Explicit SQLite path. Defaults to `<dataDir>/api-keys.db`. */
  dbPath?: string;
  now?: () => number;
}

export class ApiKeysStoreError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiKeysStoreError';
    this.status = status;
    this.code = code;
  }
}

function badRequest(message: string): ApiKeysStoreError {
  return new ApiKeysStoreError(400, 'bad_request', message);
}

export function hashApiKey(plaintext: string): string {
  return createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

export function validateAccess(raw: unknown): ApiKeyAccess {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_API_KEY_ACCESS;
  if (raw === 'read' || raw === 'write') return raw;
  throw badRequest(`unknown api key access: ${String(raw)} (expected 'read' or 'write')`);
}

/** The route facts the read/write decision is made from. */
export interface ApiKeyRouteFacts {
  method: string;
  /** Registry risk: 'read' | 'reversible' | 'impact' | 'dangerous'. */
  risk?: string;
  /** RBAC permission, e.g. 'chat.read' / 'chat.write' / 'config.publish'. */
  permission?: string;
}

/**
 * Whether a route mutates state, for read-key enforcement. Derived
 * from registry metadata (risk + RBAC permission, which already split
 * read/write), not the HTTP method alone: GET routes can write
 * (chat/ws, chat/sessions/new -- both chat.write/reversible) and POST
 * routes can be pure reads (conversations/export, dry-runs --
 * risk 'read' with a `.read` permission). PUT/PATCH/DELETE are always
 * writes regardless of metadata. A POST with risk 'read' but a
 * non-`.read` permission (ghproxy test: config.write) is a write.
 */
export function isWriteRoute(route: ApiKeyRouteFacts): boolean {
  const method = route.method.toUpperCase();
  if (method === 'PUT' || method === 'PATCH' || method === 'DELETE') return true;
  if (route.risk !== undefined && route.risk !== 'read') return true;
  if (route.permission && !route.permission.endsWith('.read')) return true;
  return false;
}

/** True when a key with this access level may call the route. */
export function apiKeyAccessAllows(access: ApiKeyAccess, route: ApiKeyRouteFacts): boolean {
  return access === 'write' || !isWriteRoute(route);
}

export function validateScopes(raw: unknown): ApiKeyScope[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw badRequest('scopes must be an array');
  const scopes: ApiKeyScope[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !SCOPE_SET.has(entry)) {
      throw badRequest(`unknown api key scope: ${String(entry)}`);
    }
    if (!scopes.includes(entry as ApiKeyScope)) scopes.push(entry as ApiKeyScope);
  }
  return scopes;
}

interface ApiKeyRow {
  id: string;
  name: string;
  key_hash: string;
  key_prefix: string;
  scopes: string;
  /** 'read' | 'write'; NULL on legacy pre-split rows. */
  access: string | null;
  created_by: string | null;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

export class ApiKeysStore {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly #db: Database.Database;
  readonly #now: () => number;

  constructor(opts: ApiKeysStoreOptions = {}) {
    // Explicit dataDir > MOHO_DATA_DIR > <rootDir>/data (core/data-dir.ts).
    this.dataDir = resolveDataDir({ dataDir: opts.dataDir, rootDir: opts.rootDir });
    this.#now = opts.now ?? Date.now;
    this.dbPath = opts.dbPath ?? path.join(this.dataDir, 'api-keys.db');
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    }
    this.#db = new Database(this.dbPath);
    this.#db.pragma('journal_mode = WAL');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        scopes TEXT NOT NULL DEFAULT '',
        access TEXT,
        created_by TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        last_used_at INTEGER,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS api_keys_created_at ON api_keys(created_at);
    `);
    // Migration for pre-split databases: add the access column.
    // Existing rows keep access = NULL, which #toRecord maps to the
    // legacy 'write' behaviour (flagged legacy for rotation prompts).
    const columns = this.#db.pragma('table_info(api_keys)') as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'access')) {
      this.#db.exec('ALTER TABLE api_keys ADD COLUMN access TEXT');
    }
  }

  close(): void {
    this.#db.close();
  }

  /** Create a key. The plaintext in the result is shown once and never stored. */
  create(input: {
    name: unknown;
    scopes?: unknown;
    /** 'read' | 'write'; omitted defaults to 'read' (least privilege). */
    access?: unknown;
    expiresAt?: number | null;
    createdBy?: string | null;
  }): { apiKey: string; record: ApiKeyRecord } {
    if (typeof input.name !== 'string' || input.name.trim() === '') {
      throw badRequest('name is required');
    }
    const name = input.name.trim();
    if (name.length > 128 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw badRequest('invalid name');
    }
    const scopes = validateScopes(input.scopes);
    const access = validateAccess(input.access);
    const now = this.#now();
    const expiresAt = input.expiresAt ?? null;
    if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= now)) {
      throw badRequest('expires_at must be in the future');
    }
    const apiKey = `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
    const row: ApiKeyRow = {
      id: randomUUID(),
      name,
      key_hash: hashApiKey(apiKey),
      key_prefix: apiKey.slice(0, API_KEY_PREFIX.length + 8),
      scopes: scopes.join(','),
      access,
      created_by: input.createdBy ?? null,
      created_at: now,
      expires_at: expiresAt,
      last_used_at: null,
      revoked_at: null,
    };
    this.#db.prepare(`
      INSERT INTO api_keys (id, name, key_hash, key_prefix, scopes, access, created_by,
        created_at, expires_at, last_used_at, revoked_at)
      VALUES (@id, @name, @key_hash, @key_prefix, @scopes, @access, @created_by,
        @created_at, @expires_at, @last_used_at, @revoked_at)
    `).run(row);
    return { apiKey, record: this.#toRecord(row) };
  }

  list(): ApiKeyRecord[] {
    const rows = this.#db.prepare(
      'SELECT * FROM api_keys ORDER BY created_at DESC, id',
    ).all() as ApiKeyRow[];
    return rows.map((row) => this.#toRecord(row));
  }

  get(id: string): ApiKeyRecord | undefined {
    const row = this.#rowById(id);
    return row ? this.#toRecord(row) : undefined;
  }

  /** Soft-revoke. Returns the record, or undefined when the id is unknown. */
  revoke(id: string): ApiKeyRecord | undefined {
    const row = this.#rowById(id);
    if (!row) return undefined;
    if (row.revoked_at === null) {
      row.revoked_at = this.#now();
      this.#db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?')
        .run(row.revoked_at, id);
    }
    return this.#toRecord(row);
  }

  /** Hard-delete. Returns false when the id is unknown. */
  delete(id: string): boolean {
    const result = this.#db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
    return result.changes > 0;
  }

  /**
   * Verify a presented plaintext key. Returns the record for an active key,
   * null for unknown / revoked / expired / malformed keys. This is the
   * authentication entry point the server wiring should call; it never
   * throws on attacker-controlled input.
   */
  verify(plaintext: unknown): ApiKeyRecord | null {
    if (typeof plaintext !== 'string' || plaintext.length < 16 || plaintext.length > 512) {
      return null;
    }
    const digest = hashApiKey(plaintext);
    const row = this.#db.prepare('SELECT * FROM api_keys WHERE key_hash = ?')
      .get(digest) as ApiKeyRow | undefined;
    if (!row) return null;
    const expected = Buffer.from(row.key_hash, 'hex');
    const actual = Buffer.from(digest, 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    const now = this.#now();
    if (row.revoked_at !== null) return null;
    if (row.expires_at !== null && row.expires_at <= now) return null;
    if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_THROTTLE_MS) {
      row.last_used_at = now;
      this.#db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now, row.id);
    }
    return this.#toRecord(row);
  }

  #rowById(id: string): ApiKeyRow | undefined {
    if (typeof id !== 'string' || id === '' || id.length > 128) return undefined;
    return this.#db.prepare('SELECT * FROM api_keys WHERE id = ?')
      .get(id) as ApiKeyRow | undefined;
  }

  #toRecord(row: ApiKeyRow): ApiKeyRecord {
    const now = this.#now();
    const status: ApiKeyStatus = row.revoked_at !== null
      ? 'revoked'
      : row.expires_at !== null && row.expires_at <= now
        ? 'expired'
        : 'active';
    return {
      id: row.id,
      name: row.name,
      keyPrefix: row.key_prefix,
      scopes: row.scopes === '' ? [] : row.scopes.split(',') as ApiKeyScope[],
      // NULL = legacy pre-split key: keep its old write behaviour.
      // An unrecognised stored value fails closed to read-only.
      access: row.access === 'write' || row.access === null ? 'write' : 'read',
      legacy: row.access === null,
      createdBy: row.created_by,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at,
      revokedAt: row.revoked_at,
      status,
    };
  }
}
