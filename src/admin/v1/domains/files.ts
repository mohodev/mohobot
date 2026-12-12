/**
 * Generic files domain: AstrBot /api/v1 file upload/download surface.
 *
 * Routes mirror the frontend generated client exactly (sdk.gen.ts):
 *   POST   /api/v1/files                          multipart single upload
 *   POST   /api/v1/files/upload/init              json, start chunked upload
 *   POST   /api/v1/files/upload/chunk             multipart, one chunk
 *   POST   /api/v1/files/upload/complete          json, finish chunked upload
 *   POST   /api/v1/files/upload/abort             json, drop chunked upload
 *   POST   /api/v1/files/upload/status            json, chunked upload status
 *   POST   /api/v1/file                           multipart (OpenAPI surface)
 *   GET    /api/v1/file?attachment_id=            binary download
 *   GET    /api/v1/files/content?filename=        binary, by stored filename
 *   GET    /api/v1/files/tokens/{file_token}      binary, public token link
 *   GET    /api/v1/files/{attachment_id}          metadata
 *   DELETE /api/v1/files/{attachment_id}          delete (dangerous+confirm)
 *   GET    /api/v1/files/{attachment_id}/content  binary download
 * The frontend has no file-list route, so none is invented here; other
 * domains use FilesStore.list() directly. Likewise the frontend client
 * only builds token URLs from an already-known token (filesApi.tokenUrl)
 * and has no token-mint call, so minting stays an internal FilesStore
 * operation (owner-checked by its callers, TTL-capped in the store)
 * rather than an invented HTTP route.
 *
 * Downloads stream: handlers return a ranged fs.ReadStream body, which
 * the transport pumps chunk-by-chunk for binary routes -- a 512 MiB
 * object is never buffered whole. Quota (per-owner + global, 413
 * quota_exceeded) and expiry/orphan cleanup live in FilesStore; write
 * paths drive its timer-free cleanupIfDue(), and the admin server's
 * Maritime wake path (/chat + /schedules, alongside pollOnce) calls
 * it explicitly, so wakes reclaim expired state even without a
 * file write.
 *
 * Transport contract assumed from the framework package:
 * - multipart bodies arrive parsed as
 *   { fields: Record<string,string>,
 *     files: Array<{ name, filename, contentType, data: Buffer }> }
 * - json bodies arrive as plain objects; query as a plain object
 *   (URLSearchParams is also tolerated).
 * - A handler result { status, body: Buffer, headers } is sent as-is
 *   (binary); JSON results below already carry the AstrBot envelope
 *   { status:'ok', data } / { status:'error', message, data:{} }, matching
 *   the existing astrbot-v1 handlers, so the transport must not re-wrap.
 * - Multipart size caps must admit one chunk (FilesStore.chunkSize, 4 MiB
 *   default) plus overhead, and single uploads up to the store limit for
 *   files below the frontend's 32 MiB chunked-upload threshold.
 *
 * Store wiring: ctx.deps.filesStore (or deps.files) wins; otherwise a
 * store is built from deps.dataDir / deps.rootDir (cached per directory),
 * falling back to MOHO_DATA_DIR / MOHO_ROOT/data / ./data.
 */

import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { resolveDataDir } from '../../../core/data-dir.js';
import {
  FilesStore, FilesStoreError, fileKind,
  type FileMetadata, type UploadSession,
} from './files-store.js';

interface MultipartFile {
  name: string;
  filename: string;
  contentType: string;
  data: Buffer;
}
interface MultipartBody {
  fields: Record<string, string>;
  files: MultipartFile[];
}
interface FilesDeps {
  filesStore?: FilesStore;
  files?: FilesStore;
  dataDir?: string;
  rootDir?: string;
}
interface FilesContext {
  deps: FilesDeps;
  params: Record<string, string>;
  query: Record<string, string | string[] | undefined> | URLSearchParams;
  body: unknown;
  principal?: { id?: string };
  headers?: Record<string, string | string[] | undefined> | { get(name: string): string | null };
}
interface HandlerResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

const storeCache = new Map<string, FilesStore>();

function storeFor(ctx: FilesContext): FilesStore {
  const injected = ctx.deps?.filesStore ?? ctx.deps?.files;
  if (injected) return injected;
  const key = resolveDataDir({ dataDir: ctx.deps?.dataDir, rootDir: ctx.deps?.rootDir });
  let store = storeCache.get(key);
  if (!store) {
    store = new FilesStore({ dataDir: ctx.deps?.dataDir, rootDir: ctx.deps?.rootDir });
    storeCache.set(key, store);
  }
  return store;
}

function ownerOf(ctx: FilesContext): string | null {
  return typeof ctx.principal?.id === 'string' ? ctx.principal.id : null;
}

function ok(data: unknown): HandlerResult {
  return { status: 200, body: { status: 'ok', data } };
}

function fail(error: unknown): HandlerResult {
  if (error instanceof FilesStoreError) {
    return { status: error.status, body: { status: 'error', message: error.message, data: {} } };
  }
  throw error;
}

function guard(handler: (ctx: FilesContext) => HandlerResult | Promise<HandlerResult>) {
  return async (rawCtx: V1Context): Promise<HandlerResult> => {
    try {
      return await handler(rawCtx as unknown as FilesContext);
    } catch (error) {
      return fail(error);
    }
  };
}

function jsonBody(ctx: FilesContext): Record<string, unknown> {
  return ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body)
    ? ctx.body as Record<string, unknown>
    : {};
}

function multipartBody(ctx: FilesContext): MultipartBody {
  const body = ctx.body as Partial<MultipartBody> | undefined;
  if (!body || !Array.isArray(body.files)) {
    throw new FilesStoreError(400, 'bad_request', 'multipart file upload required');
  }
  return { fields: body.fields ?? {}, files: body.files };
}

function queryValue(ctx: FilesContext, name: string): string | undefined {
  const query = ctx.query as FilesContext['query'] | undefined;
  if (!query) return undefined;
  if (typeof (query as URLSearchParams).get === 'function') {
    return (query as URLSearchParams).get(name) ?? undefined;
  }
  const value = (query as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? value[0] : value;
}

function headerValue(ctx: FilesContext, name: string): string | undefined {
  const headers = ctx.headers;
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get(n: string): string | null }).get(name) ?? undefined;
  }
  const value = (headers as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Shape the chat UI stages from: attachment_id / filename / type. */
function fileData(meta: FileMetadata): Record<string, unknown> {
  return {
    attachment_id: meta.id,
    id: meta.id,
    filename: meta.storedFilename,
    stored_filename: meta.storedFilename,
    original_name: meta.originalName,
    type: fileKind(meta.contentType),
    content_type: meta.contentType,
    mime_type: meta.contentType,
    size: meta.size,
    sha256: meta.sha256,
    owner: meta.owner,
    created_at: meta.createdAt,
    url: `/api/v1/files/${encodeURIComponent(meta.id)}/content`,
  };
}

function sessionData(session: UploadSession): Record<string, unknown> {
  return {
    upload_id: session.uploadId,
    filename: session.originalName,
    content_type: session.contentType,
    total_size: session.totalSize,
    chunk_size: session.chunkSize,
    total_chunks: session.totalChunks,
    received_chunks: session.receivedChunks,
    received_count: session.receivedChunks.length,
    complete: session.receivedChunks.length === session.totalChunks,
    expires_at: session.expiresAt,
  };
}

function download(ctx: FilesContext, store: FilesStore, meta: FileMetadata): HandlerResult {
  const headers: Record<string, string> = {
    'content-type': meta.contentType,
    'content-disposition':
      `inline; filename*=UTF-8''${encodeURIComponent(meta.originalName)}`,
    'x-content-type-options': 'nosniff',
    // Stored files are user content: navigating straight to one must not
    // become script execution in the dashboard origin (svg/html-ish types).
    'content-security-policy': 'sandbox',
    'cache-control': 'private, max-age=3600',
    'accept-ranges': 'bytes',
  };
  const size = meta.size;
  const range = headerValue(ctx, 'range');
  const match = range?.match(/^bytes=(\d*)-(\d*)$/);
  if (match && (match[1] !== '' || match[2] !== '')) {
    let start: number;
    let end: number;
    if (match[1] === '') {
      const suffix = Number(match[2]);
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
    }
    if (start > end || start >= size) {
      return {
        status: 416,
        body: { status: 'error', message: 'range not satisfiable', data: {} },
        headers: { 'content-range': `bytes */${size}` },
      };
    }
    const opened = store.openStream(meta, { start, end });
    return {
      status: 206,
      body: opened.stream,
      headers: {
        ...headers,
        'content-length': String(end - start + 1),
        'content-range': `bytes ${start}-${end}/${size}`,
      },
    };
  }
  const opened = store.openStream(meta);
  return {
    status: 200,
    body: opened.stream,
    headers: { ...headers, 'content-length': String(opened.size) },
  };
}

const uploadSingle = guard((ctx) => {
  const { files } = multipartBody(ctx);
  const file = files.find((f) => f.name === 'file') ?? files[0];
  if (!file) throw new FilesStoreError(400, 'bad_request', 'file field is required');
  const meta = storeFor(ctx).put({
    filename: file.filename,
    contentType: file.contentType,
    data: file.data,
    owner: ownerOf(ctx),
  });
  return ok(fileData(meta));
});

// Uploads are routine chat flow (every attachment/voice note, chunks at
// 5-way concurrency), so they are reversible without confirmation, bounded
// by files.write plus the store's size/type policy. Deletion is the
// destructive operation and keeps dangerous+confirmation.
export const routes: V1Route[] = [
  defineRoute({
    method: 'POST',
    path: '/api/v1/files',
    action: 'files.upload',
    permission: 'files.write',
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'multipart',
    handler: uploadSingle,
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/files/upload/init',
    action: 'files.upload.init',
    permission: 'files.write',
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: guard((ctx) => {
      const body = jsonBody(ctx);
      const session = storeFor(ctx).initUpload({
        filename: body['filename'],
        totalSize: body['total_size'],
        contentType: body['content_type'],
        owner: ownerOf(ctx),
      });
      return ok(sessionData(session));
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/files/upload/chunk',
    action: 'files.upload.chunk',
    permission: 'files.write',
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'multipart',
    handler: guard((ctx) => {
      const { fields, files } = multipartBody(ctx);
      const chunk = files.find((f) => f.name === 'chunk') ?? files[0];
      if (!chunk) throw new FilesStoreError(400, 'bad_request', 'chunk field is required');
      const session = storeFor(ctx).putChunk(
        fields['upload_id'] ?? '',
        fields['chunk_index'],
        chunk.data,
      );
      return ok(sessionData(session));
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/files/upload/complete',
    action: 'files.upload.complete',
    permission: 'files.write',
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: guard(async (ctx) => {
      const meta = await storeFor(ctx).completeUpload(String(jsonBody(ctx)['upload_id'] ?? ''));
      return ok(fileData(meta));
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/files/upload/abort',
    action: 'files.upload.abort',
    permission: 'files.write',
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: guard((ctx) => {
      const uploadId = String(jsonBody(ctx)['upload_id'] ?? '');
      const aborted = storeFor(ctx).abortUpload(uploadId);
      if (!aborted) throw new FilesStoreError(404, 'not_found', 'upload session not found');
      return ok({ upload_id: uploadId, aborted: true });
    }),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/files/upload/status',
    action: 'files.upload.status',
    permission: 'files.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: guard((ctx) => ok(sessionData(
      storeFor(ctx).uploadStatus(String(jsonBody(ctx)['upload_id'] ?? '')),
    ))),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/file',
    action: 'files.upload.openapi',
    permission: 'files.write',
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'multipart',
    handler: uploadSingle,
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/file',
    action: 'files.download.openapi',
    permission: 'files.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'binary',
    handler: guard((ctx) => {
      const id = queryValue(ctx, 'attachment_id');
      if (!id) throw new FilesStoreError(400, 'bad_request', 'attachment_id is required');
      const store = storeFor(ctx);
      const metadata = store.get(id);
      if (!metadata) throw new FilesStoreError(404, 'not_found', 'file not found');
      return download(ctx, store, metadata);
    }),
  }),
  // Literal segments precede /files/{attachment_id} so order-sensitive
  // matchers cannot capture "content"/"tokens"/"upload" as an id.
  defineRoute({
    method: 'GET',
    path: '/api/v1/files/content',
    action: 'files.download.by-name',
    permission: 'files.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'binary',
    handler: guard((ctx) => {
      const store = storeFor(ctx);
      const metadata = store.getByName(queryValue(ctx, 'filename'));
      if (!metadata) throw new FilesStoreError(404, 'not_found', 'file not found');
      return download(ctx, store, metadata);
    }),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/files/tokens/{file_token}',
    action: 'files.download.by-token',
    risk: 'read',
    confirmation: false,
    auth: 'public',
    status: 'real',
    transport: 'binary',
    handler: guard((ctx) => {
      const store = storeFor(ctx);
      return download(ctx, store, store.getByToken(ctx.params['file_token']));
    }),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/files/{attachment_id}',
    action: 'files.get',
    permission: 'files.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: guard((ctx) => {
      const meta = storeFor(ctx).get(ctx.params['attachment_id'] ?? '');
      if (!meta) throw new FilesStoreError(404, 'not_found', 'file not found');
      return ok(fileData(meta));
    }),
  }),
  defineRoute({
    method: 'DELETE',
    path: '/api/v1/files/{attachment_id}',
    action: 'files.delete',
    permission: 'files.write',
    risk: 'dangerous',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: guard((ctx) => {
      const id = ctx.params['attachment_id'] ?? '';
      if (!storeFor(ctx).delete(id)) {
        throw new FilesStoreError(404, 'not_found', 'file not found');
      }
      return ok({ attachment_id: id, deleted: true });
    }),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/files/{attachment_id}/content',
    action: 'files.download',
    permission: 'files.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'binary',
    handler: guard((ctx) => {
      const store = storeFor(ctx);
      const metadata = store.get(ctx.params['attachment_id'] ?? '');
      if (!metadata) throw new FilesStoreError(404, 'not_found', 'file not found');
      return download(ctx, store, metadata);
    }),
  }),
];
