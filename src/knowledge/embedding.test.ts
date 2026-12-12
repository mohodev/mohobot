import { describe, expect, it } from 'vitest';

import type { EmbeddingProvider } from '../ai/embeddings.js';
import { createNullLogger } from '../core/logger.js';
import { MemoryStorage } from '../storage/memory.js';
import {
  indexKnowledgeBase,
  searchKnowledgeHybrid,
  type ResolvedEmbeddingProvider,
} from './embedding.js';
import { KnowledgeBaseStore } from './store.js';
import { KnowledgeVectorStore } from './vector-store.js';

/**
 * Deterministic fake embedder: two semantic axes. Texts about cats/felines
 * land on axis 0, dogs/canines on axis 1, everything else near origin.
 * The query word "feline" shares no token with the cat chunk, so only the
 * vector path can surface it.
 */
function fakeProvider(model = 'emb-1', dimension = 2): ResolvedEmbeddingProvider {
  const provider: EmbeddingProvider = {
    name: 'fake',
    model,
    async embed(input) {
      const rows = Array.isArray(input) ? input : [input];
      return rows.map((text) => {
        const t = text.toLowerCase();
        const cat = /cat|feline|kitten/.test(t) ? 1 : 0;
        const dog = /dog|canine|puppy/.test(t) ? 1 : 0;
        const base = [cat, dog];
        return Array.from({ length: dimension }, (_, i) => base[i] ?? 0.01);
      });
    },
  };
  return { provider, providerId: 'emb-provider', model };
}

async function seeded(): Promise<{ store: KnowledgeBaseStore; vectors: KnowledgeVectorStore }> {
  const storage = new MemoryStorage({ logger: createNullLogger() });
  await storage.init();
  const store = new KnowledgeBaseStore(storage);
  await store.create({ id: 'kb', name: 'animals' });
  await store.upsertDocument({
    baseId: 'kb',
    id: 'doc-cat',
    name: 'cats',
    text: 'The cat sleeps on the warm windowsill all afternoon.',
  });
  await store.upsertDocument({
    baseId: 'kb',
    id: 'doc-dog',
    name: 'dogs',
    text: 'The dog runs through the park chasing a ball.',
  });
  return { store, vectors: new KnowledgeVectorStore(':memory:') };
}

describe('knowledge embedding indexing', () => {
  it('indexes chunks, skips fresh ones, and rebuilds on model change', async () => {
    const { store, vectors } = await seeded();
    const first = await indexKnowledgeBase({
      store, vectors, resolved: fakeProvider(), baseId: 'kb',
    });
    expect(first).toMatchObject({ indexed: 2, skipped: 0, totalChunks: 2, dimension: 2 });
    expect(vectors.countForBase('kb')).toBe(2);

    const second = await indexKnowledgeBase({
      store, vectors, resolved: fakeProvider(), baseId: 'kb',
    });
    expect(second).toMatchObject({ indexed: 0, skipped: 2 });

    // Model change = fingerprint change: rebuild, never mix.
    const rebuilt = await indexKnowledgeBase({
      store, vectors, resolved: fakeProvider('emb-2', 3), baseId: 'kb',
    });
    expect(rebuilt).toMatchObject({ indexed: 2, skipped: 0, dimension: 3, model: 'emb-2' });
    expect(
      vectors.listForBase('kb', { providerId: 'emb-provider', model: 'emb-1' }).rows,
    ).toHaveLength(0);
    expect(
      vectors.listForBase('kb', { providerId: 'emb-provider', model: 'emb-2' }).rows,
    ).toHaveLength(2);
  });

  it('re-indexes a chunk whose text changed and prunes deleted chunks', async () => {
    const { store, vectors } = await seeded();
    await indexKnowledgeBase({ store, vectors, resolved: fakeProvider(), baseId: 'kb' });
    await store.upsertDocument({
      baseId: 'kb',
      id: 'doc-cat',
      name: 'cats',
      text: 'A kitten plays with yarn near the door.',
    });
    const report = await indexKnowledgeBase({
      store, vectors, resolved: fakeProvider(), baseId: 'kb',
    });
    expect(report.indexed).toBe(1);
    expect(report.skipped).toBe(1);

    await store.deleteDocument('kb', 'doc-dog');
    const pruned = await indexKnowledgeBase({
      store, vectors, resolved: fakeProvider(), baseId: 'kb',
    });
    expect(pruned.pruned).toBe(1);
    expect(vectors.countForBase('kb')).toBe(1);
  });
});

describe('knowledge hybrid search', () => {
  it('fuses vector hits: a synonym query surfaces the chunk keywords miss', async () => {
    const { store, vectors } = await seeded();
    const result = await searchKnowledgeHybrid({
      store,
      vectors,
      resolved: fakeProvider(),
      baseId: 'kb',
      query: 'feline',
      limit: 5,
      backfill: true,
    });
    expect(result.mode).toBe('hybrid');
    expect(result.indexReport).toMatchObject({ indexed: 2 });
    expect(result.hits[0]?.documentId).toBe('doc-cat');
    expect(result.hits[0]?.score).toBe(0); // keyword missed it entirely
    expect(result.hits[0]?.vectorScore).toBeCloseTo(1);
    expect(result.hits.some((hit) => hit.documentId === 'doc-dog')).toBe(false);
  });

  it('degrades explicitly to keyword when no provider resolves', async () => {
    const { store, vectors } = await seeded();
    const result = await searchKnowledgeHybrid({
      store,
      vectors,
      resolved: { error: 'no enabled embedding provider is configured' },
      baseId: 'kb',
      query: 'cat',
      limit: 5,
    });
    expect(result.mode).toBe('keyword');
    expect(result.degradedReason).toContain('no enabled embedding provider');
    expect(result.hits[0]?.documentId).toBe('doc-cat');
    expect(result.hits[0]?.vectorScore).toBeNull();
  });

  it('degrades explicitly when vectors are missing or the provider fails', async () => {
    const { store, vectors } = await seeded();
    const missing = await searchKnowledgeHybrid({
      store, vectors, resolved: fakeProvider(), baseId: 'kb', query: 'cat', limit: 5,
    });
    expect(missing.mode).toBe('keyword');
    expect(missing.degradedReason).toContain('no chunk vectors stored');

    await indexKnowledgeBase({ store, vectors, resolved: fakeProvider(), baseId: 'kb' });
    const failing: ResolvedEmbeddingProvider = {
      providerId: 'emb-provider',
      model: 'emb-1',
      provider: {
        name: 'failing',
        model: 'emb-1',
        async embed() {
          throw new Error('embedding request failed: HTTP 503');
        },
      },
    };
    const failed = await searchKnowledgeHybrid({
      store, vectors, resolved: failing, baseId: 'kb', query: 'cat', limit: 5,
    });
    expect(failed.mode).toBe('keyword');
    expect(failed.degradedReason).toContain('HTTP 503');
    expect(failed.hits[0]?.documentId).toBe('doc-cat');
  });

  it('refuses to compare across dimensions after a silent model swap', async () => {
    const { store, vectors } = await seeded();
    await indexKnowledgeBase({ store, vectors, resolved: fakeProvider('emb-1', 2), baseId: 'kb' });
    // Same provider+model name, but the endpoint now returns 3-dim vectors.
    const swapped = await searchKnowledgeHybrid({
      store,
      vectors,
      resolved: fakeProvider('emb-1', 3),
      baseId: 'kb',
      query: 'cat',
      limit: 5,
    });
    expect(swapped.mode).toBe('keyword');
    expect(swapped.degradedReason).toContain('dimension');
    expect(swapped.hits[0]?.vectorScore).toBeNull();
  });
});
