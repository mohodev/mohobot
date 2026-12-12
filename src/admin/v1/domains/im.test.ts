import { describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes as imRoutes } from './im.js';

type Rec = Record<string, any>;

function finder(routes: unknown) {
  return (method: string, pathName: string): Rec => {
    const found = (routes as Rec[]).find((r) => r.method === method && r.path === pathName);
    if (!found) throw new Error(`route not registered: ${method} ${pathName}`);
    return found;
  };
}

async function call(routes: unknown, method: string, pathName: string, ctx: Rec): Promise<Rec> {
  return finder(routes)(method, pathName).handler({
    params: {}, query: new URLSearchParams(), body: {}, ...ctx,
  });
}

const bot = (overrides: Rec = {}): Rec => ({
  id: 'main',
  name: 'Main Bot',
  running: true,
  adapter: 'discord',
  model: 'mock-model',
  provider: 'mock',
  gateway: { connected: true, ping: 1, reconnects: 0 },
  sessions: 3,
  plugins: [],
  pipeline: { handled: 0, replied: 0, skipped: 0, aiFailures: 0, rateLimited: 0 },
  ...overrides,
});

describe('v1 im domain', () => {
  it('registers im/bots real and im/messages degraded with original metadata', () => {
    const table = (imRoutes as unknown as Rec[]).map(
      (r) => `${r.method} ${r.path} ${r.permission} ${r.risk} ${r.confirmation} ${r.status}`,
    ).sort();
    expect(table).toEqual([
      'GET /api/v1/im/bots chat.read read false real',
      'POST /api/v1/im/messages chat.write reversible false degraded',
    ]);
  });

  it('im/bots lists only real running bots', async () => {
    const res = await call(imRoutes, 'GET', '/api/v1/im/bots', {
      deps: { snapshots: () => [bot(), bot({ id: 'stopped', running: false })] },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      expect.objectContaining({
        id: 'main', bot_id: 'main', platform: 'discord', running: true, connected: true,
      }),
    ]);

    const empty = await call(imRoutes, 'GET', '/api/v1/im/bots', {
      deps: { snapshots: () => [] },
    });
    expect(empty.body.data).toEqual([]);
  });

  it('im/messages validates shape then refuses degraded, never delivered', async () => {
    const okShape = await call(imRoutes, 'POST', '/api/v1/im/messages', {
      deps: { snapshots: () => [bot()] },
      body: { umo: 'main:GroupMessage:chan-1', message: 'hello' },
    });
    expect(okShape.status).toBe(409);
    expect(okShape.body.data).toMatchObject({ degraded: true, delivered: false });

    const parts = await call(imRoutes, 'POST', '/api/v1/im/messages', {
      deps: {},
      body: { umo: 'main:FriendMessage:user-1', message: [{ type: 'plain', text: 'hi' }] },
    });
    expect(parts.status).toBe(409);

    const badUmo = await call(imRoutes, 'POST', '/api/v1/im/messages', {
      deps: {}, body: { umo: 'nonsense', message: 'hello' },
    });
    expect(badUmo.status).toBe(400);

    const emptyMessage = await call(imRoutes, 'POST', '/api/v1/im/messages', {
      deps: {}, body: { umo: 'main:GroupMessage:chan-1', message: '  ' },
    });
    expect(emptyMessage.status).toBe(400);
  });
});

