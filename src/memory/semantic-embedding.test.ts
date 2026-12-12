import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { createNullLogger } from '../core/logger.js';
import { registries } from '../core/registries.js';
import { MemoryStorage } from '../storage/memory.js';
import '../storage/index.js';
import { handleMemoryRoutes } from '../admin/api-routes/memory.js';
import type { AdminApiRouteContext, AdminApiRouteRequest } from '../admin/api-router.js';
import { createConfiguredMemoryEmbedding } from './semantic-embedding.js';
import { SemanticMemoryAdapter, type SemanticMemoryRecord } from './semantic-memory.js';

const logger = createNullLogger();

/** Explicit state root with one configured embedding provider (env-placeholder key). */
async function stateRoot(withProvider = true): Promise<{ rootDir: string; dataDir: string }> {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'moho-semantic-emb-'));
  const dataDir = path.join(rootDir, 'data');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, 'config.json'), JSON.stringify({
    provider: withProvider
      ? [{ id: 'emb/text-embedding', enable: true, provider_source_id: 'emb', model: 'text-embedding', provider_type: 'embedding' }]
      : [],
    provider_sources: withProvider
      ? [{ id: 'emb', enable: true, api_base: 'https://embedding.example/v1', key: ['${TEST_EMB_KEY}'], provider_type: 'embedding' }]
      : [],
    provider_settings: {},
  }));
  return { rootDir, dataDir };
}

/** Mock OpenAI-compatible embeddings endpoint; records requests, never networks. */
function mockFetch(calls: Array<{ url: string; authorization?: string; inputs: string[] }>): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    const headers = init?.headers as Record<string, string>;
    calls.push({ url: String(url), authorization: headers.authorization, inputs: body.input });
    return new Response(JSON.stringify({
      data: body.input.map((text, index) => ({
        index,
        embedding: /cat|feline/.test(text.toLowerCase()) ? [1, 0] : [0, 1],
      })),
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

async function memoryStorage(): Promise<MemoryStorage> {
  const store = new MemoryStorage({ logger });
  await store.init();
  return store;
}

describe('configured semantic-memory embedding', () => {
  it('resolves the configured provider lazily, caches, and keeps the key in the header only', async () => {
    const { rootDir, dataDir } = await stateRoot();
    const calls: Array<{ url: string; authorization?: string; inputs: string[] }> = [];
    let now = 1_000;
    const source = createConfiguredMemoryEmbedding({
      rootDir, dataDir,
      env: { TEST_EMB_KEY: 'test-secret-value' },
      fetchImpl: mockFetch(calls),
      logger,
      now: () => now,
    });
    if (!('resolve' in source)) throw new Error('expected lazy source');
    const first = await source.resolve();
    expect(first).toMatchObject({ providerId: 'emb/text-embedding', model: 'text-embedding' });
    await first.provider.embed(['the cat sleeps']);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://embedding.example/v1/embeddings');
    expect(calls[0]?.authorization).toBe('Bearer test-secret-value');

    // Cached within the window; re-resolves after it (hot-apply).
    expect(await source.resolve()).toBe(first);
    now += 31_000;
    expect(await source.resolve()).not.toBe(first);
  });

  it('fails resolution explicitly when no embedding provider is configured', async () => {
    const { rootDir, dataDir } = await stateRoot(false);
    const source = createConfiguredMemoryEmbedding({ rootDir, dataDir, env: {}, logger });
    if (!('resolve' in source)) throw new Error('expected lazy source');
    await expect(source.resolve()).rejects.toThrow(/no enabled embedding provider/);

    const store = await memoryStorage();
    const adapter = new SemanticMemoryAdapter({ storage: store, logger, embedding: source });
    await adapter.remember({
      botId: 'bot', channelId: 'c', userId: 'u',
      user: { role: 'user', content: 'jasmine tea' },
      assistant: { role: 'assistant', content: 'noted' },
    });
    const recalled = await adapter.recall({ botId: 'bot', channelId: 'c', userId: 'u', query: 'jasmine' });
    expect(recalled[0]?.content).toContain('jasmine tea');
    expect(adapter.recallReport()?.mode).toBe('keyword');
    expect(adapter.recallReport()?.degradedReason).toContain('embedding provider unavailable');
  });

  it('factory wires configured embedding into the semantic adapter (double opt-in)', async () => {
    const { rootDir, dataDir } = await stateRoot();
    const store = await memoryStorage();
    const calls: Array<{ url: string; authorization?: string; inputs: string[] }> = [];
    process.env.TEST_EMB_KEY = 'test-secret-value';
    try {
      const memory = registries.memories.require('semantic')({
        botId: 'bot', logger, storage: store, options: {},
        rootDir, dataDir, fetchImpl: mockFetch(calls),
      }) as SemanticMemoryAdapter;
      await memory.remember({
        botId: 'bot', channelId: 'c', userId: 'u',
        user: { role: 'user', content: 'the cat sleeps' },
        assistant: { role: 'assistant', content: 'noted' },
      });
      const rows = await store.query<SemanticMemoryRecord>({ prefix: 'semantic-memory:' });
      expect(rows[0]?.value).toMatchObject({
        embeddingProviderId: 'emb/text-embedding',
        embeddingModel: 'text-embedding',
        embeddingDimension: 2,
      });
      const recalled = await memory.recall({ botId: 'bot', channelId: 'c', userId: 'u', query: 'feline' });
      expect(recalled[0]?.content).toContain('the cat sleeps');
      expect(memory.recallReport()?.mode).toBe('hybrid');
    } finally {
      delete process.env.TEST_EMB_KEY;
    }
  });

  it('factory honors options.embedding=false and absent rootDir (keyword-only, no calls)', async () => {
    const { rootDir, dataDir } = await stateRoot();
    const store = await memoryStorage();
    const calls: Array<{ url: string; authorization?: string; inputs: string[] }> = [];
    for (const deps of [
      { options: { embedding: false }, rootDir, dataDir },
      { options: {} },
    ]) {
      const memory = registries.memories.require('semantic')({
        botId: 'bot', logger, storage: store, fetchImpl: mockFetch(calls), ...deps,
      }) as SemanticMemoryAdapter;
      await memory.remember({
        botId: 'bot', channelId: 'c', userId: 'u',
        user: { role: 'user', content: 'jasmine tea' },
        assistant: { role: 'assistant', content: 'noted' },
      });
      await memory.recall({ botId: 'bot', channelId: 'c', userId: 'u', query: 'jasmine' });
      expect(memory.recallReport()?.degradedReason).toContain('no embedding provider configured');
    }
    expect(calls).toEqual([]);
    const rows = await store.query<SemanticMemoryRecord>({ prefix: 'semantic-memory:' });
    expect(rows.every(({ value }) => value.vector === undefined)).toBe(true);
  });

  it('admin index route backfills and reports degradation in the envelope', async () => {
    const { rootDir, dataDir } = await stateRoot(false);
    const store = await memoryStorage();
    const writer = new SemanticMemoryAdapter({ storage: store, logger });
    await writer.remember({
      botId: 'bot', channelId: 'c', userId: 'u',
      user: { role: 'user', content: 'the cat sleeps' },
      assistant: { role: 'assistant', content: 'noted' },
    });
    const ctx = {
      deps: { opts: { storage: store, logger, rootDir }, dataDir },
      ok: (value: Record<string, unknown>) => ({ status: 200, body: { ok: true, ...value } }),
    } as unknown as AdminApiRouteContext;
    const route = {
      method: 'POST',
      pathname: '/api/memory/semantic/index',
      url: new URL('http://localhost/api/memory/semantic/index'),
      input: { botId: 'bot' },
      auth: { principal: { id: 'admin' } },
    } as unknown as AdminApiRouteRequest;
    const result = await handleMemoryRoutes(ctx, route);
    expect(result?.status).toBe(200);
    const body = result?.body as { ok: boolean; index: { mode: string; degradedReason?: string; indexed: number } };
    expect(body.ok).toBe(true);
    // No provider configured: explicit keyword-only, record untouched.
    expect(body.index.mode).toBe('keyword-only');
    expect(body.index.degradedReason).toContain('embedding provider unavailable');
    expect(body.index.indexed).toBe(0);
  });
});
