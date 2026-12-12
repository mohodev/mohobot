import { describe, expect, it, vi } from 'vitest';

import { createImSendCapability, type ImSendTargetBot } from './im-send.js';
import type { Gateway } from '../platform/types.js';

function gateway(overrides: Partial<Gateway> = {}): Gateway {
  return {
    botId: 'main',
    platform: 'discord',
    name: 'gateway:discord:main',
    start: async () => {},
    stop: async () => {},
    typing: async () => {},
    status: () => ({ connected: true, ping: 1, reconnects: 0 }),
    send: vi.fn(async () => ({ status: 'delivered' as const, messageId: 'msg-1' })),
    resolveDmChannel: vi.fn(async () => 'dm-chan-1'),
    ...overrides,
  } as Gateway;
}

const bot = (overrides: Partial<ImSendTargetBot> = {}): ImSendTargetBot => ({
  id: 'main',
  running: true,
  gateway: gateway(),
  ...overrides,
});

const group = { botId: 'main', kind: 'group' as const, targetId: '123456', content: 'hello' };

describe('createImSendCapability', () => {
  it('delivers to a group channel with mentions suppressed and reports message id', async () => {
    const gw = gateway();
    const send = createImSendCapability(() => [bot({ gateway: gw })]);
    const res = await send(group);
    expect(res).toEqual({
      applied: true, delivered: true, bot_id: 'main', platform: 'discord',
      channel_id: '123456', message_id: 'msg-1',
    });
    expect(gw.send).toHaveBeenCalledWith({
      channelId: '123456', content: 'hello', suppressMentions: true,
    });
  });

  it('resolves a DM channel for friend messages before sending', async () => {
    const gw = gateway();
    const send = createImSendCapability(() => [bot({ gateway: gw })]);
    const res = await send({ ...group, kind: 'friend', targetId: '987654' });
    expect(res).toMatchObject({ applied: true, channel_id: 'dm-chan-1' });
    expect(gw.resolveDmChannel).toHaveBeenCalledWith('987654');
    expect(gw.send).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'dm-chan-1' }));
  });

  it('reports bot_not_found / bot_offline / platform_unsupported without sending', async () => {
    const gw = gateway();
    const send = createImSendCapability(() => [bot({ gateway: gw })]);
    expect(await send({ ...group, botId: 'ghost' }))
      .toMatchObject({ applied: false, delivered: false, code: 'bot_not_found' });

    const stopped = createImSendCapability(() => [bot({ running: false, gateway: gw })]);
    expect(await stopped(group)).toMatchObject({ code: 'bot_offline', delivered: false });

    const disconnected = createImSendCapability(() => [bot({
      gateway: gateway({ status: () => ({ connected: false, ping: -1, reconnects: 2 }) }),
    })]);
    expect(await disconnected(group)).toMatchObject({ code: 'bot_offline' });

    const consoleBot = createImSendCapability(() => [bot({
      gateway: gateway({ platform: 'console' }),
    })]);
    expect(await consoleBot(group))
      .toMatchObject({ code: 'platform_unsupported', platform: 'console', delivered: false });
    expect(gw.send).not.toHaveBeenCalled();
  });

  it('classifies Discord rejections: unknown channel, missing permissions, closed DM', async () => {
    const unknownChannel = createImSendCapability(() => [bot({
      gateway: gateway({
        send: vi.fn(async () => ({ status: 'rejected' as const, error: 'Unknown Channel', code: 10003 })),
      }),
    })]);
    expect(await unknownChannel(group))
      .toMatchObject({ applied: false, delivered: false, code: 'channel_not_found' });

    const noPerms = createImSendCapability(() => [bot({
      gateway: gateway({
        send: vi.fn(async () => ({ status: 'rejected' as const, error: 'Missing Permissions', code: 50013 })),
      }),
    })]);
    expect(await noPerms(group)).toMatchObject({ code: 'permission_denied', delivered: false });

    const dmClosed = createImSendCapability(() => [bot({
      gateway: gateway({
        resolveDmChannel: vi.fn(async () => {
          throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007 });
        }),
      }),
    })]);
    expect(await dmClosed({ ...group, kind: 'friend', targetId: '987654' }))
      .toMatchObject({ code: 'dm_unavailable', delivered: false });

    const unknownUser = createImSendCapability(() => [bot({
      gateway: gateway({
        resolveDmChannel: vi.fn(async () => {
          throw Object.assign(new Error('Unknown User'), { code: 10013 });
        }),
      }),
    })]);
    expect(await unknownUser({ ...group, kind: 'friend', targetId: '987654' }))
      .toMatchObject({ code: 'user_not_found', delivered: false });
  });

  it('never claims delivery on unknown outcomes', async () => {
    const unknown = createImSendCapability(() => [bot({
      gateway: gateway({
        send: vi.fn(async () => ({ status: 'unknown' as const, error: 'socket hang up' })),
      }),
    })]);
    expect(await unknown(group))
      .toMatchObject({ applied: false, delivered: 'unknown', code: 'delivery_unknown' });

    const throwing = createImSendCapability(() => [bot({
      gateway: gateway({
        send: vi.fn(async () => { throw new Error('boom'); }),
      }),
    })]);
    expect(await throwing(group))
      .toMatchObject({ applied: false, delivered: 'unknown', code: 'delivery_unknown' });
  });
});
