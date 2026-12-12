/**
 * Webchat run options on the formal pipeline: a synthetic DM travels the
 * same MessagePipeline as a gateway message, with the outbound sink and
 * cancellation injected per run. The gateway send must never be touched,
 * memory must be written, and abort/ai-failure outcomes must be explicit.
 */
import { describe, expect, it, vi } from 'vitest';

import { AIError, type AIProvider } from '../ai/types.js';
import {
  AIConfigSchema, BotConfigSchema, MediaConfigSchema, MemoryConfigSchema,
  SessionConfigSchema,
} from '../config/schema.js';
import { EventBus } from '../core/event.js';
import { createNullLogger } from '../core/logger.js';
import type { MohoMessage, OutboundMessage } from '../core/types.js';
import { SessionManager } from '../session/manager.js';
import { MessagePipeline } from './pipeline.js';
import { TopicBuffer } from './topic-buffer.js';

function makePipeline(provider: AIProvider) {
  const base = BotConfigSchema.parse({
    id: 'main', rateLimit: { enabled: false },
    session: { persist: false, scope: 'user' },
  });
  const media = MediaConfigSchema.parse(base.media);
  const config = {
    ...base,
    ai: AIConfigSchema.parse({ ...base.ai, apiKey: 'test-key-123456' }),
    session: SessionConfigSchema.parse({ ...base.session, persist: false, scope: 'user' }),
    memory: MemoryConfigSchema.parse(base.memory),
    media: {
      ...media,
      vision: { ...media.vision, apiKey: '' },
      ocr: { ...media.ocr, apiKey: '' },
    },
  };
  const sessions = new SessionManager({
    botId: config.id, config: config.session, logger: createNullLogger(),
  });
  const gatewaySent: OutboundMessage[] = [];
  const pipeline = new MessagePipeline({
    config,
    topicBuffer: new TopicBuffer({ quietMs: 5 }),
    provider,
    sessions,
    events: new EventBus(),
    logger: createNullLogger(),
    send: async (out) => { gatewaySent.push(out); },
  });
  return { pipeline, sessions, gatewaySent, config };
}

function webchatMessage(content: string, id = 'run-1'): MohoMessage {
  return {
    id,
    platform: 'webchat',
    botId: 'main',
    channel: { id: 'webchat:session-1', dm: true },
    author: { id: 'webchat:alice', username: 'alice', bot: false, isBotManager: false },
    content,
    mentionsBot: true,
    attachments: [],
    createdAt: Date.now(),
  };
}

describe('MessagePipeline webchat run options', () => {
  it('captures ReplyPlan segments via the send override, writes memory, skips gateway', async () => {
    const reply = '```reply-plan\n{"action":"reply","style":"chat","quote":true,'
      + '"segments":[{"text":"第一段","pauseAfterMs":0},{"text":"第二段"}]}\n```';
    const provider: AIProvider = {
      name: 'test', model: 'test',
      async chat() { return { content: reply, model: 'test', ms: 1 }; },
      async health() { return { ok: true }; },
    };
    const { pipeline, sessions, gatewaySent, config } = makePipeline(provider);
    const captured: OutboundMessage[] = [];
    const outcome = await pipeline.handle(webchatMessage('你好'), {
      send: async (out) => {
        captured.push(out);
        return { status: 'delivered' as const, messageId: 'run-1' };
      },
    });
    expect(outcome.outcome).toBe('replied');
    expect(captured.map((out) => out.content)).toEqual(['第一段', '第二段']);
    expect(gatewaySent).toEqual([]);
    const session = await sessions.get({
      botId: config.id, channelId: 'webchat:session-1', userId: 'webchat:alice',
    });
    expect(session.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(session.messages[1]!.content).toBe('第一段\n第二段');
  });

  it('external signal aborts generation and reports aborted, delivering nothing', async () => {
    let providerStarted!: () => void;
    const started = new Promise<void>((resolve) => { providerStarted = resolve; });
    const provider: AIProvider = {
      name: 'test', model: 'test',
      chat(_messages, options) {
        providerStarted();
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            reject(new AIError('aborted', { kind: 'aborted' }));
          }, { once: true });
        });
      },
      async health() { return { ok: true }; },
    };
    const { pipeline, gatewaySent } = makePipeline(provider);
    const controller = new AbortController();
    const captured: OutboundMessage[] = [];
    const handled = pipeline.handle(webchatMessage('慢问题'), {
      signal: controller.signal,
      send: async (out) => { captured.push(out); },
    });
    await started;
    controller.abort();
    const outcome = await handled;
    expect(outcome.outcome).toBe('aborted');
    expect(captured).toEqual([]);
    expect(gatewaySent).toEqual([]);
  });

  it('model failure reports ai_failed while the friendly fallback is captured', async () => {
    const provider: AIProvider = {
      name: 'test', model: 'test',
      async chat() { throw new AIError('upstream down', { kind: 'server' }); },
      async health() { return { ok: false }; },
    };
    const { pipeline, gatewaySent } = makePipeline(provider);
    const captured: OutboundMessage[] = [];
    const outcome = await pipeline.handle(webchatMessage('你好'), {
      send: async (out) => { captured.push(out); },
    });
    expect(outcome).toMatchObject({ outcome: 'ai_failed', reason: 'server' });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.content).toContain('AI 服务');
    expect(gatewaySent).toEqual([]);
  });

  it('burst messages merge: earlier run reports merged into the newest', async () => {
    const provider: AIProvider = {
      name: 'test', model: 'test',
      async chat() { return { content: '合并回复', model: 'test', ms: 1 }; },
      async health() { return { ok: true }; },
    };
    const { pipeline } = makePipeline(provider);
    const captured: string[] = [];
    const send = async (out: OutboundMessage) => { captured.push(out.content); };
    const [first, second] = await Promise.all([
      pipeline.handle(webchatMessage('第一句', 'run-1'), { send }),
      pipeline.handle(webchatMessage('第二句', 'run-2'), { send }),
    ]);
    expect(first).toMatchObject({ outcome: 'merged', mergedInto: 'run-2' });
    expect(second.outcome).toBe('replied');
    expect(captured).toEqual(['合并回复']);
  });

  it('concurrent runs keep their own send override (ALS isolation)', async () => {
    let call = 0;
    const provider: AIProvider = {
      name: 'test', model: 'test',
      async chat() {
        call += 1;
        const mine = call;
        await new Promise((resolve) => setTimeout(resolve, mine === 1 ? 30 : 1));
        return { content: `reply-${mine}`, model: 'test', ms: 1 };
      },
      async health() { return { ok: true }; },
    };
    const { pipeline, gatewaySent } = makePipeline(provider);
    const first: string[] = [];
    const second: string[] = [];
    // Two sessions in parallel: each run's segments must land only in
    // its own capture, never the other run's or the gateway's.
    const firstHandled = pipeline.handle(webchatMessage('第一问', 'run-1'), {
      send: async (out) => { first.push(out.content); },
    });
    await vi.waitFor(() => expect(call).toBe(1));
    const secondMessage = webchatMessage('第二问', 'run-2');
    secondMessage.channel = { id: 'webchat:session-2', dm: true };
    const secondHandled = pipeline.handle(secondMessage, {
      send: async (out) => { second.push(out.content); },
    });
    const [firstOutcome, secondOutcome] = await Promise.all([firstHandled, secondHandled]);
    expect(firstOutcome.outcome).toBe('replied');
    expect(secondOutcome.outcome).toBe('replied');
    expect(first).toEqual(['reply-1']);
    expect(second).toEqual(['reply-2']);
    expect(gatewaySent).toEqual([]);
  });

  it('admin ? commands stay inert for webchat authors (no bot-manager grant)', async () => {
    const chat = vi.fn(async () => ({ content: 'ok', model: 'test', ms: 1 }));
    const provider: AIProvider = {
      name: 'test', model: 'test', chat, async health() { return { ok: true }; },
    };
    const { pipeline } = makePipeline(provider);
    const captured: OutboundMessage[] = [];
    const outcome = await pipeline.handle(webchatMessage('?status'), {
      send: async (out) => { captured.push(out); },
    });
    expect(outcome.outcome).toBe('skipped');
    expect(captured).toEqual([]);
    expect(chat).not.toHaveBeenCalled();
  });
});
