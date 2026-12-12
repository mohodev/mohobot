/**
 * AstrBot `/api/v1/knowledge-bases*` 域（第二波包 24）。
 *
 * 路由与前端 generated client（dashboard openapi-v1 sdk.gen.ts）逐条对齐，
 * 另补旧 `/api/knowledge-bases` 已有的 search / bindings 镜像路径：
 *   GET    /api/v1/knowledge-bases                          list (page/page_size)
 *   POST   /api/v1/knowledge-bases                          create
 *   GET    /api/v1/knowledge-bases/tasks/{task_id}          upload task progress
 *   GET    /api/v1/knowledge-bases/{kb_id}                  get
 *   PUT    /api/v1/knowledge-bases/{kb_id}                  update (degraded, 见下)
 *   DELETE /api/v1/knowledge-bases/{kb_id}                  delete (dangerous+confirm)
 *   GET    /api/v1/knowledge-bases/{kb_id}/stats            doc/chunk counts
 *   GET    /api/v1/knowledge-bases/{kb_id}/documents        list (page/page_size/search)
 *   POST   /api/v1/knowledge-bases/{kb_id}/documents        upload (multipart 文件或文本)
 *   POST   /api/v1/knowledge-bases/{kb_id}/documents/import       (degraded)
 *   POST   /api/v1/knowledge-bases/{kb_id}/documents/import-url   (degraded)
 *   GET    /api/v1/knowledge-bases/{kb_id}/documents/{document_id}
 *   DELETE /api/v1/knowledge-bases/{kb_id}/documents/{document_id} (dangerous+confirm)
 *   GET    /api/v1/knowledge-bases/{kb_id}/chunks           (degraded, 见下)
 *   DELETE /api/v1/knowledge-bases/{kb_id}/chunks/{chunk_id}      (degraded)
 *   POST   /api/v1/knowledge-bases/{kb_id}/retrieve         search, frontend shape
 *   GET    /api/v1/knowledge-bases/{kb_id}/search           search, old-API mirror
 *   GET    /api/v1/knowledge-bases/{kb_id}/bindings         old-API mirror
 *   POST   /api/v1/knowledge-bases/{kb_id}/bindings         old-API mirror
 *   DELETE /api/v1/knowledge-bases/{kb_id}/bindings/{target_type}/{target_id}
 *
 * 业务全部复用 src/knowledge/store.ts 的 KnowledgeBaseStore，不复制逻辑。
 * store 当前没有的能力（改名/改描述、chunk 枚举/删除、服务端路径导入、
 * URL 导入）不假成功：走 {@link KnowledgeStoreExt} 可选扩展接口，未注入时
 * 返回明确 409 且路由标 `status: 'degraded'`，与 bots 域先例一致。
 * 同理 kb 的 emoji / embedding_provider_id / rerank_provider_id /
 * chunk_size 等 AstrBot 元数据 store 无处持久化：create 接受但不落盘，
 * 响应里如实回 null / store 的真实分块常量，等 store 扩展元数据后再接。
 *
 * 上传是同步落盘（store.upsertDocument），但前端按异步 task 轮询：
 * 响应带 task_id + file_count，任务结果记在本模块内存表里，
 * GET tasks/{task_id} 直接回 completed + success/failed 计数。
 * 进程重启后旧 task_id 回 404，前端会停止轮询并刷新列表，文档本身已落盘。
 * 文档只接受文本：multipart 文件按 UTF-8 解码，非文本扩展名/内容类型
 * 逐文件计入 failed，不整批失败。文本直传支持 multipart fields
 * {name, text} 或 JSON body {name|doc_name, text|content}（框架若对
 * multipart 路由硬拒 JSON，前者仍可用）。
 *
 * 检索 score 是 store 的词频命中数（整数 >= 1），不是 0..1 相似度；
 * score_threshold 按同一口径过滤。聊天上下文接线（包 25）直接用
 * store.search({baseId, query, offset, limit}) ->
 * KnowledgePage<{documentId, chunkId, index, text, score}>，
 * 或 store.bindings(baseId) 先按 bot/character 查绑定库再逐库 search。
 *
 * deps 形状：`deps.knowledge`（或 `deps.opts.knowledge`，与现有
 * AdminApiRouterDeps 对齐）优先；否则用 `deps.storage` /
 * `deps.opts.storage` 现场构造 KnowledgeBaseStore（按 storage 实例缓存）。
 * 两者都缺时回 503 明示未接线，不静默造空数据。
 *
 * 权限/risk/confirmation 对齐旧 route-policy：读 knowledge.read/read，
 * create/upsert/bind knowledge.write/impact+确认，
 * delete knowledge.delete/dangerous+确认。
 */

import { randomUUID } from 'node:crypto';

import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import {
  KnowledgeBaseStore,
  type KnowledgeBase,
  type KnowledgeBinding,
  type KnowledgeDocument,
  type KnowledgePage,
} from '../../../knowledge/store.js';
import type { Storage } from '../../../storage/types.js';

/** store 尚缺、可由接线层补齐的可选能力；缺失时对应路由明确 409。 */
export interface KnowledgeStoreExt {
  update?(
    id: string,
    patch: {
      name?: string;
      description?: string;
      emoji?: string;
      embeddingProviderId?: string | null;
      rerankProviderId?: string | null;
      chunkSize?: number;
      chunkOverlap?: number;
      topKDense?: number;
      topKSparse?: number;
      topMFinal?: number;
    },
  ): Promise<KnowledgeBase | undefined>;
  listChunks?(
    baseId: string,
    opts: { documentId?: string; offset: number; limit: number },
  ): Promise<KnowledgePage<{
    chunkId: string;
    documentId: string;
    index: number;
    text: string;
  }>>;
  deleteChunk?(baseId: string, documentId: string, chunkId: string): Promise<boolean>;
  importDocuments?(
    baseId: string,
    paths: string[],
    parser?: string,
  ): Promise<{ successCount: number; failedCount: number }>;
  importFromUrl?(
    baseId: string,
    url: string,
    parser?: string,
  ): Promise<{ successCount: number; failedCount: number }>;
}

export type KnowledgeStore = KnowledgeBaseStore & KnowledgeStoreExt;

export interface KnowledgeDeps {
  knowledge?: KnowledgeStore;
  storage?: Storage;
  opts?: {
    knowledge?: KnowledgeStore;
    storage?: Storage;
  };
}

type Result = { status: number; body: unknown };
type Rec = Record<string, unknown>;

function ok(data: unknown, status = 200): Result {
  return { status, body: { status: 'ok', data } };
}
function err(status: number, message: string): Result {
  return { status, body: { status: 'error', message, data: {} } };
}
function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
function queryOf(ctx: V1Context): Rec {
  const q = (ctx as { query?: unknown }).query;
  if (q instanceof URLSearchParams) return Object.fromEntries(q.entries());
  return rec(q);
}
function paramsOf(ctx: V1Context): Rec {
  return rec((ctx as { params?: unknown }).params);
}
function bodyOf(ctx: V1Context): Rec {
  return rec((ctx as { body?: unknown }).body);
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
function num(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

const storeCache = new WeakMap<Storage, KnowledgeBaseStore>();

function storeOf(ctx: V1Context): KnowledgeStore | undefined {
  const deps = rec((ctx as { deps?: unknown }).deps) as KnowledgeDeps;
  const injected = deps.knowledge ?? deps.opts?.knowledge;
  if (injected) return injected;
  const storage = deps.storage ?? deps.opts?.storage;
  if (!storage) return undefined;
  let store = storeCache.get(storage);
  if (!store) {
    store = new KnowledgeBaseStore(storage);
    storeCache.set(storage, store);
  }
  return store;
}

/** store 抛普通 Error，按消息映射 HTTP 状态，与旧路由语义一致。 */
function mapError(error: unknown): Result {
  const message = error instanceof Error ? error.message : String(error);
  if (/not found/.test(message)) return err(404, message);
  if (/exists/.test(message)) return err(409, message);
  if (/invalid|too large|too many|empty/.test(message)) return err(400, message);
  return err(500, message);
}

function guard(handler: (ctx: V1Context, store: KnowledgeStore) => Promise<Result>) {
  return async (ctx: V1Context): Promise<Result> => {
    const store = storeOf(ctx);
    if (!store) return err(503, 'knowledge store is not wired (deps.knowledge or deps.storage required)');
    try {
      return await handler(ctx, store);
    } catch (error) {
      return mapError(error);
    }
  };
}

/** page/page_size（前端）与 offset/limit（旧 API）双口径，limit 收敛到 store 上限 200。 */
function paging(query: Rec, defaultLimit = 50): { offset: number; limit: number; page: number } {
  const limitRaw = num(query['page_size']) ?? num(query['limit']) ?? defaultLimit;
  const limit = Math.min(200, Math.max(1, Math.floor(limitRaw)));
  const pageRaw = num(query['page']);
  if (pageRaw !== undefined) {
    const page = Math.max(1, Math.floor(pageRaw));
    return { offset: (page - 1) * limit, limit, page };
  }
  const offset = Math.max(0, Math.floor(num(query['offset']) ?? 0));
  return { offset, limit, page: Math.floor(offset / limit) + 1 };
}

function pageData<T>(page: KnowledgePage<T>, items: unknown[], pageNum: number): Rec {
  return { items, total: page.total, page: pageNum, page_size: page.limit, offset: page.offset, limit: page.limit };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** AstrBot kb 形状；无处持久化的元数据如实回 null / store 真实分块常量。 */
function kbData(base: KnowledgeBase, chunkCount?: number): Rec {
  return {
    kb_id: base.id,
    id: base.id,
    kb_name: base.name,
    name: base.name,
    description: base.description,
    emoji: '📚',
    embedding_provider_id: null,
    rerank_provider_id: null,
    // store.ts 的 CHUNK/OVERLAP 常量，仅供设置页展示真实分块口径。
    chunk_size: 1200,
    chunk_overlap: 160,
    top_k_dense: null,
    top_k_sparse: null,
    top_m_final: null,
    doc_count: base.documentCount,
    document_count: base.documentCount,
    chunk_count: chunkCount ?? null,
    init_error: null,
    created_at: iso(base.createdAt),
    updated_at: iso(base.updatedAt),
  };
}

function fileTypeOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : 'txt';
}

type DocumentRow = Omit<KnowledgeDocument, 'text'> & { textLength?: number };

function docData(doc: DocumentRow, text?: string): Rec {
  const data: Rec = {
    doc_id: doc.id,
    id: doc.id,
    kb_id: doc.baseId,
    doc_name: doc.name,
    name: doc.name,
    file_type: fileTypeOf(doc.name),
    file_size: doc.textLength ?? (text !== undefined ? Buffer.byteLength(text, 'utf8') : null),
    chunk_count: doc.chunkCount,
    created_at: iso(doc.createdAt),
    updated_at: iso(doc.updatedAt),
  };
  if (text !== undefined) data['content'] = text;
  return data;
}

function bindingData(binding: KnowledgeBinding): Rec {
  return {
    kb_id: binding.baseId,
    target_type: binding.targetType,
    targetType: binding.targetType,
    target_id: binding.targetId,
    targetId: binding.targetId,
    created_at: iso(binding.createdAt),
    updated_at: iso(binding.updatedAt),
  };
}

/** chunk_count 无 store 聚合接口，逐页累加文档 chunkCount（每页 200）。 */
async function chunkCountOf(store: KnowledgeStore, base: KnowledgeBase): Promise<number> {
  if (base.documentCount === 0) return 0;
  let total = 0;
  let offset = 0;
  for (;;) {
    const page = await store.listDocuments(base.id, offset, 200);
    for (const doc of page.items) total += doc.chunkCount;
    offset += page.items.length;
    if (offset >= page.total || page.items.length === 0) return total;
  }
}

async function requireBase(store: KnowledgeStore, kbId: string): Promise<KnowledgeBase | Result> {
  const base = await store.get(kbId);
  return base ?? err(404, 'knowledge base not found');
}
function isResult(value: KnowledgeBase | Result): value is Result {
  return 'status' in value && 'body' in value;
}

// ---- upload task registry（同步落盘，任务即完成；见文件头说明） ----
interface UploadTask {
  taskId: string;
  kbId: string;
  status: 'completed';
  result: { success_count: number; failed_count: number; documents: Rec[]; failures: Rec[] };
  createdAt: number;
}
const tasks = new Map<string, UploadTask>();
const MAX_TASKS = 200;

function recordTask(kbId: string, result: UploadTask['result']): UploadTask {
  const task: UploadTask = {
    taskId: randomUUID(),
    kbId,
    status: 'completed',
    result,
    createdAt: Date.now(),
  };
  tasks.set(task.taskId, task);
  while (tasks.size > MAX_TASKS) {
    const oldest = tasks.keys().next().value;
    if (oldest === undefined) break;
    tasks.delete(oldest);
  }
  return task;
}

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'rst', 'adoc', 'text', 'log', 'csv', 'tsv',
  'json', 'yaml', 'yml', 'toml', 'ini', 'xml', 'html', 'htm',
]);

interface MultipartFile {
  name: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

function isTextUpload(file: MultipartFile): boolean {
  if (TEXT_EXTENSIONS.has(fileTypeOf(file.filename))) return true;
  const type = (file.contentType ?? '').toLowerCase();
  return type.startsWith('text/') || type === 'application/json' || type === '';
}

const read = { permission: 'knowledge.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json' } as const;
const writeImpact = { permission: 'knowledge.write', risk: 'impact', confirmation: true, auth: 'session', status: 'real', transport: 'json' } as const;
const deleteDangerous = { permission: 'knowledge.delete', risk: 'dangerous', confirmation: true, auth: 'session', status: 'real', transport: 'json' } as const;

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET',
    path: '/api/v1/knowledge-bases',
    action: 'v1.knowledge.list',
    ...read,
    handler: guard(async (ctx, store) => {
      const { offset, limit, page } = paging(queryOf(ctx), 50);
      const result = await store.list(offset, limit);
      const items: Rec[] = [];
      for (const base of result.items) {
        items.push(kbData(base, await chunkCountOf(store, base)));
      }
      return ok(pageData(result, items, page));
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/knowledge-bases',
    action: 'v1.knowledge.create',
    ...writeImpact,
    handler: guard(async (ctx, store) => {
      const body = bodyOf(ctx);
      const name = str(body['kb_name']) || str(body['name']);
      if (!name) return err(400, 'kb_name is required');
      const base = await store.create({
        id: str(body['kb_id']) || str(body['id']) || undefined,
        name,
        description: str(body['description']) || undefined,
      });
      return ok(kbData(base, 0), 201);
    }),
  }),
  // 字面量 tasks 必须排在 {kb_id} 之前，避免被当作 kb id 捕获。
  defineRoute({
    method: 'GET',
    path: '/api/v1/knowledge-bases/tasks/{task_id}',
    action: 'v1.knowledge.tasks.get',
    ...read,
    handler: guard(async (ctx) => {
      const taskId = str(paramsOf(ctx)['task_id']);
      const task = tasks.get(taskId);
      if (!task) return err(404, 'knowledge task not found');
      return ok({
        task_id: task.taskId,
        kb_id: task.kbId,
        status: task.status,
        progress: { stage: 'completed', current: 100, total: 100, file_index: 0 },
        result: task.result,
        error: null,
      });
    }),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/knowledge-bases/{kb_id}',
    action: 'v1.knowledge.get',
    ...read,
    handler: guard(async (ctx, store) => {
      const base = await requireBase(store, str(paramsOf(ctx)['kb_id']));
      if (isResult(base)) return base;
      return ok(kbData(base, await chunkCountOf(store, base)));
    }),
  }),
  defineRoute({
    method: 'PUT',
    path: '/api/v1/knowledge-bases/{kb_id}',
    action: 'v1.knowledge.update',
    ...writeImpact,
    status: 'degraded',
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      if (!store.update) {
        return err(409, 'knowledge base update is not supported by the store yet (KnowledgeStoreExt.update not wired)');
      }
      const body = bodyOf(ctx);
      const updated = await store.update(kbId, {
        name: str(body['kb_name']) || str(body['name']) || undefined,
        description: typeof body['description'] === 'string' ? body['description'] : undefined,
        emoji: str(body['emoji']) || undefined,
        embeddingProviderId: (body['embedding_provider_id'] as string | null | undefined) ?? undefined,
        rerankProviderId: (body['rerank_provider_id'] as string | null | undefined) ?? undefined,
        chunkSize: num(body['chunk_size']),
        chunkOverlap: num(body['chunk_overlap']),
        topKDense: num(body['top_k_dense']),
        topKSparse: num(body['top_k_sparse']),
        topMFinal: num(body['top_m_final']),
      });
      if (!updated) return err(404, 'knowledge base not found');
      return ok(kbData(updated, await chunkCountOf(store, updated)));
    }),
  }),
  defineRoute({
    method: 'DELETE',
    path: '/api/v1/knowledge-bases/{kb_id}',
    action: 'v1.knowledge.delete',
    ...deleteDangerous,
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      if (!(await store.delete(kbId))) return err(404, 'knowledge base not found');
      return ok({ kb_id: kbId, deleted: true });
    }),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/knowledge-bases/{kb_id}/stats',
    action: 'v1.knowledge.stats',
    ...read,
    handler: guard(async (ctx, store) => {
      const base = await requireBase(store, str(paramsOf(ctx)['kb_id']));
      if (isResult(base)) return base;
      const chunkCount = await chunkCountOf(store, base);
      return ok({
        kb_id: base.id,
        doc_count: base.documentCount,
        document_count: base.documentCount,
        chunk_count: chunkCount,
      });
    }),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/knowledge-bases/{kb_id}/documents',
    action: 'v1.knowledge.documents.list',
    ...read,
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      const query = queryOf(ctx);
      const { offset, limit, page } = paging(query, 50);
      const search = str(query['search']).toLowerCase();
      if (!search) {
        const result = await store.listDocuments(kbId, offset, limit);
        return ok(pageData(result, result.items.map((doc) => docData(doc)), page));
      }
      // store 无按名过滤，逐页拉全量再过滤分页（文档元数据不含正文）。
      const all: DocumentRow[] = [];
      let at = 0;
      for (;;) {
        const chunk = await store.listDocuments(kbId, at, 200);
        all.push(...chunk.items);
        at += chunk.items.length;
        if (at >= chunk.total || chunk.items.length === 0) break;
      }
      const filtered = all.filter((doc) => doc.name.toLowerCase().includes(search));
      const items = filtered.slice(offset, offset + limit).map((doc) => docData(doc));
      return ok({ items, total: filtered.length, page, page_size: limit, offset, limit });
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/knowledge-bases/{kb_id}/documents',
    action: 'v1.knowledge.documents.upload',
    ...writeImpact,
    transport: 'multipart',
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      const body = bodyOf(ctx);
      const fields = rec(body['fields']);
      const files = Array.isArray(body['files']) ? (body['files'] as MultipartFile[]) : [];

      const documents: Rec[] = [];
      const failures: Rec[] = [];
      const ingest = async (name: string, text: string, id?: string) => {
        try {
          const doc = await store.upsertDocument({ baseId: kbId, id, name, text });
          documents.push(docData(doc, text));
        } catch (error) {
          failures.push({ doc_name: name, error: error instanceof Error ? error.message : String(error) });
        }
      };

      if (files.length > 0) {
        for (const file of files) {
          const name = str(file.filename) || 'untitled.txt';
          if (!Buffer.isBuffer(file.data)) {
            failures.push({ doc_name: name, error: 'file data missing' });
          } else if (!isTextUpload(file)) {
            failures.push({ doc_name: name, error: `unsupported document type: ${fileTypeOf(name)} (text documents only)` });
          } else {
            await ingest(name, file.data.toString('utf8'));
          }
        }
      } else {
        // 文本直传：multipart fields 或 JSON body 二选一。
        const name = str(fields['name']) || str(fields['doc_name'])
          || str(body['name']) || str(body['doc_name']);
        const text = typeof fields['text'] === 'string' ? fields['text']
          : typeof fields['content'] === 'string' ? fields['content']
          : typeof body['text'] === 'string' ? body['text']
          : typeof body['content'] === 'string' ? body['content'] : '';
        if (!name || !text) return err(400, 'file upload or {name, text} is required');
        await ingest(name, text, str(fields['id']) || str(body['id']) || undefined);
      }

      const task = recordTask(kbId, {
        success_count: documents.length,
        failed_count: failures.length,
        documents,
        failures,
      });
      return ok({
        task_id: task.taskId,
        kb_id: kbId,
        file_count: documents.length + failures.length,
        success_count: documents.length,
        failed_count: failures.length,
        documents,
        document: documents[0] ?? null,
        failures,
      });
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/knowledge-bases/{kb_id}/documents/import',
    action: 'v1.knowledge.documents.import',
    ...writeImpact,
    status: 'degraded',
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      if (!store.importDocuments) {
        return err(409, 'server-path document import is not supported (use document upload)');
      }
      const body = bodyOf(ctx);
      const paths = Array.isArray(body['paths']) ? body['paths'].filter((p): p is string => typeof p === 'string') : [];
      if (paths.length === 0) return err(400, 'paths is required');
      const result = await store.importDocuments(kbId, paths, str(body['parser']) || undefined);
      const task = recordTask(kbId, {
        success_count: result.successCount,
        failed_count: result.failedCount,
        documents: [],
        failures: [],
      });
      return ok({ task_id: task.taskId, kb_id: kbId, file_count: paths.length, ...task.result });
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/knowledge-bases/{kb_id}/documents/import-url',
    action: 'v1.knowledge.documents.import-url',
    ...writeImpact,
    status: 'degraded',
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      if (!store.importFromUrl) {
        return err(409, 'URL document import is not supported (use document upload)');
      }
      const body = bodyOf(ctx);
      const url = str(body['url']);
      if (!url) return err(400, 'url is required');
      const result = await store.importFromUrl(kbId, url, str(body['parser']) || undefined);
      const task = recordTask(kbId, {
        success_count: result.successCount,
        failed_count: result.failedCount,
        documents: [],
        failures: [],
      });
      return ok({ task_id: task.taskId, kb_id: kbId, file_count: 1, ...task.result });
    }),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/knowledge-bases/{kb_id}/documents/{document_id}',
    action: 'v1.knowledge.documents.get',
    ...read,
    handler: guard(async (ctx, store) => {
      const params = paramsOf(ctx);
      const doc = await store.getDocument(str(params['kb_id']), str(params['document_id']));
      if (!doc) return err(404, 'document not found');
      return ok(docData(doc, doc.text));
    }),
  }),
  defineRoute({
    method: 'DELETE',
    path: '/api/v1/knowledge-bases/{kb_id}/documents/{document_id}',
    action: 'v1.knowledge.documents.delete',
    ...deleteDangerous,
    handler: guard(async (ctx, store) => {
      const params = paramsOf(ctx);
      const kbId = str(params['kb_id']);
      const documentId = str(params['document_id']);
      if (!(await store.deleteDocument(kbId, documentId))) return err(404, 'document not found');
      return ok({ kb_id: kbId, doc_id: documentId, deleted: true });
    }),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/knowledge-bases/{kb_id}/chunks',
    action: 'v1.knowledge.chunks.list',
    ...read,
    status: 'degraded',
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      if (!store.listChunks) {
        return err(409, 'chunk listing is not supported by the store yet (KnowledgeStoreExt.listChunks not wired)');
      }
      const query = queryOf(ctx);
      const { offset, limit, page } = paging(query, 50);
      const result = await store.listChunks(kbId, {
        documentId: str(query['document_id']) || undefined,
        offset,
        limit,
      });
      const items = result.items.map((chunk) => ({
        chunk_id: chunk.chunkId,
        doc_id: chunk.documentId,
        chunk_index: chunk.index,
        content: chunk.text,
        char_count: chunk.text.length,
      }));
      return ok(pageData(result, items, page));
    }),
  }),
  defineRoute({
    method: 'DELETE',
    path: '/api/v1/knowledge-bases/{kb_id}/chunks/{chunk_id}',
    action: 'v1.knowledge.chunks.delete',
    ...deleteDangerous,
    status: 'degraded',
    handler: guard(async (ctx, store) => {
      const params = paramsOf(ctx);
      const kbId = str(params['kb_id']);
      const chunkId = str(params['chunk_id']);
      const documentId = str(queryOf(ctx)['document_id']);
      if (!documentId) return err(400, 'document_id query is required');
      if (!store.deleteChunk) {
        return err(409, 'chunk deletion is not supported by the store yet (KnowledgeStoreExt.deleteChunk not wired)');
      }
      if (!(await store.deleteChunk(kbId, documentId, chunkId))) return err(404, 'chunk not found');
      return ok({ kb_id: kbId, doc_id: documentId, chunk_id: chunkId, deleted: true });
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/knowledge-bases/{kb_id}/retrieve',
    action: 'v1.knowledge.retrieve',
    ...read,
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      const body = bodyOf(ctx);
      const query = str(body['query']);
      if (!query) return err(400, 'query is required');
      const topK = Math.min(200, Math.max(1, Math.floor(num(body['top_k']) ?? 5)));
      const threshold = num(body['score_threshold']);
      const result = await store.search({ baseId: kbId, query, offset: 0, limit: topK });
      const names = new Map<string, string>();
      const results: Rec[] = [];
      for (const hit of result.items) {
        if (threshold !== undefined && hit.score < threshold) continue;
        if (!names.has(hit.documentId)) {
          const doc = await store.getDocument(kbId, hit.documentId);
          names.set(hit.documentId, doc?.name ?? '');
        }
        results.push({
          chunk_id: hit.chunkId,
          doc_id: hit.documentId,
          doc_name: names.get(hit.documentId),
          chunk_index: hit.index,
          content: hit.text,
          char_count: hit.text.length,
          score: hit.score,
        });
      }
      return ok({ results, total: result.total, kb_id: kbId });
    }),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/knowledge-bases/{kb_id}/search',
    action: 'v1.knowledge.search',
    ...read,
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      const query = queryOf(ctx);
      const { offset, limit, page } = paging(query, 50);
      const result = await store.search({
        baseId: kbId,
        query: str(query['q']) || str(query['query']),
        offset,
        limit,
      });
      const items = result.items.map((hit) => ({
        chunk_id: hit.chunkId,
        doc_id: hit.documentId,
        chunk_index: hit.index,
        content: hit.text,
        char_count: hit.text.length,
        score: hit.score,
      }));
      return ok({ ...pageData(result, items, page), results: items });
    }),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/knowledge-bases/{kb_id}/bindings',
    action: 'v1.knowledge.bindings.list',
    ...read,
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      const bindings = await store.bindings(kbId);
      return ok({ items: bindings.map(bindingData), total: bindings.length });
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/knowledge-bases/{kb_id}/bindings',
    action: 'v1.knowledge.bindings.create',
    ...writeImpact,
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const body = bodyOf(ctx);
      const targetType = str(body['target_type']) || str(body['targetType']);
      const targetId = str(body['target_id']) || str(body['targetId']);
      if (targetType !== 'bot' && targetType !== 'character') {
        return err(400, 'target_type must be bot or character');
      }
      if (!targetId) return err(400, 'target_id is required');
      const binding = await store.bind({ baseId: kbId, targetType, targetId });
      return ok(bindingData(binding), 201);
    }),
  }),
  defineRoute({
    method: 'DELETE',
    path: '/api/v1/knowledge-bases/{kb_id}/bindings/{target_type}/{target_id}',
    action: 'v1.knowledge.bindings.delete',
    ...deleteDangerous,
    handler: guard(async (ctx, store) => {
      const params = paramsOf(ctx);
      const kbId = str(params['kb_id']);
      const targetType = str(params['target_type']);
      const targetId = str(params['target_id']);
      if (targetType !== 'bot' && targetType !== 'character') {
        return err(400, 'target_type must be bot or character');
      }
      if (!(await store.unbind(kbId, targetType, targetId))) return err(404, 'binding not found');
      return ok({ kb_id: kbId, target_type: targetType, target_id: targetId, deleted: true });
    }),
  }),
];
