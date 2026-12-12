import { beforeEach, describe, expect, it, vi } from 'vitest';

// The framework package owns ../registry.js and lands in parallel; until it
// is merged, defineRoute is the identity function the contract describes.
vi.mock('../registry.js', () => ({
  defineRoute: (route: unknown) => route,
}));

import { routes } from './knowledge.js';
import { KnowledgeBaseStore } from '../../../knowledge/store.js';
import { MemoryStorage } from '../../../storage/memory.js';
import { createNullLogger } from '../../../core/logger.js';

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
      embedding_provider_id: null,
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

  it('update is explicitly degraded until the store grows an update method', async () => {
    const kb = await createKb();
    const res = await call('PUT', '/api/v1/knowledge-bases/{kb_id}', {
      params: { kb_id: kb.kb_id },
      body: { kb_name: '新名字' },
    });
    expect(res.status).toBe(409);
    expect(res.body.status).toBe('error');
    const route = routes.find((r: any) => r.method === 'PUT') as any;
    expect(route.status).toBe('degraded');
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

  it('import and import-url are explicitly degraded, chunks too', async () => {
    const kb = await createKb();
    for (const [method, path, ctx] of [
      ['POST', '/api/v1/knowledge-bases/{kb_id}/documents/import', { body: { paths: ['/tmp/a.txt'] } }],
      ['POST', '/api/v1/knowledge-bases/{kb_id}/documents/import-url', { body: { url: 'https://example.com/a.txt' } }],
      ['GET', '/api/v1/knowledge-bases/{kb_id}/chunks', {}],
    ] as const) {
      const res = await call(method, path, { params: { kb_id: kb.kb_id }, ...ctx });
      expect(res.status, path).toBe(409);
      expect(res.body.status).toBe('error');
    }
    const delChunk = await call('DELETE', '/api/v1/knowledge-bases/{kb_id}/chunks/{chunk_id}', {
      params: { kb_id: kb.kb_id, chunk_id: 'c1' },
      query: { document_id: 'd1' },
    });
    expect(delChunk.status).toBe(409);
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
