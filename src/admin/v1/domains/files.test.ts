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

/** Download bodies are streams now; collect them like the transport does. */
async function collect(body: any): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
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
    // Streamed, not a whole-file Buffer (transport pumps async iterables).
    expect(Buffer.isBuffer(download.body)).toBe(false);
    expect(typeof download.body[Symbol.asyncIterator]).toBe('function');
    expect((await collect(download.body)).equals(payload)).toBe(true);
    expect(download.headers?.['content-length']).toBe(String(payload.length));
    expect(download.headers?.['content-security-policy']).toBe('sandbox');
    expect(download.headers?.['content-type']).toBe('text/plain');
    expect(download.headers?.['x-content-type-options']).toBe('nosniff');

    const byName = await call('GET', '/api/v1/files/content',
      { query: { filename: data.stored_filename } });
    expect((await collect(byName.body)).equals(payload)).toBe(true);

    const openApi = await call('GET', '/api/v1/file',
      { query: { attachment_id: data.attachment_id } });
    expect((await collect(openApi.body)).equals(payload)).toBe(true);
  });

  it('serves byte ranges for media playback', async () => {
    const data = await upload('range.txt', Buffer.from('0123456789'));
    const res = await call('GET', '/api/v1/files/{attachment_id}/content', {
      params: { attachment_id: data.attachment_id },
      headers: { range: 'bytes=2-5' },
    });
    expect(res.status).toBe(206);
    expect((await collect(res.body)).toString()).toBe('2345');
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
    expect((await collect(res.body)).toString()).toBe('logo-bytes');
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
    expect((await collect(download.body)).equals(payload)).toBe(true);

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


describe('quota', () => {
  const extraStores: FilesStore[] = [];
  const extraRoots: string[] = [];
  afterEach(() => {
    for (const extra of extraStores.splice(0)) extra.close();
    for (const root of extraRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });
  function freshStore(opts: Record<string, unknown> = {}): FilesStore {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-files-quota-'));
    extraRoots.push(root);
    const fresh = new FilesStore({ rootDir: root, maxFileBytes: 4096, chunkSize: 8, ...opts });
    extraStores.push(fresh);
    return fresh;
  }

  it('rejects single uploads over the per-owner quota with 413, other owners unaffected', async () => {
    const quotaStore = freshStore({ quotaBytesPerOwner: 100, quotaBytesTotal: 0 });
    const deps = { deps: { filesStore: quotaStore } };
    const first = await call('POST', '/api/v1/files',
      { ...multipart('a.txt', Buffer.alloc(80, 97)), ...deps });
    expect(first.status).toBe(200);
    const over = await call('POST', '/api/v1/files',
      { ...multipart('b.txt', Buffer.alloc(30, 98)), ...deps });
    expect(over.status).toBe(413);
    expect(over.body.message).toMatch(/quota exceeded/);
    // Exactly at the limit still fits; a different principal has its own quota.
    const exact = await call('POST', '/api/v1/files',
      { ...multipart('c.txt', Buffer.alloc(20, 99)), ...deps });
    expect(exact.status).toBe(200);
    const other = await call('POST', '/api/v1/files',
      { ...multipart('d.txt', Buffer.alloc(90, 100)), ...deps, principal: { id: 'admin-2' } });
    expect(other.status).toBe(200);
    expect(quotaStore.usage('admin-1')).toMatchObject({ bytes: 100, files: 2 });
    expect(quotaStore.quotaStatus()).toMatchObject({
      bytes: 190, files: 3, quotaBytesPerOwner: 100, quotaBytesTotal: 0,
    });
  });

  it('enforces the global quota across owners', async () => {
    const quotaStore = freshStore({ quotaBytesPerOwner: 0, quotaBytesTotal: 100 });
    const deps = { deps: { filesStore: quotaStore } };
    expect((await call('POST', '/api/v1/files',
      { ...multipart('a.txt', Buffer.alloc(70, 97)), ...deps })).status).toBe(200);
    const over = await call('POST', '/api/v1/files', {
      ...multipart('b.txt', Buffer.alloc(40, 98)), ...deps, principal: { id: 'admin-2' },
    });
    expect(over.status).toBe(413);
    expect(over.body.message).toMatch(/global limit/);
  });

  it('chunked init reserves quota; abort releases the reservation', async () => {
    const quotaStore = freshStore({ quotaBytesPerOwner: 100, quotaBytesTotal: 0 });
    const deps = { deps: { filesStore: quotaStore } };
    const init = await call('POST', '/api/v1/files/upload/init',
      { body: { filename: 'big.txt', total_size: 80 }, ...deps });
    expect(init.status).toBe(200);
    // Reservation counts: neither a second session nor a single upload fits.
    const second = await call('POST', '/api/v1/files/upload/init',
      { body: { filename: 'big2.txt', total_size: 30 }, ...deps });
    expect(second.status).toBe(413);
    const single = await call('POST', '/api/v1/files',
      { ...multipart('s.txt', Buffer.alloc(30, 115)), ...deps });
    expect(single.status).toBe(413);
    expect(quotaStore.usage('admin-1')).toMatchObject({ pendingBytes: 80, pendingSessions: 1 });
    const abort = await call('POST', '/api/v1/files/upload/abort',
      { body: { upload_id: init.body.data.upload_id }, ...deps });
    expect(abort.status).toBe(200);
    const retry = await call('POST', '/api/v1/files/upload/init',
      { body: { filename: 'big2.txt', total_size: 30 }, ...deps });
    expect(retry.status).toBe(200);
  });

  it('complete re-checks quota and keeps the session on failure', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-files-quota-'));
    extraRoots.push(root);
    const generous = new FilesStore({
      rootDir: root, maxFileBytes: 4096, chunkSize: 64,
      quotaBytesPerOwner: 0, quotaBytesTotal: 0,
    });
    extraStores.push(generous);
    const session = generous.initUpload({ filename: 'x.txt', totalSize: 60, owner: 'admin-1' });
    generous.putChunk(session.uploadId, 0, Buffer.alloc(60, 120));
    // Operator lowers the quota (new store instance, same data dir).
    const strict = new FilesStore({
      rootDir: root, maxFileBytes: 4096, chunkSize: 64,
      quotaBytesPerOwner: 50, quotaBytesTotal: 0,
    });
    extraStores.push(strict);
    await expect(strict.completeUpload(session.uploadId))
      .rejects.toMatchObject({ status: 413, code: 'quota_exceeded' });
    // Session retained for retry after freeing space / raising quota.
    expect(strict.uploadStatus(session.uploadId).receivedChunks).toEqual([0]);
    const meta = await generous.completeUpload(session.uploadId);
    expect(meta.size).toBe(60);
  });

  it('quota defaults come from env when options omit them', () => {
    vi.stubEnv('MOHO_FILES_QUOTA_OWNER_BYTES', '12345');
    vi.stubEnv('MOHO_FILES_QUOTA_TOTAL_BYTES', '0');
    const envStore = freshStore();
    expect(envStore.quotaBytesPerOwner).toBe(12345);
    expect(envStore.quotaBytesTotal).toBe(0);
  });
});

describe('cleanup', () => {
  const extraStores: FilesStore[] = [];
  const extraRoots: string[] = [];
  afterEach(() => {
    for (const extra of extraStores.splice(0)) extra.close();
    for (const root of extraRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });
  function freshStore(opts: Record<string, unknown> = {}): { store: FilesStore; root: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-files-cleanup-'));
    extraRoots.push(root);
    const fresh = new FilesStore({
      rootDir: root, maxFileBytes: 4096, chunkSize: 8, cleanupGraceMs: 1000, ...opts,
    });
    extraStores.push(fresh);
    return { store: fresh, root };
  }
  function age(file: string, msAgo = 60_000): void {
    const when = new Date(Date.now() - msAgo);
    fs.utimesSync(file, when, when);
  }

  it('reclaims orphan objects/tmp/session dirs past grace, keeps fresh and recorded files', () => {
    const { store: s } = freshStore();
    const kept = s.put({ filename: 'kept.txt', data: Buffer.from('referenced'), owner: 'admin-1' });
    // Recorded file is treated as referenced (chat/knowledge) even when old.
    age(path.join(s.objectsDir, kept.storedFilename));
    const orphanOld = path.join(s.objectsDir, 'orphan-old.txt');
    fs.writeFileSync(orphanOld, 'orphan-bytes');
    age(orphanOld);
    const orphanFresh = path.join(s.objectsDir, 'orphan-fresh.txt');
    fs.writeFileSync(orphanFresh, 'maybe-finalizing');
    const tmpDir = path.join(s.filesDir, 'tmp');
    const tmpOld = path.join(tmpDir, 'torn.part');
    fs.writeFileSync(tmpOld, 'torn');
    age(tmpOld);
    const tmpFresh = path.join(tmpDir, 'inflight.part');
    fs.writeFileSync(tmpFresh, 'writing');
    const orphanSession = path.join(tmpDir, 'uploads', '00000000-0000-0000-0000-000000000000');
    fs.mkdirSync(orphanSession, { recursive: true });
    fs.writeFileSync(path.join(orphanSession, '0.part'), 'chunk');
    age(orphanSession);

    const report = s.cleanup();
    expect(report).toMatchObject({
      orphanObjects: 1, orphanObjectBytes: 12, tmpFiles: 1, orphanSessionDirs: 1,
    });
    expect(fs.existsSync(orphanOld)).toBe(false);
    expect(fs.existsSync(tmpOld)).toBe(false);
    expect(fs.existsSync(orphanSession)).toBe(false);
    expect(fs.existsSync(orphanFresh)).toBe(true);
    expect(fs.existsSync(tmpFresh)).toBe(true);
    expect(s.read(kept.id).data.toString()).toBe('referenced');
  });

  it('expires sessions and tokens; expired token links stay 404', () => {
    let now = Date.now();
    const { store: s } = freshStore({
      now: () => now, uploadSessionTtlMs: 1000, cleanupGraceMs: 0,
    });
    const session = s.initUpload({ filename: 'x.txt', totalSize: 10, owner: 'admin-1' });
    const meta = s.put({ filename: 'logo.txt', data: Buffer.from('logo'), owner: 'admin-1' });
    const token = s.mintToken(meta.id, 1);
    expect(s.getByToken(token).id).toBe(meta.id);
    now += 2000;
    const report = s.cleanup();
    expect(report.expiredSessions).toBe(1);
    expect(report.expiredTokens).toBe(1);
    expect(() => s.uploadStatus(session.uploadId)).toThrowError(/not found/);
    expect(() => s.getByToken(token)).toThrowError(/not found/);
    // The file itself is untouched; only the public link expired.
    expect(s.read(meta.id).data.toString()).toBe('logo');
  });

  it('prunes dangling records past grace but never when all records dangle', () => {
    let now = Date.now();
    const { store: s } = freshStore({ now: () => now, cleanupGraceMs: 1000 });
    const gone = s.put({ filename: 'gone.txt', data: Buffer.from('gone'), owner: 'admin-1' });
    const alive = s.put({ filename: 'alive.txt', data: Buffer.from('alive'), owner: 'admin-1' });
    fs.rmSync(path.join(s.objectsDir, gone.storedFilename));
    // Too young: record kept (restore/race window).
    expect(s.cleanup()).toMatchObject({ danglingRecords: 0, danglingRecordsSkipped: 1 });
    now += 10_000;
    expect(s.cleanup()).toMatchObject({ danglingRecords: 1, danglingRecordsSkipped: 0 });
    expect(s.get(gone.id)).toBeUndefined();
    expect(s.read(alive.id).data.toString()).toBe('alive');

    // All-dangling guard: likely unmounted data dir, keep every record.
    const { store: s2 } = freshStore({ now: () => now, cleanupGraceMs: 1000 });
    const only = s2.put({ filename: 'only.txt', data: Buffer.from('only'), owner: 'admin-1' });
    fs.rmSync(path.join(s2.objectsDir, only.storedFilename));
    now += 10_000;
    expect(s2.cleanup()).toMatchObject({ danglingRecords: 0, danglingRecordsSkipped: 1 });
    expect(s2.get(only.id)).toBeDefined();
  });

  it('runs cleanup at startup (constructor) without a timer', () => {
    const { store: s, root } = freshStore();
    const orphan = path.join(s.objectsDir, 'startup-orphan.txt');
    fs.writeFileSync(orphan, 'stale');
    age(orphan);
    s.close();
    extraStores.splice(extraStores.indexOf(s), 1);
    const reopened = new FilesStore({ rootDir: root, cleanupGraceMs: 1000 });
    extraStores.push(reopened);
    expect(fs.existsSync(orphan)).toBe(false);
  });

  it('cleanupIfDue is throttled by the interval (pollOnce-compatible)', () => {
    let now = Date.now();
    const { store: s } = freshStore({
      now: () => now, cleanupGraceMs: 0, cleanupIntervalMs: 60_000,
    });
    // Constructor cleanup just ran at `now`.
    expect(s.cleanupIfDue()).toBeNull();
    now += 61_000;
    expect(s.cleanupIfDue()).not.toBeNull();
    expect(s.cleanupIfDue()).toBeNull();
  });
});

describe('streaming download + token hardening', () => {
  it('serves open-ended and suffix ranges as streams, 416 past EOF', async () => {
    const data = await upload('stream.txt', Buffer.from('0123456789'));
    const suffix = await call('GET', '/api/v1/files/{attachment_id}/content', {
      params: { attachment_id: data.attachment_id },
      headers: { range: 'bytes=-3' },
    });
    expect(suffix.status).toBe(206);
    expect(suffix.headers?.['content-range']).toBe('bytes 7-9/10');
    expect(suffix.headers?.['x-content-type-options']).toBe('nosniff');
    expect(suffix.headers?.['content-security-policy']).toBe('sandbox');
    expect((await collect(suffix.body)).toString()).toBe('789');

    const open = await call('GET', '/api/v1/files/{attachment_id}/content', {
      params: { attachment_id: data.attachment_id },
      headers: { range: 'bytes=8-' },
    });
    expect((await collect(open.body)).toString()).toBe('89');

    const past = await call('GET', '/api/v1/files/{attachment_id}/content', {
      params: { attachment_id: data.attachment_id },
      headers: { range: 'bytes=10-20' },
    });
    expect(past.status).toBe(416);
    expect(past.headers?.['content-range']).toBe('bytes */10');
  });

  it('mintToken caps TTL at 30 days and revokeToken kills the link', () => {
    let now = Date.now();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-files-token-'));
    const s = new FilesStore({ rootDir: root, now: () => now });
    try {
      const meta = s.put({ filename: 'a.txt', data: Buffer.from('a'), owner: 'admin-1' });
      const token = s.mintToken(meta.id, 365 * 24 * 60 * 60);
      now += 29 * 24 * 60 * 60 * 1000;
      expect(s.getByToken(token).id).toBe(meta.id);
      now += 2 * 24 * 60 * 60 * 1000;
      expect(() => s.getByToken(token)).toThrowError(/not found/);
      const second = s.mintToken(meta.id);
      expect(s.revokeToken(meta.id)).toBe(true);
      expect(() => s.getByToken(second)).toThrowError(/not found/);
      expect(() => s.mintToken(meta.id, 0)).toThrowError(/ttl/);
    } finally {
      s.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
