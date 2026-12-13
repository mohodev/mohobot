import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { defineRoute, type V1Route } from './registry.js';
import {
  createV1RequestSignal,
  parseV1Body,
  writeV1Result,
  type V1MultipartBody,
} from './transport.js';

class MockReq extends EventEmitter {
  socket = { destroyed: false };
  headers = {};
}

class MockRes extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  headersSent = false;
  status = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  endCalls = 0;
  onWrite: (() => void) | undefined;

  writeHead(status: number, headers: Record<string, string>): this {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }
  flushHeaders(): void {}
  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(String(chunk));
    this.onWrite?.();
    return true;
  }
  end(data?: string | Uint8Array): this {
    this.endCalls += 1;
    if (data !== undefined) this.chunks.push(String(data));
    this.writableEnded = true;
    return this;
  }
}

function route(transport: V1Route['transport']): V1Route {
  return defineRoute({
    method: 'GET',
    path: '/api/v1/things',
    action: 'v1.things.list',
    permission: 'status.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport,
    handler: () => ({}),
  });
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

describe('createV1RequestSignal', () => {
  it('does not abort on a bare req close (body fully read, socket healthy)', () => {
    const req = new MockReq();
    const res = new MockRes();
    const { signal, dispose } = createV1RequestSignal(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
    );
    req.emit('close');
    expect(signal.aborted).toBe(false);
    dispose();
    res.emit('close');
    expect(signal.aborted).toBe(false);
  });

  it('aborts on premature res close and on req aborted', () => {
    const req = new MockReq();
    const res = new MockRes();
    const first = createV1RequestSignal(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
    );
    res.emit('close');
    expect(first.signal.aborted).toBe(true);
    first.dispose();

    const req2 = new MockReq();
    const res2 = new MockRes();
    const second = createV1RequestSignal(
      req2 as unknown as IncomingMessage,
      res2 as unknown as ServerResponse,
    );
    req2.emit('aborted');
    expect(second.signal.aborted).toBe(true);
    second.dispose();
  });

  it('does not abort when res closes after a normal end', () => {
    const req = new MockReq();
    const res = new MockRes();
    const { signal, dispose } = createV1RequestSignal(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
    );
    res.writableEnded = true;
    res.emit('close');
    expect(signal.aborted).toBe(false);
    dispose();
  });
});

describe('writeV1Result disconnect handling', () => {
  it('SSE: abort stops iteration, calls iterator.return(), writes nothing more', async () => {
    const res = new MockRes();
    const controller = new AbortController();
    let calls = 0;
    const iterator = {
      next: vi.fn(async (): Promise<IteratorResult<unknown>> => {
        calls += 1;
        if (calls === 1) return { done: false, value: 'data: one\n\n' };
        return await new Promise<IteratorResult<unknown>>(() => {});
      }),
      return: vi.fn(async (): Promise<IteratorResult<unknown>> => ({ done: true, value: undefined })),
    };
    const body = { [Symbol.asyncIterator]: () => iterator };
    const writing = writeV1Result(
      res as unknown as ServerResponse,
      route('sse'),
      { status: 200, body },
      {},
      controller.signal,
    );
    await tick();
    expect(res.chunks).toEqual(['data: one\n\n']);
    res.destroyed = true;
    controller.abort();
    await writing;
    expect(iterator.return).toHaveBeenCalledTimes(1);
    expect(res.chunks).toEqual(['data: one\n\n']);
    expect(res.endCalls).toBe(0);
  });

  it('SSE: socket destroyed between chunks runs generator finally cleanup', async () => {
    const res = new MockRes();
    let cleaned = false;
    async function* gen(): AsyncGenerator<string> {
      try {
        yield 'data: one\n\n';
        yield 'data: two\n\n';
        yield 'data: three\n\n';
      } finally {
        cleaned = true;
      }
    }
    res.onWrite = () => {
      res.destroyed = true;
    };
    await writeV1Result(
      res as unknown as ServerResponse,
      route('sse'),
      { status: 200, body: gen() },
      {},
      new AbortController().signal,
    );
    expect(res.chunks).toEqual(['data: one\n\n']);
    expect(cleaned).toBe(true);
    expect(res.endCalls).toBe(0);
  });

  it('SSE: already-aborted signal cleans up without writing headers', async () => {
    const res = new MockRes();
    const controller = new AbortController();
    controller.abort();
    let cleaned = false;
    async function* gen(): AsyncGenerator<string> {
      try {
        yield 'data: never\n\n';
      } finally {
        cleaned = true;
      }
    }
    await writeV1Result(
      res as unknown as ServerResponse,
      route('sse'),
      { status: 200, body: gen() },
      {},
      controller.signal,
    );
    expect(res.headersSent).toBe(false);
    expect(res.chunks).toEqual([]);
    // return() on a not-yet-started generator completes it without
    // entering the try block; either way it must not hang or throw.
    expect(cleaned).toBe(false);
  });

  it('JSON: disconnect silently drops the response', async () => {
    const res = new MockRes();
    res.destroyed = true;
    await writeV1Result(
      res as unknown as ServerResponse,
      route('json'),
      { status: 200, body: { status: 'ok', data: { a: 1 } } },
      {},
      new AbortController().signal,
    );
    expect(res.headersSent).toBe(false);
    expect(res.chunks).toEqual([]);
    expect(res.endCalls).toBe(0);
  });

  it('JSON: normal response is unchanged', async () => {
    const res = new MockRes();
    await writeV1Result(
      res as unknown as ServerResponse,
      route('json'),
      { status: 200, body: { status: 'ok', data: { a: 1 } } },
      {},
      new AbortController().signal,
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(JSON.parse(res.chunks.join(''))).toEqual({ status: 'ok', data: { a: 1 } });
  });

  it('explicit SSE content-type streams from a json-transport route', async () => {
    const res = new MockRes();
    async function* gen(): AsyncGenerator<unknown> {
      yield { n: 1 };
      yield 'data: raw\n\n';
    }
    await writeV1Result(
      res as unknown as ServerResponse,
      route('json'),
      {
        status: 200,
        body: gen(),
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      },
      {},
      new AbortController().signal,
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.chunks.join('')).toBe('data: {"n":1}\n\ndata: raw\n\n');
  });

  it('binary stream: abort stops iteration and cleans up', async () => {
    const res = new MockRes();
    const controller = new AbortController();
    let cleaned = false;
    async function* gen(): AsyncGenerator<Uint8Array> {
      try {
        yield Buffer.from('chunk-1');
        await new Promise<void>((resolve) => {
          controller.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        yield Buffer.from('chunk-2');
      } finally {
        cleaned = true;
      }
    }
    const writing = writeV1Result(
      res as unknown as ServerResponse,
      route('binary'),
      { status: 200, body: gen() },
      {},
      controller.signal,
    );
    await tick();
    res.destroyed = true;
    controller.abort();
    await writing;
    expect(res.chunks).toEqual(['chunk-1']);
    expect(cleaned).toBe(true);
  });
});

describe('parseV1Body multipart boundary case handling', () => {
  function multipartRaw(boundary: string): Buffer {
    return Buffer.from([
      '--' + boundary,
      'Content-Disposition: form-data; name="note"',
      '',
      'hello',
      '--' + boundary,
      'Content-Disposition: form-data; name="file"; filename="a.txt"',
      'Content-Type: text/plain',
      '',
      'file-bytes',
      '--' + boundary + '--',
      '',
    ].join('\r\n'));
  }

  async function parse(raw: Buffer, contentType: string) {
    const req = Readable.from([raw]) as unknown as IncomingMessage;
    (req as { headers: Record<string, string> }).headers = {
      'content-type': contentType,
      'content-length': String(raw.length),
    };
    return parseV1Body(req, 'POST');
  }

  it('parses a browser-style mixed-case boundary verbatim', async () => {
    // Chrome/Safari default shape; regression: the whole Content-Type
    // used to be lowercased before splitting, so files came out empty.
    const boundary = '----WebKitFormBoundary7MA4YWxkTrZu0gW';
    const raw = multipartRaw(boundary);
    const contentType = 'multipart/form-data; boundary=' + boundary;
    const parsed = await parse(raw, contentType);
    const body = parsed.body as V1MultipartBody;
    expect(body.fields).toEqual({ note: 'hello' });
    expect(body.files).toHaveLength(1);
    expect(body.files[0]).toMatchObject({
      name: 'file', filename: 'a.txt', contentType: 'text/plain',
    });
    expect(body.files[0]!.data.toString('utf8')).toBe('file-bytes');
    // Confirmation digest binds the header exactly as sent.
    expect(parsed.contentType).toBe(contentType);
    expect(parsed.confirmationPayload).toEqual({
      __v1Transport: 'multipart',
      contentType,
      size: raw.length,
      sha256: crypto.createHash('sha256').update(raw).digest('hex'),
    });
  });

  it('accepts quoted boundary and any-case media type / parameter name', async () => {
    const boundary = '----MixedCaseBoundaryAbC123';
    const raw = multipartRaw(boundary);
    const parsed = await parse(
      raw,
      `Multipart/Form-Data; Boundary="${boundary}"`,
    );
    const body = parsed.body as V1MultipartBody;
    expect(body.fields).toEqual({ note: 'hello' });
    expect(body.files[0]!.data.toString('utf8')).toBe('file-bytes');
  });

  it('still parses the dashboard self-serialized lowercase boundary', async () => {
    const boundary = '----moho0123456789abcdef0123456789abcdef';
    const raw = multipartRaw(boundary);
    const parsed = await parse(raw, 'multipart/form-data; boundary=' + boundary);
    const body = parsed.body as V1MultipartBody;
    expect(body.files[0]!.data.toString('utf8')).toBe('file-bytes');
  });
});
