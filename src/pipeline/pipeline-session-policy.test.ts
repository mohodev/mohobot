/**
 * AstrBot session policy consumption in the formal pipeline:
 * id_blacklist, provider_settings.enable, rate_limit, unique_session
 * scope and per-session disabled plugins.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AIConfigSchema, BotConfigSchema, MediaConfigSchema, MemoryConfigSchema, SessionConfigSchema } from '../config/schema.js';
import { EventBus } from '../core/event.js';
import { createNullLogger } from '../core/logger.js';
import type { ChatMessage, MohoMessage, OutboundMessage } from '../core/types.js';
import type { SessionKeyInput, SessionManagerLike } from '../session/types.js';
import { MessagePipeline } from './pipeline.js';
import type { SessionPolicy } from './session-policy.js';
import { TopicBuffer } from './topic-buffer.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

let counter = 0;
function policy(overrides: Partial<SessionPolicy> = {}): SessionPolicy {
  return {
    umo: 'main:GroupMessage:chan-1',
    profileId: 'p1',
    profileSource: 'config-route',
    providerDisabled: false,
    idBlacklist: [],
    disabledPlugins: [],
    pluginSetRestricted: false,
    pluginSet: [],
    sessionEnabled: true,
    llmEnabled: true,
    ttsEnabled: true,
    ...overrides,
  };
}

async function harness(
  sessionPolicy: (m: MohoMessage) => Promise<SessionPolicy | undefined>,
  sessionChatProvider?: (providerId: string) => Promise<any>,
) {
  const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-policy-'));
  roots.push(stateRoot);
  const base = BotConfigSchema.parse({ id: 'main', rateLimit: { enabled: false } });
  const media = MediaConfigSchema.parse(base.media);
  const config = {
    ...base,
    ai: AIConfigSchema.parse({ ...base.ai, apiKey: 'test-key-123456', maxTokens: 0, stream: false }),
    session: SessionConfigSchema.parse({ ...base.session, persist: false }),
    memory: MemoryConfigSchema.parse(base.memory),
    media: { ...media, vision: { ...media.vision, apiKey: '' }, ocr: { ...media.ocr, apiKey: '' } },
  };
  const history: ChatMessage[] = [];
  const sessionKeys: SessionKeyInput[] = [];
  const sessions: SessionManagerLike = {
    async get(key) { sessionKeys.push(key); return { key: 'k', botId: 'main', channelId: key.channelId, userId: key.userId, messages: history, updatedAt: 0 }; },
    async append(key, message) { sessionKeys.push(key); history.push(message); },
    async buildContext(key, systemPrompt) { sessionKeys.push(key); return [{ role: 'system', content: systemPrompt }, ...history]; },
    async clear() {}, async sweep() { return 0; }, size() { return 1; },
  };
  const outgoing: OutboundMessage[] = [];
  const hookSkips: string[][] = [];
  let calls = 0;
  const plugins = {
    async runMessageHooks(_message: MohoMessage, skip: string[] = []) { hookSkips.push(skip); return {}; },
    async runBeforeAI() {},
    async runAfterAI(_message: MohoMessage, reply: string) { return reply; },
    list() { return [{ id: 'plug-a' }, { id: 'plug-b' }]; },
    isTriggerContent() { return false; },
  };
  const pipeline = new MessagePipeline({
    config, stateRoot, sessionPolicy, sessionChatProvider,
    plugins: plugins as never,
    topicBuffer: new TopicBuffer({ quietMs: 5 }),
    provider: { name: 'test', model: 'test', async chat() { calls += 1; return { content: '收到。', model: 'test', ms: 0 }; }, async health() { return { ok: true }; } },
    sessions, events: new EventBus(), logger: createNullLogger(), send: async (out) => { outgoing.push(out); },
  });
  return {
    async say(userId: string, content = '你好') {
      counter += 1;
      return pipeline.handle({
        id: `msg-${counter}`, platform: 'discord', botId: 'main',
        channel: { id: 'chan-1', dm: false },
        author: { id: userId, username: `user-${userId}`, bot: false },
        content, mentionsBot: true, attachments: [], createdAt: counter,
      });
    },
    modelCalls: () => calls,
    texts: () => outgoing.map((o) => o.content),
    sessionKeys,
    hookSkips,
  };
}

describe('pipeline session policy', () => {
  it('id_blacklist author is ignored before the model; others served', async () => {
    const h = await harness(async () => policy({ idBlacklist: ['bad-1'] }));
    const outcome = await h.say('bad-1');
    expect(outcome).toEqual({ outcome: 'skipped', reason: 'session_blacklisted' });
    expect(h.modelCalls()).toBe(0);
    await h.say('good-1');
    expect(h.modelCalls()).toBe(1);
  });

  it('provider_settings.enable=false disables the AI reply for the session', async () => {
    const h = await harness(async () => policy({ providerDisabled: true }));
    const outcome = await h.say('user-1');
    expect(outcome).toEqual({ outcome: 'skipped', reason: 'session_provider_disabled' });
    expect(h.modelCalls()).toBe(0);
    expect(h.texts()).toEqual([]);
  });

  it('platform rate_limit caps per author in the session', async () => {
    const h = await harness(async () => policy({ rateLimit: { count: 1, windowMs: 60_000 } }));
    await h.say('user-1');
    expect(h.modelCalls()).toBe(1);
    await h.say('user-1');
    expect(h.modelCalls()).toBe(1);
    expect(h.texts().join('')).toContain('Slow down');
    await h.say('user-2'); // different author: own bucket
    expect(h.modelCalls()).toBe(2);
  });

  it('unique_session=true shares the channel session scope', async () => {
    const h = await harness(async () => policy({ uniqueSession: true }));
    await h.say('user-1');
    expect(h.sessionKeys.at(-1)?.scope).toBe('channel');
  });

  it('per-session chat provider overrides the bot provider; failure falls back', async () => {
    let overrideCalls = 0;
    const h = await harness(
      async () => policy({ chatProviderId: 'alt/model' }),
      async (providerId) => {
        expect(providerId).toBe('alt/model');
        return {
          name: 'alt', model: 'alt',
          async chat() { overrideCalls += 1; return { content: 'alt reply', model: 'alt', ms: 0 }; },
          async health() { return { ok: true }; },
        };
      },
    );
    await h.say('user-1');
    expect(overrideCalls).toBe(1);
    expect(h.modelCalls()).toBe(0);

    const fallback = await harness(
      async () => policy({ chatProviderId: 'gone/model' }),
      async () => { throw new Error('provider gone'); },
    );
    await fallback.say('user-1');
    expect(fallback.modelCalls()).toBe(1);
  });

  it('disabled_plugins and plugin_set restrict plugin hooks per session', async () => {
    const h = await harness(async () => policy({
      disabledPlugins: ['plug-a'], pluginSetRestricted: true, pluginSet: ['plug-a'],
    }));
    await h.say('user-1');
    // plug-a via disabled_plugins, plug-b via plugin_set allow-list.
    expect(new Set(h.hookSkips.at(-1))).toEqual(new Set(['plug-a', 'plug-b']));
  });
});
