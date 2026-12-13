/**
 * `/api/v1` transport layer: request-body typing and response writing.
 *
 * Request bodies are parsed by Content-Type (the route's `transport`
 * describes the response side):
 * - `application/json` (or no/unknown type with a JSON-looking body):
 *   parsed JSON value, 1 MB limit (same as the legacy API).
 * - `multipart/form-data`: `{ fields, files: [{ name, filename, contentType, data }] }`,
 *   64 MiB limit (4 MiB chunks, <32 MiB single uploads). Minimal
 *   in-house parser; no new dependency.
 * - anything else: raw `Buffer`, 64 MiB limit.
 *
 * Responses by route transport:
 * - `json` / `multipart` (upload endpoints answering JSON): envelope JSON.
 * - `sse`: `text/event-stream`; body is an async iterable of chunks.
 *   Strings/Buffers are written verbatim, other values are JSON-encoded
 *   as `data: ...` frames.
 * - `binary`: `Uint8Array`/string/async-iterable body streamed with the
 *   handler-provided content type (default `application/octet-stream`).
 * - `ws`: upgrade requests only; see {@link wsBearerToken}. Tokens must
 *   never travel in the query string (they would land in logs): clients
 *   send `Authorization: Bearer <token>` or the
 *   `Sec-WebSocket-Protocol: mohobot.bearer.<token>` subprotocol.
 *
 * Confirmation binding: for JSON-object bodies the confirmation payload
 * is the body itself (legacy semantics). For multipart/binary/non-object
 * bodies the payload is `{ __v1Transport, contentType, size, sha256 }`
 * so a nonce is bound to the exact bytes without canonicalizing them.
 * `contentType` there is the request header verbatim (boundary case
 * included); clients issuing a nonce must copy it exactly as sent.
 */
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '../api-errors.js';
import { v1ErrorBody } from './envelope.js';
import type { V1HandlerResult, V1Route } from './registry.js';

export const V1_JSON_BODY_LIMIT = 1_000_000;
export const V1_UPLOAD_BODY_LIMIT = 64 * 1024 * 1024; // fits 4 MiB chunks and <32 MiB single uploads

export interface V1UploadedFile {
  /** Form field name. */
  name: string;
  /** Alias of `name` (kept for handler convenience). */
  field: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

export interface V1MultipartBody {
  fields: Record<string, string>;
  files: V1UploadedFile[];
}

export interface V1ParsedBody {
  body: unknown;
  /**
   * Exact request-body bytes for JSON requests (undefined otherwise).
   * Signature-verifying handlers (platform webhooks, GitHub-style
   * `X-Hub-Signature-256` over the raw body) need the unparsed bytes;
   * re-serializing `body` would not reproduce them.
   */
  rawBody?: Buffer;
  /** Payload bound into the confirmation nonce for this request. */
  confirmationPayload: unknown;
  contentType: string;
  size: number;
}

async function readRaw(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, 'request body too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function parseMultipart(raw: Buffer, contentType: string): V1MultipartBody {
  // RFC 2046: the boundary value is case-sensitive and must be matched
  // verbatim against the body (browsers emit mixed-case boundaries such
  // as ----WebKitFormBoundary...); only the media type and the parameter
  // name are case-insensitive. Callers must pass the raw header value.
  const boundaryMatch = contentType.match(
    /(?:^|;)\s*boundary\s*=\s*(?:"([^"]+)"|([^;]+))/i,
  );
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2]?.trim();
  if (!boundary) throw new HttpError(400, 'multipart boundary required');
  const delimiter = Buffer.from(`--${boundary}`);
  const fields: Record<string, string> = {};
  const files: V1UploadedFile[] = [];
  let cursor = raw.indexOf(delimiter);
  while (cursor !== -1) {
    let start = cursor + delimiter.length;
    if (raw[start] === 0x2d && raw[start + 1] === 0x2d) break; // closing `--`
    if (raw[start] === 0x0d && raw[start + 1] === 0x0a) start += 2;
    else if (raw[start] === 0x0a) start += 1;
    const next = raw.indexOf(delimiter, start);
    if (next === -1) break;
    let end = next;
    if (raw[end - 2] === 0x0d && raw[end - 1] === 0x0a) end -= 2;
    else if (raw[end - 1] === 0x0a) end -= 1;
    const part = raw.subarray(start, end);
    const headerEnd = part.indexOf('\r\n\r\n');
    const headerSep = headerEnd === -1 ? part.indexOf('\n\n') : headerEnd;
    if (headerSep !== -1) {
      const headers = part.subarray(0, headerSep).toString('utf8');
      const data = part.subarray(headerSep + (headerEnd === -1 ? 2 : 4));
      const disposition = headers.match(/content-disposition:\s*form-data;[^\r\n]*/i)?.[0] ?? '';
      const name = disposition.match(/name="([^"]*)"/)?.[1] ?? '';
      const filename = disposition.match(/filename="([^"]*)"/)?.[1];
      const partType = headers.match(/content-type:\s*([^\r\n]+)/i)?.[1]?.trim() ?? 'application/octet-stream';
      if (name && filename !== undefined) {
        files.push({ name, field: name, filename, contentType: partType, data: Buffer.from(data) });
      } else if (name) {
        fields[name] = data.toString('utf8');
      }
    }
    cursor = next;
  }
  return { fields, files };
}

function digestPayload(kind: string, contentType: string, raw: Buffer): Record<string, unknown> {
  return {
    __v1Transport: kind,
    contentType,
    size: raw.length,
    sha256: crypto.createHash('sha256').update(raw).digest('hex'),
  };
}

/** Parse a v1 request body according to its Content-Type. */
export async function parseV1Body(req: IncomingMessage, method: string): Promise<V1ParsedBody> {
  // Keep the header verbatim: the multipart boundary inside it is
  // case-sensitive, and the confirmation digest binds this exact
  // contentType string. Only the media-type dispatch below folds case.
  const contentType = String(req.headers['content-type'] ?? '');
  const mediaType = contentType.toLowerCase();
  const hasBody = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
    && (req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined);
  if (!hasBody) return { body: {}, confirmationPayload: {}, contentType, size: 0 };

  if (mediaType.startsWith('multipart/form-data')) {
    const raw = await readRaw(req, V1_UPLOAD_BODY_LIMIT);
    return {
      body: parseMultipart(raw, contentType),
      confirmationPayload: digestPayload('multipart', contentType, raw),
      contentType,
      size: raw.length,
    };
  }
  if (mediaType.startsWith('application/json') || mediaType === '') {
    const raw = await readRaw(req, V1_JSON_BODY_LIMIT);
    if (raw.length === 0) return { body: {}, confirmationPayload: {}, contentType, size: 0 };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new HttpError(400, 'invalid JSON');
    }
    const isObject = Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed);
    return {
      body: parsed,
      rawBody: raw,
      confirmationPayload: isObject ? parsed : digestPayload('json', contentType, raw),
      contentType,
      size: raw.length,
    };
  }
  const raw = await readRaw(req, V1_UPLOAD_BODY_LIMIT);
  return {
    body: raw,
    confirmationPayload: digestPayload('binary', contentType, raw),
    contentType,
    size: raw.length,
  };
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return Boolean(value) && typeof value === 'object' && Symbol.asyncIterator in (value as object);
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return Boolean(value) && typeof value === 'object' && Symbol.iterator in (value as object)
    && !(value instanceof Uint8Array) && !Array.isArray(value);
}

export interface V1RequestSignal {
  signal: AbortSignal;
  /** Detach disconnect listeners; call once the response is finished. */
  dispose: () => void;
}

/**
 * Build the per-request cancellation signal handed to handlers as
 * `ctx.signal`. It aborts when the client disconnects before the
 * response finished:
 * - `req` 'aborted', or `req` 'close' with the socket already gone;
 * - `res` 'close' before `writableEnded` (premature termination).
 * A bare `req` 'close' is NOT a disconnect: Node emits it as soon as
 * the request body has been fully read, while the handler may still
 * be working on a healthy connection.
 */
export function createV1RequestSignal(req: IncomingMessage, res: ServerResponse): V1RequestSignal {
  const controller = new AbortController();
  const abort = (): void => {
    if (!controller.signal.aborted) controller.abort();
  };
  const onReqAborted = (): void => abort();
  const onReqClose = (): void => {
    if (res.destroyed || req.socket?.destroyed) abort();
  };
  const onResClose = (): void => {
    if (!res.writableEnded) abort();
  };
  req.on('aborted', onReqAborted);
  req.on('close', onReqClose);
  res.on('close', onResClose);
  if (res.destroyed || req.socket?.destroyed) abort();
  return {
    signal: controller.signal,
    dispose: () => {
      req.off('aborted', onReqAborted);
      req.off('close', onReqClose);
      res.off('close', onResClose);
    },
  };
}

function responseGone(res: ServerResponse, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || res.destroyed || res.writableEnded;
}

type V1Iterator = {
  next: () => Promise<IteratorResult<unknown>> | IteratorResult<unknown>;
  return?: (value?: unknown) => Promise<IteratorResult<unknown>> | IteratorResult<unknown>;
};

function iteratorOf(body: unknown): V1Iterator | undefined {
  if (isAsyncIterable(body)) return body[Symbol.asyncIterator]() as V1Iterator;
  if (isIterable(body)) return body[Symbol.iterator]() as V1Iterator;
  return undefined;
}

/**
 * Stop a stream iterator and run its cleanup (`generator.return()`,
 * which executes `finally` blocks / unsubscribes). Cleanup errors are
 * swallowed: the client is gone, there is nobody to report them to,
 * and they must never surface as unhandled rejections. A generator
 * blocked on an await that ignores the request signal cannot be
 * force-unwound, so cleanup is given a short grace period instead of
 * hanging the (already dead) response forever.
 */
async function cleanupIterator(iterator: V1Iterator): Promise<void> {
  if (!iterator.return) return;
  try {
    const returned = Promise.resolve(iterator.return(undefined));
    returned.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 250);
      timer.unref?.();
    });
    await Promise.race([returned, grace]);
    if (timer) clearTimeout(timer);
  } catch {
    /* cleanup failure on a dead socket is not actionable */
  }
}

const ABORTED = Symbol('v1-aborted');

/** Write one chunk honoring backpressure; false when the client is gone. */
async function writeChunk(
  res: ServerResponse,
  chunk: string | Uint8Array,
  signal?: AbortSignal,
): Promise<boolean> {
  if (responseGone(res, signal)) return false;
  let flushed: boolean;
  try {
    flushed = res.write(chunk as string);
  } catch {
    return false;
  }
  if (flushed) return !responseGone(res, signal);
  return await new Promise<boolean>((resolve) => {
    const done = (ok: boolean): void => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      signal?.removeEventListener('abort', onClose);
      resolve(ok);
    };
    const onDrain = (): void => done(!responseGone(res, signal));
    const onClose = (): void => done(false);
    res.once('drain', onDrain);
    res.once('close', onClose);
    signal?.addEventListener('abort', onClose, { once: true });
  });
}

/**
 * Drain a stream body into the response. Stops iterating as soon as
 * the client disconnects (signal abort or destroyed socket), calls
 * `iterator.return()` for cleanup, and never writes to a destroyed
 * socket. Returns true when the stream completed normally.
 */
async function pumpStream(
  res: ServerResponse,
  body: unknown,
  signal: AbortSignal | undefined,
  frame: (chunk: unknown) => string | Uint8Array,
): Promise<boolean> {
  const iterator = iteratorOf(body);
  if (!iterator) return true;
  let onAbort: (() => void) | undefined;
  const aborted = signal
    ? new Promise<typeof ABORTED>((resolve) => {
        if (signal.aborted) resolve(ABORTED);
        else {
          onAbort = () => resolve(ABORTED);
          signal.addEventListener('abort', onAbort, { once: true });
        }
      })
    : undefined;
  try {
    for (;;) {
      if (responseGone(res, signal)) {
        await cleanupIterator(iterator);
        return false;
      }
      const next = Promise.resolve(iterator.next());
      // If abort wins the race, a later rejection of next() must not
      // become an unhandled rejection.
      next.catch(() => {});
      const step = aborted ? await Promise.race([next, aborted]) : await next;
      if (step === ABORTED || responseGone(res, signal)) {
        await cleanupIterator(iterator);
        return false;
      }
      if (step.done) return true;
      if (!(await writeChunk(res, frame(step.value), signal))) {
        await cleanupIterator(iterator);
        return false;
      }
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function endQuietly(res: ServerResponse): void {
  if (res.destroyed || res.writableEnded) return;
  try {
    res.end();
  } catch {
    /* socket vanished between the check and end() */
  }
}

/**
 * Write a normalized v1 result. `securityHeaders` are the AdminServer's
 * standard headers; handler headers may add to (not remove) them, except
 * content-type/content-length which the transport owns.
 *
 * Disconnect contract: when `signal` aborts (or the socket is already
 * destroyed) streaming stops, the body iterator is cleaned up via
 * `return()`, and plain JSON/binary responses are silently dropped.
 * Nothing is written to a destroyed socket and disconnects never
 * throw out of this function.
 */
export async function writeV1Result(
  res: ServerResponse,
  route: V1Route,
  result: V1HandlerResult,
  securityHeaders: Record<string, string>,
  signal?: AbortSignal,
): Promise<void> {
  if (responseGone(res, signal)) {
    const iterator = iteratorOf(result.body);
    if (iterator) await cleanupIterator(iterator);
    return;
  }
  const headers: Record<string, string> = { ...securityHeaders, ...(result.headers ?? {}) };
  const isErrorEnvelope = Boolean(result.body) && typeof result.body === 'object'
    && (result.body as Record<string, unknown>).status === 'error';

  // A handler may also stream SSE from a json-transport route (plugin
  // HTTP extensions: one route serves JSON, downloads and SSE depending
  // on the plugin handler) by returning an iterable body with an
  // explicit text/event-stream content type.
  const explicitSse = (headers['content-type'] ?? '').includes('text/event-stream')
    && (isAsyncIterable(result.body) || isIterable(result.body));
  // A handler on an sse route may answer plain JSON instead (POST
  // /api/v1/chat with enable_streaming:false): explicit application/json
  // content type + non-iterable body opts out of the SSE framing.
  const explicitJson = (headers['content-type'] ?? '').includes('application/json')
    && !isAsyncIterable(result.body) && !isIterable(result.body);
  if (!explicitJson && (route.transport === 'sse' || route.transport === 'ws' || explicitSse) && !isErrorEnvelope && result.status < 400) {
    res.writeHead(result.status, {
      ...headers,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    // Flush headers immediately so clients/proxies see the stream open
    // even when the first event takes a while (logs/live, chat runs).
    res.flushHeaders?.();
    if (isAsyncIterable(result.body) || isIterable(result.body)) {
      await pumpStream(res, result.body, signal, (chunk) => (
        typeof chunk === 'string' || chunk instanceof Uint8Array
          ? chunk as string
          : `data: ${JSON.stringify(chunk)}\n\n`
      ));
    } else if (result.body !== undefined && result.body !== null) {
      await writeChunk(res, `data: ${JSON.stringify(result.body)}\n\n`, signal);
    }
    endQuietly(res);
    return;
  }

  if ((route.transport === 'binary' || result.body instanceof Uint8Array) && !isErrorEnvelope && result.status < 400) {
    const contentType = headers['content-type'] ?? 'application/octet-stream';
    if (result.body instanceof Uint8Array || typeof result.body === 'string') {
      const data = typeof result.body === 'string' ? Buffer.from(result.body) : Buffer.from(result.body);
      if (responseGone(res, signal)) return;
      res.writeHead(result.status, { ...headers, 'content-type': contentType, 'content-length': String(data.length) });
      try {
        res.end(data);
      } catch {
        /* client disconnected mid-response; drop silently */
      }
      return;
    }
    res.writeHead(result.status, { ...headers, 'content-type': contentType });
    if (isAsyncIterable(result.body) || isIterable(result.body)) {
      await pumpStream(res, result.body, signal, (chunk) => chunk as Uint8Array);
    }
    endQuietly(res);
    return;
  }

  const data = JSON.stringify(result.body ?? v1ErrorBody('empty response'));
  if (responseGone(res, signal)) return;
  res.writeHead(result.status, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(data)),
  });
  try {
    res.end(data);
  } catch {
    /* client disconnected mid-response; drop silently */
  }
}

/**
 * Extract the bearer token for a WebSocket upgrade: Authorization header
 * first, then the `mohobot.bearer.<token>` subprotocol. Query-string
 * tokens are deliberately not accepted.
 */
export function wsBearerToken(req: IncomingMessage): string {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (bearer) return bearer;
  const protocols = String(req.headers['sec-websocket-protocol'] ?? '')
    .split(',')
    .map((value) => value.trim());
  for (const protocol of protocols) {
    if (protocol.startsWith('mohobot.bearer.')) return protocol.slice('mohobot.bearer.'.length);
  }
  return '';
}
