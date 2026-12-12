import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventBus } from '../core/event.js';
import { createNullLogger } from '../core/logger.js';
import { createRegistries } from '../core/registries.js';
import {
  AIConfigSchema,
  BotConfigSchema,
  MemoryConfigSchema,
  MediaConfigSchema,
  SessionConfigSchema,
  type ResolvedBotConfig,
} from '../config/schema.js';
import type { MohoMessage } from '../core/types.js';
import { PluginManager } from './manager.js';
import {
  ViewActionService,
  type ViewKvStorage,
} from './view-actions.js';

function counterHandler() {
  return {
    name: 'board',
    onAction: ({ state, data }: { state: Record<string, unknown>; data: Record<string, unknown> }) => ({
      data: { count: (typeof state.count === 'number' ? state.count : 0) + (typeof data.by === 'number' ? data.by : 1) },
    }),
  };
}

describe('ViewActionService', () => {
  it('executes an action, advances revision, and replays the receipt', async () => {
    const service = new ViewActionService();
    service.register('demo', counterHandler(), { owner: Symbol('o') });
    const instance = await service.createInstance({
      pluginId: 'demo', viewName: 'board', data: { count: 1 }, creator: 'u1', sessionId: 's1',
    });
    expect(instance.revision).toBe(1);
    expect(instance.creator).toBe('u1');

    const outcome = await service.executeAction({
      viewId: instance.id, actionId: 'inc', interactionId: 'i1',
      expectedRevision: 1, data: { by: 2 }, principal: { id: 'admin-1', role: 'admin' },
    });
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') throw new Error('unreachable');
    expect(outcome.replayed).toBe(false);
    expect(outcome.receipt.snapshot).toEqual({ data: { count: 3 }, revision: 2 });
    expect(outcome.receipt.error).toBeNull();
    expect(outcome.receipt.principalId).toBe('admin-1');

    // Same interaction replays instead of executing twice.
    const replay = await service.executeAction({
      viewId: instance.id, actionId: 'inc', interactionId: 'i1',
      expectedRevision: 1, data: { by: 2 },
    });
    expect(replay.kind).toBe('ok');
    if (replay.kind !== 'ok') throw new Error('unreachable');
    expect(replay.replayed).toBe(true);
    expect(replay.receipt.snapshot.revision).toBe(2);
    expect((await service.getInstance(instance.id))?.revision).toBe(2);

    // Outcome read path.
    expect((await service.getReceipt(instance.id, 'i1'))?.snapshot.data).toEqual({ count: 3 });
    expect(await service.getReceipt(instance.id, 'nope')).toBeUndefined();
  });

  it('revision conflict returns the current snapshot without executing', async () => {
    const service = new ViewActionService();
    let calls = 0;
    service.register('demo', {
      name: 'board',
      onAction: () => { calls += 1; return { data: { count: 99 } }; },
    }, { owner: Symbol('o') });
    const instance = await service.createInstance({ pluginId: 'demo', viewName: 'board', data: { count: 1 } });
    const outcome = await service.executeAction({
      viewId: instance.id, actionId: 'inc', interactionId: 'i1', expectedRevision: 7, data: {},
    });
    expect(outcome).toEqual({ kind: 'conflict', snapshot: { data: { count: 1 }, revision: 1 } });
    expect(calls).toBe(0);
    expect(await service.getReceipt(instance.id, 'i1')).toBeUndefined();
  });

  it('unknown instance and missing handler are explicit outcomes', async () => {
    const service = new ViewActionService();
    expect(await service.executeAction({
      viewId: 'view-missing', actionId: 'x', interactionId: 'i1', expectedRevision: 1, data: {},
    })).toEqual({ kind: 'not_found' });

    const instance = await service.createInstance({ pluginId: 'demo', viewName: 'board' });
    const outcome = await service.executeAction({
      viewId: instance.id, actionId: 'x', interactionId: 'i2', expectedRevision: 1, data: {},
    });
    expect(outcome.kind).toBe('no_handler');
  });

  it('handler exception is isolated into an error receipt, revision untouched', async () => {
    const service = new ViewActionService();
    service.register('demo', {
      name: 'board',
      onAction: () => { throw new Error('boom'); },
    }, { owner: Symbol('o') });
    const instance = await service.createInstance({ pluginId: 'demo', viewName: 'board', data: { count: 1 } });
    const outcome = await service.executeAction({
      viewId: instance.id, actionId: 'x', interactionId: 'i1', expectedRevision: 1, data: {},
    });
    expect(outcome.kind).toBe('handler_error');
    if (outcome.kind !== 'handler_error') throw new Error('unreachable');
    expect(outcome.receipt.error).toEqual({ code: 'VIEW_ACTION_FAILED', message: 'boom' });
    expect(outcome.receipt.snapshot).toEqual({ data: { count: 1 }, revision: 1 });
    expect((await service.getInstance(instance.id))?.revision).toBe(1);
  });

  it('handler timeout is isolated and aborts the handler signal', async () => {
    const service = new ViewActionService();
    let aborted = false;
    service.register('demo', {
      name: 'board',
      onAction: ({ signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; });
        setTimeout(() => resolve({ data: { late: true } }), 200);
      }),
    }, { owner: Symbol('o'), timeoutMs: 20 });
    const instance = await service.createInstance({ pluginId: 'demo', viewName: 'board' });
    const outcome = await service.executeAction({
      viewId: instance.id, actionId: 'x', interactionId: 'i1', expectedRevision: 1, data: {},
    });
    expect(outcome.kind).toBe('handler_error');
    if (outcome.kind !== 'handler_error') throw new Error('unreachable');
    expect(outcome.receipt.error?.code).toBe('VIEW_ACTION_TIMEOUT');
    expect(aborted).toBe(true);
    expect((await service.getInstance(instance.id))?.revision).toBe(1);
  });

  it('manifest misalignment and invalid names are rejected at register time', () => {
    const service = new ViewActionService();
    expect(() => service.register('demo', counterHandler(), {
      owner: Symbol('o'), manifestPages: ['other'],
    })).toThrow(/manifest pages declare only: other/);
    expect(() => service.register('demo', { name: '../evil', onAction: () => {} }, {
      owner: Symbol('o'),
    })).toThrow(/invalid view name/);
    expect(service.hasHandler('demo', 'board')).toBe(false);
  });

  it('unregisterOwner reaps only that lifecycle handlers', async () => {
    const service = new ViewActionService();
    const ownerA = Symbol('a');
    service.register('demo', counterHandler(), { owner: ownerA, botId: 'bot-a' });
    service.register('demo', counterHandler(), { owner: Symbol('b'), botId: 'bot-b' });
    expect(service.unregisterOwner(ownerA)).toBe(1);
    // The other bot registration still serves.
    expect(service.hasHandler('demo', 'board')).toBe(true);
  });

  it('handler receives principal id/role only, no admin context', async () => {
    const service = new ViewActionService();
    let seen: unknown;
    service.register('demo', {
      name: 'board',
      onAction: (ctx) => { seen = ctx.principal; return { data: {} }; },
    }, { owner: Symbol('o') });
    const instance = await service.createInstance({ pluginId: 'demo', viewName: 'board' });
    await service.executeAction({
      viewId: instance.id, actionId: 'x', interactionId: 'i1', expectedRevision: 1,
      data: {}, principal: { id: 'u9', role: 'viewer' },
    });
    expect(seen).toEqual({ id: 'u9', role: 'viewer' });
  });

  it('oversize handler state becomes an error receipt, not stored state', async () => {
    const service = new ViewActionService();
    service.register('demo', {
      name: 'board',
      onAction: () => ({ data: { blob: 'x'.repeat(300 * 1024) } }),
    }, { owner: Symbol('o') });
    const instance = await service.createInstance({ pluginId: 'demo', viewName: 'board', data: { ok: true } });
    const outcome = await service.executeAction({
      viewId: instance.id, actionId: 'x', interactionId: 'i1', expectedRevision: 1, data: {},
    });
    expect(outcome.kind).toBe('handler_error');
    expect((await service.getInstance(instance.id))?.data).toEqual({ ok: true });
  });

  it('instances and receipts persist through attached KV storage', async () => {
    const rows = new Map<string, unknown>();
    const kv: ViewKvStorage = {
      async get(key) { return rows.get(key) as never; },
      async save(key, value) { rows.set(key, JSON.parse(JSON.stringify(value))); },
      async delete(key) { rows.delete(key); },
    };
    const first = new ViewActionService();
    first.attachStorage(kv);
    first.register('demo', counterHandler(), { owner: Symbol('o') });
    const instance = await first.createInstance({ pluginId: 'demo', viewName: 'board', data: { count: 1 } });
    await first.executeAction({
      viewId: instance.id, actionId: 'inc', interactionId: 'i1', expectedRevision: 1, data: { by: 4 },
    });

    // Fresh process: same storage, handler re-registered by plugin load.
    const second = new ViewActionService();
    second.attachStorage(kv);
    second.register('demo', counterHandler(), { owner: Symbol('o2') });
    expect((await second.getInstance(instance.id))?.data).toEqual({ count: 5 });
    expect((await second.getReceipt(instance.id, 'i1'))?.snapshot.revision).toBe(2);
    const outcome = await second.executeAction({
      viewId: instance.id, actionId: 'inc', interactionId: 'i2', expectedRevision: 2, data: {},
    });
    expect(outcome.kind).toBe('ok');
  });
});

function makeBotConfig(): ResolvedBotConfig {
  const base = BotConfigSchema.parse({ id: 'main' });
  return {
    ...base,
    ai: AIConfigSchema.parse(base.ai),
    session: SessionConfigSchema.parse(base.session),
    memory: MemoryConfigSchema.parse(base.memory),
    media: (() => { const media = MediaConfigSchema.parse(base.media); return { ...media, vision: { ...media.vision, apiKey: '' }, ocr: { ...media.ocr, apiKey: '' } }; })(),
  };
}

function makeMessage(content: string): MohoMessage {
  return {
    id: 'm1', platform: 'console', botId: 'main',
    channel: { id: 'c1', dm: true },
    author: { id: 'u1', username: 'tester', bot: false },
    content, mentionsBot: true, attachments: [], createdAt: Date.now(),
  };
}

describe('PluginManager view registration lifecycle', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-view-plugins-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function writePlugin(id: string, source: string, manifest: Record<string, unknown>): Promise<void> {
    const pdir = path.join(dir, id);
    await fs.mkdir(pdir, { recursive: true });
    await fs.writeFile(path.join(pdir, 'index.ts'), source, 'utf8');
    await fs.writeFile(path.join(pdir, 'plugin.json'), JSON.stringify(manifest), 'utf8');
  }

  function makeManager(service: ViewActionService): PluginManager {
    return new PluginManager({
      dir,
      logger: createNullLogger(),
      events: new EventBus(),
      hookTimeoutMs: 500,
      maxErrors: 2,
      allow: [],
      deny: [],
      send: async () => {},
      botConfig: makeBotConfig(),
      registries: createRegistries(),
      viewActions: service,
    });
  }

  it('registers on load, emits a view part from onMessage, reaps on unload', async () => {
    await writePlugin('boardy', `
      export default {
        name: 'boardy',
        onLoad(ctx) {
          ctx.views.register({
            name: 'board',
            onAction: ({ state }) => ({ data: { count: (state.count ?? 0) + 1 } }),
          });
        },
        async onMessage(message, ctx) {
          if (message.content !== 'board') return;
          const part = await ctx.views.create('board', {
            data: { count: 0 }, creator: message.author.id, sessionId: message.channel.id,
          });
          return { views: [part], stop: true };
        },
      };`, { name: 'boardy', version: '1.0.0', pages: [{ name: 'board', title: 'Board' }] });

    const service = new ViewActionService();
    const pm = makeManager(service);
    await pm.loadAll();
    expect(pm.list()[0]?.state).toBe('loaded');
    expect(service.hasHandler('boardy', 'board', 'main')).toBe(true);

    const hook = await pm.runMessageHooks(makeMessage('board'));
    expect(hook.views).toHaveLength(1);
    const part = hook.views![0]!;
    expect(part).toMatchObject({
      type: 'view', plugin_name: 'boardy', name: 'board', title: 'Board',
      target: 'chat_message', data: { count: 0 }, revision: 1,
    });

    const outcome = await service.executeAction({
      viewId: part.id, actionId: 'inc', interactionId: 'i1', expectedRevision: 1, data: {},
    });
    expect(outcome.kind).toBe('ok');

    await pm.unload('boardy');
    expect(service.hasHandler('boardy', 'board', 'main')).toBe(false);
    const after = await service.executeAction({
      viewId: part.id, actionId: 'inc', interactionId: 'i2', expectedRevision: 2, data: {},
    });
    expect(after.kind).toBe('no_handler');
  });

  it('manifest-misaligned handler fails the plugin load, isolated', async () => {
    await writePlugin('misaligned', `
      export default {
        name: 'misaligned',
        onLoad(ctx) {
          ctx.views.register({ name: 'nope', onAction: () => ({ data: {} }) });
        },
      };`, { name: 'misaligned', version: '1.0.0', pages: [{ name: 'board' }] });

    const service = new ViewActionService();
    const pm = makeManager(service);
    await pm.loadAll();
    expect(pm.list()).toHaveLength(0);
    expect(service.hasHandler('misaligned', 'nope')).toBe(false);
  });

  it('disable() reaps view handlers', async () => {
    await writePlugin('boardy', `
      export default {
        name: 'boardy',
        onLoad(ctx) {
          ctx.views.register({ name: 'board', onAction: () => ({ data: {} }) });
        },
      };`, { name: 'boardy', version: '1.0.0', pages: [{ name: 'board' }] });

    const service = new ViewActionService();
    const pm = makeManager(service);
    await pm.loadAll();
    expect(service.hasHandler('boardy', 'board')).toBe(true);
    pm.disable('boardy', 'test');
    expect(service.hasHandler('boardy', 'board')).toBe(false);
  });
});
