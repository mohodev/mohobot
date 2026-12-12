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

describe('retrieveKnowledgeContext rerank', () => {
  async function twoDocStore(): Promise<KnowledgeBaseStore> {
    const storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    const store = new KnowledgeBaseStore(storage);
    await store.create({ id: 'kb-r', name: '重排库' });
    await store.upsertDocument({
      baseId: 'kb-r', id: 'doc-first', name: '甲',
      text: '洛天依 洛天依 洛天依 的生日是七月十二日，关键词命中更多。',
    });
    await store.upsertDocument({
      baseId: 'kb-r', id: 'doc-second', name: '乙',
      text: '洛天依喜欢小笼包。',
    });
    await store.bind({ baseId: 'kb-r', targetType: 'bot', targetId: 'bot-a' });
    return store;
  }

  it('reranker reorders candidates before the topK cut', async () => {
    const store = await twoDocStore();
    const seen: string[][] = [];
    const block = await retrieveKnowledgeContext(store, {
      ...defaults, topK: 1, query: '洛天依',
      reranker: {
        rerank: async ({ documents }) => {
          seen.push(documents);
          // Prefer the document mentioning 小笼包 regardless of keyword score.
          return documents.map((doc, index) => ({ index, score: doc.includes('小笼包') ? 0.99 : 0.01 }));
        },
      },
    });
    expect(seen[0]!.length).toBeGreaterThan(1);
    expect(block).toContain('小笼包');
    expect(block).not.toContain('七月十二日');
  });

  it('vector search surfaces a chunk keywords miss and labels its cosine', async () => {
    const store = await seededStore();
    await store.bind({ baseId: 'kb-a', targetType: 'bot', targetId: 'bot-a' });
    const chunks = await store.listChunks('kb-a', { limit: 10 });
    const chunk = chunks.items[0]!;
    const block = await retrieveKnowledgeContext(store, {
      ...defaults,
      query: '完全无关的查询词组',
      vectorSearch: {
        search: async (baseId) =>
          baseId === 'kb-a'
            ? [{
                documentId: chunk.documentId,
                chunkId: chunk.chunkId,
                index: chunk.index,
                text: chunk.text,
                score: 0,
                vectorScore: 0.912,
              }]
            : [],
      },
    });
    expect(block).toContain('七月十二日');
    expect(block).toContain('vector 0.912');
    expect(block).not.toContain('秘密档案');
  });

  it('embedding failure keeps keyword order and reports the error', async () => {
    const store = await seededStore();
    await store.bind({ baseId: 'kb-a', targetType: 'bot', targetId: 'bot-a' });
    const errors: unknown[] = [];
    const block = await retrieveKnowledgeContext(store, {
      ...defaults,
      query: '洛天依的生日是哪天',
      vectorSearch: {
        search: async () => {
          throw new Error('no enabled embedding provider is configured');
        },
      },
      onEmbeddingError: (error) => errors.push(error),
    });
    expect(errors).toHaveLength(1);
    expect(block).toContain('七月十二日');
    expect(block).not.toContain('vector ');
  });

  it('rerank failure keeps keyword order and reports the error', async () => {
    const store = await twoDocStore();
    const errors: unknown[] = [];
    const block = await retrieveKnowledgeContext(store, {
      ...defaults, topK: 1, query: '洛天依',
      reranker: { rerank: async () => { throw new Error('rerank down'); } },
      onRerankError: (error) => errors.push(error),
    });
    expect(errors).toHaveLength(1);
    expect(block).toContain('七月十二日');
  });
});
