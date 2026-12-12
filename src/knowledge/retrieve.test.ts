import { describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '../core/logger.js';
import { MemoryStorage } from '../storage/memory.js';
import { KnowledgeBaseStore } from './store.js';
import {
  expandKnowledgeQuery,
  retrieveKnowledgeContext,
  type KnowledgeSearchStore,
} from './retrieve.js';

const defaults = { botId: 'bot-a', topK: 5, maxChars: 4_000, timeoutMs: 2_000 };

async function seededStore(): Promise<KnowledgeBaseStore> {
  const storage = new MemoryStorage({ logger: createNullLogger() });
  await storage.init();
  const store = new KnowledgeBaseStore(storage);
  await store.create({ id: 'kb-a', name: '天依资料' });
  await store.upsertDocument({
    baseId: 'kb-a',
    id: 'doc-a',
    name: '生日',
    text: '洛天依的生日是七月十二日。洛天依喜欢吃小笼包。',
  });
  await store.create({ id: 'kb-b', name: '他人资料' });
  await store.upsertDocument({
    baseId: 'kb-b',
    id: 'doc-b',
    name: '秘密',
    text: '洛天依的生日秘密档案，只属于另一个 Bot。',
  });
  return store;
}

describe('expandKnowledgeQuery', () => {
  it('expands unspaced CJK runs to bigrams and keeps spaced tokens', () => {
    expect(expandKnowledgeQuery('洛天依的生日')).toEqual(['洛天', '天依', '依的', '的生', '生日']);
    expect(expandKnowledgeQuery('hello world')).toEqual(['hello', 'world']);
    expect(expandKnowledgeQuery('生日')).toEqual(['生日']);
    expect(expandKnowledgeQuery('  ')).toEqual([]);
  });
});

describe('retrieveKnowledgeContext', () => {
  it('injects bound-base hits with source attribution for a CJK query', async () => {
    const store = await seededStore();
    await store.bind({ baseId: 'kb-a', targetType: 'bot', targetId: 'bot-a' });

    const block = await retrieveKnowledgeContext(store, {
      ...defaults,
      query: '洛天依的生日是哪天',
    });

    expect(block).toContain('[知识库检索结果]');
    expect(block).toContain('知识库「天依资料」(kb-a)');
    expect(block).toContain('文档 doc-a');
    expect(block).toContain('七月十二日');
    // kb-b is not bound to bot-a: its content must never appear.
    expect(block).not.toContain('秘密档案');
    expect(block).not.toContain('kb-b');
  });

  it('returns undefined when nothing is bound to this bot', async () => {
    const store = await seededStore();
    await expect(
      retrieveKnowledgeContext(store, { ...defaults, query: '洛天依的生日' }),
    ).resolves.toBeUndefined();
  });

  it('isolates bots: a base bound to another bot is invisible', async () => {
    const store = await seededStore();
    await store.bind({ baseId: 'kb-b', targetType: 'bot', targetId: 'bot-b' });

    await expect(
      retrieveKnowledgeContext(store, { ...defaults, query: '洛天依的生日' }),
    ).resolves.toBeUndefined();
    const forB = await retrieveKnowledgeContext(store, {
      ...defaults,
      botId: 'bot-b',
      query: '洛天依的生日',
    });
    expect(forB).toContain('秘密档案');
    expect(forB).not.toContain('七月十二日');
  });

  it('matches character bindings only via the explicitly configured characterId', async () => {
    const store = await seededStore();
    await store.bind({ baseId: 'kb-a', targetType: 'character', targetId: 'luotianyi' });

    // No characterId configured: bot id/name are not implicit character ids.
    await expect(
      retrieveKnowledgeContext(store, { ...defaults, query: '洛天依的生日' }),
    ).resolves.toBeUndefined();
    await expect(
      retrieveKnowledgeContext(store, {
        ...defaults,
        botId: 'luotianyi',
        query: '洛天依的生日',
      }),
    ).resolves.toBeUndefined();

    const block = await retrieveKnowledgeContext(store, {
      ...defaults,
      characterId: 'luotianyi',
      query: '洛天依的生日',
    });
    expect(block).toContain('七月十二日');
  });

  it('skips empty queries without touching the store', async () => {
    const store: KnowledgeSearchStore = {
      list: vi.fn(async () => { throw new Error('must not be called'); }),
      bindings: vi.fn(async () => []),
      search: vi.fn(async () => { throw new Error('must not be called'); }),
    };
    await expect(
      retrieveKnowledgeContext(store, { ...defaults, query: '   ' }),
    ).resolves.toBeUndefined();
    expect(store.list).not.toHaveBeenCalled();
  });

  it('degrades per-base: one failing search does not lose other bases', async () => {
    const store = await seededStore();
    await store.bind({ baseId: 'kb-a', targetType: 'bot', targetId: 'bot-a' });
    await store.bind({ baseId: 'kb-b', targetType: 'bot', targetId: 'bot-a' });
    const flaky: KnowledgeSearchStore = {
      list: (offset, limit) => store.list(offset, limit),
      bindings: (baseId) => store.bindings(baseId),
      search: async (input) => {
        if (input.baseId === 'kb-b') throw new Error('search unavailable');
        return store.search(input);
      },
    };
    const block = await retrieveKnowledgeContext(flaky, {
      ...defaults,
      query: '洛天依的生日',
    });
    expect(block).toContain('七月十二日');
  });

  it('rejects on total failure and on timeout so the caller can degrade', async () => {
    const down: KnowledgeSearchStore = {
      list: async () => { throw new Error('storage down'); },
      bindings: async () => [],
      search: async () => { throw new Error('storage down'); },
    };
    await expect(
      retrieveKnowledgeContext(down, { ...defaults, query: '生日' }),
    ).rejects.toThrow('storage down');

    const slow: KnowledgeSearchStore = {
      list: () => new Promise(() => {}),
      bindings: async () => [],
      search: async () => { throw new Error('unreachable'); },
    };
    await expect(
      retrieveKnowledgeContext(slow, { ...defaults, query: '生日', timeoutMs: 100 }),
    ).rejects.toThrow('timed out');
  });

  it('caps injected chunks at topK and the block at maxChars', async () => {
    const hits = Array.from({ length: 10 }, (_, i) => ({
      documentId: `doc-${i}`,
      chunkId: `chunk-${i}`,
      index: 0,
      text: `alpha fact ${i} ${'x'.repeat(500)}`,
      score: 10 - i,
    }));
    const store: KnowledgeSearchStore = {
      list: async () => ({
        items: [{
          kind: 'knowledge-base', recordVersion: 1, id: 'kb', name: 'KB',
          description: '', createdAt: 0, updatedAt: 0, documentCount: 1,
        }],
        offset: 0, limit: 200, total: 1,
      }),
      bindings: async () => [{
        kind: 'knowledge-binding', recordVersion: 1, baseId: 'kb',
        targetType: 'bot', targetId: 'bot-a', createdAt: 0, updatedAt: 0,
      }],
      search: async ({ limit }) => ({
        items: hits.slice(0, limit), offset: 0, limit: limit ?? 50, total: hits.length,
      }),
    };

    const block = await retrieveKnowledgeContext(store, {
      ...defaults, query: 'alpha', topK: 3, maxChars: 600,
    });
    expect(block).toBeDefined();
    expect(block!.length).toBeLessThanOrEqual(600);
    expect(block).toContain('alpha fact 0');
    expect(block).not.toContain('alpha fact 3');
    // Truncation is visible, not silent.
    expect(block).toContain('…');
  });

  it('drops weak multi-term matches below the score floor', async () => {
    const store = await seededStore();
    await store.bind({ baseId: 'kb-a', targetType: 'bot', targetId: 'bot-a' });
    // Only the bigram 生日 appears in kb-a; the rest of the query is unrelated,
    // so the chunk scores 1 against a multi-term query and is not injected.
    await expect(
      retrieveKnowledgeContext(store, {
        ...defaults,
        query: '生日蛋糕派对邀请函',
      }),
    ).resolves.toBeUndefined();
  });
});
