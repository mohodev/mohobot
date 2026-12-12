import { describe, expect, it } from 'vitest';

import { createNullLogger } from '../core/logger.js';
import {
  cosineSimilarity,
  OpenAIEmbeddingProvider,
  semanticTopK,
  type EmbeddingProvider,
} from './embeddings.js';

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; json: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const { status, json } = handler(String(url), init);
    return { status, ok: status >= 200 && status < 300, json: async () => json };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function provider(fetchImpl: typeof fetch): OpenAIEmbeddingProvider {
  return new OpenAIEmbeddingProvider(
    { baseUrl: 'https://embed.example/v1/', apiKey: 'sk-test-secret', model: 'emb-1', fetchImpl },
    createNullLogger(),
  );
}

describe('embeddings', () => {
  it('calculates cosine similarity', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBe(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1], [1, 0])).toBe(0);
  });

  it('batches missing vectors and ranks semantic matches', async () => {
    const p: EmbeddingProvider = {
      name: 'test',
      model: 'test',
      async embed(input) {
        const rows = Array.isArray(input) ? input : [input];
        return rows.map((x) => (x.includes('cat') ? [1, 0] : [0, 1]));
      },
    };
    const r = await semanticTopK(
      p,
      'cat',
      [
        { id: 'a', text: 'cat', value: 1 },
        { id: 'b', text: 'dog', value: 2 },
      ],
      1,
    );
    expect(r[0]?.id).toBe('a');
    expect(r[0]?.score).toBe(1);
  });

  it('calls {baseUrl}/embeddings and reorders results by index', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 200,
      json: {
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
      },
    }));
    const vectors = await provider(fetchImpl).embed(['cat', 'dog']);
    expect(vectors).toEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(calls[0]?.url).toBe('https://embed.example/v1/embeddings');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer sk-test-secret');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      model: 'emb-1',
      input: ['cat', 'dog'],
    });
  });

  it('propagates HTTP failure without leaking the key', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 401, json: { error: 'nope' } }));
    await expect(provider(fetchImpl).embed('cat')).rejects.toThrow('HTTP 401');
    await expect(provider(fetchImpl).embed('cat')).rejects.not.toThrow('sk-test-secret');
  });

  it('rejects count mismatch, duplicate index, and mixed dimensions', async () => {
    const short = fakeFetch(() => ({ status: 200, json: { data: [{ index: 0, embedding: [1] }] } }));
    await expect(provider(short.fetchImpl).embed(['a', 'b'])).rejects.toThrow('1 vectors for 2 inputs');

    const dup = fakeFetch(() => ({
      status: 200,
      json: { data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [2] }] },
    }));
    await expect(provider(dup.fetchImpl).embed(['a', 'b'])).rejects.toThrow('duplicate index 0');

    const mixed = fakeFetch(() => ({
      status: 200,
      json: { data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [1, 0, 0] }] },
    }));
    await expect(provider(mixed.fetchImpl).embed(['a', 'b'])).rejects.toThrow('mixes dimensions 2 and 3');

    const nan = fakeFetch(() => ({
      status: 200,
      json: { data: [{ index: 0, embedding: [Number.NaN] }] },
    }));
    // JSON transport would turn NaN into null; either way it must reject.
    await expect(provider(nan.fetchImpl).embed('a')).rejects.toThrow('invalid vector');
  });

  it('rejects empty input before any network call', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, json: { data: [] } }));
    await expect(provider(fetchImpl).embed('  ')).rejects.toThrow('non-empty');
    await expect(provider(fetchImpl).embed([])).rejects.toThrow('non-empty');
    expect(calls).toHaveLength(0);
  });
});
