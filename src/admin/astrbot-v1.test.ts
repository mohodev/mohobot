import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNullLogger, clearSecrets } from '../core/logger.js';
import { LogBuffer } from '../core/log-buffer.js';
import { MemoryStorage } from '../storage/memory.js';
import { AdminServer } from './server.js';

const master = 'master-token-for-v1-compat-tests';

describe('AstrBot /api/v1 compatibility layer', () => {
  let root: string;
  let storage: MemoryStorage;
  let server: AdminServer;
  let base: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-v1-server-'));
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
      snapshots: () => [
        {
          id: 'main',
          name: 'Main Bot',
          running: true,
          adapter: 'discord',
          model: 'mock-model',
          provider: 'mock',
          gateway: { connected: true, ping: 42, reconnects: 0 },
          sessions: 3,
          plugins: [{ id: 'demo', state: 'enabled', errors: 0 }],
          pipeline: { handled: 1, replied: 1, skipped: 0, aiFailures: 0, rateLimited: 0 },
        } as never,
      ],
      logs: new LogBuffer({ capacity: 10 }),
    });
    await server.start();
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(async () => {
    await server.stop();
    await storage.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function req(method: string, pathname: string, token?: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
  }

  async function adminToken(): Promise<string> {
    const r = await req('POST', '/api/auth/bootstrap/session');
    // bootstrap needs master token header; use raw fetch here
    const res = await fetch(`${base}/api/auth/bootstrap/session`, {
      method: 'POST',
      headers: { 'x-admin-token': master },
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as Record<string, any>;
    void r;
    return data.token as string;
  }

  it('requires auth on v1 routes', async () => {
    const r = await req('GET', '/api/v1/bots');
    expect(r.status).toBe(401);
  });

  it('returns AstrBot envelope for bots and bot-types (Discord-only)', async () => {
    const token = await adminToken();
    const bots = await req('GET', '/api/v1/bots', token);
    expect(bots.status).toBe(200);
    expect(bots.data.status).toBe('ok');
    expect(bots.data.data.bots).toHaveLength(1);
    expect(bots.data.data.bots[0].id).toBe('main');
    expect(bots.data.data.bots[0].gateway.connected).toBe(true);

    const types = await req('GET', '/api/v1/bot-types', token);
    expect(types.status).toBe(200);
    expect(types.data.data.bot_types.map((t: any) => t.id)).toEqual(['discord']);
  });

  it('serves version and stats in AstrBot shape', async () => {
    const token = await adminToken();
    const version = await req('GET', '/api/v1/stats/version', token);
    expect(version.status).toBe(200);
    expect(version.data.data.version).toBe('1.0.0');
    expect(version.data.data.runtime.name).toBe('mohobot');

    const stats = await req('GET', '/api/v1/stats', token);
    expect(stats.status).toBe(200);
    expect(stats.data.data.bots).toBe(1);
    expect(stats.data.data.online_bots).toBe(1);
  });

  it('serves auth me and logs history shapes', async () => {
    const token = await adminToken();
    const me = await req('GET', '/api/v1/auth/me', token);
    expect(me.status).toBe(200);
    expect(me.data.data.role).toBeDefined();

    const logs = await req('GET', '/api/v1/logs/history', token);
    expect(logs.status).toBe(200);
    expect(logs.data.data.logs).toEqual([]);
  });

  it('rejects unknown v1 routes with a 404 envelope (no silent fallback)', async () => {
    const token = await adminToken();
    const r = await req('GET', '/api/v1/definitely-unknown-route', token);
    expect(r.status).toBe(404);
    expect(r.data).toMatchObject({ status: 'error', data: {} });
    // personas is a registered v1 route now, not an unknown-route probe.
    const personas = await req('GET', '/api/v1/personas', token);
    expect(personas.status).toBe(200);
  });
});
