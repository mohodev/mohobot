import { describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './subagents.js';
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

describe('v1 subagents domain (AstrBot 4.28 single-document config)', () => {
  it('registers config GET/PUT degraded (no executor) + available-tools real', () => {
    const table = (routes as unknown as Rec[]).map(
      (r) => `${r.method} ${r.path} ${r.permission} ${r.risk} ${r.confirmation} ${r.status}`,
    ).sort();
    expect(table).toEqual([
      'GET /api/v1/subagents/available-tools config.read read false real',
      'GET /api/v1/subagents/config config.read read false degraded',
      'PUT /api/v1/subagents/config config.write impact true degraded',
    ]);
  });

  it('PUT persists the document, GET reads it back, agents sync to agent-configs', async () => {
    const kv = new FakeKv();
    const deps = { storage: kv };
    const empty = await call('GET', '/api/v1/subagents/config', { deps });
    expect(empty.status).toBe(200);
    expect(empty.body.data).toMatchObject({
      main_enable: false, enable: false, remove_main_duplicate_tools: false,
      agents: [], degraded: true, applied: false,
    });

    const put = await call('PUT', '/api/v1/subagents/config', {
      deps,
      body: {
        main_enable: true,
        enable: true,
        remove_main_duplicate_tools: true,
        agents: [
          { name: 'researcher', description: 'looks things up', persona_id: 'p1', provider_id: 'prov1', tools: ['search_song'], api_key: 'plaintext-secret' },
          { name: 'writer', enabled: false },
        ],
      },
    });
    expect(put.status).toBe(200);
    expect(put.body.data).toMatchObject({
      main_enable: true, enable: true, remove_main_duplicate_tools: true,
      degraded: true, applied: false,
    });
    expect(put.body.data.agents).toHaveLength(2);
    // Plaintext secret never persists or echoes.
    expect(JSON.stringify(put.body)).not.toContain('plaintext-secret');
    expect(JSON.stringify([...kv.rows.values()])).not.toContain('plaintext-secret');

    const got = await call('GET', '/api/v1/subagents/config', { deps });
    expect(got.body.data.agents.map((a: Rec) => a.name)).toEqual(['researcher', 'writer']);
    expect(got.body.data.updated_at).toBeTruthy();

    // Synced into agent-configs records for the existing UI/selector.
    const synced = kv.rows.get('v1-agent-config:subagent-researcher') as Rec;
    expect(synced).toMatchObject({ name: 'researcher', enabled: true, runtime: 'astrbot' });
    expect(synced.config).toMatchObject({
      source: 'subagents-config',
      persona: { persona_id: 'p1' },
      model: { provider_id: 'prov1' },
      tools: ['search_song'],
    });
    expect((kv.rows.get('v1-agent-config:subagent-writer') as Rec).enabled).toBe(false);

    // Removing an agent from the document removes only the synced record.
    await kv.save('v1-agent-config:manual', {
      config_id: 'manual', name: 'manual', description: '', enabled: true,
      runtime: 'astrbot', config: {}, created_at: 1, updated_at: 1,
    });
    const put2 = await call('PUT', '/api/v1/subagents/config', {
      deps, body: { agents: [{ name: 'researcher' }] },
    });
    expect(put2.body.data.main_enable).toBe(true); // omitted fields keep current values
    expect(kv.rows.has('v1-agent-config:subagent-writer')).toBe(false);
    expect(kv.rows.has('v1-agent-config:manual')).toBe(true);
  });

  it('GET derives agents from pre-existing agent-configs when no document stored', async () => {
    const kv = new FakeKv();
    await kv.save('v1-agent-config:abc', {
      config_id: 'abc', name: 'helper', description: 'd', enabled: true,
      runtime: 'astrbot',
      config: { persona: { persona_id: 'p9' }, model: { provider_id: 'prov9' } },
      created_at: 1, updated_at: 2,
    });
    const got = await call('GET', '/api/v1/subagents/config', { deps: { storage: kv } });
    expect(got.body.data.agents).toEqual([
      expect.objectContaining({ name: 'helper', persona_id: 'p9', provider_id: 'prov9', config_id: 'abc' }),
    ]);
  });

  it('validates shape: non-boolean flags, nameless/duplicate agents', async () => {
    const deps = { storage: new FakeKv() };
    expect((await call('PUT', '/api/v1/subagents/config', { deps, body: { enable: 'yes' } })).status).toBe(400);
    expect((await call('PUT', '/api/v1/subagents/config', { deps, body: { agents: [{ description: 'x' }] } })).status).toBe(400);
    expect((await call('PUT', '/api/v1/subagents/config', {
      deps, body: { agents: [{ name: 'a' }, { name: 'a' }] },
    })).status).toBe(400);
    expect((await call('PUT', '/api/v1/subagents/config', { deps, body: { agents: 'a' } })).status).toBe(400);
  });

  it('available-tools returns the real tool catalogue', async () => {
    const deps = { storage: new FakeKv() };
    const res = await call('GET', '/api/v1/subagents/available-tools', { deps });
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBeGreaterThan(0);
    expect(res.body.data.tools).toHaveLength(res.body.data.total);
    const names = res.body.data.tools.map((t: Rec) => t.name);
    expect(names).toContain('search_song');
    for (const tool of res.body.data.tools) {
      expect(tool.id).toBeTruthy();
      expect(typeof tool.active).toBe('boolean');
    }
  });
});
