import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The framework package owns ../registry.js and lands in parallel; until it
// is merged, defineRoute is the identity function the contract describes.
vi.mock('../registry.js', () => ({
  defineRoute: (route: unknown) => route,
}));

import { AdminAuthService } from '../../auth-service.js';
import type { Storage, StoredRecord } from '../../../storage/types.js';
import { routes, verifyApiKey, type AccountDeps } from './account.js';
import { ApiKeysStore } from './apikeys-store.js';

interface Result { status: number; body: any; headers?: Record<string, string> }

/** Minimal in-memory Storage, enough for AdminAuthService. */
class MemoryStorage implements Storage {
  readonly rows = new Map<string, unknown>();
  async init(): Promise<void> {}
  async save<T>(key: string, value: T): Promise<void> { this.rows.set(key, value); }
  async get<T>(key: string): Promise<T | undefined> { return this.rows.get(key) as T | undefined; }
  async delete(key: string): Promise<void> { this.rows.delete(key); }
  async query<T>(filter: { prefix?: string }): Promise<StoredRecord<T>[]> {
    return [...this.rows.entries()]
      .filter(([key]) => !filter.prefix || key.startsWith(filter.prefix))
      .map(([key, value]) => ({ key, value: value as T, updatedAt: 0 }));
  }
  async purgeExpired(): Promise<number> { return 0; }
  async close(): Promise<void> {}
}

const OLD_PASSWORD = 'old-password-123';
const NEW_PASSWORD = 'new-password-456';

let rootDir: string;
let store: ApiKeysStore;
let auth: AdminAuthService;
let deps: AccountDeps;
let userId: string;
let nowMs: number;

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-account-test-'));
  nowMs = 1_700_000_000_000;
  store = new ApiKeysStore({ rootDir, now: () => nowMs });
  auth = new AdminAuthService({
    storage: new MemoryStorage(),
    now: () => nowMs,
    scrypt: { N: 1024 },
  });
  const user = await auth.createUser({
    username: 'alice', password: OLD_PASSWORD, role: 'admin',
  });
  userId = user.id;
  deps = { auth, apiKeysStore: store, now: () => nowMs };
});

afterEach(() => {
  store.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

async function call(
  method: string,
  routePath: string,
  ctx: Record<string, unknown> = {},
): Promise<Result> {
  const route = routes.find((r: any) => r.method === method && r.path === routePath) as any;
  expect(route, `${method} ${routePath} registered`).toBeDefined();
  return route.handler({
    deps,
    params: {},
    query: {},
    body: {},
    principal: { id: userId, role: 'admin' },
    headers: {},
    ...ctx,
  });
}

describe('account routes registration', () => {
  it('registers the frontend generated-client paths plus account GET/PUT', () => {
    const registered = routes.map((r: any) => `${r.method} ${r.path}`).sort();
    expect(registered).toEqual([
      'DELETE /api/v1/api-keys/{key_id}',
      'GET /api/v1/api-keys',
      'GET /api/v1/auth/account',
      'PATCH /api/v1/auth/account',
      'POST /api/v1/api-keys',
      'POST /api/v1/api-keys/{key_id}/revoke',
      'POST /api/v1/auth/totp/recovery',
      'POST /api/v1/auth/totp/setup',
      'PUT /api/v1/auth/account',
    ].sort());
  });

  it('marks writes with confirmation and totp degraded', () => {
    const byPath = (method: string, routePath: string) =>
      routes.find((r: any) => r.method === method && r.path === routePath) as any;
    expect(byPath('POST', '/api/v1/api-keys')).toMatchObject({
      permission: 'apikeys.write', risk: 'dangerous', confirmation: true, auth: 'session',
    });
    expect(byPath('POST', '/api/v1/api-keys/{key_id}/revoke')).toMatchObject({
      permission: 'apikeys.write', risk: 'impact', confirmation: true,
    });
    expect(byPath('DELETE', '/api/v1/api-keys/{key_id}')).toMatchObject({
      permission: 'apikeys.write', risk: 'dangerous', confirmation: true,
    });
    expect(byPath('GET', '/api/v1/api-keys')).toMatchObject({
      permission: 'apikeys.read', risk: 'read', confirmation: false,
    });
    // Self-service: no permission to bind a nonce to, so risk is capped
    // at reversible and the current-password check is the confirmation.
    expect(byPath('PATCH', '/api/v1/auth/account')).toMatchObject({
      risk: 'reversible', confirmation: false, status: 'real',
    });
    for (const routePath of ['/api/v1/auth/totp/setup', '/api/v1/auth/totp/recovery']) {
      expect(byPath('POST', routePath).status).toBe('degraded');
    }
  });
});

describe('account read and update', () => {
  it('returns the current account without credential material', async () => {
    const res = await call('GET', '/api/v1/auth/account');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.data).toMatchObject({
      id: userId, username: 'alice', role: 'admin', totp_enabled: false,
    });
    expect(JSON.stringify(res.body)).not.toContain(OLD_PASSWORD);
  });

  it('rejects a wrong current password and keeps the old one working', async () => {
    const res = await call('PATCH', '/api/v1/auth/account', {
      body: { password: 'wrong-password', new_password: NEW_PASSWORD },
    });
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ status: 'error', data: {} });
    await expect(auth.login('alice', OLD_PASSWORD)).resolves.toBeDefined();
  });

  it('validates confirm mismatch and short new passwords before changing', async () => {
    const mismatch = await call('PATCH', '/api/v1/auth/account', {
      body: {
        password: OLD_PASSWORD, new_password: NEW_PASSWORD, confirm_password: 'different-456',
      },
    });
    expect(mismatch.status).toBe(400);
    const short = await call('PATCH', '/api/v1/auth/account', {
      body: { password: OLD_PASSWORD, new_password: 'short' },
    });
    expect(short.status).toBe(400);
    await expect(auth.login('alice', OLD_PASSWORD)).resolves.toBeDefined();
  });

  it('changes the password, revokes other sessions, and requires re-login', async () => {
    const other = await auth.login('alice', OLD_PASSWORD);
    const res = await call('PATCH', '/api/v1/auth/account', {
      body: {
        password: OLD_PASSWORD,
        new_password: NEW_PASSWORD,
        confirm_password: NEW_PASSWORD,
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      username: 'alice', password_changed: true, requires_relogin: true,
    });
    expect(res.body.data.sessions_revoked).toBeGreaterThanOrEqual(1);
    // The pre-existing ("other") session is dead.
    await expect(auth.authenticate(other.token)).resolves.toBeUndefined();
    // Old password no longer logs in; the new one does.
    await expect(auth.login('alice', OLD_PASSWORD)).rejects.toMatchObject({
      code: 'invalid_credentials',
    });
    await expect(auth.login('alice', NEW_PASSWORD)).resolves.toBeDefined();
  });

  it('renames the account with the current password (PUT alias)', async () => {
    const res = await call('PUT', '/api/v1/auth/account', {
      body: { password: OLD_PASSWORD, new_username: 'alice2' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ username: 'alice2', username_changed: true });
    await expect(auth.login('alice2', OLD_PASSWORD)).resolves.toBeDefined();
  });

  it('refuses account management from temp/api-key principals', async () => {
    for (const id of ['temp:abc', 'apikey:abc']) {
      const res = await call('PATCH', '/api/v1/auth/account', {
        principal: { id, role: 'admin' },
        body: { password: OLD_PASSWORD, new_password: NEW_PASSWORD },
      });
      expect(res.status).toBe(403);
    }
  });
});

describe('api keys', () => {
  async function createKey(body: Record<string, unknown> = {}): Promise<any> {
    const res = await call('POST', '/api/v1/api-keys', {
      body: { name: 'ci', scopes: ['chat', 'file'], expires_in_days: 30, ...body },
    });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('ok');
    return res.body.data;
  }

  it('creates a key shown once, verifies it, and lists it masked', async () => {
    const created = await createKey();
    expect(created.api_key).toMatch(/^moho_sk_/);
    expect(created.key_id).toBeTruthy();
    expect(created.scopes).toEqual(['chat', 'file']);
    expect(created.expires_at).toBe(new Date(nowMs + 30 * 86_400_000).toISOString());

    const verified = verifyApiKey(deps, created.api_key);
    expect(verified).toMatchObject({ keyId: created.key_id, scopes: ['chat', 'file'] });
    expect(verifyApiKey(deps, 'moho_sk_not-a-real-key')).toBeNull();
    expect(verifyApiKey(deps, undefined)).toBeNull();

    const list = await call('GET', '/api/v1/api-keys');
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.data)).toBe(true);
    expect(list.body.data).toHaveLength(1);
    const listed = list.body.data[0];
    expect(listed).toMatchObject({ key_id: created.key_id, name: 'ci', status: 'active' });
    expect(listed.masked_key).toContain('...');
    // Neither the plaintext nor its hash may appear in the list reply.
    const serialized = JSON.stringify(list.body);
    expect(serialized).not.toContain(created.api_key);
    expect(serialized).not.toContain(
      createHash('sha256').update(created.api_key).digest('hex'),
    );
  });

  it('stores only the hash in SQLite, never the plaintext', async () => {
    const created = await createKey();
    const db = new Database(store.dbPath, { readonly: true });
    try {
      const rows = db.prepare('SELECT * FROM api_keys').all() as any[];
      expect(rows).toHaveLength(1);
      expect(rows[0].key_hash).toBe(
        createHash('sha256').update(created.api_key).digest('hex'),
      );
      expect(JSON.stringify(rows)).not.toContain(created.api_key);
    } finally {
      db.close();
    }
  });

  it('revoke kills verification immediately; delete removes the row', async () => {
    const created = await createKey();
    const revoked = await call('POST', '/api/v1/api-keys/{key_id}/revoke', {
      params: { key_id: created.key_id },
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body.data).toMatchObject({ revoked: true, status: 'revoked' });
    expect(verifyApiKey(deps, created.api_key)).toBeNull();

    const again = await call('POST', '/api/v1/api-keys/{key_id}/revoke', {
      params: { key_id: created.key_id },
    });
    expect(again.body.data.already_revoked).toBe(true);

    const deleted = await call('DELETE', '/api/v1/api-keys/{key_id}', {
      params: { key_id: created.key_id },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toMatchObject({ deleted: true });
    const list = await call('GET', '/api/v1/api-keys');
    expect(list.body.data).toHaveLength(0);

    const missing = await call('DELETE', '/api/v1/api-keys/{key_id}', {
      params: { key_id: created.key_id },
    });
    expect(missing.status).toBe(404);
    expect(missing.body.status).toBe('error');
    const missingRevoke = await call('POST', '/api/v1/api-keys/{key_id}/revoke', {
      params: { key_id: 'nope' },
    });
    expect(missingRevoke.status).toBe(404);
  });

  it('validates name, scopes, and expiry', async () => {
    const cases: Array<Record<string, unknown>> = [
      { name: '' },
      { name: 'x', scopes: ['admin'] },
      { name: 'x', scopes: 'chat' },
      { name: 'x', expires_in_days: 0 },
      { name: 'x', expires_in_days: 99999 },
      { name: 'x', expires_at: 'not-a-date' },
      { name: 'x', expires_at: new Date(nowMs - 1000).toISOString() },
    ];
    for (const body of cases) {
      const res = await call('POST', '/api/v1/api-keys', { body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.status).toBe('error');
    }
  });

  it('defaults to no scopes and no expiry; expired keys stop verifying', async () => {
    const created = await createKey({ scopes: undefined, expires_in_days: 1 });
    expect(created.scopes).toEqual([]);
    expect(verifyApiKey(deps, created.api_key)).not.toBeNull();
    nowMs += 2 * 86_400_000;
    expect(verifyApiKey(deps, created.api_key)).toBeNull();
    const list = await call('GET', '/api/v1/api-keys');
    expect(list.body.data[0].status).toBe('expired');

    const eternal = await call('POST', '/api/v1/api-keys', { body: { name: 'forever' } });
    expect(eternal.status).toBe(201);
    expect(eternal.body.data.expires_at).toBeNull();
  });

  it('refuses api-key management from an api-key principal', async () => {
    const res = await call('POST', '/api/v1/api-keys', {
      principal: { id: 'apikey:abc', role: 'admin' },
      body: { name: 'escalation' },
    });
    expect(res.status).toBe(403);
  });
});

describe('totp degraded', () => {
  it('answers 501 with an error envelope carrying degraded markers, never fake success', async () => {
    for (const routePath of ['/api/v1/auth/totp/setup', '/api/v1/auth/totp/recovery']) {
      const res = await call('POST', routePath, { body: { code: '123456' } });
      expect(res.status).toBe(501);
      expect(res.body.status).toBe('error');
      expect(res.body.data).toMatchObject({ supported: false, feature: 'totp', degraded: true });
      expect(res.body.message).toContain('not supported');
    }
  });
});
