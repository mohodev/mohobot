import { describe, expect, it } from 'vitest';

import { createNullLogger } from '../core/logger.js';
import type { ChatMessage } from '../core/types.js';
import { MemoryStorage } from '../storage/memory.js';
import type { Storage } from '../storage/types.js';
import {
  SemanticMemoryAdapter,
  type EmbeddingProvider,
  type MemoryScope,
  type RerankProvider,
  type SemanticMemoryRecord,
} from './semantic-memory.js';

const logger = createNullLogger();

function message(role: ChatMessage['role'], content: string): ChatMessage {
  return { role, content };
}

async function storage(): Promise<Storage> {
  const value = new MemoryStorage({ logger });
  await value.init();
  return value;
}

async function remember(adapter: SemanticMemoryAdapter, content: string, createdAt: number): Promise<void> {
  await adapter.remember({
    botId: 'bot',
    channelId: 'channel',
    userId: 'user',
    user: message('user', content),
    assistant: message('assistant', `reply to ${content}`),
  });
}

describe('SemanticMemoryAdapter', () => {
  it('persists source text before embedding and keeps it when embedding fails', async () => {
    const store = await storage();
    const embedding: EmbeddingProvider = {
      name: 'broken',
      model: 'broken-v1',
      async embed() {
        throw new Error('offline');
      },
    };
    const adapter = new SemanticMemoryAdapter({ storage: store, logger, embedding, now: () => 100 });

    await expect(remember(adapter, 'favorite tea is jasmine', 100)).resolves.toBeUndefined();
    const rows = await store.query<SemanticMemoryRecord>({ prefix: 'semantic-memory:' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value.text).toContain('favorite tea is jasmine');
    expect(rows[0]?.value.vector).toBeUndefined();

    const recalled = await adapter.recall({ botId: 'bot', channelId: 'channel', userId: 'user', query: 'jasmine tea' });
    expect(recalled[0]?.content).toContain('favorite tea is jasmine');
  });

  it('batches missing embeddings via indexMissing and uses optional reranking', async () => {
    const store = await storage();
    const batches: number[] = [];
    const embedding: EmbeddingProvider = {
      name: 'embedding',
      model: 'embedding-v1',
      async embed(input) {
        const rows = Array.isArray(input) ? input : [input];
        batches.push(rows.length);
        return rows.map((text) => text.includes('music') ? [1, 0] : [0, 1]);
      },
    };
    const reranker: RerankProvider = {
      name: 'reranker',
      async rerank({ documents }) {
        return documents.map((_document, index) => ({ index, score: index })).reverse();
      },
    };
    let now = 100;
    const writer = new SemanticMemoryAdapter({ storage: store, logger, now: () => now });
    await remember(writer, 'likes music', 100);
    now = 200;
    await remember(writer, 'likes hiking', 200);
    now = 300;
    await remember(writer, 'concert music plans', 300);
    const adapter = new SemanticMemoryAdapter({
      storage: store,
      logger,
      embedding,
      reranker,
      recallLimit: 2,
      embeddingBatchSize: 2,
    });

    const index = await adapter.indexMissing({ botId: 'bot' });
    expect(index).toMatchObject({ mode: 'indexed', indexed: 3, skipped: 0, dimension: 2 });
    expect(batches).toEqual([2, 1]);
    const recalled = await adapter.recall({ botId: 'bot', channelId: 'channel', userId: 'user', query: 'music' });
    // Recall embeds only the query; it never backfills on a chat turn.
    expect(batches).toEqual([2, 1, 1]);
    expect(adapter.recallReport()).toMatchObject({ mode: 'hybrid', vectorsScanned: 3 });
    expect(recalled).toHaveLength(2);
    expect(recalled[0]?.content).toContain('likes hiking');
    const rows = await store.query<SemanticMemoryRecord>({ prefix: 'semantic-memory:' });
    expect(rows.every(({ value }) => value.vector?.length === 2)).toBe(true);
  });

  it('filters privacy scopes before embedding and retrieval', async () => {
    const store = await storage();
    let scope: MemoryScope = 'private';
    const embeddedTexts: string[] = [];
    const embedding: EmbeddingProvider = {
      name: 'embedding',
      model: 'embedding-v1',
      async embed(input) {
        const rows = Array.isArray(input) ? input : [input];
        embeddedTexts.push(...rows);
        return rows.map(() => [1, 0]);
      },
    };
    let now = 100;
    const writer = new SemanticMemoryAdapter({ storage: store, logger, scopeForExchange: () => scope, now: () => now });
    await remember(writer, 'private secret', 100);
    scope = 'relationship';
    now = 200;
    await remember(writer, 'relationship detail', 200);
    scope = 'shared';
    now = 300;
    await remember(writer, 'shared hobby', 300);

    const adapter = new SemanticMemoryAdapter({
      storage: store,
      logger,
      embedding,
      allowedScopes: () => ['shared'],
      channelDomain: (channelId) => channelId === 'other' || channelId === 'channel' ? 'guild:g' : `dm:${channelId}`,
    });
    const recalled = await adapter.recall({ botId: 'bot', channelId: 'other', userId: 'user', query: 'hobby' });

    expect(recalled).toHaveLength(1);
    expect(recalled[0]?.content).toContain('shared hobby');
    expect(embeddedTexts.join('\n')).not.toContain('private secret');
    expect(embeddedTexts.join('\n')).not.toContain('relationship detail');
  });

  it('never recalls private or relationship memory across channels and separates DM/group domains', async()=>{const store=await storage();let scope:MemoryScope='private',now=1;const writer=new SemanticMemoryAdapter({storage:store,logger,scopeForExchange:()=>scope,now:()=>now});await writer.remember({botId:'bot',channelId:'guild-a',userId:'user',user:message('user','private guild'),assistant:message('assistant','p')});scope='relationship';now=2;await writer.remember({botId:'bot',channelId:'guild-a',userId:'user',user:message('user','relationship guild'),assistant:message('assistant','r')});scope='shared';now=3;await writer.remember({botId:'bot',channelId:'guild-a',userId:'user',user:message('user','shared guild'),assistant:message('assistant','s')});const reader=new SemanticMemoryAdapter({storage:store,logger,allowedScopes:()=>['private','relationship','shared'],channelDomain:(id)=>id.startsWith('guild-')?'guild:g':`dm:${id}`});const guild=await reader.recall({botId:'bot',channelId:'guild-b',userId:'user',query:'guild'});expect(guild.map(x=>x.content).join('\n')).toContain('shared guild');expect(guild.map(x=>x.content).join('\n')).not.toContain('private guild');expect(guild.map(x=>x.content).join('\n')).not.toContain('relationship guild');expect(await reader.recall({botId:'bot',channelId:'dm-user',userId:'user',query:'guild'})).toEqual([]);});

  it('isolates memories by bot and user and falls back to recent records', async () => {
    const store = await storage();
    let now = 100;
    const adapter = new SemanticMemoryAdapter({ storage: store, logger, recallLimit: 2, now: () => now });
    await remember(adapter, 'older unrelated note', 100);
    now = 200;
    await remember(adapter, 'newer unrelated note', 200);
    await store.save('semantic-memory:other:someone:1:x', {
      id: 'x', botId: 'other', channelId: 'channel', userId: 'someone', scope: 'shared',
      text: 'must not leak', user: message('user', 'must not leak'),
      assistant: message('assistant', 'no'), createdAt: 300,
    } satisfies SemanticMemoryRecord);

    const recalled = await adapter.recall({ botId: 'bot', channelId: 'channel', userId: 'user', query: 'no keyword match' });
    expect(recalled).toHaveLength(2);
    expect(recalled[0]?.content).toContain('newer unrelated note');
    expect(recalled.map(({ content }) => content).join('\n')).not.toContain('must not leak');
  });
});

describe('SemanticMemoryAdapter embedding index and hybrid recall', () => {
  /** Two semantic axes: cats/felines vs dogs/canines; "feline" shares no token with the cat record. */
  function axisProvider(overrides: Partial<EmbeddingProvider> = {}): EmbeddingProvider {
    return {
      name: 'axis',
      providerId: 'emb-provider',
      model: 'emb-1',
      async embed(input) {
        const rows = Array.isArray(input) ? input : [input];
        return rows.map((text) => {
          const t = text.toLowerCase();
          return [/cat|feline|kitten/.test(t) ? 1 : 0, /dog|canine|puppy/.test(t) ? 1 : 0];
        });
      },
      ...overrides,
    };
  }

  async function seededWithVectors(): Promise<{ store: Storage; adapter: SemanticMemoryAdapter }> {
    const store = await storage();
    let now = 100;
    const adapter = new SemanticMemoryAdapter({
      storage: store, logger, embedding: axisProvider(), now: () => now,
    });
    await remember(adapter, 'the cat sleeps all afternoon', 100);
    now = 200;
    await remember(adapter, 'the dog runs in the park', 200);
    return { store, adapter };
  }

  it('indexes at write time with provider/model/dimension/text-hash fingerprint', async () => {
    const { store } = await seededWithVectors();
    const rows = await store.query<SemanticMemoryRecord>({ prefix: 'semantic-memory:' });
    expect(rows).toHaveLength(2);
    for (const { value } of rows) {
      expect(value.vector).toHaveLength(2);
      expect(value.embeddingProviderId).toBe('emb-provider');
      expect(value.embeddingModel).toBe('emb-1');
      expect(value.embeddingDimension).toBe(2);
      expect(value.embeddingTextHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('fuses vector hits: a synonym query surfaces the record keywords miss', async () => {
    const { adapter } = await seededWithVectors();
    const recalled = await adapter.recall({ botId: 'bot', channelId: 'channel', userId: 'user', query: 'feline' });
    expect(recalled[0]?.content).toContain('the cat sleeps');
    expect(adapter.recallReport()).toMatchObject({
      mode: 'hybrid', providerId: 'emb-provider', model: 'emb-1', dimension: 2, vectorsScanned: 2,
    });
    expect(adapter.recallReport()?.degradedReason).toBeUndefined();
  });

  it('indexMissing skips fresh vectors and rebuilds on model or text change', async () => {
    const { store, adapter } = await seededWithVectors();
    await expect(adapter.indexMissing({ botId: 'bot' }))
      .resolves.toMatchObject({ mode: 'indexed', indexed: 0, skipped: 2, scanned: 2, truncated: false });

    // Model change = fingerprint change: rebuild, never mix vector spaces.
    const v2 = new SemanticMemoryAdapter({
      storage: store, logger,
      embedding: axisProvider({ model: 'emb-2', embed: async (input) => (Array.isArray(input) ? input : [input]).map(() => [1, 0, 0]) }),
    });
    await expect(v2.indexMissing({ botId: 'bot' }))
      .resolves.toMatchObject({ mode: 'indexed', indexed: 2, skipped: 0, dimension: 3, model: 'emb-2' });
    const rows = await store.query<SemanticMemoryRecord>({ prefix: 'semantic-memory:' });
    expect(rows.every(({ value }) => value.embeddingModel === 'emb-2' && value.vector?.length === 3)).toBe(true);

    // Text edited under the same fingerprint: hash mismatch forces rebuild.
    const edited = rows[0]!;
    await store.save(edited.key, { ...edited.value, text: 'the kitten plays with yarn' });
    await expect(v2.indexMissing({ botId: 'bot' }))
      .resolves.toMatchObject({ mode: 'indexed', indexed: 1, skipped: 1 });
  });

  it('degrades explicitly with no embedding provider configured', async () => {
    const store = await storage();
    let now = 100;
    const adapter = new SemanticMemoryAdapter({ storage: store, logger, now: () => now });
    await remember(adapter, 'jasmine tea preference', 100);
    now = 200;
    await remember(adapter, 'coffee preference', 200);
    const recalled = await adapter.recall({ botId: 'bot', channelId: 'channel', userId: 'user', query: 'jasmine' });
    expect(recalled[0]?.content).toContain('jasmine tea');
    expect(adapter.recallReport()).toMatchObject({ mode: 'keyword', vectorsScanned: 0 });
    expect(adapter.recallReport()?.degradedReason).toContain('no embedding provider configured');
    await expect(adapter.indexMissing({ botId: 'bot' })).resolves.toMatchObject({
      mode: 'keyword-only', indexed: 0,
    });
  });

  it('degrades explicitly when provider resolution fails', async () => {
    const { store } = await seededWithVectors();
    const adapter = new SemanticMemoryAdapter({
      storage: store, logger,
      embedding: { resolve: async () => { throw new Error('no enabled embedding provider is configured'); } },
    });
    const recalled = await adapter.recall({ botId: 'bot', channelId: 'channel', userId: 'user', query: 'cat' });
    expect(recalled[0]?.content).toContain('the cat sleeps');
    expect(adapter.recallReport()?.mode).toBe('keyword');
    expect(adapter.recallReport()?.degradedReason).toContain('embedding provider unavailable');
    await expect(adapter.indexMissing({ botId: 'bot' })).resolves.toMatchObject({ mode: 'keyword-only' });
  });

  it('degrades explicitly when the query embedding call fails or times out', async () => {
    const { store } = await seededWithVectors();
    const failing = new SemanticMemoryAdapter({
      storage: store, logger,
      embedding: axisProvider({ embed: async () => { throw new Error('HTTP 503'); } }),
    });
    const recalled = await failing.recall({ botId: 'bot', channelId: 'channel', userId: 'user', query: 'cat' });
    expect(recalled[0]?.content).toContain('the cat sleeps');
    expect(failing.recallReport()?.degradedReason).toContain('embedding query failed');

    const hanging = new SemanticMemoryAdapter({
      storage: store, logger, embeddingTimeoutMs: 10,
      embedding: axisProvider({ embed: () => new Promise<number[][]>(() => {}) }),
    });
    const timedOut = await hanging.recall({ botId: 'bot', channelId: 'channel', userId: 'user', query: 'cat' });
    expect(timedOut[0]?.content).toContain('the cat sleeps');
    expect(hanging.recallReport()?.degradedReason).toContain('timed out');
  });

  it('degrades explicitly on dimension mismatch instead of comparing across spaces', async () => {
    const { store } = await seededWithVectors();
    // Same fingerprint identity, but the model now returns 3-dim vectors.
    const drifted = new SemanticMemoryAdapter({
      storage: store, logger,
      embedding: axisProvider({ embed: async (input) => (Array.isArray(input) ? input : [input]).map(() => [1, 0, 0]) }),
    });
    const recalled = await drifted.recall({ botId: 'bot', channelId: 'channel', userId: 'user', query: 'cat' });
    expect(recalled[0]?.content).toContain('the cat sleeps');
    expect(drifted.recallReport()).toMatchObject({ mode: 'keyword', dimension: 2, vectorsScanned: 0 });
    expect(drifted.recallReport()?.degradedReason).toContain('refusing to compare across dimensions');
  });

  it('degrades explicitly when no usable vectors exist and never backfills on recall', async () => {
    const store = await storage();
    let now = 100;
    const writer = new SemanticMemoryAdapter({ storage: store, logger, now: () => now });
    await remember(writer, 'the cat sleeps all afternoon', 100);
    now = 200;
    await remember(writer, 'the dog runs in the park', 200);

    const embedded: string[][] = [];
    const base = axisProvider();
    const adapter = new SemanticMemoryAdapter({
      storage: store, logger,
      embedding: {
        ...base,
        embed: async (input) => {
          embedded.push(Array.isArray(input) ? input : [input]);
          return base.embed(input);
        },
      },
    });
    const recalled = await adapter.recall({ botId: 'bot', channelId: 'channel', userId: 'user', query: 'cat' });
    expect(recalled[0]?.content).toContain('the cat sleeps');
    expect(adapter.recallReport()?.mode).toBe('keyword');
    expect(adapter.recallReport()?.degradedReason).toContain('no memory vectors stored');
    // Chat turn embedded nothing at all (no query embed, no record backfill).
    expect(embedded).toEqual([]);
    const rows = await store.query<SemanticMemoryRecord>({ prefix: 'semantic-memory:' });
    expect(rows.every(({ value }) => value.vector === undefined)).toBe(true);

    // The admin/write surface is where backfill happens.
    await expect(adapter.indexMissing({ botId: 'bot' }))
      .resolves.toMatchObject({ mode: 'indexed', indexed: 2 });
    const hybrid = await adapter.recall({ botId: 'bot', channelId: 'channel', userId: 'user', query: 'feline' });
    expect(hybrid[0]?.content).toContain('the cat sleeps');
    expect(adapter.recallReport()?.mode).toBe('hybrid');
  });

  it('bounds indexMissing scan with truncated reporting', async () => {
    const store = await storage();
    let now = 0;
    const writer = new SemanticMemoryAdapter({ storage: store, logger, now: () => ++now });
    for (let i = 0; i < 5; i += 1) await remember(writer, `note ${i} about cats`, i);
    const adapter = new SemanticMemoryAdapter({ storage: store, logger, embedding: axisProvider() });
    const report = await adapter.indexMissing({ botId: 'bot', limit: 3 });
    expect(report).toMatchObject({ mode: 'indexed', scanned: 3, indexed: 3, truncated: true });
  });
});
