import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The framework package owns ../registry.js and lands in parallel; until it
// is merged, defineRoute is the identity function the contract describes.
vi.mock('../registry.js', () => ({
  defineRoute: (route: unknown) => route,
}));

import { routes } from './files.js';
import { FilesStore } from './files-store.js';

interface Result { status: number; body: any; headers?: Record<string, string> }

let rootDir: string;
let store: FilesStore;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-files-test-'));
  store = new FilesStore({ rootDir, maxFileBytes: 1024, chunkSize: 8 });
});

afterEach(() => {
  store.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

async function call(
  method: string,
  routePath: string,
  ctx: Record<string, unknown> = {},
): Promise<Result> {
  const route = routes.find((r: any) => r.method === method && r.path === routePath) as any;
  expect(route, `${method} ${routePath} registered`).toBeDefined();
  return route.handler({
    deps: { filesStore: store },
    params: {},
    query: {},
    body: {},
    principal: { id: 'admin-1' },
    headers: {},
    ...ctx,
  });
}

function multipart(filename: string, data: Buffer, contentType = 'text/plain', name = 'file') {
  return { body: { fields: {}, files: [{ name, filename, contentType, data }] } };
}

async function upload(filename = 'hello.txt', data = Buffer.from('hello files')): Promise<any> {
  const res = await call('POST', '/api/v1/files', multipart(filename, data));
  expect(res.status).toBe(200);
  expect(res.body.status).toBe('ok');
  return res.body.data;
}

describe('files routes registration', () => {
  it('registers exactly the frontend generated-client file paths', () => {
    const registered = routes.map((r: any) => `${r.method} ${r.path}`).sort();
    expect(registered).toEqual([
      'DELETE /api/v1/files/{attachment_id}',
      'GET /api/v1/file',
      'GET /api/v1/files/content',
      'GET /api/v1/files/tokens/{file_token}',
      'GET /api/v1/files/{attachment_id}',
      'GET /api/v1/files/{attachment_id}/content',
      'POST /api/v1/file',
      'POST /api/v1/files',
      'POST /api/v1/files/upload/abort',
      'POST /api/v1/files/upload/chunk',
      'POST /api/v1/files/upload/complete',
      'POST /api/v1/files/upload/init',
      'POST /api/v1/files/upload/status',
    ].sort());
  });

  it('marks delete dangerous+confirmation and token download public', () => {
    const del = routes.find((r: any) => r.method === 'DELETE') as any;
    expect(del).toMatchObject({
      permission: 'files.write', risk: 'dangerous', confirmation: true, auth: 'session',
    });
    const token = routes.find((r: any) => r.path.includes('/tokens/')) as any;
    expect(token.auth).toBe('public');
    expect(token.permission).toBeUndefined();
    for (const route of routes as any[]) {
      if (route !== token) expect(route.permission).toMatch(/^files\.(read|write)$/);
    }
  });
});

describe('single upload / download', () => {
  it('round-trips bytes and exposes chat staging shape', async () => {
    const payload = Buffer.from([0, 1, 2, 250, 251, 10, 13]);
    const data = await upload('note.txt', payload);
    expect(data.attachment_id).toBeTruthy();
    expect(data.filename).toBe(data.stored_filename);
    expect(data.filename.endsWith('.txt')).toBe(true);
    expect(data.original_name).toBe('note.txt');
    expect(data.type).toBe('file');
    expect(data.size).toBe(payload.length);
    expect(data.owner).toBe('admin-1');

    const meta = await call('GET', '/api/v1/files/{attachment_id}',
      { params: { attachment_id: data.attachment_id } });
    expect(meta.status).toBe(200);
    expect(meta.body.data.sha256).toBe(data.sha256);

    const download = await call('GET', '/api/v1/files/{attachment_id}/content',
      { params: { attachment_id: data.attachment_id } });
    expect(download.status).toBe(200);
    expect(Buffer.isBuffer(download.body)).toBe(true);
    expect(download.body.equals(payload)).toBe(true);
    expect(download.headers?.['content-type']).toBe('text/plain');
    expect(download.headers?.['x-content-type-options']).toBe('nosniff');

    const byName = await call('GET', '/api/v1/files/content',
      { query: { filename: data.stored_filename } });
    expect(byName.body.equals(payload)).toBe(true);

    const openApi = await call('GET', '/api/v1/file',
      { query: { attachment_id: data.attachment_id } });
    expect(openApi.body.equals(payload)).toBe(true);
  });

  it('serves byte ranges for media playback', async () => {
    const data = await upload('range.txt', Buffer.from('0123456789'));
    const res = await call('GET', '/api/v1/files/{attachment_id}/content', {
      params: { attachment_id: data.attachment_id },
      headers: { range: 'bytes=2-5' },
    });
    expect(res.status).toBe(206);
    expect(res.body.toString()).toBe('2345');
    expect(res.headers?.['content-range']).toBe('bytes 2-5/10');
  });

  it('rejects traversal names, ids and by-name lookups', async () => {
    for (const filename of ['../../evil.txt', '..\\evil.txt', '/etc/passwd.txt', 'a/b.txt']) {
      const res = await call('POST', '/api/v1/files', multipart(filename, Buffer.from('x')));
      expect(res.status, filename).toBe(400);
    }
    const byName = await call('GET', '/api/v1/files/content',
      { query: { filename: '../../data/config.json' } });
    expect(byName.status).toBe(400);
    const byId = await call('GET', '/api/v1/files/{attachment_id}/content',
      { params: { attachment_id: '../../etc/passwd' } });
    expect(byId.status).toBe(404);
    // Nothing escaped the controlled directory.
    expect(fs.existsSync(path.join(rootDir, 'evil.txt'))).toBe(false);
    expect(store.list()).toEqual([]);
  });

  it('refuses to read through a planted symlink', async () => {
    const data = await upload('victim.txt', Buffer.from('real'));
    const objectPath = path.join(store.objectsDir, data.stored_filename);
    const outside = path.join(rootDir, 'outside.txt');
    fs.writeFileSync(outside, 'secret');
    fs.rmSync(objectPath);
    fs.symlinkSync(outside, objectPath);
    const res = await call('GET', '/api/v1/files/{attachment_id}/content',
      { params: { attachment_id: data.attachment_id } });
    expect(res.status).toBe(404);
  });

  it('rejects oversize, disallowed types and magic-byte mismatches', async () => {
    const oversize = await call('POST', '/api/v1/files',
      multipart('big.txt', Buffer.alloc(1025)));
    expect(oversize.status).toBe(413);

    for (const filename of ['run.exe', 'page.html', 'script.sh', 'noext']) {
      const res = await call('POST', '/api/v1/files',
        multipart(filename, Buffer.from('x'), 'application/octet-stream'));
      expect(res.status, filename).toBe(415);
    }

    const fakePng = await call('POST', '/api/v1/files',
      multipart('fake.png', Buffer.from('<script>'), 'image/png'));
    expect(fakePng.status).toBe(415);

    const empty = await call('POST', '/api/v1/files', multipart('empty.txt', Buffer.alloc(0)));
    expect(empty.status).toBe(400);
  });

  it('delete removes bytes and metadata; later reads are 404', async () => {
    const data = await upload();
    const del = await call('DELETE', '/api/v1/files/{attachment_id}',
      { params: { attachment_id: data.attachment_id } });
    expect(del.status).toBe(200);
    expect(del.body.data.deleted).toBe(true);
    expect(fs.existsSync(path.join(store.objectsDir, data.stored_filename))).toBe(false);

    for (const [method, routePath] of [
      ['GET', '/api/v1/files/{attachment_id}'],
      ['GET', '/api/v1/files/{attachment_id}/content'],
      ['DELETE', '/api/v1/files/{attachment_id}'],
    ] as const) {
      const res = await call(method, routePath, { params: { attachment_id: data.attachment_id } });
      expect(res.status, `${method} after delete`).toBe(404);
      expect(res.body.status).toBe('error');
    }
  });

  it('token download works only with a minted token', async () => {
    const data = await upload('logo.txt', Buffer.from('logo-bytes'));
    const wrong = await call('GET', '/api/v1/files/tokens/{file_token}',
      { params: { file_token: 'not-a-token' } });
    expect(wrong.status).toBe(404);
    const token = store.mintToken(data.attachment_id);
    const res = await call('GET', '/api/v1/files/tokens/{file_token}',
      { params: { file_token: token } });
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe('logo-bytes');
  });
});

describe('chunked upload', () => {
  it('init/chunk/status/complete round-trips out-of-order chunks', async () => {
    const payload = Buffer.from('0123456789abcdefghij'); // 20 bytes, 3 chunks of 8
    const init = await call('POST', '/api/v1/files/upload/init', {
      body: { filename: 'chunked.txt', total_size: payload.length, content_type: 'text/plain' },
    });
    expect(init.status).toBe(200);
    expect(init.body.data.chunk_size).toBe(8);
    expect(init.body.data.total_chunks).toBe(3);
    const uploadId = init.body.data.upload_id;

    const incomplete = await call('POST', '/api/v1/files/upload/complete',
      { body: { upload_id: uploadId } });
    expect(incomplete.status).toBe(409);

    for (const index of [2, 0, 1]) {
      const chunk = payload.subarray(index * 8, Math.min(payload.length, index * 8 + 8));
      const res = await call('POST', '/api/v1/files/upload/chunk', {
        body: {
          fields: { upload_id: uploadId, chunk_index: String(index) },
          files: [{ name: 'chunk', filename: 'chunk', contentType: 'application/octet-stream', data: chunk }],
        },
      });
      expect(res.status).toBe(200);
    }
    const status = await call('POST', '/api/v1/files/upload/status',
      { body: { upload_id: uploadId } });
    expect(status.body.data.received_chunks).toEqual([0, 1, 2]);
    expect(status.body.data.complete).toBe(true);

    const complete = await call('POST', '/api/v1/files/upload/complete',
      { body: { upload_id: uploadId } });
    expect(complete.status).toBe(200);
    const download = await call('GET', '/api/v1/files/{attachment_id}/content',
      { params: { attachment_id: complete.body.data.attachment_id } });
    expect(download.body.equals(payload)).toBe(true);

    const gone = await call('POST', '/api/v1/files/upload/status',
      { body: { upload_id: uploadId } });
    expect(gone.status).toBe(404);
  });

  it('rejects oversize totals, wrong chunk sizes, and abort drops the session', async () => {
    const oversize = await call('POST', '/api/v1/files/upload/init', {
      body: { filename: 'big.txt', total_size: 1025 },
    });
    expect(oversize.status).toBe(413);

    const init = await call('POST', '/api/v1/files/upload/init', {
      body: { filename: 'small.txt', total_size: 10 },
    });
    const uploadId = init.body.data.upload_id;
    const wrongSize = await call('POST', '/api/v1/files/upload/chunk', {
      body: {
        fields: { upload_id: uploadId, chunk_index: '0' },
        files: [{ name: 'chunk', filename: 'chunk', contentType: 'application/octet-stream', data: Buffer.from('short') }],
      },
    });
    expect(wrongSize.status).toBe(400);

    const abort = await call('POST', '/api/v1/files/upload/abort',
      { body: { upload_id: uploadId } });
    expect(abort.status).toBe(200);
    const status = await call('POST', '/api/v1/files/upload/status',
      { body: { upload_id: uploadId } });
    expect(status.status).toBe(404);
  });
});
