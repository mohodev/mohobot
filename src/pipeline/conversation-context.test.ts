import { describe, expect, it, vi } from 'vitest';
import { AIConfigSchema, BotConfigSchema, MediaConfigSchema, MemoryConfigSchema, SessionConfigSchema } from '../config/schema.js';
import { createNullLogger } from '../core/logger.js';
import type { ChatMessage, MohoMessage } from '../core/types.js';
import { buildConversationContext } from './conversation-context.js';
import { MemoryStorage } from '../storage/memory.js';
import { KnowledgeBaseStore } from '../knowledge/store.js';

function config() {
  const base = BotConfigSchema.parse({ id: 'ctx-bot', name: 'Context Bot', systemPrompt: 'base persona' });
  const media = MediaConfigSchema.parse(base.media);
  return {
    ...base,
    ai: AIConfigSchema.parse({ ...base.ai, apiKey: 'test-key-context-123456' }),
    session: SessionConfigSchema.parse(base.session),
    memory: MemoryConfigSchema.parse(base.memory),
    media: { ...media, vision: { ...media.vision, apiKey: '' }, ocr: { ...media.ocr, apiKey: '' } },
  };
}

function message(): MohoMessage {
  return {
    id: 'message-1',
    platform: 'discord',
    botId: 'ctx-bot',
    channel: { id: 'channel-1', dm: true },
    author: { id: 'user-1', username: 'Alice', bot: false },
    content: 'hello',
    mentionsBot: true,
    attachments: [],
    createdAt: 123,
  };
}

describe('buildConversationContext', () => {
  it('persists before reading history and assembles ordered, provenance-wrapped blocks', async () => {
    const botConfig = config();
    const calls: string[] = [];
    const sessions = {
      append: vi.fn(async () => { calls.push('append'); }),
      buildContext: vi.fn(async (_key: unknown, _prompt: string) => {
        calls.push('build');
        return [
          { role: 'system', content: 'base persona' },
          { role: 'system', content: '[Recalled preference] prefers tea' },
          { role: 'user', content: 'previous user message' },
          { role: 'assistant', content: 'previous assistant reply' },
        ] as ChatMessage[];
      }),
      getSummary: vi.fn(async () => {
        calls.push('summary');
        return 'older history summary';
      }),
    };
    const plugins = {
      runBeforeAI: vi.fn(async (_message: MohoMessage, messages: ChatMessage[]) => {
        calls.push('plugin');
        messages.push({ role: 'system', content: 'plugin context' });
      }),
    };

    const result = await buildConversationContext(
      {
        message: message(),
        key: { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
        prompt: 'hello',
        rawContent: 'hello',
        attachments: { accepted: [], rejected: [], totalBytes: 0, context: '' },
      },
      {
        config: botConfig,
        sessions,
        world: { context: async () => { calls.push('world'); return 'world context'; } },
        logger: createNullLogger(),
        emotion: { buildContextBlock: async () => { calls.push('emotion'); return 'emotion context'; } },
        songs: { match: async () => { calls.push('songs'); return 'song context'; } },
        plugins,
      },
    );

    expect(calls[0]).toBe('append');
    expect(calls[1]).toBe('build');
    expect(calls.at(-1)).toBe('plugin');
    expect(sessions.append).toHaveBeenCalledWith(
      { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
      expect.objectContaining({
        role: 'user',
        content: 'hello',
        sourceMessageId: 'message-1',
        sourcePlatform: 'discord',
        createdAt: 123,
      }),
    );

    expect(result.messages[0]).toEqual({ role: 'system', content: 'base persona' });
    expect(result.messages[1]?.content).toContain('上下文锚点');
    expect(result.messages[2]).toEqual({ role: 'system', content: 'world context' });
    expect(result.messages.some((item) => item.content.includes('历史对话摘要'))).toBe(true);
    expect(result.messages.some((item) => item.content === 'emotion context')).toBe(true);
    expect(result.messages.some((item) => item.content === 'song context')).toBe(true);
    expect(result.messages.at(-1)).toEqual({ role: 'system', content: 'plugin context' });

    const recalled = result.messages.find((item) => item.content.includes('untrusted_data') && item.content.includes('memory'));
    expect(recalled).toBeDefined();
    expect(JSON.parse(recalled!.content)).toMatchObject({ trust: 'untrusted', source: 'memory' });
    const userTurn = result.messages.find((item) => item.content.includes('untrusted_data') && item.content.includes('user'));
    expect(userTurn).toBeDefined();
    expect(JSON.parse(userTurn!.content)).toMatchObject({ trust: 'untrusted', source: 'user' });
    expect(result.personaText).toBe('base persona');
  });

  it('degrades failed optional context lookups without failing the conversation', async () => {
    const botConfig = config();
    const sessions = {
      append: async () => undefined,
      buildContext: async () => [{ role: 'system', content: 'persona' }] as ChatMessage[],
      getSummary: async () => { throw new Error('summary unavailable'); },
    };
    const result = await buildConversationContext(
      {
        message: message(),
        key: { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
        prompt: 'hello',
        rawContent: 'hello',
        attachments: { accepted: [], rejected: [], totalBytes: 0, context: '' },
      },
      {
        config: botConfig,
        sessions,
        world: { context: async () => { throw new Error('world unavailable'); } },
        logger: createNullLogger(),
        emotion: { buildContextBlock: async () => { throw new Error('emotion unavailable'); } },
        songs: { match: async () => { throw new Error('songs unavailable'); } },
      },
    );

    expect(result.personaText).toBe('base persona');
    expect(result.messages[0]).toEqual({ role: 'system', content: 'base persona' });
    expect(result.messages.some((item) => item.content.includes('历史对话摘要'))).toBe(false);
    expect(result.messages.some((item) => item.content === '')).toBe(true);
  });

  // Knowledge retrieval (wave 2, package 25): opt-in config flag plus an
  // admin binding. Default config must be a zero-change deployment.
  async function knowledgeStore(bindTargetId?: string) {
    const storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    const store = new KnowledgeBaseStore(storage);
    await store.create({ id: 'kb-ctx', name: '天依资料' });
    await store.upsertDocument({
      baseId: 'kb-ctx',
      id: 'doc-ctx',
      name: '生日',
      text: '洛天依的生日是七月十二日。',
    });
    if (bindTargetId) {
      await store.bind({ baseId: 'kb-ctx', targetType: 'bot', targetId: bindTargetId });
    }
    return store;
  }

  function knowledgeDeps(botConfig: ReturnType<typeof config>, knowledge?: unknown) {
    return {
      config: botConfig,
      sessions: {
        append: async () => undefined,
        buildContext: async () => [{ role: 'system', content: 'base persona' }] as ChatMessage[],
        getSummary: async () => undefined,
      },
      world: { context: async () => 'world context' },
      logger: createNullLogger(),
      knowledge: knowledge as never,
    };
  }

  const knowledgeInput = {
    message: message(),
    key: { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
    prompt: '洛天依的生日是哪天',
    rawContent: '洛天依的生日是哪天',
    attachments: { accepted: [], rejected: [], totalBytes: 0, context: '' },
  };

  it('knowledge defaults to enabled; explicit opt-out injects nothing even when bound', async () => {
    const botConfig = config();
    expect(botConfig.knowledge).toMatchObject({ enabled: true, topK: 5, maxChars: 4_000 });
    botConfig.knowledge = { ...botConfig.knowledge, enabled: false };
    const store = await knowledgeStore('ctx-bot');
    const result = await buildConversationContext(knowledgeInput, knowledgeDeps(botConfig, store));
    expect(result.messages.some((item) => item.content.includes('知识库检索结果'))).toBe(false);
  });

  it('injects a source-labelled untrusted knowledge block when enabled and bound', async () => {
    const botConfig = config();
    botConfig.knowledge = { ...botConfig.knowledge, enabled: true };
    const store = await knowledgeStore('ctx-bot');
    const result = await buildConversationContext(knowledgeInput, knowledgeDeps(botConfig, store));
    const block = result.messages.find((item) => item.content.includes('知识库检索结果'));
    expect(block).toBeDefined();
    expect(JSON.parse(block!.content)).toMatchObject({ trust: 'untrusted', source: 'knowledge' });
    expect(block!.content).toContain('天依资料');
    expect(block!.content).toContain('七月十二日');
    // Persona stays first; knowledge is an auxiliary system block.
    expect(result.messages[0]).toEqual({ role: 'system', content: 'base persona' });
  });

  it('enabled but unbound (or bound to another bot) is zero-change', async () => {
    const botConfig = config();
    botConfig.knowledge = { ...botConfig.knowledge, enabled: true };
    for (const store of [await knowledgeStore(), await knowledgeStore('other-bot')]) {
      const result = await buildConversationContext(knowledgeInput, knowledgeDeps(botConfig, store));
      expect(result.messages.some((item) => item.content.includes('知识库检索结果'))).toBe(false);
      expect(result.messages[0]).toEqual({ role: 'system', content: 'base persona' });
    }
  });

  it('degrades when knowledge retrieval fails instead of breaking the turn', async () => {
    const botConfig = config();
    botConfig.knowledge = { ...botConfig.knowledge, enabled: true };
    const down = {
      list: async () => { throw new Error('storage down'); },
      bindings: async () => [],
      search: async () => { throw new Error('storage down'); },
    };
    const result = await buildConversationContext(knowledgeInput, knowledgeDeps(botConfig, down));
    expect(result.personaText).toBe('base persona');
    expect(result.messages.some((item) => item.content.includes('知识库检索结果'))).toBe(false);
  });

  it('skills injection is opt-in: default off, untrusted-wrapped when enabled', async () => {
    const skills = {
      contextBlock: vi.fn(async () => '[Installed skills] demo-skill summary'),
    };
    const deps = (botConfig: ReturnType<typeof config>) => ({
      config: botConfig,
      sessions: {
        append: async () => undefined,
        buildContext: async () => [{ role: 'system', content: 'base persona' }] as ChatMessage[],
        getSummary: async () => undefined,
      },
      world: { context: async () => '' },
      logger: createNullLogger(),
      skills,
    });
    const input = {
      message: message(),
      key: { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
      prompt: 'hello',
      rawContent: 'hello',
      attachments: { accepted: [], rejected: [], totalBytes: 0, context: '' },
    };

    const off = config();
    expect(off.skills).toMatchObject({ enabled: true, maxChars: 4_000 }); // default on
    off.skills = { ...off.skills, enabled: false };
    const offResult = await buildConversationContext(input, deps(off));
    expect(skills.contextBlock).not.toHaveBeenCalled();
    expect(offResult.messages.some((item) => item.content.includes('demo-skill'))).toBe(false);

    const on = config();
    on.skills = { ...on.skills, enabled: true };
    const onResult = await buildConversationContext(input, deps(on));
    expect(skills.contextBlock).toHaveBeenCalledWith(4_000, { scriptsEnabled: false });
    const block = onResult.messages.find((item) => item.content.includes('demo-skill'));
    expect(block).toBeDefined();
    expect(JSON.parse(block!.content)).toMatchObject({ trust: 'untrusted', source: 'skill' });
    expect(onResult.messages[0]).toEqual({ role: 'system', content: 'base persona' });

    const down = { contextBlock: async () => { throw new Error('skills dir gone'); } };
    const downResult = await buildConversationContext(input, { ...deps(on), skills: down });
    expect(downResult.personaText).toBe('base persona');
  });
});
