import { describe, expect, it } from 'vitest';

import {
  AIConfigSchema, BotConfigSchema, MediaConfigSchema,
  MemoryConfigSchema, SessionConfigSchema,
} from '../config/schema.js';
import { createNullLogger } from '../core/logger.js';
import type { MohoMessage, OutboundMessage } from '../core/types.js';
import { deliverReply, type ReplyDeliveryDeps } from './reply-delivery.js';

const message: MohoMessage = {
  id: 'm1', platform: 'webchat', botId: 'main',
  channel: { id: 'webchat:s1', dm: true },
  author: { id: 'u1', username: 'alice', bot: false },
  content: 'hi', mentionsBot: true, attachments: [], createdAt: 1,
};

function deps(t2i: { enabled: boolean; wordThreshold: number }, over: Partial<ReplyDeliveryDeps> = {}) {
  const base = BotConfigSchema.parse({ id: 'main' });
  const sent: OutboundMessage[] = [];
  const media = MediaConfigSchema.parse(base.media);
  const full: ReplyDeliveryDeps = {
    config: {
      ...base,
      ai: AIConfigSchema.parse({ ...base.ai, t2i }),
      session: SessionConfigSchema.parse(base.session),
      memory: MemoryConfigSchema.parse(base.memory),
      media: { ...media, vision: { ...media.vision, apiKey: '' }, ocr: { ...media.ocr, apiKey: '' } },
    },
    logger: createNullLogger(),
    send: async (out) => { sent.push(out); return { status: 'delivered' as const }; },
    chatLog: () => {},
    trace: () => {},
    ...over,
  };
  return { deps: full, sent };
}

describe('deliverReply t2i consumption', () => {
  it('attaches a rendered SVG image for long replies when ai.t2i is enabled', async () => {
    const { deps: d, sent } = deps({ enabled: true, wordThreshold: 10 });
    const text = '这是一段超过阈值的长回复，用来验证文转图附件。';
    await expect(deliverReply(message, text, d)).resolves.toBe(true);
    expect(sent).toHaveLength(1);
    // Text always rides along as the fallback for gateways that
    // cannot show attachments.
    expect(sent[0]!.content).toBe(text);
    expect(sent[0]!.attachments).toHaveLength(1);
    const attachment = sent[0]!.attachments![0]!;
    expect(attachment).toMatchObject({ name: 't2i.svg', contentType: 'image/svg+xml' });
    const svg = attachment.data.toString('utf8');
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('超过阈值的长回复');
  });

  it('uses the active-template resolver when provided', async () => {
    const { deps: d, sent } = deps(
      { enabled: true, wordThreshold: 1 },
      { t2iTemplate: async () => '<style>body{background:#112233;color:#ffffff}</style>{{ text | safe }}' },
    );
    await deliverReply(message, 'hello world, this is long enough', d);
    expect(sent[0]!.attachments![0]!.data.toString('utf8')).toContain('fill="#112233"');
  });

  it('does not attach when disabled or below the threshold', async () => {
    const off = deps({ enabled: false, wordThreshold: 1 });
    await deliverReply(message, 'a very long reply that would otherwise render', off.deps);
    expect(off.sent[0]!.attachments).toBeUndefined();

    const short = deps({ enabled: true, wordThreshold: 100 });
    await deliverReply(message, 'short', short.deps);
    expect(short.sent[0]!.attachments).toBeUndefined();
    expect(short.sent[0]!.content).toBe('short');
  });

  it('template resolver failure degrades to base template, never loses the reply', async () => {
    const { deps: d, sent } = deps(
      { enabled: true, wordThreshold: 1 },
      { t2iTemplate: async () => { throw new Error('kv down'); } },
    );
    await expect(deliverReply(message, 'long enough reply text', d)).resolves.toBe(true);
    expect(sent[0]!.content).toBe('long enough reply text');
    // Resolver failure falls back to the built-in base template.
    expect(sent[0]!.attachments).toHaveLength(1);
    expect(sent[0]!.attachments![0]!.data.toString('utf8')).toContain('fill="#ffffff"');
  });

  it('embed replies are not t2i-rendered', async () => {
    const { deps: d, sent } = deps({ enabled: true, wordThreshold: 1 });
    await deliverReply(message, { title: 'card', description: 'x'.repeat(50) }, d);
    expect(sent[0]!.attachments).toBeUndefined();
    expect(sent[0]!.embed).toMatchObject({ title: 'card' });
  });
});
