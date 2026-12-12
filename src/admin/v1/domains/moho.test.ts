import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { routes } from './moho.js';
import { createV1Registry } from '../registry.js';
import { createNullLogger } from '../../../core/logger.js';
import type { Storage, StoredRecord, QueryFilter } from '../../../storage/types.js';

type Rec = Record<string, any>;

/** Minimal in-memory Storage with compareAndSet, enough for the stores. */
class MemoryStorage implements Storage {
  readonly rows = new Map<string, unknown>();
  async init(): Promise<void> {}
  async save<T>(key: string, value: T): Promise<void> { this.rows.set(key, structuredClone(value)); }
  async compareAndSet<T>(key: string, expected: T | undefined, value: T): Promise<boolean> {
    const current = this.rows.get(key);
    if (JSON.stringify(current) !== JSON.stringify(expected)) return false;
    this.rows.set(key, structuredClone(value));
    return true;
  }
  async get<T>(key: string): Promise<T | undefined> {
    const value = this.rows.get(key);
    return value === undefined ? undefined : structuredClone(value) as T;
  }
  async delete(key: string): Promise<void> { this.rows.delete(key); }
  async query<T>(filter: QueryFilter): Promise<StoredRecord<T>[]> {
    return [...this.rows.entries()]
      .filter(([key]) => !filter.prefix || key.startsWith(filter.prefix))
      .slice(0, filter.limit ?? 100)
      .map(([key, value]) => ({ key, value: structuredClone(value) as T, updatedAt: 0 }));
  }
  async purgeExpired(): Promise<number> { return 0; }
  async close(): Promise<void> {}
}

let root = '';
let storage: MemoryStorage;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-v1-domain-'));
  storage = new MemoryStorage();
});
afterEach(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

function deps(): Rec {
  return {
    rootDir: root,
    storage,
    logger: createNullLogger(),
    snapshots: () => [{ id: 'main' }],
    opts: {},
  };
}

async function call(method: string, routePath: string, ctx: Rec = {}): Promise<Rec> {
  const found = routes.find((r) => r.method === method && r.path === routePath);
  if (!found) throw new Error(`route not registered: ${method} ${routePath}`);
  return found.handler({
    // test harness: partial ctx, handlers only read the fields above
    deps: deps(),
    params: {},
    query: new URLSearchParams(),
    body: {},
    headers: {},
    method,
    pathname: routePath,
    url: new URL(`http://localhost${routePath}`),
    signal: new AbortController().signal,
    principal: { id: 'admin-1', role: 'admin', enabled: true },
    ...ctx,
  } as never) as Promise<Rec>;
}

describe('v1 moho domain metadata parity with legacy /api policies', () => {
  // [method, v1 path, permission, risk, confirmation] — mirrors
  // BASE_ROUTE_POLICIES in src/admin/route-policy.ts for the legacy twin.
  const expected: Array<[string, string, string, string, boolean]> = [
    ['GET', '/api/v1/moho/world', 'world.read', 'read', false],
    ['GET', '/api/v1/moho/world/day-plan', 'world.read', 'read', false],
    ['GET', '/api/v1/moho/world/schedule', 'world.read', 'read', false],
    ['POST', '/api/v1/moho/world/tick', 'world.write', 'reversible', false],
    ['POST', '/api/v1/moho/world/events', 'world.write', 'reversible', false],
    ['POST', '/api/v1/moho/world/schedule/{schedule_id}/trust', 'world.confirm', 'impact', true],
    ['GET', '/api/v1/moho/device', 'device.read', 'read', false],
    ['POST', '/api/v1/moho/device/transition', 'device.write', 'reversible', false],
    ['GET', '/api/v1/moho/affinity', 'memory.read', 'read', false],
    ['POST', '/api/v1/moho/affinity/adjust', 'memory.write', 'impact', true],
    ['GET', '/api/v1/moho/memory', 'memory.metadata.read', 'read', false],
    ['GET', '/api/v1/moho/memory/jargon', 'memory.read', 'read', false],
    ['POST', '/api/v1/moho/memory/jargon/approve', 'memory.write', 'impact', true],
    ['POST', '/api/v1/moho/memory/jargon/reject', 'memory.write', 'impact', true],
    ['GET', '/api/v1/moho/memory/{memory_key}', 'memory.read', 'read', false],
    ['DELETE', '/api/v1/moho/memory/{memory_key}', 'memory.delete', 'dangerous', true],
  ];

  it('registers exactly the 16 first-batch routes with legacy-aligned metadata', () => {
    expect(routes).toHaveLength(expected.length);
    for (const [method, routePath, permission, risk, confirmation] of expected) {
      const route = routes.find((r) => r.method === method && r.path === routePath);
      expect(route, `${method} ${routePath}`).toBeDefined();
      expect(route!.permission).toBe(permission);
      expect(route!.risk).toBe(risk);
      expect(route!.confirmation).toBe(confirmation);
      expect(route!.status).toBe('real');
      expect(route!.auth).toBe('session');
    }
  });

  it('static jargon segment wins over {memory_key} in registry matching', () => {
    const registry = createV1Registry(routes);
    expect(registry.match('GET', '/api/v1/moho/memory/jargon')?.route.action)
      .toBe('v1.moho.jargon.list');
    const byKey = registry.match('GET', '/api/v1/moho/memory/semantic-memory%3Amain%3A1');
    expect(byKey?.route.action).toBe('v1.moho.memory.get');
    expect(byKey?.params.memory_key).toBe('semantic-memory:main:1');
  });
});

describe('v1 moho domain handlers', () => {
  it('device read/transition round-trips through DeviceStore, invalid patch is 400', async () => {
    const before = await call('GET', '/api/v1/moho/device');
    expect(before.body.status).toBe('ok');
    expect(before.body.data.device.battery).toBeTypeOf('number');

    const after = await call('POST', '/api/v1/moho/device/transition', {
      body: { battery: 41, network: 'weak' },
    });
    expect(after.body.data.device).toMatchObject({ battery: 41, network: 'weak' });

    await expect(call('POST', '/api/v1/moho/device/transition', { body: { battery: 101 } }))
      .rejects.toMatchObject({ status: 400 });
    await expect(call('POST', '/api/v1/moho/device/transition', { body: { nope: true } }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('affinity adjust accepts a valid reason and single-bot omission, list reflects it', async () => {
    const adjusted = await call('POST', '/api/v1/moho/affinity/adjust', {
      body: { userId: 'u1', delta: 3, reason: 'kind', note: 'hi' },
    });
    expect(adjusted.body.data.affinity).toMatchObject({
      botId: 'main', userId: 'u1', score: 3, lastReason: 'kind',
    });

    const listed = await call('GET', '/api/v1/moho/affinity', {
      query: new URLSearchParams({ botId: 'main' }),
    });
    expect(listed.body.data.affinity).toHaveLength(1);

    await expect(call('POST', '/api/v1/moho/affinity/adjust', {
      body: { userId: 'u1', delta: 99 },
    })).rejects.toMatchObject({ status: 400 });
    await expect(call('POST', '/api/v1/moho/affinity/adjust', {
      body: { userId: 'u1', delta: 1, reason: 'bogus' },
    })).rejects.toMatchObject({ status: 400 });
    await expect(call('POST', '/api/v1/moho/affinity/adjust', {
      body: { botId: 'ghost', userId: 'u1', delta: 1 },
    })).rejects.toMatchObject({ status: 404 });
  });

  it('memory list/get/delete mirror legacy semantics incl. 404 and invalid key', async () => {
    await storage.save('semantic-memory:main:1', {
      id: '1', botId: 'main', channelId: 'c1', userId: 'u1', scope: 'private',
      text: 'hello', createdAt: 1700000000000,
      user: { id: 'u1' }, assistant: { id: 'main' },
    });

    const listed = await call('GET', '/api/v1/moho/memory', {
      query: new URLSearchParams({ limit: '50' }),
    });
    expect(listed.body.data.memories).toHaveLength(1);
    expect(listed.body.data.memories[0]).toMatchObject({ key: 'semantic-memory:main:1' });
    // metadata list must not leak text (legacy memory.metadata.read boundary)
    expect(listed.body.data.memories[0].text).toBeUndefined();

    const got = await call('GET', '/api/v1/moho/memory/{memory_key}', {
      params: { memory_key: 'semantic-memory:main:1' },
    });
    expect(got.body.data.memory.text).toBe('hello');

    const deleted = await call('DELETE', '/api/v1/moho/memory/{memory_key}', {
      params: { memory_key: 'semantic-memory:main:1' },
    });
    expect(deleted.body.data).toEqual({ deleted: true });

    await expect(call('GET', '/api/v1/moho/memory/{memory_key}', {
      params: { memory_key: 'semantic-memory:main:1' },
    })).rejects.toMatchObject({ status: 404 });
    await expect(call('GET', '/api/v1/moho/memory/{memory_key}', {
      params: { memory_key: 'bogus-key' },
    })).rejects.toMatchObject({ status: 400 });
    await expect(call('GET', '/api/v1/moho/memory', {
      query: new URLSearchParams({ scope: 'bogus' }),
    })).rejects.toMatchObject({ status: 400 });
  });

  it('jargon list/approve/reject validate like legacy', async () => {
    const listed = await call('GET', '/api/v1/moho/memory/jargon');
    expect(listed.body.data.entries).toEqual([]);

    const approved = await call('POST', '/api/v1/moho/memory/jargon/approve', {
      body: { id: 'missing' },
    });
    expect(approved.body.data.outcome).toBe('not-found');

    await expect(call('POST', '/api/v1/moho/memory/jargon/reject', { body: {} }))
      .rejects.toMatchObject({ status: 400 });
    await expect(call('GET', '/api/v1/moho/memory/jargon', {
      query: new URLSearchParams({ status: 'bogus' }),
    })).rejects.toMatchObject({ status: 400 });
  });

  it('world read/day-plan/schedule/tick/events/trust round-trip', async () => {
    const world = await call('GET', '/api/v1/moho/world');
    expect(world.body.data.world).toBeTypeOf('object');

    const plan = await call('GET', '/api/v1/moho/world/day-plan');
    expect(plan.body.data.plan.items.length).toBeGreaterThan(0);

    const schedule = await call('GET', '/api/v1/moho/world/schedule');
    expect(Array.isArray(schedule.body.data.schedule)).toBe(true);
    expect(Array.isArray(schedule.body.data.domains)).toBe(true);

    const ticked = await call('POST', '/api/v1/moho/world/tick', { body: {} });
    expect(ticked.body.data.world).toBeTypeOf('object');

    const event = await call('POST', '/api/v1/moho/world/events', {
      body: { type: 'note', text: 'hello world' },
    });
    expect(event.status).toBe(201);
    expect(event.body.data.world.events.at(-1)).toMatchObject({ type: 'note', text: 'hello world' });

    await expect(call('POST', '/api/v1/moho/world/schedule/{schedule_id}/trust', {
      params: { schedule_id: 'x' },
      body: { trust: 'bogus' },
    })).rejects.toMatchObject({ status: 400 });
  });
});
