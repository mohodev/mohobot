import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiKeysStore, apiKeyAccessAllows, hashApiKey, isWriteRoute, validateAccess,
} from './apikeys-store.js';

describe('api key read/write access', () => {
  let dir: string;
  let store: ApiKeysStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-apikeys-'));
    store = new ApiKeysStore({ dataDir: dir });
  });

  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to read (least privilege) and stores write only when explicit', () => {
    const read = store.create({ name: 'reader', scopes: ['persona'] });
    expect(read.record).toMatchObject({ access: 'read', legacy: false });
    expect(store.verify(read.apiKey)).toMatchObject({ access: 'read', legacy: false });

    const write = store.create({ name: 'writer', scopes: ['persona'], access: 'write' });
    expect(write.record).toMatchObject({ access: 'write', legacy: false });
    expect(store.verify(write.apiKey)).toMatchObject({ access: 'write', legacy: false });

    const listed = store.list();
    expect(listed.find((k) => k.name === 'reader')?.access).toBe('read');
    expect(listed.find((k) => k.name === 'writer')?.access).toBe('write');
  });

  it('rejects unknown access values', () => {
    expect(validateAccess(undefined)).toBe('read');
    expect(validateAccess(null)).toBe('read');
    expect(validateAccess('read')).toBe('read');
    expect(validateAccess('write')).toBe('write');
    expect(() => validateAccess('admin')).toThrow(/unknown api key access/);
    expect(() => validateAccess(true)).toThrow(/unknown api key access/);
    expect(() => store.create({ name: 'x', access: 'read-write' })).toThrow(/unknown api key access/);
  });

  it('legacy pre-split keys keep write behaviour and are flagged legacy', () => {
    // Simulate a database created before the access column existed.
    store.close();
    const dbPath = path.join(dir, 'legacy.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE api_keys (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT '',
        created_by TEXT, created_at INTEGER NOT NULL, expires_at INTEGER,
        last_used_at INTEGER, revoked_at INTEGER
      );
    `);
    const plaintext = 'moho_sk_legacy-plaintext-for-test';
    db.prepare(`INSERT INTO api_keys (id, name, key_hash, key_prefix, scopes, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      'legacy-1', 'old-key', hashApiKey(plaintext), plaintext.slice(0, 16), 'persona', Date.now(),
    );
    db.close();

    store = new ApiKeysStore({ dbPath });
    const verified = store.verify(plaintext);
    expect(verified).toMatchObject({ access: 'write', legacy: true });
    expect(store.list()[0]).toMatchObject({ name: 'old-key', access: 'write', legacy: true });

    // New keys in the migrated database store an explicit level.
    const fresh = store.create({ name: 'fresh', scopes: ['persona'] });
    expect(fresh.record).toMatchObject({ access: 'read', legacy: false });
  });

  it('classifies write routes by risk/permission, not method alone', () => {
    // Plain reads.
    expect(isWriteRoute({ method: 'GET', risk: 'read', permission: 'chat.read' })).toBe(false);
    // POST pure-read queries (export / dry-run) stay readable.
    expect(isWriteRoute({ method: 'POST', risk: 'read', permission: 'conversations.read' })).toBe(false);
    // GET routes that write (chat ws, sessions/new): chat.write + reversible.
    expect(isWriteRoute({ method: 'GET', risk: 'reversible', permission: 'chat.write' })).toBe(true);
    // POST test/probe with a write permission despite risk 'read'.
    expect(isWriteRoute({ method: 'POST', risk: 'read', permission: 'config.write' })).toBe(true);
    // Confirmation-grade writes and non-.read permissions.
    expect(isWriteRoute({ method: 'POST', risk: 'dangerous', permission: 'characters.write' })).toBe(true);
    expect(isWriteRoute({ method: 'POST', risk: 'read', permission: 'config.publish' })).toBe(true);
    expect(isWriteRoute({ method: 'POST', risk: 'read', permission: 'mcp.call' })).toBe(true);
    // Mutating methods are writes even if metadata is missing/mislabelled.
    expect(isWriteRoute({ method: 'DELETE', risk: 'read', permission: 'files.read' })).toBe(true);
    expect(isWriteRoute({ method: 'PUT' })).toBe(true);
    expect(isWriteRoute({ method: 'PATCH' })).toBe(true);
  });

  it('read access refuses writes, write access allows both', () => {
    const readRoute = { method: 'GET', risk: 'read', permission: 'persona.read' } as const;
    const writeRoute = { method: 'POST', risk: 'impact', permission: 'characters.write' } as const;
    expect(apiKeyAccessAllows('read', readRoute)).toBe(true);
    expect(apiKeyAccessAllows('read', writeRoute)).toBe(false);
    expect(apiKeyAccessAllows('write', readRoute)).toBe(true);
    expect(apiKeyAccessAllows('write', writeRoute)).toBe(true);
  });
});
