import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The framework package owns ../registry.js and lands in parallel; until it
// is merged, defineRoute is the identity function the contract describes.
vi.mock('../registry.js', () => ({
  defineRoute: (route: unknown) => route,
}));

import { routes } from './knowledge.js';
import { KnowledgeBaseStore } from '../../../knowledge/store.js';
import { MemoryStorage } from '../../../storage/memory.js';
import { createNullLogger } from '../../../core/logger.js';
import { KnowledgeVectorStore } from '../../../knowledge/vector-store.js';

interface Result { status: number; body: any }

let store: KnowledgeBaseStore;

beforeEach(async () => {
  const storage = new MemoryStorage({ logger: createNullLogger() });
  await storage.init();
  store = new KnowledgeBaseStore(storage);
});

async function call(
  method: string,
  routePath: string,
  ctx: Record<string, unknown> = {},
): Promise<Result> {
  const route = routes.find((r: any) => r.method === method && r.path === routePath) as any;
  expect(route, `${method} ${routePath} registered`).toBeDefined();
  return route.handler({
    deps: { knowledge: store },
    params: {},
    query: {},
    body: {},
    principal: { id: 'admin-1' },
    headers: {},
    ...ctx,
  });
}

async function createKb(name = '手册库'): Promise<any> {
  const res = await call('POST', '/api/v1/knowledge-bases', {
    body: { kb_name: name, description: 'desc', embedding_provider_id: 'emb-1' },
  });
  expect(res.status).toBe(201);
  expect(res.body.status).toBe('ok');
  return res.body.data;
}

function multipart(files: Array<{ filename: string; data: Buffer; contentType?: string }>, fields: Record<string, string> = {}) {
  return {
    body: {
      fields,
      files: files.map((f, i) => ({
        name: `file${i}`,
        filename: f.filename,
        contentType: f.contentType ?? 'text/plain',
        data: f.data,
      })),
    },
  };
}

describe('knowledge routes registration', () => {
  it('registers the frontend generated-client paths plus search/bindings mirrors', () => {
    const registered = routes.map((r: any) => `${r.method} ${r.path}`).sort();
    expect(registered).toEqual([
      'DELETE /api/v1/knowledge-bases/{kb_id}',
      'DELETE /api/v1/knowledge-bases/{kb_id}/bindings/{target_type}/{target_id}',
      'DELETE /api/v1/knowledge-bases/{kb_id}/chunks/{chunk_id}',
      'DELETE /api/v1/knowledge-bases/{kb_id}/documents/{document_id}',
      'GET /api/v1/knowledge-bases',
      'GET /api/v1/knowledge-bases/tasks/{task_id}',
      'GET /api/v1/knowledge-bases/{kb_id}',
      'GET /api/v1/knowledge-bases/{kb_id}/bindings',
      'GET /api/v1/knowledge-bases/{kb_id}/chunks',
      'GET /api/v1/knowledge-bases/{kb_id}/documents',
      'GET /api/v1/knowledge-bases/{kb_id}/documents/{document_id}',
      'GET /api/v1/knowledge-bases/{kb_id}/search',
      'GET /api/v1/knowledge-bases/{kb_id}/stats',
      'POST /api/v1/knowledge-bases',
      'POST /api/v1/knowledge-bases/{kb_id}/bindings',
      'POST /api/v1/knowledge-bases/{kb_id}/documents',
      'POST /api/v1/knowledge-bases/{kb_id}/documents/import',
      'POST /api/v1/knowledge-bases/{kb_id}/documents/import-url',
      'POST /api/v1/knowledge-bases/{kb_id}/retrieve',
      'PUT /api/v1/knowledge-bases/{kb_id}',
    ].sort());
  });

  it('aligns permission/risk/confirmation with the old route policy', () => {
    const byKey = new Map(routes.map((r: any) => [`${r.method} ${r.path}`, r]));
    const pick = (key: string) => {
      const r = byKey.get(key);
      return { permission: r.permission, risk: r.risk, confirmation: r.confirmation };
    };
    expect(pick('GET /api/v1/knowledge-bases')).toEqual({ permission: 'knowledge.read', risk: 'read', confirmation: false });
    expect(pick('POST /api/v1/knowledge-bases')).toEqual({ permission: 'knowledge.write', risk: 'impact', confirmation: true });
    expect(pick('PUT /api/v1/knowledge-bases/{kb_id}')).toEqual({ permission: 'knowledge.write', risk: 'impact', confirmation: true });
    expect(pick('POST /api/v1/knowledge-bases/{kb_id}/documents')).toEqual({ permission: 'knowledge.write', risk: 'impact', confirmation: true });
    expect(pick('POST /api/v1/knowledge-bases/{kb_id}/bindings')).toEqual({ permission: 'knowledge.write', risk: 'impact', confirmation: true });
    expect(pick('DELETE /api/v1/knowledge-bases/{kb_id}')).toEqual({ permission: 'knowledge.delete', risk: 'dangerous', confirmation: true });
    expect(pick('DELETE /api/v1/knowledge-bases/{kb_id}/documents/{document_id}')).toEqual({ permission: 'knowledge.delete', risk: 'dangerous', confirmation: true });
    expect(pick('DELETE /api/v1/knowledge-bases/{kb_id}/bindings/{target_type}/{target_id}')).toEqual({ permission: 'knowledge.delete', risk: 'dangerous', confirmation: true });
    expect(pick('POST /api/v1/knowledge-bases/{kb_id}/retrieve')).toEqual({ permission: 'knowledge.read', risk: 'read', confirmation: false });
  });
});

describe('knowledge base CRUD', () => {
  it('creates, lists, gets and deletes with the frontend shape', async () => {
    const kb = await createKb();
    expect(kb).toMatchObject({
      kb_name: '手册库',
      description: 'desc',
      doc_count: 0,
      chunk_count: 0,
      init_error: null,
      embedding_provider_id: 'emb-1',
    });
    expect(kb.kb_id).toBeTruthy();
    expect(kb.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const list = await call('GET', '/api/v1/knowledge-bases', { query: { page: '1', page_size: '10' } });
    expect(list.body.data.total).toBe(1);
    expect(list.body.data.items[0].kb_id).toBe(kb.kb_id);

    const got = await call('GET', '/api/v1/knowledge-bases/{kb_id}', { params: { kb_id: kb.kb_id } });
    expect(got.body.data.kb_name).toBe('手册库');

    const stats = await call('GET', '/api/v1/knowledge-bases/{kb_id}/stats', { params: { kb_id: kb.kb_id } });
    expect(stats.body.data).toMatchObject({ doc_count: 0, chunk_count: 0 });

    const deleted = await call('DELETE', '/api/v1/knowledge-bases/{kb_id}', { params: { kb_id: kb.kb_id } });
    expect(deleted.body.data).toMatchObject({ kb_id: kb.kb_id, deleted: true });

    const missing = await call('GET', '/api/v1/knowledge-bases/{kb_id}', { params: { kb_id: kb.kb_id } });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ status: 'error', data: {} });
  });

  it('rejects empty names and duplicate ids, 404s unknown deletes', async () => {
    const empty = await call('POST', '/api/v1/knowledge-bases', { body: { kb_name: '  ' } });
    expect(empty.status).toBe(400);

    await call('POST', '/api/v1/knowledge-bases', { body: { kb_id: 'fixed', kb_name: 'A' } });
    const dup = await call('POST', '/api/v1/knowledge-bases', { body: { kb_id: 'fixed', kb_name: 'B' } });
    expect(dup.status).toBe(409);

    const missing = await call('DELETE', '/api/v1/knowledge-bases/{kb_id}', { params: { kb_id: 'nope' } });
    expect(missing.status).toBe(404);
  });

  it('update persists name/description/metadata and refuses fixed chunk settings', async () => {
    const kb = await createKb();
    const res = await call('PUT', '/api/v1/knowledge-bases/{kb_id}', {
      params: { kb_id: kb.kb_id },
      body: {
        kb_name: '新名字',
        description: 'new desc',
        emoji: '🧠',
        embedding_provider_id: 'emb-2',
        rerank_provider_id: null,
        chunk_size: 1200,
        chunk_overlap: 160,
        top_m_final: 3,
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      kb_name: '新名字',
      description: 'new desc',
      emoji: '🧠',
      embedding_provider_id: 'emb-2',
      rerank_provider_id: null,
      chunk_size: 1200,
      top_m_final: 3,
    });
    const route = routes.find((r: any) => r.method === 'PUT') as any;
    expect(route.status).toBe('real');

    const got = await call('GET', '/api/v1/knowledge-bases/{kb_id}', { params: { kb_id: kb.kb_id } });
    expect(got.body.data.kb_name).toBe('新名字');
    expect(got.body.data.embedding_provider_id).toBe('emb-2');

    const fixed = await call('PUT', '/api/v1/knowledge-bases/{kb_id}', {
      params: { kb_id: kb.kb_id },
      body: { chunk_size: 999 },
    });
    expect(fixed.status).toBe(409);

    const missing = await call('PUT', '/api/v1/knowledge-bases/{kb_id}', {
      params: { kb_id: 'nope' },
      body: { kb_name: 'x' },
    });
    expect(missing.status).toBe(404);
  });
});

describe('documents', () => {
  it('uploads multipart files, reports a completed task, lists/gets/deletes', async () => {
    const kb = await createKb();
    const upload = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      ...multipart([
        { filename: 'guide.md', data: Buffer.from('# 指南\nalpha beta alpha 部署说明') },
        { filename: 'notes.txt', data: Buffer.from('gamma delta 笔记') },
        { filename: 'scan.pdf', data: Buffer.from('%PDF-1.4'), contentType: 'application/pdf' },
      ]),
    });
    expect(upload.status).toBe(200);
    expect(upload.body.data).toMatchObject({ file_count: 3, success_count: 2, failed_count: 1 });
    expect(upload.body.data.failures[0].doc_name).toBe('scan.pdf');
    const docId = upload.body.data.documents[0].doc_id;
    expect(upload.body.data.documents[0]).toMatchObject({ doc_name: 'guide.md', file_type: 'md', chunk_count: 1 });

    const task = await call('GET', '/api/v1/knowledge-bases/tasks/{task_id}', {
      params: { task_id: upload.body.data.task_id },
    });
    expect(task.body.data.status).toBe('completed');
    expect(task.body.data.result).toMatchObject({ success_count: 2, failed_count: 1 });

    const list = await call('GET', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      query: { page: '1', page_size: '10' },
    });
    expect(list.body.data.total).toBe(2);
    expect(list.body.data.items.map((d: any) => d.doc_name).sort()).toEqual(['guide.md', 'notes.txt']);

    const filtered = await call('GET', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      query: { search: 'GUIDE' },
    });
    expect(filtered.body.data.total).toBe(1);

    const got = await call('GET', '/api/v1/knowledge-bases/{kb_id}/documents/{document_id}', {
      params: { kb_id: kb.kb_id, document_id: docId },
    });
    expect(got.body.data.content).toContain('alpha beta alpha');
    expect(got.body.data.file_size).toBeGreaterThan(0);

    const stats = await call('GET', '/api/v1/knowledge-bases/{kb_id}/stats', { params: { kb_id: kb.kb_id } });
    expect(stats.body.data).toMatchObject({ doc_count: 2, chunk_count: 2 });

    const deleted = await call('DELETE', '/api/v1/knowledge-bases/{kb_id}/documents/{document_id}', {
      params: { kb_id: kb.kb_id, document_id: docId },
    });
    expect(deleted.body.data.deleted).toBe(true);
    const again = await call('DELETE', '/api/v1/knowledge-bases/{kb_id}/documents/{document_id}', {
      params: { kb_id: kb.kb_id, document_id: docId },
    });
    expect(again.status).toBe(404);
  });

  it('uploads docx via built-in extraction; pdf fails with the supported list', async () => {
    const kb = await createKb();
    // Stored-entry ZIP fixture (docx = zip of word/document.xml).
    const zipOf = (parts: Record<string, string>): Buffer => {
      const locals: Buffer[] = []; const centrals: Buffer[] = []; let offset = 0;
      for (const [name, content] of Object.entries(parts)) {
        const nameBuf = Buffer.from(name); const raw = Buffer.from(content);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
        local.writeUInt32LE(raw.length, 18); local.writeUInt32LE(raw.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        locals.push(local, nameBuf, raw);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
        central.writeUInt32LE(raw.length, 20); central.writeUInt32LE(raw.length, 24);
        central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
        centrals.push(central, nameBuf);
        offset += 30 + nameBuf.length + raw.length;
      }
      const centralSize = centrals.reduce((n, b) => n + b.length, 0);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(Object.keys(parts).length, 8);
      eocd.writeUInt16LE(Object.keys(parts).length, 10);
      eocd.writeUInt32LE(centralSize, 12); eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, ...centrals, eocd]);
    };
    const docx = zipOf({
      'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>docx 部署手册 alpha</w:t></w:r></w:p></w:body></w:document>',
    });
    const upload = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      ...multipart([
        { filename: '手册.docx', data: docx, contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
        { filename: 'scan.pdf', data: Buffer.from('%PDF-1.4'), contentType: 'application/pdf' },
      ]),
    });
    expect(upload.body.data).toMatchObject({ success_count: 1, failed_count: 1 });
    expect(upload.body.data.documents[0]).toMatchObject({ doc_name: '手册.docx', file_type: 'docx' });
    expect(upload.body.data.failures[0].error).toContain('unsupported document type: pdf');
    expect(upload.body.data.failures[0].error).toContain('docx');
    const search = await call('GET', '/api/v1/knowledge-bases/{kb_id}/search', {
      params: { kb_id: kb.kb_id }, query: { q: 'alpha' },
    });
    expect(search.body.data.total).toBeGreaterThan(0);
  });

  it('list/get carry binding status so the UI need not probe per base', async () => {
    const kb = await createKb();
    const before = await call('GET', '/api/v1/knowledge-bases');
    expect(before.body.data.items[0]).toMatchObject({ binding_count: 0, bindings: [] });
    await call('POST', '/api/v1/knowledge-bases/{kb_id}/bindings', {
      params: { kb_id: kb.kb_id }, body: { target_type: 'bot', target_id: 'main' },
    });
    const got = await call('GET', '/api/v1/knowledge-bases/{kb_id}', { params: { kb_id: kb.kb_id } });
    expect(got.body.data.binding_count).toBe(1);
    expect(got.body.data.bindings[0]).toMatchObject({ target_type: 'bot', target_id: 'main' });
  });

  it('accepts text upload via JSON body and multipart fields, upserts by name', async () => {
    const kb = await createKb();
    const first = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      body: { name: 'inline', text: 'first version alpha' },
    });
    expect(first.body.data.success_count).toBe(1);
    const second = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      body: { fields: { name: 'inline', text: 'second version beta' }, files: [] },
    });
    expect(second.body.data.documents[0].doc_id).toBe(first.body.data.documents[0].doc_id);

    const list = await call('GET', '/api/v1/knowledge-bases/{kb_id}/documents', { params: { kb_id: kb.kb_id } });
    expect(list.body.data.total).toBe(1);

    const empty = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      body: {},
    });
    expect(empty.status).toBe(400);

    const noKb = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: 'missing' },
      body: { name: 'x', text: 'y' },
    });
    expect(noKb.status).toBe(404);
  });

  it('import/import-url/chunks are real routes with explicit guard errors', async () => {
    const kb = await createKb();
    for (const path of [
      '/api/v1/knowledge-bases/{kb_id}/documents/import',
      '/api/v1/knowledge-bases/{kb_id}/documents/import-url',
    ]) {
      const route = routes.find((r: any) => r.method === 'POST' && r.path === path) as any;
      expect(route.status, path).toBe('real');
    }
    // No dataDir wired in this harness: import root unconfigured -> 503.
    const noRoot = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents/import', {
      params: { kb_id: kb.kb_id },
      body: { paths: ['a.txt'] },
    });
    expect(noRoot.status).toBe(503);

    // Loopback URL is refused by the SSRF guard, nothing imported.
    const ssrf = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents/import-url', {
      params: { kb_id: kb.kb_id },
      body: { url: 'http://127.0.0.1/secret.txt' },
    });
    expect(ssrf.status).toBe(400);
    const docs = await call('GET', '/api/v1/knowledge-bases/{kb_id}/documents', { params: { kb_id: kb.kb_id } });
    expect(docs.body.data.total).toBe(0);

    const chunks = await call('GET', '/api/v1/knowledge-bases/{kb_id}/chunks', { params: { kb_id: kb.kb_id } });
    expect(chunks.status).toBe(200);
    expect(chunks.body.data).toMatchObject({ total: 0, items: [] });

    const noDocId = await call('DELETE', '/api/v1/knowledge-bases/{kb_id}/chunks/{chunk_id}', {
      params: { kb_id: kb.kb_id, chunk_id: 'c1' },
    });
    expect(noDocId.status).toBe(400);
    const delChunk = await call('DELETE', '/api/v1/knowledge-bases/{kb_id}/chunks/{chunk_id}', {
      params: { kb_id: kb.kb_id, chunk_id: 'c1' },
      query: { document_id: 'd1' },
    });
    expect(delChunk.status).toBe(404);
  });
});

describe('retrieve / search / bindings', () => {
  it('retrieve hits uploaded chunks with the frontend result shape', async () => {
    const kb = await createKb();
    await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      body: { name: 'guide', text: 'alpha beta alpha 部署流程说明' },
    });
    await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      body: { name: 'other', text: 'unrelated gamma content' },
    });

    const res = await call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
      params: { kb_id: kb.kb_id },
      body: { query: 'alpha', top_k: 5 },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.results).toHaveLength(1);
    expect(res.body.data.results[0]).toMatchObject({
      doc_name: 'guide',
      chunk_index: 0,
      score: 2,
    });
    expect(res.body.data.results[0].content).toContain('alpha');
    expect(res.body.data.results[0].char_count).toBeGreaterThan(0);

    const threshold = await call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
      params: { kb_id: kb.kb_id },
      body: { query: 'alpha', score_threshold: 3 },
    });
    expect(threshold.body.data.results).toHaveLength(0);

    const search = await call('GET', '/api/v1/knowledge-bases/{kb_id}/search', {
      params: { kb_id: kb.kb_id },
      query: { q: 'gamma' },
    });
    expect(search.body.data.total).toBe(1);
    expect(search.body.data.results[0].content).toContain('gamma');

    const emptyQuery = await call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
      params: { kb_id: kb.kb_id },
      body: { query: ' ' },
    });
    expect(emptyQuery.status).toBe(400);
  });

  it('embedding: upload indexes vectors, retrieve fuses, absence degrades explicitly', async () => {
    const kb = await createKb();
    // No provider wired in this harness: upload + retrieve stay keyword
    // and say so instead of pretending vectors were used.
    const plain = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      body: { name: 'cats', text: 'The cat sleeps on the windowsill.' },
    });
    expect(plain.body.data.embedding.mode).toBe('keyword-only');
    expect(plain.body.data.embedding.degraded_reason).toBeTruthy();
    const plainRetrieve = await call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
      params: { kb_id: kb.kb_id },
      body: { query: 'cat' },
    });
    expect(plainRetrieve.body.data.retrieval.mode).toBe('keyword');
    expect(plainRetrieve.body.data.retrieval.degraded_reason).toBeTruthy();
    expect(plainRetrieve.body.data.results[0].vector_score).toBeNull();

    // With a resolved embedding provider (seam), upload indexes and a
    // synonym query with zero keyword overlap still hits via vectors.
    const vectors = new KnowledgeVectorStore(':memory:');
    const deps = {
      knowledge: store,
      knowledgeEmbedding: {
        vectors,
        resolved: {
          providerId: 'emb-1',
          model: 'emb-model',
          provider: {
            name: 'fake',
            model: 'emb-model',
            embed: async (input: string | string[]) =>
              (Array.isArray(input) ? input : [input]).map((text) =>
                /cat|feline/i.test(text) ? [1, 0] : [0, 1],
              ),
          },
        },
      },
    };
    const uploaded = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      deps,
      params: { kb_id: kb.kb_id },
      body: { name: 'dogs', text: 'The dog runs in the park.' },
    });
    expect(uploaded.body.data.embedding).toMatchObject({
      mode: 'indexed',
      provider_id: 'emb-1',
      model: 'emb-model',
      dimension: 2,
    });
    const hybrid = await call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
      deps,
      params: { kb_id: kb.kb_id },
      body: { query: 'feline' },
    });
    expect(hybrid.body.data.retrieval.mode).toBe('hybrid');
    expect(hybrid.body.data.results[0].doc_name).toBe('cats');
    expect(hybrid.body.data.results[0].score).toBe(0);
    expect(hybrid.body.data.results[0].vector_score).toBeCloseTo(1);
    vectors.close();
  });

  it('bindings create/list/delete round-trip with validation', async () => {
    const kb = await createKb();
    const created = await call('POST', '/api/v1/knowledge-bases/{kb_id}/bindings', {
      params: { kb_id: kb.kb_id },
      body: { target_type: 'bot', target_id: 'main' },
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ kb_id: kb.kb_id, target_type: 'bot', target_id: 'main' });

    const bad = await call('POST', '/api/v1/knowledge-bases/{kb_id}/bindings', {
      params: { kb_id: kb.kb_id },
      body: { target_type: 'channel', target_id: 'x' },
    });
    expect(bad.status).toBe(400);

    const list = await call('GET', '/api/v1/knowledge-bases/{kb_id}/bindings', { params: { kb_id: kb.kb_id } });
    expect(list.body.data.total).toBe(1);

    const deleted = await call('DELETE', '/api/v1/knowledge-bases/{kb_id}/bindings/{target_type}/{target_id}', {
      params: { kb_id: kb.kb_id, target_type: 'bot', target_id: 'main' },
    });
    expect(deleted.body.data.deleted).toBe(true);
    const again = await call('DELETE', '/api/v1/knowledge-bases/{kb_id}/bindings/{target_type}/{target_id}', {
      params: { kb_id: kb.kb_id, target_type: 'bot', target_id: 'main' },
    });
    expect(again.status).toBe(404);
  });

  it('missing store wiring is an explicit 503, storage deps construct a store', async () => {
    const route = routes.find((r: any) => r.method === 'GET' && r.path === '/api/v1/knowledge-bases') as any;
    const unwired = await route.handler({ deps: {}, params: {}, query: {}, body: {} });
    expect(unwired.status).toBe(503);

    const storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    const wired = await route.handler({ deps: { opts: { storage } }, params: {}, query: {}, body: {} });
    expect(wired.status).toBe(200);
    expect(wired.body.data.total).toBe(0);
  });
});

describe('document import / import-url / chunks', () => {
  let dataDir: string;
  let importRoot: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-domain-'));
    importRoot = path.join(dataDir, 'knowledge-import');
    await fs.mkdir(path.join(importRoot, 'sub'), { recursive: true });
    await fs.writeFile(path.join(importRoot, 'a.md'), 'imported alpha handbook');
    await fs.writeFile(path.join(importRoot, 'sub', 'b.txt'), 'imported beta notes');
    await fs.writeFile(path.join(importRoot, 'scan.pdf'), '%PDF-1.4');
    await fs.writeFile(path.join(dataDir, 'secret.txt'), 'outside secret');
    await fs.symlink(path.join(dataDir, 'secret.txt'), path.join(importRoot, 'escape.txt'));
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  function withDataDir(ctx: Record<string, unknown> = {}) {
    return { deps: { knowledge: store, dataDir }, ...ctx };
  }

  it('imports allowlisted files with per-file failures in the task shape', async () => {
    const kb = await createKb();
    const res = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents/import', withDataDir({
      params: { kb_id: kb.kb_id },
      body: { paths: ['a.md', 'sub/b.txt', 'missing.txt', 'scan.pdf'] },
    }));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ file_count: 4, success_count: 2, failed_count: 2 });
    expect(res.body.data.documents.map((d: any) => d.doc_name).sort()).toEqual(['a.md', 'b.txt']);

    const task = await call('GET', '/api/v1/knowledge-bases/tasks/{task_id}', {
      params: { task_id: res.body.data.task_id },
    });
    expect(task.body.data.result).toMatchObject({ success_count: 2, failed_count: 2 });

    const hit = await call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
      params: { kb_id: kb.kb_id },
      body: { query: 'handbook' },
    });
    expect(hit.body.data.results).toHaveLength(1);
    expect(hit.body.data.results[0].doc_name).toBe('a.md');
  });

  it('rejects the whole batch with 403 when any path escapes the import root', async () => {
    const kb = await createKb();
    for (const paths of [
      ['a.md', '../secret.txt'],
      [path.join(dataDir, 'secret.txt')],
      ['escape.txt'],
      ['/etc/passwd'],
    ]) {
      const res = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents/import', withDataDir({
        params: { kb_id: kb.kb_id },
        body: { paths },
      }));
      expect(res.status, JSON.stringify(paths)).toBe(403);
      expect(res.body.status).toBe('error');
    }
    // Nothing was imported by the rejected batches, a.md included.
    const docs = await call('GET', '/api/v1/knowledge-bases/{kb_id}/documents', { params: { kb_id: kb.kb_id } });
    expect(docs.body.data.total).toBe(0);

    const badParser = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents/import', withDataDir({
      params: { kb_id: kb.kb_id },
      body: { paths: ['a.md'], parser: 'pdf' },
    }));
    expect(badParser.status).toBe(400);
  });

  it('import-url fetches through injected seams and refuses private DNS', async () => {
    const kb = await createKb();
    const okDeps = {
      knowledge: store,
      knowledgeImport: {
        urlDeps: {
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          request: async () => ({
            status: 200,
            headers: { 'content-type': 'text/plain' },
            body: (async function* () { yield Buffer.from('remote gamma document'); })(),
          }),
        },
      },
    };
    const res = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents/import-url', {
      deps: okDeps,
      params: { kb_id: kb.kb_id },
      body: { url: 'https://example.com/remote.txt' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ file_count: 1, success_count: 1, failed_count: 0 });
    expect(res.body.data.document.doc_name).toBe('remote.txt');

    const hit = await call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
      params: { kb_id: kb.kb_id },
      body: { query: 'gamma' },
    });
    expect(hit.body.data.results).toHaveLength(1);

    const privateDeps = {
      knowledge: store,
      knowledgeImport: {
        urlDeps: {
          lookup: async () => [{ address: '10.0.0.9', family: 4 }],
          request: async () => { throw new Error('must not be called'); },
        },
      },
    };
    const refused = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents/import-url', {
      deps: privateDeps,
      params: { kb_id: kb.kb_id },
      body: { url: 'https://internal.example/secret.txt' },
    });
    expect(refused.status).toBe(400);
    const docs = await call('GET', '/api/v1/knowledge-bases/{kb_id}/documents', { params: { kb_id: kb.kb_id } });
    expect(docs.body.data.total).toBe(1);
  });

  it('lists chunks with pagination/filter and deleted chunks stop matching retrieve', async () => {
    const kb = await createKb();
    const long = `longmarker ${'filler '.repeat(500)}`;
    await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      body: { name: 'long', text: long },
    });
    await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
      params: { kb_id: kb.kb_id },
      body: { name: 'short', text: 'shortmarker single chunk' },
    });

    const all = await call('GET', '/api/v1/knowledge-bases/{kb_id}/chunks', {
      params: { kb_id: kb.kb_id },
      query: { page: '1', page_size: '50' },
    });
    expect(all.status).toBe(200);
    expect(all.body.data.total).toBeGreaterThan(2);
    const stats = await call('GET', '/api/v1/knowledge-bases/{kb_id}/stats', { params: { kb_id: kb.kb_id } });
    expect(all.body.data.total).toBe(stats.body.data.chunk_count);
    expect(all.body.data.items[0]).toMatchObject({ kb_id: kb.kb_id });
    expect(all.body.data.items[0].chunk_id).toBeTruthy();
    expect(all.body.data.items[0].char_count).toBeGreaterThan(0);

    const page = await call('GET', '/api/v1/knowledge-bases/{kb_id}/chunks', {
      params: { kb_id: kb.kb_id },
      query: { page: '2', page_size: '2' },
    });
    expect(page.body.data.items).toHaveLength(2);
    expect(page.body.data.items[0].chunk_id).not.toBe(all.body.data.items[0].chunk_id);

    const shortChunk = all.body.data.items.find((c: any) => c.content.includes('shortmarker'));
    expect(shortChunk).toBeDefined();
    const filtered = await call('GET', '/api/v1/knowledge-bases/{kb_id}/chunks', {
      params: { kb_id: kb.kb_id },
      query: { document_id: shortChunk.doc_id },
    });
    expect(filtered.body.data.total).toBe(1);

    const before = await call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
      params: { kb_id: kb.kb_id },
      body: { query: 'shortmarker' },
    });
    expect(before.body.data.results).toHaveLength(1);

    const deleted = await call('DELETE', '/api/v1/knowledge-bases/{kb_id}/chunks/{chunk_id}', {
      params: { kb_id: kb.kb_id, chunk_id: shortChunk.chunk_id },
      query: { document_id: shortChunk.doc_id },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toMatchObject({ chunk_id: shortChunk.chunk_id, deleted: true });

    const after = await call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
      params: { kb_id: kb.kb_id },
      body: { query: 'shortmarker' },
    });
    expect(after.body.data.results).toHaveLength(0);

    const remaining = await call('GET', '/api/v1/knowledge-bases/{kb_id}/chunks', {
      params: { kb_id: kb.kb_id },
      query: { document_id: shortChunk.doc_id },
    });
    expect(remaining.body.data.total).toBe(0);

    const again = await call('DELETE', '/api/v1/knowledge-bases/{kb_id}/chunks/{chunk_id}', {
      params: { kb_id: kb.kb_id, chunk_id: shortChunk.chunk_id },
      query: { document_id: shortChunk.doc_id },
    });
    expect(again.status).toBe(404);
  });
});

describe('AstrBot shape compatibility (documents[] / urls[] / threshold)', () => {
  it('import accepts documents[] inline text + path items, failures per document', async () => {
    const kb = await createKb();
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-astrbot-'));
    try {
      await fs.mkdir(path.join(dataDir, 'knowledge-import'), { recursive: true });
      await fs.writeFile(path.join(dataDir, 'knowledge-import', 'from-path.md'), 'path delta document');
      const res = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents/import', {
        deps: { knowledge: store, dataDir },
        params: { kb_id: kb.kb_id },
        body: {
          documents: [
            { doc_name: 'inline.md', text: 'inline epsilon document' },
            { name: 'content.md', content: 'content zeta document' },
            { path: 'from-path.md' },
            'from-path.md',
            { doc_name: 'empty.md' },
          ],
        },
      });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ file_count: 5, success_count: 4, failed_count: 1 });
      const hit = await call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
        params: { kb_id: kb.kb_id },
        body: { query: 'epsilon', threshold: 0 },
      });
      expect(hit.body.data.results).toHaveLength(1);
      const filtered = await call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
        params: { kb_id: kb.kb_id },
        body: { query: 'epsilon', threshold: 999 },
      });
      expect(filtered.body.data.results).toHaveLength(0);
      const neither = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents/import', {
        deps: { knowledge: store, dataDir },
        params: { kb_id: kb.kb_id },
        body: {},
      });
      expect(neither.status).toBe(400);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('import-url accepts urls[] batch with per-url failures', async () => {
    const kb = await createKb();
    const deps = {
      knowledge: store,
      knowledgeImport: {
        urlDeps: {
          lookup: async (host: string) => [{ address: host === 'internal.example' ? '10.0.0.9' : '93.184.216.34', family: 4 }],
          request: async (url: string) => ({
            status: 200,
            headers: { 'content-type': 'text/plain' },
            body: (async function* () { yield Buffer.from(`remote body for ${url}`); })(),
          }),
        },
      },
    };
    const res = await call('POST', '/api/v1/knowledge-bases/{kb_id}/documents/import-url', {
      deps,
      params: { kb_id: kb.kb_id },
      body: { urls: ['https://example.com/one.txt', 'https://internal.example/secret.txt', 'https://example.com/two.txt'] },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ file_count: 3, success_count: 2, failed_count: 1 });
    expect(res.body.data.documents.map((d: any) => d.doc_name).sort()).toEqual(['one.txt', 'two.txt']);
  });
});
