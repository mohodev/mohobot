/**
 * Persona-revision session isolation: when a persona is bound
 * (`personaRevision` on the resolved bot config), the session key carries
 * the revision so editing/swapping the persona starts a fresh session
 * instead of diluting the new persona in the old long context. Unbound
 * bots keep the plain bot id and behave exactly as before.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AIConfigSchema, BotConfigSchema, MediaConfigSchema, MemoryConfigSchema,
  SessionConfigSchema, type ResolvedBotConfig,
} from '../config/schema.js';
import { EventBus } from '../core/event.js';
import { createNullLogger } from '../core/logger.js';
import type { ChatMessage, MohoMessage, OutboundMessage } from '../core/types.js';
import type { SessionKeyInput, SessionManagerLike } from '../session/types.js';
import { MessagePipeline, sessionBotId } from './pipeline.js';
import { TopicBuffer } from './topic-buffer.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

let counter = 0;
async function harness(personaRevision?: string) {
  const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-persona-session-'));
  roots.push(stateRoot);
  const base = BotConfigSchema.parse({ id: 'main', rateLimit: { enabled: false } });
  const media = MediaConfigSchema.parse(base.media);
  const config = {
    ...base,
    ai: AIConfigSchema.parse({ ...base.ai, apiKey: 'test-key-123456', maxTokens: 0, stream: false }),
    session: SessionConfigSchema.parse({ ...base.session, persist: false }),
    memory: MemoryConfigSchema.parse(base.memory),
    media: { ...media, vision: { ...media.vision, apiKey: '' }, ocr: { ...media.ocr, apiKey: '' } },
    ...(personaRevision === undefined ? {} : { personaRevision }),
  } as unknown as ResolvedBotConfig;
  const history: ChatMessage[] = [];
  const sessionKeys: SessionKeyInput[] = [];
  const sessions: SessionManagerLike = {
    async get(key) { sessionKeys.push(key); return { key: 'k', botId: key.botId, channelId: key.channelId, userId: key.userId, messages: history, updatedAt: 0 }; },
    async append(key, message) { sessionKeys.push(key); history.push(message); },
    async completeExchange(key, _user, assistant) { sessionKeys.push(key); history.push(assistant); },
    async buildContext(key, systemPrompt) { sessionKeys.push(key); return [{ role: 'system', content: systemPrompt }, ...history]; },
    async clear() {}, async sweep() { return 0; }, size() { return 1; },
  };
  const outgoing: OutboundMessage[] = [];
  const pipeline = new MessagePipeline({
    config, stateRoot,
    topicBuffer: new TopicBuffer({ quietMs: 5 }),
    provider: { name: 'test', model: 'test', async chat() { return { content: '收到。', model: 'test', ms: 0 }; }, async health() { return { ok: true }; } },
    sessions, events: new EventBus(), logger: createNullLogger(), send: async (out) => { outgoing.push(out); },
  });
  return {
    async say(content = '你好') {
      counter += 1;
      return pipeline.handle({
        id: `msg-${counter}`, platform: 'discord', botId: 'main',
        channel: { id: 'chan-1', dm: false },
        author: { id: 'user-1', username: 'user-user-1', bot: false },
        content, mentionsBot: true, attachments: [], createdAt: counter,
      } satisfies MohoMessage);
    },
    sessionKeys,
    texts: () => outgoing.map((o) => o.content),
  };
}

describe('persona revision session isolation', () => {
  it('sessionBotId folds the revision in only when a persona is bound', () => {
    expect(sessionBotId({ id: 'main', personaRevision: 'abc123def456' })).toBe('main@abc123def456');
    expect(sessionBotId({ id: 'main' })).toBe('main');
    expect(sessionBotId({ id: 'main', personaRevision: undefined })).toBe('main');
    expect(sessionBotId({ id: 'main', personaRevision: '' })).toBe('main');
  });

  it('bound persona: every session access uses the revision key', async () => {
    const h = await harness('abc123def456');
    await h.say();
    expect(h.texts().join('')).toContain('收到');
    expect(h.sessionKeys.length).toBeGreaterThan(0);
    // User append, context build and exchange completion all share one key.
    expect(new Set(h.sessionKeys.map((key) => key.botId))).toEqual(new Set(['main@abc123def456']));
    expect(h.sessionKeys[0]).toMatchObject({ channelId: 'chan-1', userId: 'user-1' });
  });

  it('changing the persona revision changes the session key', async () => {
    const before = await harness('abc123def456');
    await before.say();
    const after = await harness('0123456789ab');
    await after.say();
    expect(before.sessionKeys[0]?.botId).toBe('main@abc123def456');
    expect(after.sessionKeys[0]?.botId).toBe('main@0123456789ab');
    expect(after.sessionKeys[0]?.botId).not.toBe(before.sessionKeys[0]?.botId);
  });

  it('unbound persona: session key is the plain bot id, unchanged', async () => {
    const h = await harness();
    await h.say();
    expect(h.texts().join('')).toContain('收到');
    expect(h.sessionKeys.length).toBeGreaterThan(0);
    expect(new Set(h.sessionKeys.map((key) => key.botId))).toEqual(new Set(['main']));
  });
});
