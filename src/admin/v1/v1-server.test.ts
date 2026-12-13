import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNullLogger, clearSecrets } from '../../core/logger.js';
import { MemoryStorage } from '../../storage/memory.js';
import { AdminServer } from '../server.js';

const master = 'master-token-for-v1-framework-tests';

describe('v1 framework dispatch (AdminServer)', () => {
  let root: string;
  let storage: MemoryStorage;
  let server: AdminServer;
  let base: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-v1-framework-'));
    await fs.mkdir(path.join(root, 'webui'), { recursive: true });
    await fs.writeFile(path.join(root, 'webui', 'index.html'), '<h1>console</h1>');
    clearSecrets();
    storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    server = new AdminServer({
      rootDir: root,
      host: '127.0.0.1',
      port: 0,
      token: master,
      logger: createNullLogger(),
      storage,
      snapshots: () => [{
        id: 'main', name: 'Main Bot', running: true, adapter: 'discord',
        gateway: { connected: true, reconnects: 0 }, sessions: 1, plugins: [],
      } as never],
    });
    await server.start();
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(async () => {
    await server.stop();
    await storage.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function req(method: string, pathname: string, options: {
    token?: string; body?: unknown; confirmation?: string;
    rawBody?: string | Buffer; contentType?: string;
  } = {}) {
    const headers: Record<string, string> = {};
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.confirmation) headers['x-admin-confirmation'] = options.confirmation;
    let body: string | Buffer | undefined;
    if (options.rawBody !== undefined) {
      body = options.rawBody;
      if (options.contentType) headers['content-type'] = options.contentType;
    } else if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${base}${pathname}`, { method, headers, body });
    const text = await res.text();
    let data: Record<string, any> = {};
    try { data = JSON.parse(text) as Record<string, any>; } catch { /* binary */ }
    return { status: res.status, data, text, headers: res.headers };
  }

  async function adminToken(): Promise<string> {
    const res = await fetch(`${base}/api/auth/bootstrap/session`, {
      method: 'POST',
      headers: { 'x-admin-token': master },
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as Record<string, any>).token as string;
  }

  async function confirmation(token: string, method: string, pathname: string, body: unknown): Promise<string> {
    const r = await req('POST', '/api/confirmations', { token, body: { method, path: pathname, body } });
    expect(r.status).toBe(201);
    return r.data.confirmation.nonce as string;
  }

  it('dispatches public routes pre-auth and envelopes unknown routes as 404', async () => {
    const setup = await req('GET', '/api/v1/auth/setup-status');
    expect(setup.status).toBe(200);
    expect(setup.data.status).toBe('ok');

    const login = await req('POST', '/api/v1/auth/login', { body: { username: 'x', password: 'y' } });
    // Real auth domain: bad credentials are a generic 401, not a stub.
    expect(login.status).toBe(401);
    expect(login.data).toMatchObject({ status: 'error', data: {} });

    const unknown = await req('GET', '/api/v1/definitely-not-a-route');
    expect(unknown.status).toBe(404);
    expect(unknown.data).toMatchObject({ status: 'error', data: {} });
  });

  it('requires session + permission on session routes with envelope errors', async () => {
    const anon = await req('GET', '/api/v1/plugins');
    expect(anon.status).toBe(401);
    expect(anon.data).toMatchObject({ status: 'error', data: {} });

    const token = await adminToken();
    const plugins = await req('GET', '/api/v1/plugins', { token });
    expect(plugins.status).toBe(200);
    // Real plugins domain: bare array data (dashboard assigns res.data.data).
    expect(plugins.data).toMatchObject({ status: 'ok', data: [] });

    // Legacy route behavior is preserved through the registry.
    const bots = await req('GET', '/api/v1/bots', { token });
    expect(bots.status).toBe(200);
    expect(bots.data.data.bots[0].id).toBe('main');
  });

  it('never bypasses confirmation and never fake-succeeds degraded writes', async () => {
    const token = await adminToken();
    const body = { name: 'job' };
    const noNonce = await req('POST', '/api/v1/cron/jobs', { token, body });
    expect(noNonce.status).toBe(409);
    expect(noNonce.data).toMatchObject({ status: 'error', message: 'confirmation required' });

    const nonce = await confirmation(token, 'POST', '/api/v1/cron/jobs', body);
    const degraded = await req('POST', '/api/v1/cron/jobs', { token, body, confirmation: nonce });
    expect(degraded.status).toBe(409);
    expect(degraded.data.status).toBe('error');
    // Explicit degraded refusal (unsupported cron payload type), never a fake 2xx.
    expect(degraded.data.message).toContain('degraded:');
    expect(degraded.data.message).toContain('has no executor');
  });

  it('parses multipart uploads through the real files domain', async () => {
    const token = await adminToken();
    // Browser-default mixed-case boundary: must be matched verbatim,
    // not lowercased (regression: files silently came out empty).
    const boundary = '----WebKitFormBoundary7MA4YWxkTrZu0gW';
    const raw = Buffer.from([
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
    const contentType = 'multipart/form-data; boundary=' + boundary;
    // Uploads are reversible without confirmation (files domain policy);
    // the stored file round-trips through the binary download route.
    const r = await req('POST', '/api/v1/files', { token, rawBody: raw, contentType });
    expect(r.status).toBe(200);
    expect(r.data.status).toBe('ok');
    expect(r.data.data.original_name).toBe('a.txt');
    expect(r.data.data.size).toBe(10);
    const download = await req('GET', '/api/v1/files/' + r.data.data.attachment_id + '/content', { token });
    expect(download.status).toBe(200);
    expect(download.text).toBe('file-bytes');
  });

  it('mixed-case boundary upload keeps the confirmation nonce valid (backup chunk)', async () => {
    const token = await adminToken();
    const initBody = { filename: 'mixed.zip', total_size: 11 };
    const initNonce = await confirmation(
      token, 'POST', '/api/v1/backups/upload/init', initBody,
    );
    const init = await req('POST', '/api/v1/backups/upload/init', {
      token, body: initBody, confirmation: initNonce,
    });
    expect(init.status).toBe(200);
    const uploadId = init.data.data.upload_id as string;

    const boundary = '----WebKitFormBoundary7MA4YWxkTrZu0gW';
    const raw = Buffer.from([
      '--' + boundary,
      'Content-Disposition: form-data; name="upload_id"',
      '',
      uploadId,
      '--' + boundary,
      'Content-Disposition: form-data; name="chunk_index"',
      '',
      '0',
      '--' + boundary,
      'Content-Disposition: form-data; name="chunk"; filename="part.bin"',
      'Content-Type: application/octet-stream',
      '',
      'chunk-bytes',
      '--' + boundary + '--',
      '',
    ].join('\r\n'));
    const contentType = 'multipart/form-data; boundary=' + boundary;
    const payload = {
      __v1Transport: 'multipart',
      contentType,
      size: raw.length,
      sha256: crypto.createHash('sha256').update(raw).digest('hex'),
    };
    // A nonce bound to a lowercased contentType must not validate:
    // the digest binds the header exactly as sent.
    const wrongNonce = await confirmation(
      token, 'POST', '/api/v1/backups/upload/chunk',
      { ...payload, contentType: contentType.toLowerCase() },
    );
    const wrong = await req('POST', '/api/v1/backups/upload/chunk', {
      token, rawBody: raw, contentType, confirmation: wrongNonce,
    });
    expect(wrong.status).toBe(409);

    const nonce = await confirmation(
      token, 'POST', '/api/v1/backups/upload/chunk', payload,
    );
    const r = await req('POST', '/api/v1/backups/upload/chunk', {
      token, rawBody: raw, contentType, confirmation: nonce,
    });
    expect(r.status).toBe(200);
    expect(r.data.data.received_count).toBe(1);
  });

  it('rejects plugin view assets without a valid HMAC token', async () => {
    const token = await adminToken();
    // Plugin view assets are real now (plugin-install domain, public +
    // HMAC token); a forged token must not serve files.
    const r = await req('GET', '/api/v1/plugins/demo/views/main/_t/tok/asset.js', { token });
    expect(r.status).toBe(403);
  });

  it('chat websocket upgrade: auth first, query tokens refused, header/subprotocol accepted', async () => {
    const upgrade = (options: {
      token?: string; queryToken?: string; protocol?: string; pathname?: string;
    } = {}) => new Promise<{ status: number; body: string; protocol?: string }>((resolve, reject) => {
      const pathname = options.pathname ?? '/api/v1/chat/ws';
      const request = http.request({
        host: '127.0.0.1',
        port: server.port,
        path: options.queryToken ? `${pathname}?token=${options.queryToken}` : pathname,
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-key': crypto.randomBytes(16).toString('base64'),
          'sec-websocket-version': '13',
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(options.protocol ? { 'sec-websocket-protocol': options.protocol } : {}),
        },
      }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      request.on('upgrade', (res, socket) => {
        resolve({
          status: res.statusCode ?? 0,
          body: '',
          protocol: res.headers['sec-websocket-protocol'],
        });
        socket.destroy();
      });
      request.on('error', reject);
      request.end();
    });
    // No credentials: refused before any handler runs.
    expect((await upgrade()).status).toBe(401);
    const token = await adminToken();
    // Query-string tokens are never accepted (they would land in logs).
    expect((await upgrade({ queryToken: token })).status).toBe(401);
    // Authorization header and mohobot.bearer subprotocol both upgrade;
    // the subprotocol is echoed for browser handshake compliance.
    expect((await upgrade({ token })).status).toBe(101);
    const viaProtocol = await upgrade({
      pathname: '/api/v1/unified-chat/ws',
      protocol: `mohobot.bearer.${token}`,
    });
    expect(viaProtocol.status).toBe(101);
    expect(viaProtocol.protocol).toBe(`mohobot.bearer.${token}`);
    // live-chat/ws is a real voice socket now (chat-live-ws.ts):
    // same auth chain -- no credentials and query tokens are 401
    // (asserted above on chat/ws), header/subprotocol auth upgrades.
    expect((await upgrade({ pathname: '/api/v1/live-chat/ws' })).status).toBe(401);
    expect((await upgrade({ queryToken: token, pathname: '/api/v1/live-chat/ws' })).status).toBe(401);
    const live = await upgrade({ token, pathname: '/api/v1/live-chat/ws' });
    expect(live.status).toBe(101);
    const liveProtocol = await upgrade({
      pathname: '/api/v1/live-chat/ws',
      protocol: `mohobot.bearer.${token}`,
    });
    expect(liveProtocol.status).toBe(101);
    expect(liveProtocol.protocol).toBe(`mohobot.bearer.${token}`);
  });
});
