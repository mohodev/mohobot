import { describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './agent-configs.js';
import type { ConfigKv } from './config-store.js';

type Rec = Record<string, any>;

class FakeKv implements ConfigKv {
  readonly rows = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    const value = this.rows.get(key);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }
  async save<T>(key: string, value: T): Promise<void> {
    this.rows.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<void> {
    this.rows.delete(key);
  }
  async query<T>(filter: { prefix?: string }): Promise<Array<{ key: string; value: T }>> {
    return [...this.rows.entries()]
      .filter(([key]) => !filter.prefix || key.startsWith(filter.prefix))
      .map(([key, value]) => ({ key, value: structuredClone(value) as T }));
  }
}

function route(method: string, pathName: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === pathName);
  if (!found) throw new Error(`route not registered: ${method} ${pathName}`);
  return found;
}

async function call(method: string, pathName: string, ctx: Rec): Promise<Rec> {
  return route(method, pathName).handler({ params: {}, query: new URLSearchParams(), body: {}, ...ctx });
}

const bot = (overrides: Rec = {}): Rec => ({
  id: 'main',
  name: 'Main Bot',
  running: true,
  adapter: 'discord',
  model: 'mock-model',
  provider: 'mock',
  gateway: { connected: true, ping: 1, reconnects: 0 },
  sessions: 2,
  plugins: [],
  pipeline: { handled: 0, replied: 0, skipped: 0, aiFailures: 0, rateLimited: 0 },
  ...overrides,
});

describe('v1 agent-configs domain', () => {
  it('registers the 5 agent-config routes + agent-runtimes with degraded-all metadata', () => {
    const table = (routes as unknown as Rec[]).map(
      (r) => `${r.method} ${r.path} ${r.permission} ${r.risk} ${r.confirmation} ${r.status}`,
    ).sort();
    expect(table).toEqual([
      'DELETE /api/v1/agent-configs/{config_id} config.write impact true real',
      'GET /api/v1/agent-configs config.read read false real',
      'GET /api/v1/agent-configs/{config_id} config.read read false real',
      'GET /api/v1/agent-runtimes status.read read false real',
      'POST /api/v1/agent-configs config.write impact true real',
      'PUT /api/v1/agent-configs/{config_id} config.write impact true real',
    ]);
  });

  it('CRUD round-trip in the shared KV, list data is a bare array', async () => {
    const kv = new FakeKv();
    const deps = { storage: kv };

    const empty = await call('GET', '/api/v1/agent-configs', { deps });
    expect(empty.status).toBe(200);
    expect(empty.body.data).toEqual([]);

    const created = await call('POST', '/api/v1/agent-configs', {
      deps,
      body: {
        name: 'helper',
        description: 'sub agent',
        enabled: true,
        runtime: 'astrbot',
        config: { persona: { persona_id: 'p1' }, model: { provider_id: 'prov1' } },
      },
    });
    expect(created.status).toBe(201);
    const id = created.body.data.config_id as string;
    expect(id).toBeTruthy();
    expect(created.body.data).toMatchObject({ name: 'helper', runtime: 'astrbot', enabled: true });
    // Stored in the same SQLite KV as config profiles, own prefix.
    expect([...kv.rows.keys()]).toEqual([`v1-agent-config:${id}`]);

    const listed = await call('GET', '/api/v1/agent-configs', { deps });
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0].config_id).toBe(id);

    const got = await call('GET', '/api/v1/agent-configs/{config_id}', {
      deps, params: { config_id: id },
    });
    expect(got.body.data.name).toBe('helper');

    const updated = await call('PUT', '/api/v1/agent-configs/{config_id}', {
      deps,
      params: { config_id: id },
      body: {
        name: 'helper2', description: '', enabled: false, runtime: 'astrbot',
        config: { persona: { persona_id: '' }, model: { provider_id: '' } },
      },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ name: 'helper2', enabled: false });
    expect(updated.body.data.created_at).toBe(created.body.data.created_at);

    const deleted = await call('DELETE', '/api/v1/agent-configs/{config_id}', {
      deps, params: { config_id: id },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.deleted).toBe(true);
    const after = await call('GET', '/api/v1/agent-configs', { deps });
    expect(after.body.data).toEqual([]);
  });

  it('validation and error paths never fake success', async () => {
    const kv = new FakeKv();
    const deps = { storage: kv };

    const noName = await call('POST', '/api/v1/agent-configs', {
      deps, body: { runtime: 'astrbot', config: {} },
    });
    expect(noName.status).toBe(400);

    const badRuntime = await call('POST', '/api/v1/agent-configs', {
      deps, body: { name: 'x', runtime: 'external-thing', config: {} },
    });
    expect(badRuntime.status).toBe(409);
    expect(badRuntime.body.data.available_runtimes).toEqual(['astrbot']);
    expect(kv.rows.size).toBe(0);

    const badConfig = await call('POST', '/api/v1/agent-configs', {
      deps, body: { name: 'x', runtime: 'astrbot', config: 'nope' },
    });
    expect(badConfig.status).toBe(400);

    await call('POST', '/api/v1/agent-configs', {
      deps, body: { name: 'dup', runtime: 'astrbot', config: {} },
    });
    const dup = await call('POST', '/api/v1/agent-configs', {
      deps, body: { name: 'dup', runtime: 'astrbot', config: {} },
    });
    expect(dup.status).toBe(409);

    const missing = await call('GET', '/api/v1/agent-configs/{config_id}', {
      deps, params: { config_id: 'missing-id' },
    });
    expect(missing.status).toBe(404);
    const missingPut = await call('PUT', '/api/v1/agent-configs/{config_id}', {
      deps, params: { config_id: 'missing-id' },
      body: { name: 'y', runtime: 'astrbot', config: {} },
    });
    expect(missingPut.status).toBe(404);
    const missingDelete = await call('DELETE', '/api/v1/agent-configs/{config_id}', {
      deps, params: { config_id: 'missing-id' },
    });
    expect(missingDelete.status).toBe(404);

    const noStore = await call('GET', '/api/v1/agent-configs', { deps: {} });
    expect(noStore.status).toBe(409);
  });

  it('plaintext secrets are dropped, env placeholders survive', async () => {
    const kv = new FakeKv();
    const deps = { storage: kv };
    const created = await call('POST', '/api/v1/agent-configs', {
      deps,
      body: {
        name: 'secretive',
        runtime: 'astrbot',
        config: {
          api_key: 'plain-text-value',
          nested: { token: '${MY_TOKEN}', keep: 'yes' },
        },
      },
    });
    expect(created.status).toBe(201);
    expect(created.body.data.config.api_key).toBeUndefined();
    expect(created.body.data.config.nested).toEqual({ token: '${MY_TOKEN}', keep: 'yes' });
    const stored = JSON.stringify([...kv.rows.values()]);
    expect(stored).not.toContain('plain-text-value');
  });

  it('delete refuses a config referenced from a config profile', async () => {
    const kv = new FakeKv();
    const deps = { storage: kv };
    const created = await call('POST', '/api/v1/agent-configs', {
      deps, body: { name: 'referenced', runtime: 'astrbot', config: {} },
    });
    const id = created.body.data.config_id as string;
    // A config profile referencing it via the subagents selector.
    await kv.save('v1-config:profile:prof1', {
      id: 'prof1',
      name: 'main-profile',
      config: { subagents: [id] },
      createdAt: 1,
      updatedAt: 1,
    });
    const refused = await call('DELETE', '/api/v1/agent-configs/{config_id}', {
      deps, params: { config_id: id },
    });
    expect(refused.status).toBe(409);
    expect(refused.body.data.references).toEqual([
      { id: 'prof1', name: 'main-profile', type: 'config-profile' },
    ]);
    const still = await call('GET', '/api/v1/agent-configs/{config_id}', {
      deps, params: { config_id: id },
    });
    expect(still.status).toBe(200);
  });

  it('agent-runtimes reports the native runtime only with a running bot', async () => {
    const none = await call('GET', '/api/v1/agent-runtimes', { deps: { snapshots: () => [] } });
    expect(none.body.data).toEqual([]);

    const stopped = await call('GET', '/api/v1/agent-runtimes', {
      deps: { snapshots: () => [bot({ running: false })] },
    });
    expect(stopped.body.data).toEqual([]);

    const running = await call('GET', '/api/v1/agent-runtimes', {
      deps: { snapshots: () => [bot()] },
    });
    expect(running.body.data).toHaveLength(1);
    expect(running.body.data[0].runtime).toBe('astrbot');
    expect(running.body.data[0].config).toEqual({
      persona: { persona_id: '' },
      model: { provider_id: '' },
    });
    expect(running.body.data[0].bots).toEqual([
      expect.objectContaining({ id: 'main', adapter: 'discord', running: true }),
    ]);
  });
});
