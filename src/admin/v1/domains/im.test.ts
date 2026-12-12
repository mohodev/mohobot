import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { resetImSendRateLimitForTests, routes as imRoutes } from './im.js';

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

const delivered = () => vi.fn(async (input: Rec) => ({
  applied: true,
  delivered: true,
  bot_id: input.botId,
  platform: 'discord',
  channel_id: input.kind === 'friend' ? 'dm-chan-1' : input.targetId,
  message_id: 'msg-1',
}));

const sendCtx = (overrides: Rec = {}): Rec => ({
  deps: { snapshots: () => [bot()], sendImMessage: delivered() },
  body: { umo: 'main:GroupMessage:123456', message: 'hello' },
  ...overrides,
});

describe('v1 im domain', () => {
  beforeEach(() => resetImSendRateLimitForTests());

  it('registers im/bots real and im/messages real impact+confirmation', () => {
    const table = (imRoutes as unknown as Rec[]).map(
      (r) => `${r.method} ${r.path} ${r.permission} ${r.risk} ${r.confirmation} ${r.status}`,
    ).sort();
    expect(table).toEqual([
      'GET /api/v1/im/bots chat.read read false real',
      'POST /api/v1/im/messages chat.write impact true real',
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

  it('im/messages delivers a group message through the capability', async () => {
    const capability = delivered();
    const res = await call(imRoutes, 'POST', '/api/v1/im/messages', sendCtx({
      deps: { snapshots: () => [bot()], sendImMessage: capability },
    }));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      applied: true, delivered: true, platform: 'discord', bot_id: 'main',
      channel_id: '123456', message_id: 'msg-1', mentions_suppressed: true,
    });
    expect(capability).toHaveBeenCalledWith({
      botId: 'main', kind: 'group', targetId: '123456', content: 'hello',
    });
  });

  it('im/messages sends DMs and text parts, and resolves the discord head', async () => {
    const capability = delivered();
    const dm = await call(imRoutes, 'POST', '/api/v1/im/messages', {
      deps: { snapshots: () => [bot()], sendImMessage: capability },
      body: {
        umo: 'discord:FriendMessage:987654',
        message: [{ type: 'plain', text: 'hi ' }, { type: 'text', text: 'there' }],
      },
    });
    expect(dm.status).toBe(200);
    expect(dm.body.data).toMatchObject({ bot_id: 'main', channel_id: 'dm-chan-1' });
    expect(capability).toHaveBeenCalledWith({
      botId: 'main', kind: 'friend', targetId: '987654', content: 'hi there',
    });
  });

  it('im/messages refuses offline, unknown, ambiguous and non-Discord bots without sending', async () => {
    const capability = delivered();
    const offline = await call(imRoutes, 'POST', '/api/v1/im/messages', {
      deps: { snapshots: () => [bot({ running: false })], sendImMessage: capability },
      body: { umo: 'main:GroupMessage:123456', message: 'hello' },
    });
    expect(offline.status).toBe(409);
    expect(offline.body.data).toMatchObject({ code: 'bot_offline', delivered: false });

    const disconnected = await call(imRoutes, 'POST', '/api/v1/im/messages', {
      deps: {
        snapshots: () => [bot({ gateway: { connected: false, ping: -1, reconnects: 1 } })],
        sendImMessage: capability,
      },
      body: { umo: 'main:GroupMessage:123456', message: 'hello' },
    });
    expect(disconnected.status).toBe(409);
    expect(disconnected.body.data.code).toBe('bot_offline');

    const unknown = await call(imRoutes, 'POST', '/api/v1/im/messages', {
      deps: { snapshots: () => [bot()], sendImMessage: capability },
      body: { umo: 'ghost:GroupMessage:123456', message: 'hello' },
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.data.code).toBe('bot_not_found');

    const ambiguous = await call(imRoutes, 'POST', '/api/v1/im/messages', {
      deps: { snapshots: () => [bot(), bot({ id: 'second' })], sendImMessage: capability },
      body: { umo: 'discord:GroupMessage:123456', message: 'hello' },
    });
    expect(ambiguous.status).toBe(400);
    expect(ambiguous.body.data).toMatchObject({ code: 'AMBIGUOUS_BOT', bots: ['main', 'second'] });

    const consoleBot = await call(imRoutes, 'POST', '/api/v1/im/messages', {
      deps: { snapshots: () => [bot({ adapter: 'console' })], sendImMessage: capability },
      body: { umo: 'main:GroupMessage:123456', message: 'hello' },
    });
    expect(consoleBot.status).toBe(409);
    expect(consoleBot.body.data).toMatchObject({ code: 'platform_unsupported', platform: 'console' });

    expect(capability).not.toHaveBeenCalled();
  });

  it('im/messages maps capability failures to honest error statuses', async () => {
    const failing = (code: string, deliveredValue: unknown = false) => vi.fn(async () => ({
      applied: false, delivered: deliveredValue, code, message: code,
      bot_id: 'main', platform: 'discord', channel_id: '123456',
    }));
    const cases: Array<[string, number]> = [
      ['channel_not_found', 404],
      ['user_not_found', 404],
      ['permission_denied', 403],
      ['dm_unavailable', 409],
      ['bot_offline', 409],
      ['delivery_rejected', 502],
    ];
    for (const [code, status] of cases) {
      const res = await call(imRoutes, 'POST', '/api/v1/im/messages', sendCtx({
        deps: { snapshots: () => [bot()], sendImMessage: failing(code) },
      }));
      expect(res.status, code).toBe(status);
      expect(res.body.data).toMatchObject({ code, applied: false, delivered: false });
    }

    const unknown = await call(imRoutes, 'POST', '/api/v1/im/messages', sendCtx({
      deps: { snapshots: () => [bot()], sendImMessage: failing('delivery_unknown', 'unknown') },
    }));
    expect(unknown.status).toBe(502);
    expect(unknown.body.data.delivered).toBe('unknown');
  });

  it('im/messages without a wired capability is explicit unavailable, never delivered', async () => {
    const res = await call(imRoutes, 'POST', '/api/v1/im/messages', {
      deps: { snapshots: () => [bot()] },
      body: { umo: 'main:GroupMessage:123456', message: 'hello' },
    });
    expect(res.status).toBe(409);
    expect(res.body.data).toMatchObject({
      code: 'IM_SEND_UNAVAILABLE', applied: false, delivered: false,
    });
  });

  it('im/messages validates shape, parts and length before sending', async () => {
    const capability = delivered();
    const deps = { snapshots: () => [bot()], sendImMessage: capability };
    const bad: Rec[] = [
      { umo: 'nonsense', message: 'hello' },
      { umo: 'main:ChannelMessage:123456', message: 'hello' },
      { umo: 'main:GroupMessage:chan-1', message: 'hello' },
      { umo: 'main:GroupMessage:123456', message: '  ' },
      { umo: 'main:GroupMessage:123456', message: 'x'.repeat(4001) },
      { umo: 'main:GroupMessage:123456', message: [{ type: 'image', url: 'https://x/y.png' }] },
    ];
    for (const body of bad) {
      const res = await call(imRoutes, 'POST', '/api/v1/im/messages', { deps, body });
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect(capability).not.toHaveBeenCalled();
  });

  it('im/messages rate-limits bursts per principal and bot', async () => {
    const capability = delivered();
    const ctx = sendCtx({
      deps: { snapshots: () => [bot()], sendImMessage: capability },
      principal: { id: 'admin-1' },
    });
    for (let i = 0; i < 10; i += 1) {
      const res = await call(imRoutes, 'POST', '/api/v1/im/messages', ctx);
      expect(res.status).toBe(200);
    }
    const limited = await call(imRoutes, 'POST', '/api/v1/im/messages', ctx);
    expect(limited.status).toBe(429);
    expect(limited.body.data).toMatchObject({ code: 'RATE_LIMITED', delivered: false });
    expect(capability).toHaveBeenCalledTimes(10);
  });
});
