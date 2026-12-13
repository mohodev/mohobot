/**
 * AstrBot `/api/v1/knowledge-bases*` 域（第二波包 24）。
 *
 * 路由与前端 generated client（dashboard openapi-v1 sdk.gen.ts）逐条对齐，
 * 另补旧 `/api/knowledge-bases` 已有的 search / bindings 镜像路径：
 *   GET    /api/v1/knowledge-bases                          list (page/page_size)
 *   POST   /api/v1/knowledge-bases                          create
 *   GET    /api/v1/knowledge-bases/tasks/{task_id}          upload task progress
 *   GET    /api/v1/knowledge-bases/{kb_id}                  get
 *   PUT    /api/v1/knowledge-bases/{kb_id}                  update
 *   DELETE /api/v1/knowledge-bases/{kb_id}                  delete (dangerous+confirm)
 *   GET    /api/v1/knowledge-bases/{kb_id}/stats            doc/chunk counts
 *   GET    /api/v1/knowledge-bases/{kb_id}/documents        list (page/page_size/search)
 *   POST   /api/v1/knowledge-bases/{kb_id}/documents        upload (multipart 文件或文本)
 *   POST   /api/v1/knowledge-bases/{kb_id}/documents/import       allowlisted-root import
 *   POST   /api/v1/knowledge-bases/{kb_id}/documents/import-url   SSRF-guarded URL import
 *   GET    /api/v1/knowledge-bases/{kb_id}/documents/{document_id}
 *   DELETE /api/v1/knowledge-bases/{kb_id}/documents/{document_id} (dangerous+confirm)
 *   GET    /api/v1/knowledge-bases/{kb_id}/chunks           chunk list
 *   DELETE /api/v1/knowledge-bases/{kb_id}/chunks/{chunk_id}      chunk delete
 *   POST   /api/v1/knowledge-bases/{kb_id}/retrieve         search, frontend shape
 *   GET    /api/v1/knowledge-bases/{kb_id}/search           search, old-API mirror
 *   GET    /api/v1/knowledge-bases/{kb_id}/bindings         old-API mirror
 *   POST   /api/v1/knowledge-bases/{kb_id}/bindings         old-API mirror
 *   DELETE /api/v1/knowledge-bases/{kb_id}/bindings/{target_type}/{target_id}
 *
 * 业务全部复用 src/knowledge/store.ts 的 KnowledgeBaseStore，不复制逻辑。
 * update / chunk 枚举/删除由 store 本体实现；kb 的 emoji /
 * embedding_provider_id / rerank_provider_id / top_k_* 元数据随 base
 * 记录持久化。embedding_provider_id 是真消费：上传/导入后与 admin
 * retrieve 时按该 provider（缺省走 capability 默认/首个启用 embedding
 * 条目）索引 chunk 向量到 <dataDir>/knowledge/vectors.db，retrieve/
 * search 做关键词+余弦 RRF 混合检索；无 provider/调用失败时响应
 * retrieval.mode='keyword' + degraded_reason 明示，绝不假装用了向量。
 * chunk_size /
 * chunk_overlap 是 store 的真实分块常量 1200/160，改成别的值明确 409，
 * 不假装生效。
 *
 * documents/import 只读导入根（默认 `<dataDir>/knowledge-import`，可用
 * deps.knowledgeImport.rootDir 或 MOHO_KNOWLEDGE_IMPORT_DIR 显式配置）
 * 内的文本文件：realpath 包含校验先行，任一路径逃逸整请求 403 且不导入
 * 任何文件；其余逐文件失败计入 task failures。import-url 走
 * src/knowledge/import.ts 的 SSRF 防护（公网地址校验 + IP pinning +
 * 重定向逐跳复检 + 大小/超时/content-type 上限），失败如实报错。
 *
 * 上传是同步落盘（store.upsertDocument），但前端按异步 task 轮询：
 * 响应带 task_id + file_count，任务结果记在本模块内存表里，
 * GET tasks/{task_id} 直接回 completed + success/failed 计数。
 * 进程重启后旧 task_id 回 404，前端会停止轮询并刷新列表，文档本身已落盘。
 * 文档接受文本（UTF-8 解码）与 ZIP 容器格式 docx/pptx/xlsx/epub/
 * odt/ods/odp（src/knowledge/extract.ts 内置 zlib 提取，无新依赖）；
 * PDF 与旧 .doc/.xls/.ppt 无解析器，逐文件计入 failed 并明示支持列表，
 * 不整批失败、不把二进制当文本存。文本直传支持 multipart fields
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
import path from 'node:path';

import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import {
  KnowledgeBaseStore,
  type KnowledgeBase,
  type KnowledgeBinding,
  type KnowledgeDocument,
  type KnowledgePage,
} from '../../../knowledge/store.js';
import {
  fetchImportUrl,
  KnowledgeImportError,
  MAX_IMPORT_FILES,
  readImportFile,
  resolveImportPath,
  TEXT_EXTENSIONS,
  type ImportUrlDeps,
} from '../../../knowledge/import.js';
import type { Storage } from '../../../storage/types.js';
import {
  indexKnowledgeBase,
  resolveEmbeddingProvider,
  searchKnowledgeHybrid,
  type HybridSearchResult,
  type ResolvedEmbeddingProvider,
} from '../../../knowledge/embedding.js';
import { KnowledgeVectorStore } from '../../../knowledge/vector-store.js';
import {
  BINARY_EXTENSIONS,
  extractBinaryDocumentText,
  SUPPORTED_FORMATS_LABEL,
} from '../../../knowledge/extract.js';
import { createNullLogger, type Logger } from '../../../core/logger.js';

/** 兼容旧接线代码的类型别名；这些能力现由 KnowledgeBaseStore 本体实现。 */
export type KnowledgeStoreExt = Partial<
  Pick<KnowledgeBaseStore, 'update' | 'listChunks' | 'deleteChunk'>
>;

export type KnowledgeStore = KnowledgeBaseStore;

export interface KnowledgeImportDeps {
  /** Explicit import root; default `<dataDir>/knowledge-import`. */
  rootDir?: string;
  /** Resolver/fetcher seams for import-url (tests); defaults are real. */
  urlDeps?: ImportUrlDeps;
}

export interface KnowledgeDeps {
  knowledge?: KnowledgeStore;
  storage?: Storage;
  dataDir?: string;
  /** APP_ROOT for config.json provider resolution (v1 deps inject it). */
  rootDir?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  logger?: Logger;
  knowledgeImport?: KnowledgeImportDeps;
  /** Test seam: pre-resolved embedding provider / vector store. */
  knowledgeEmbedding?: {
    resolved?: ResolvedEmbeddingProvider;
    vectors?: KnowledgeVectorStore;
  };
  opts?: {
    knowledge?: KnowledgeStore;
    storage?: Storage;
    dataDir?: string;
    rootDir?: string;
    knowledgeImport?: KnowledgeImportDeps;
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
function kbData(base: KnowledgeBase, chunkCount?: number, bindings?: KnowledgeBinding[]): Rec {
  return {
    kb_id: base.id,
    id: base.id,
    kb_name: base.name,
    name: base.name,
    description: base.description,
    emoji: base.emoji ?? '📚',
    embedding_provider_id: base.embeddingProviderId ?? null,
    rerank_provider_id: base.rerankProviderId ?? null,
    // store.ts 的 CHUNK/OVERLAP 常量，真实分块口径（不可改，见 PUT）。
    chunk_size: 1200,
    chunk_overlap: 160,
    top_k_dense: base.topKDense ?? null,
    top_k_sparse: base.topKSparse ?? null,
    top_m_final: base.topMFinal ?? null,
    // 绑定状态随 kb 一起回，列表/详情不用逐库再查 bindings 才能显示
    // 「已绑定/未绑定」；未查绑定的调用方回 null，不假装未绑定。
    bindings: bindings ? bindings.map(bindingData) : null,
    binding_count: bindings ? bindings.length : null,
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

function depsOf(ctx: V1Context): KnowledgeDeps {
  return rec((ctx as { deps?: unknown }).deps) as KnowledgeDeps;
}

function importRootOf(ctx: V1Context): string | undefined {
  const deps = depsOf(ctx);
  const explicit = deps.knowledgeImport?.rootDir ?? deps.opts?.knowledgeImport?.rootDir
    ?? process.env['MOHO_KNOWLEDGE_IMPORT_DIR'];
  if (explicit) return explicit;
  const dataDir = deps.dataDir ?? deps.opts?.dataDir;
  return dataDir ? path.join(dataDir, 'knowledge-import') : undefined;
}

function urlDepsOf(ctx: V1Context): ImportUrlDeps | undefined {
  const deps = depsOf(ctx);
  return deps.knowledgeImport?.urlDeps ?? deps.opts?.knowledgeImport?.urlDeps;
}

// ---- embedding consumption (index on write, hybrid on retrieve) ----
const vectorStoreCache = new Map<string, KnowledgeVectorStore>();

function vectorsOf(ctx: V1Context): KnowledgeVectorStore | undefined {
  const deps = depsOf(ctx);
  if (deps.knowledgeEmbedding?.vectors) return deps.knowledgeEmbedding.vectors;
  const dataDir = deps.dataDir ?? deps.opts?.dataDir;
  const rootDir = deps.rootDir ?? deps.opts?.rootDir;
  if (!dataDir && !rootDir) return undefined;
  const key = dataDir ?? rootDir!;
  let vectors = vectorStoreCache.get(key);
  if (!vectors) {
    vectors = KnowledgeVectorStore.forDataDir({ rootDir, dataDir });
    vectorStoreCache.set(key, vectors);
  }
  return vectors;
}

type EmbeddingContext =
  | { resolved: ResolvedEmbeddingProvider; vectors: KnowledgeVectorStore }
  | { error: string };

async function embeddingContext(ctx: V1Context, base: KnowledgeBase): Promise<EmbeddingContext> {
  const deps = depsOf(ctx);
  const vectors = vectorsOf(ctx);
  if (!vectors) {
    return { error: 'embedding vector store is not wired (deps.rootDir/dataDir required); keyword retrieval only' };
  }
  if (deps.knowledgeEmbedding?.resolved) {
    return { resolved: deps.knowledgeEmbedding.resolved, vectors };
  }
  const rootDir = deps.rootDir ?? deps.opts?.rootDir;
  if (!rootDir) {
    return { error: 'embedding provider resolution is not wired (deps.rootDir required); keyword retrieval only' };
  }
  try {
    const resolved = await resolveEmbeddingProvider({
      rootDir,
      dataDir: deps.dataDir ?? deps.opts?.dataDir,
      env: deps.env,
      providerId: base.embeddingProviderId,
      fetchImpl: deps.fetchImpl,
      logger: deps.logger ?? createNullLogger(),
    });
    return { resolved, vectors };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Index a base after a successful write. Failure never fails the write
 * (documents are already persisted) but is reported explicitly instead
 * of pretending vectors exist.
 */
async function indexAfterWrite(
  ctx: V1Context,
  store: KnowledgeStore,
  base: KnowledgeBase,
): Promise<Rec> {
  const embedding = await embeddingContext(ctx, base);
  if ('error' in embedding) {
    return { mode: 'keyword-only', degraded_reason: embedding.error };
  }
  try {
    const report = await indexKnowledgeBase({
      store,
      vectors: embedding.vectors,
      resolved: embedding.resolved,
      baseId: base.id,
    });
    return {
      mode: 'indexed',
      provider_id: report.providerId,
      model: report.model,
      dimension: report.dimension,
      total_chunks: report.totalChunks,
      indexed_chunks: report.indexed,
      skipped_chunks: report.skipped,
      pruned_vectors: report.pruned,
      truncated: report.truncated,
    };
  } catch (error) {
    return {
      mode: 'keyword-only',
      degraded_reason: `embedding indexing failed, documents saved without vectors: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function retrievalData(result: HybridSearchResult): Rec {
  return {
    mode: result.mode,
    ...(result.degradedReason ? { degraded_reason: result.degradedReason } : {}),
    provider_id: result.providerId ?? null,
    model: result.model ?? null,
    dimension: result.dimension ?? null,
    vectors_scanned: result.vectorsScanned ?? null,
    ...(result.indexReport
      ? {
          indexed_chunks: result.indexReport.indexed,
          total_chunks: result.indexReport.totalChunks,
          truncated: result.indexReport.truncated,
        }
      : {}),
  };
}

async function hybridSearch(
  ctx: V1Context,
  store: KnowledgeStore,
  base: KnowledgeBase,
  query: string,
  limit: number,
): Promise<HybridSearchResult> {
  const embedding = await embeddingContext(ctx, base);
  if ('error' in embedding) {
    // No vector store wired: still answer keyword-only, explicitly.
    const page = await store.search({ baseId: base.id, query, offset: 0, limit });
    return {
      hits: page.items.map((hit, rank) => ({
        ...hit,
        vectorScore: null,
        fusedScore: 1 / (60 + rank + 1),
      })),
      total: page.total,
      mode: 'keyword',
      degradedReason: embedding.error,
    };
  }
  return searchKnowledgeHybrid({
    store,
    vectors: embedding.vectors,
    resolved: embedding.resolved,
    baseId: base.id,
    query,
    limit,
    backfill: true,
  });
}

/** Only the built-in text parser exists; anything else is an explicit 400. */
function parserError(body: Rec): Result | undefined {
  const parser = str(body['parser']);
  if (parser && parser !== 'text' && parser !== 'plain') {
    return err(400, `unsupported parser: ${parser} (supported: ${SUPPORTED_FORMATS_LABEL})`);
  }
  return undefined;
}

interface KbMetaPatch {
  emoji?: string;
  embeddingProviderId?: string | null;
  rerankProviderId?: string | null;
  topKDense?: number | null;
  topKSparse?: number | null;
  topMFinal?: number | null;
}

/** AstrBot metadata fields shared by create/update; undefined = untouched. */
function metaOf(body: Rec): KbMetaPatch | Result {
  const provider = (key: string): string | null | undefined | Result => {
    const value = body[key];
    if (value === undefined) return undefined;
    if (value === null || typeof value === 'string') return value;
    return err(400, `${key} must be a string or null`);
  };
  const topK = (key: string): number | null | undefined | Result => {
    const value = body[key];
    if (value === undefined) return undefined;
    if (value === null) return null;
    const n = num(value);
    if (n === undefined || !Number.isSafeInteger(n) || n < 1 || n > 1000) {
      return err(400, `${key} must be an integer between 1 and 1000, or null`);
    }
    return n;
  };
  const embedding = provider('embedding_provider_id');
  if (embedding !== null && typeof embedding === 'object') return embedding;
  const rerank = provider('rerank_provider_id');
  if (rerank !== null && typeof rerank === 'object') return rerank;
  const dense = topK('top_k_dense');
  if (dense !== null && typeof dense === 'object') return dense;
  const sparse = topK('top_k_sparse');
  if (sparse !== null && typeof sparse === 'object') return sparse;
  const final = topK('top_m_final');
  if (final !== null && typeof final === 'object') return final;
  return {
    emoji: str(body['emoji']) || undefined,
    embeddingProviderId: embedding,
    rerankProviderId: rerank,
    topKDense: dense,
    topKSparse: sparse,
    topMFinal: final,
  };
}

function isErrResult(value: KbMetaPatch | Result): value is Result {
  return 'status' in value && 'body' in value;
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
        items.push(kbData(base, await chunkCountOf(store, base), await store.bindings(base.id)));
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
      const meta = metaOf(body);
      if (isErrResult(meta)) return meta;
      const base = await store.create({
        id: str(body['kb_id']) || str(body['id']) || undefined,
        name,
        description: str(body['description']) || undefined,
        ...meta,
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
      return ok(kbData(base, await chunkCountOf(store, base), await store.bindings(base.id)));
    }),
  }),
  defineRoute({
    method: 'PUT',
    path: '/api/v1/knowledge-bases/{kb_id}',
    action: 'v1.knowledge.update',
    ...writeImpact,
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      const body = bodyOf(ctx);
      // 分块口径是 store 常量；请求改成别的值明确拒绝，不假装生效。
      const chunkSize = num(body['chunk_size']);
      const chunkOverlap = num(body['chunk_overlap']);
      if ((chunkSize !== undefined && chunkSize !== 1200)
        || (chunkOverlap !== undefined && chunkOverlap !== 160)) {
        return err(409, 'chunk_size/chunk_overlap are fixed at 1200/160 by the store and cannot be changed');
      }
      const meta = metaOf(body);
      if (isErrResult(meta)) return meta;
      const updated = await store.update(kbId, {
        name: str(body['kb_name']) || str(body['name']) || undefined,
        description: typeof body['description'] === 'string' ? body['description'] : undefined,
        ...meta,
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
      const vectorsDeleted = vectorsOf(ctx)?.deleteBase(kbId) ?? null;
      return ok({ kb_id: kbId, deleted: true, vectors_deleted: vectorsDeleted });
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
          } else if (BINARY_EXTENSIONS.has(fileTypeOf(name))) {
            try {
              await ingest(name, extractBinaryDocumentText(name, file.data));
            } catch (error) {
              failures.push({ doc_name: name, error: error instanceof Error ? error.message : String(error) });
            }
          } else if (!isTextUpload(file)) {
            failures.push({ doc_name: name, error: `unsupported document type: ${fileTypeOf(name)} (supported: ${SUPPORTED_FORMATS_LABEL})` });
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

      const embedding = documents.length > 0
        ? await indexAfterWrite(ctx, store, base)
        : { mode: 'keyword-only', degraded_reason: 'no documents were ingested' };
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
        embedding,
      });
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/knowledge-bases/{kb_id}/documents/import',
    action: 'v1.knowledge.documents.import',
    ...writeImpact,
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      const body = bodyOf(ctx);
      const badParser = parserError(body);
      if (badParser) return badParser;
      const paths = Array.isArray(body['paths'])
        ? body['paths'].filter((p): p is string => typeof p === 'string' && p.trim() !== '')
        : [];
      // AstrBot shape: documents[] of free objects. Each item may carry
      // inline text (name/doc_name/title + text/content), a path inside
      // the import root (path/file_path), or be a bare path string.
      const inlineDocs: Array<{ name: string; text: string }> = [];
      const docFailures: Rec[] = [];
      if (Array.isArray(body['documents'])) {
        for (const item of body['documents']) {
          if (typeof item === 'string') {
            if (item.trim()) paths.push(item.trim());
            continue;
          }
          const doc = rec(item);
          const docPath = str(doc['path']) || str(doc['file_path']);
          const text = typeof doc['text'] === 'string' ? doc['text']
            : typeof doc['content'] === 'string' ? doc['content'] : '';
          if (text) {
            inlineDocs.push({
              name: str(doc['name']) || str(doc['doc_name']) || str(doc['title']) || 'untitled.txt',
              text,
            });
          } else if (docPath) {
            paths.push(docPath);
          } else {
            docFailures.push({
              doc_name: str(doc['name']) || str(doc['doc_name']) || '(unnamed)',
              error: 'document requires text/content or a path inside the import root',
            });
          }
        }
      }
      if (paths.length === 0 && inlineDocs.length === 0 && docFailures.length === 0) {
        return err(400, 'paths or documents is required');
      }
      if (paths.length + inlineDocs.length > MAX_IMPORT_FILES) {
        return err(400, `too many import documents: ${paths.length + inlineDocs.length} (max ${MAX_IMPORT_FILES})`);
      }
      const root = importRootOf(ctx);
      if (paths.length > 0 && !root) {
        return err(503, 'knowledge import directory is not configured (deps.dataDir required); use document upload');
      }
      // 先全量做包含校验：任一路径逃逸导入根，整请求 403 且不导入任何文件。
      const failures: Rec[] = [...docFailures];
      const readable: string[] = [];
      for (const requested of paths) {
        try {
          await resolveImportPath(root!, requested);
          readable.push(requested);
        } catch (error) {
          if (error instanceof KnowledgeImportError && error.status === 403) {
            return err(403, error.message);
          }
          failures.push({
            doc_name: requested,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const documents: Rec[] = [];
      for (const requested of readable) {
        try {
          const file = await readImportFile(root!, requested);
          const doc = await store.upsertDocument({ baseId: kbId, name: file.name, text: file.text });
          documents.push(docData(doc, file.text));
        } catch (error) {
          failures.push({
            doc_name: requested,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      for (const inline of inlineDocs) {
        try {
          const doc = await store.upsertDocument({ baseId: kbId, name: inline.name, text: inline.text });
          documents.push(docData(doc, inline.text));
        } catch (error) {
          failures.push({
            doc_name: inline.name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const embedding = documents.length > 0
        ? await indexAfterWrite(ctx, store, base)
        : { mode: 'keyword-only', degraded_reason: 'no documents were ingested' };
      const task = recordTask(kbId, {
        success_count: documents.length,
        failed_count: failures.length,
        documents,
        failures,
      });
      return ok({
        task_id: task.taskId,
        kb_id: kbId,
        file_count: paths.length + inlineDocs.length + docFailures.length,
        success_count: documents.length,
        failed_count: failures.length,
        documents,
        document: documents[0] ?? null,
        failures,
        embedding,
      });
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/knowledge-bases/{kb_id}/documents/import-url',
    action: 'v1.knowledge.documents.import-url',
    ...writeImpact,
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      const body = bodyOf(ctx);
      const badParser = parserError(body);
      if (badParser) return badParser;
      // AstrBot shape: url (single) and/or urls[] (batch). Single-url
      // keeps the old fail-fast error semantics; batch collects
      // per-url failures and imports what it can.
      const urls = [
        ...(str(body['url']) ? [str(body['url'])] : []),
        ...(Array.isArray(body['urls'])
          ? body['urls'].filter((u): u is string => typeof u === 'string' && u.trim() !== '').map((u) => u.trim())
          : []),
      ];
      if (urls.length === 0) return err(400, 'url or urls is required');
      if (urls.length > MAX_IMPORT_FILES) {
        return err(400, `too many import urls: ${urls.length} (max ${MAX_IMPORT_FILES})`);
      }
      const documents: Rec[] = [];
      const failures: Rec[] = [];
      for (const url of urls) {
        try {
          const file = await fetchImportUrl(url, urlDepsOf(ctx));
          const doc = await store.upsertDocument({ baseId: kbId, name: file.name, text: file.text });
          documents.push(docData(doc, file.text));
        } catch (error) {
          if (urls.length === 1 && error instanceof KnowledgeImportError) {
            return err(error.status, error.message);
          }
          failures.push({
            doc_name: url,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const embedding = documents.length > 0
        ? await indexAfterWrite(ctx, store, base)
        : { mode: 'keyword-only', degraded_reason: 'no documents were ingested' };
      const task = recordTask(kbId, {
        success_count: documents.length,
        failed_count: failures.length,
        documents,
        failures,
      });
      return ok({
        task_id: task.taskId,
        kb_id: kbId,
        file_count: urls.length,
        success_count: documents.length,
        failed_count: failures.length,
        documents,
        document: documents[0] ?? null,
        failures,
        embedding,
      });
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
      const vectorsDeleted = vectorsOf(ctx)?.deleteDocument(kbId, documentId) ?? null;
      return ok({ kb_id: kbId, doc_id: documentId, deleted: true, vectors_deleted: vectorsDeleted });
    }),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/knowledge-bases/{kb_id}/chunks',
    action: 'v1.knowledge.chunks.list',
    ...read,
    handler: guard(async (ctx, store) => {
      const kbId = str(paramsOf(ctx)['kb_id']);
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      const query = queryOf(ctx);
      const { offset, limit, page } = paging(query, 50);
      const result = await store.listChunks(kbId, {
        documentId: str(query['document_id']) || undefined,
        offset,
        limit,
      });
      const items = result.items.map((chunk) => ({
        chunk_id: chunk.chunkId,
        kb_id: kbId,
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
    handler: guard(async (ctx, store) => {
      const params = paramsOf(ctx);
      const kbId = str(params['kb_id']);
      const chunkId = str(params['chunk_id']);
      const documentId = str(queryOf(ctx)['document_id']);
      if (!documentId) return err(400, 'document_id query is required');
      const base = await requireBase(store, kbId);
      if (isResult(base)) return base;
      if (!(await store.deleteChunk(kbId, documentId, chunkId))) {
        return err(404, 'chunk not found');
      }
      const vectorsDeleted = vectorsOf(ctx)?.deleteChunk(kbId, chunkId) ?? null;
      return ok({ kb_id: kbId, doc_id: documentId, chunk_id: chunkId, deleted: true, vectors_deleted: vectorsDeleted });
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
      const topK = Math.min(200, Math.max(1, Math.floor(num(body['top_k']) ?? base.topMFinal ?? 5)));
      const threshold = num(body['score_threshold']) ?? num(body['threshold']);
      const result = await hybridSearch(ctx, store, base, query, topK);
      const names = new Map<string, string>();
      const results: Rec[] = [];
      for (const hit of result.hits) {
        // score_threshold keeps its keyword-score meaning; a vector hit
        // passes when its cosine reaches the threshold instead.
        if (
          threshold !== undefined &&
          hit.score < threshold &&
          (hit.vectorScore === null || hit.vectorScore < threshold)
        ) continue;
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
          vector_score: hit.vectorScore,
          fused_score: hit.fusedScore,
        });
      }
      return ok({ results, total: result.total, kb_id: kbId, retrieval: retrievalData(result) });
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
      const result = await hybridSearch(
        ctx,
        store,
        base,
        str(query['q']) || str(query['query']),
        Math.min(200, offset + limit),
      );
      const items = result.hits.slice(offset, offset + limit).map((hit) => ({
        chunk_id: hit.chunkId,
        doc_id: hit.documentId,
        chunk_index: hit.index,
        content: hit.text,
        char_count: hit.text.length,
        score: hit.score,
        vector_score: hit.vectorScore,
        fused_score: hit.fusedScore,
      }));
      const pageResult = { items, offset, limit, total: result.total };
      return ok({ ...pageData(pageResult, items, page), results: items, retrieval: retrievalData(result) });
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
