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
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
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
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  const hasBody = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
    && (req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined);
  if (!hasBody) return { body: {}, confirmationPayload: {}, contentType, size: 0 };

  if (contentType.startsWith('multipart/form-data')) {
    const raw = await readRaw(req, V1_UPLOAD_BODY_LIMIT);
    return {
      body: parseMultipart(raw, contentType),
      confirmationPayload: digestPayload('multipart', contentType, raw),
      contentType,
      size: raw.length,
    };
  }
  if (contentType.startsWith('application/json') || contentType === '') {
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

/**
 * Write a normalized v1 result. `securityHeaders` are the AdminServer's
 * standard headers; handler headers may add to (not remove) them, except
 * content-type/content-length which the transport owns.
 */
export async function writeV1Result(
  res: ServerResponse,
  route: V1Route,
  result: V1HandlerResult,
  securityHeaders: Record<string, string>,
): Promise<void> {
  const headers: Record<string, string> = { ...securityHeaders, ...(result.headers ?? {}) };
  const isErrorEnvelope = Boolean(result.body) && typeof result.body === 'object'
    && (result.body as Record<string, unknown>).status === 'error';

  if ((route.transport === 'sse' || route.transport === 'ws') && !isErrorEnvelope && result.status < 400) {
    res.writeHead(result.status, {
      ...headers,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    if (isAsyncIterable(result.body) || isIterable(result.body)) {
      for await (const chunk of result.body as AsyncIterable<unknown>) {
        if (typeof chunk === 'string' || chunk instanceof Uint8Array) res.write(chunk as string);
        else res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
    } else if (result.body !== undefined && result.body !== null) {
      res.write(`data: ${JSON.stringify(result.body)}\n\n`);
    }
    res.end();
    return;
  }

  if ((route.transport === 'binary' || result.body instanceof Uint8Array) && !isErrorEnvelope && result.status < 400) {
    const contentType = headers['content-type'] ?? 'application/octet-stream';
    if (result.body instanceof Uint8Array || typeof result.body === 'string') {
      const data = typeof result.body === 'string' ? Buffer.from(result.body) : Buffer.from(result.body);
      res.writeHead(result.status, { ...headers, 'content-type': contentType, 'content-length': String(data.length) });
      res.end(data);
      return;
    }
    res.writeHead(result.status, { ...headers, 'content-type': contentType });
    if (isAsyncIterable(result.body) || isIterable(result.body)) {
      for await (const chunk of result.body as AsyncIterable<unknown>) {
        res.write(chunk as Uint8Array);
      }
    }
    res.end();
    return;
  }

  const data = JSON.stringify(result.body ?? v1ErrorBody('empty response'));
  res.writeHead(result.status, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(data)),
  });
  res.end(data);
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
