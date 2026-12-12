import { describe, expect, it, vi } from 'vitest';

// registry.ts 由框架包提供，尚未落地；defineRoute 在测试里是恒等函数。
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './bots.js';
import { BotControlFacade } from '../../bot-control.js';
import type { BotSnapshot } from '../../../bot/runtime.js';

type Rec = Record<string, any>;

function snapshot(overrides: Partial<BotSnapshot> = {}): BotSnapshot {
  return {
    id: 'main',
    name: 'Main Bot',
    running: true,
    adapter: 'discord',
    model: 'mock-model',
    provider: 'mock',
    gateway: { connected: true, ping: 42, username: 'moho', guilds: 3, reconnects: 1 },
    sessions: 2,
    plugins: [{ id: 'demo', state: 'enabled', errors: 0 }],
    pipeline: { handled: 5, replied: 4, skipped: 1, aiFailures: 0, rateLimited: 0 },
    ...overrides,
  } as BotSnapshot;
}

function route(method: string, path: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === path);
  if (!found) throw new Error(`route not registered: ${method} ${path}`);
  return found;
}

async function call(method: string, path: string, ctx: Rec): Promise<Rec> {
  return route(method, path).handler({ params: {}, query: {}, body: {}, ...ctx });
}

function depsWith(bots: BotSnapshot[], restart?: (botId: string) => Promise<boolean>): Rec {
  const botControl = new BotControlFacade({
    snapshots: () => bots,
    restart: restart ?? (async () => true),
    reloadPlugin: async () => true,
  });
  return { opts: { snapshots: () => bots, botControl } };
}

describe('v1 bots domain', () => {
  it('registers the full generated-client bot surface', () => {
    const keys = (routes as unknown as Rec[]).map((r) => `${r.method} ${r.path}`);
    for (const expected of [
      'GET /api/v1/bots', 'POST /api/v1/bots', 'GET /api/v1/bots/stats',
      'GET /api/v1/bots/by-id', 'PUT /api/v1/bots/by-id', 'DELETE /api/v1/bots/by-id',
      'PATCH /api/v1/bots/enabled', 'POST /api/v1/bots/test',
      'GET /api/v1/bots/{bot_id}', 'PUT /api/v1/bots/{bot_id}', 'DELETE /api/v1/bots/{bot_id}',
      'PATCH /api/v1/bots/{bot_id}/enabled', 'POST /api/v1/bots/{bot_id}/test',
      'GET /api/v1/bot-types', 'POST /api/v1/bot-types/{bot_type}/registration',
    ]) {
      expect(keys).toContain(expected);
    }
  });

  it('write routes carry confirmation+risk per existing policy pattern', () => {
    expect(route('POST', '/api/v1/bots')).toMatchObject({ risk: 'impact', confirmation: true });
    expect(route('DELETE', '/api/v1/bots/by-id')).toMatchObject({ risk: 'dangerous', confirmation: true });
    expect(route('POST', '/api/v1/bots/{bot_id}/restart')).toMatchObject({ risk: 'dangerous', confirmation: true });
    expect(route('POST', '/api/v1/bots/test')).toMatchObject({ risk: 'reversible', confirmation: false });
    expect(route('GET', '/api/v1/bots')).toMatchObject({ risk: 'read', confirmation: false, status: 'real' });
  });

  it('lists real bots with type/enabled filters', async () => {
    const deps = depsWith([snapshot(), snapshot({ id: 'side', running: false, gateway: { connected: false, ping: -1, reconnects: 0 } })]);
    const all = await call('GET', '/api/v1/bots', { deps });
    expect(all.status).toBe(200);
    expect(all.body.data.total).toBe(2);
    expect(all.body.data.bots[0]).toMatchObject({ id: 'main', type: 'discord', enabled: true });
    expect(all.body.data.bots[0].gateway).toMatchObject({ connected: true, ping: 42, username: 'moho' });

    const disabled = await call('GET', '/api/v1/bots', { deps, query: { enabled: 'false' } });
    expect(disabled.body.data.bots.map((b: Rec) => b.id)).toEqual(['side']);
    const none = await call('GET', '/api/v1/bots', { deps, query: { type: 'telegram' } });
    expect(none.body.data.total).toBe(0);
  });

  it('stats and bot-types keep existing real shapes', async () => {
    const deps = depsWith([snapshot()]);
    const stats = await call('GET', '/api/v1/bots/stats', { deps });
    expect(stats.body.data.platforms).toEqual([
      expect.objectContaining({ id: 'main', running: true, connected: true }),
    ]);
    const types = await call('GET', '/api/v1/bot-types', { deps });
    expect(types.body.data.bot_types.map((t: Rec) => t.id)).toEqual(['discord']);
  });

  it('by-id detail: found, missing id 400, unknown 404', async () => {
    const deps = depsWith([snapshot()]);
    const found = await call('GET', '/api/v1/bots/by-id', { deps, query: { bot_id: 'main' } });
    expect(found.body.data.bot.id).toBe('main');
    const byPath = await call('GET', '/api/v1/bots/{bot_id}', { deps, params: { bot_id: 'main' } });
    expect(byPath.body.data.bot.id).toBe('main');
    expect((await call('GET', '/api/v1/bots/by-id', { deps })).status).toBe(400);
    const missing = await call('GET', '/api/v1/bots/by-id', { deps, query: { bot_id: 'nope' } });
    expect(missing.status).toBe(404);
    expect(missing.body.status).toBe('error');
  });

  it('test connection reports real gateway state, never fake ok', async () => {
    const deps = depsWith([
      snapshot(),
      snapshot({ id: 'down', running: false, gateway: { connected: false, ping: -1, reconnects: 2 } }),
    ]);
    const up = await call('POST', '/api/v1/bots/test', { deps, body: { bot_id: 'main' } });
    expect(up.body.data).toMatchObject({ success: true, connected: true, ping: 42, error: null });
    const down = await call('POST', '/api/v1/bots/{bot_id}/test', { deps, params: { bot_id: 'down' } });
    expect(down.body.data.success).toBe(false);
    expect(down.body.data.status).toBe('error');
    expect(down.body.data.error).toBeTruthy();
    expect((await call('POST', '/api/v1/bots/test', { deps, body: { bot_id: 'nope' } })).status).toBe(404);
  });

  it('restart goes through the bot-control facade', async () => {
    const restart = vi.fn(async () => true);
    const deps = depsWith([snapshot()], restart);
    const res = await call('POST', '/api/v1/bots/{bot_id}/restart', { deps, params: { bot_id: 'main' } });
    expect(res.status).toBe(200);
    expect(res.body.data.restarted).toBe(true);
    expect(restart).toHaveBeenCalledWith('main');

    const failing = depsWith([snapshot()], async () => false);
    const failed = await call('POST', '/api/v1/bots/{bot_id}/restart', { deps: failing, params: { bot_id: 'main' } });
    expect(failed.status).toBe(502);
    expect(failed.body.status).toBe('error');
  });

  it('enabled: enable stopped bot restarts it; disable running bot is explicit 409', async () => {
    const restart = vi.fn(async () => true);
    const stopped = snapshot({ running: false, gateway: { connected: false, ping: -1, reconnects: 0 } });
    const deps = depsWith([stopped], restart);
    const enabled = await call('PATCH', '/api/v1/bots/enabled', { deps, body: { bot_id: 'main', enabled: true } });
    expect(enabled.status).toBe(200);
    expect(enabled.body.data.changed).toBe(true);
    expect(restart).toHaveBeenCalledWith('main');

    const already = await call('PATCH', '/api/v1/bots/enabled', { deps: depsWith([snapshot()]), body: { bot_id: 'main', enabled: true } });
    expect(already.body.data.changed).toBe(false);

    const disable = await call('PATCH', '/api/v1/bots/{bot_id}/enabled', {
      deps: depsWith([snapshot()]), params: { bot_id: 'main' }, body: { enabled: false },
    });
    expect(disable.status).toBe(409);
    expect(disable.body.status).toBe('error');

    const invalid = await call('PATCH', '/api/v1/bots/enabled', { deps, body: { bot_id: 'main', enabled: 'yes' } });
    expect(invalid.status).toBe(400);
  });

  it('enabled uses injected setBotEnabled capability when wired', async () => {
    const setBotEnabled = vi.fn(async () => true);
    const deps = { ...depsWith([snapshot()]), setBotEnabled };
    const res = await call('PATCH', '/api/v1/bots/enabled', { deps, body: { bot_id: 'main', enabled: false } });
    expect(res.status).toBe(200);
    expect(setBotEnabled).toHaveBeenCalledWith('main', false);
  });

  it('create/update/delete/registration never fake success', async () => {
    const deps = depsWith([snapshot()]);
    const create = await call('POST', '/api/v1/bots', { deps, body: { type: 'discord', id: 'new' } });
    expect(create.status).toBe(409);
    expect(create.body.status).toBe('error');
    expect((await call('POST', '/api/v1/bots', { deps, body: { type: 'telegram' } })).status).toBe(400);

    const update = await call('PUT', '/api/v1/bots/by-id', { deps, body: { bot_id: 'main', config: {} } });
    expect(update.status).toBe(409);
    expect((await call('PUT', '/api/v1/bots/by-id', { deps, body: { bot_id: 'nope', config: {} } })).status).toBe(404);

    const del = await call('DELETE', '/api/v1/bots/{bot_id}', { deps, params: { bot_id: 'main' } });
    expect(del.status).toBe(409);
    expect(del.body.data).toEqual({});

    const registration = await call('POST', '/api/v1/bot-types/{bot_type}/registration', { deps, params: { bot_type: 'discord' } });
    expect(registration.status).toBe(409);
    expect((await call('POST', '/api/v1/bot-types/{bot_type}/registration', { deps, params: { bot_type: 'qq' } })).status).toBe(404);

    for (const [method, path] of [['POST', '/api/v1/bots'], ['PUT', '/api/v1/bots/by-id'], ['DELETE', '/api/v1/bots/by-id']] as const) {
      expect(route(method, path).status).toBe('degraded');
    }
  });
});
