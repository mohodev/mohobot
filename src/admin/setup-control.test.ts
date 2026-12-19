import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNullLogger } from '../core/logger.js';
import { MemoryStorage } from '../storage/memory.js';
import { AdminAuthService } from './auth-service.js';
import { AdminServer } from './server.js';
import { SetupControl } from './setup-control.js';

describe('SetupControl', () => {
  let root: string;
  let storage: MemoryStorage;
  let auth: AdminAuthService;
  let masterToken: string;
  let setup: SetupControl;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-setup-'));
    storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    auth = new AdminAuthService({ storage });
    masterToken = '';
    setup = new SetupControl({ rootDir: root, auth, token: () => masterToken });
  });

  afterEach(async () => {
    await storage.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('reports uninitialized before setup', async () => {
    const status = await setup.status();
    expect(status.initialized).toBe(false);
    expect(status.users).toBe(0);
  });

  it('initializes the deployment: master token persisted, developer account created, session returned', async () => {
    const result = await setup.init({ username: 'miko', password: 'correct horse battery' });
    expect(result.masterToken).toMatch(/^moho_/);
    expect(result.token.length).toBeGreaterThan(10);
    expect(result.auth.principal.role).toBe('developer');
    const envLocal = await fs.readFile(path.join(root, 'data', '.env.local'), 'utf8');
    expect(envLocal).toContain(`MOHO_ADMIN_TOKEN=${result.masterToken}`);
    await fs.access(path.join(root, 'data', 'mohobot.db'));
    const authed = await auth.authenticate(result.token);
    expect(authed?.user.username).toBe('miko');
    const status = await setup.status();
    expect(status.users).toBe(1);
  });

  it('rejects a second initialization once a master token exists', async () => {
    const result = await setup.init({ username: 'miko', password: 'correct horse battery' });
    masterToken = result.masterToken; // simulate the server's in-process token swap
    await expect(setup.init({ username: 'mallory', password: 'another password 1' })).rejects.toMatchObject({ code: 'already_initialized' });
  });

  it('validates username and password before touching the filesystem', async () => {
    await expect(setup.init({ username: '', password: 'correct horse battery' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(setup.init({ username: 'miko', password: 'short' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(fs.access(path.join(root, 'data', '.env.local'))).rejects.toThrow();
  });
});

describe('AdminServer setup routes', () => {
  let root: string;
  let storage: MemoryStorage;
  let server: AdminServer;
  let base: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-setup-http-'));
    await fs.mkdir(path.join(root, 'webui'), { recursive: true });
    await fs.writeFile(path.join(root, 'webui', 'index.html'), '<h1>Moho</h1>');
    storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    server = new AdminServer({
      rootDir: root, host: '127.0.0.1', port: 0, token: '', logger: createNullLogger(), storage,
      snapshots: () => [],
    });
    await server.start();
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(async () => {
    await server.stop();
    await storage.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function call(method: string, pathname: string, body?: Record<string, unknown>, token?: string): Promise<{ status: number; data: Record<string, any> }> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetch(`${base}${pathname}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() as Record<string, any> };
  }

  it('exposes unauthenticated setup status and blocks the API before init', async () => {
    const status = await call('GET', '/api/setup/status');
    expect(status.status).toBe(200);
    expect(status.data.initialized).toBe(false);
    const denied = await call('GET', '/api/status');
    expect(denied.status).toBe(401);
  });

  it('completes first-run setup over HTTP: session works, master token hot-swaps, init closes', async () => {
    const bad = await call('POST', '/api/setup/init', { username: 'miko', password: 'short' });
    expect(bad.status).toBe(400);

    const init = await call('POST', '/api/setup/init', { username: 'miko', password: 'correct horse battery' });
    expect(init.status).toBe(201);
    expect(init.data.ok).toBe(true);
    expect(init.data.masterToken).toMatch(/^moho_/);
    expect(init.data.auth.principal.role).toBe('developer');

    const me = await call('GET', '/api/auth/me', undefined, init.data.token);
    expect(me.status).toBe(200);
    expect(me.data.auth.user.username).toBe('miko');

    const bootstrap = await fetch(`${base}/api/auth/bootstrap/session`, { method: 'POST', headers: { 'x-admin-token': init.data.masterToken } });
    expect(bootstrap.status).toBe(201);

    const after = await call('GET', '/api/setup/status');
    expect(after.data.initialized).toBe(true);
    const again = await call('POST', '/api/setup/init', { username: 'mallory', password: 'another password 1' });
    expect(again.status).toBe(409);
  });
});

describe('SetupControl security regressions', () => {
  let root: string;
  let storage: MemoryStorage;
  let auth: AdminAuthService;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-setup-guard-'));
    storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    auth = new AdminAuthService({ storage });
  });

  afterEach(async () => {
    await storage.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('refuses unauthenticated re-setup when accounts exist but the master token is gone', async () => {
    // .env.local lost / token shadowed by an empty env value: token()
    // reads empty, yet the deployment already has an administrator.
    await auth.createUser({ username: 'owner', password: 'owner password 123', role: 'developer', enabled: true });
    const setup = new SetupControl({ rootDir: root, auth, token: () => '' });
    const status = await setup.status();
    expect(status).toMatchObject({ initialized: true, users: 1, setupAllowed: false });
    await expect(setup.init({ username: 'mallory', password: 'attacker password 1' }))
      .rejects.toMatchObject({ code: 'already_initialized' });
    // No new account, no freshly minted master token handed out.
    expect((await auth.listUsers()).map((user) => user.username)).toEqual(['owner']);
    await expect(fs.access(path.join(root, 'data', '.env.local'))).rejects.toThrow();
  });

  it('lets exactly one of two concurrent inits succeed (same instance)', async () => {
    const setup = new SetupControl({ rootDir: root, auth, token: () => '' });
    const results = await Promise.allSettled([
      setup.init({ username: 'first', password: 'first password 123' }),
      setup.init({ username: 'second', password: 'second password 123' }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'already_initialized' });
    expect(await auth.listUsers()).toHaveLength(1);
  });

  it('lets exactly one of two concurrent inits succeed (separate instances, lock file)', async () => {
    const a = new SetupControl({ rootDir: root, auth, token: () => '' });
    const b = new SetupControl({ rootDir: root, auth, token: () => '' });
    const results = await Promise.allSettled([
      a.init({ username: 'first', password: 'first password 123' }),
      b.init({ username: 'second', password: 'second password 123' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'already_initialized' });
    expect(await auth.listUsers()).toHaveLength(1);
    // The claim lock is released after init, not left behind.
    await expect(fs.access(path.join(root, 'data', '.setup-init.lock'))).rejects.toThrow();
  });

  it('refuses setup when unauthenticated setup is not allowed (non-loopback, no preset token)', async () => {
    const setup = new SetupControl({ rootDir: root, auth, token: () => '', allowUnauthenticatedSetup: false });
    expect(await setup.status()).toMatchObject({ initialized: false, users: 0, setupAllowed: false });
    await expect(setup.init({ username: 'mallory', password: 'attacker password 1' }))
      .rejects.toMatchObject({ code: 'setup_disabled' });
    expect(await auth.listUsers()).toHaveLength(0);
    await expect(fs.access(path.join(root, 'data', '.env.local'))).rejects.toThrow();
  });

  it('refuses setup over HTTP on a non-loopback binding without a preset token', async () => {
    await fs.mkdir(path.join(root, 'webui'), { recursive: true });
    await fs.writeFile(path.join(root, 'webui', 'index.html'), '<h1>Moho</h1>');
    const prev = process.env.MOHO_ADMIN_ALLOW_NON_LOOPBACK;
    process.env.MOHO_ADMIN_ALLOW_NON_LOOPBACK = '1';
    const server = new AdminServer({
      rootDir: root, host: '0.0.0.0', port: 0, token: '', logger: createNullLogger(), storage,
      snapshots: () => [],
    });
    try {
      await server.start();
      const base = `http://127.0.0.1:${server.port}`;
      const status = await fetch(`${base}/api/setup/status`);
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({ initialized: false, setupAllowed: false });
      const init = await fetch(`${base}/api/setup/init`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'mallory', password: 'attacker password 1' }),
      });
      expect(init.status).toBe(403);
      const body = await init.json() as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain('MOHO_ADMIN_TOKEN');
      expect(await auth.listUsers()).toHaveLength(0);
    } finally {
      await server.stop();
      if (prev === undefined) delete process.env.MOHO_ADMIN_ALLOW_NON_LOOPBACK;
      else process.env.MOHO_ADMIN_ALLOW_NON_LOOPBACK = prev;
    }
  });

  it('allows first-run setup on a Maritime non-loopback binding and persists it on the data volume', async () => {
    // Maritime: entrypoint detects HOME=/data, asserts
    // MOHO_PLATFORM=maritime and defaults the bind to 0.0.0.0:18789;
    // the agent URL is Private until the operator flips it Public, so
    // the dashboard setup page itself creates the first admin -- no
    // preset token, no manual env. State must land on the volume
    // (v1DataDir here, /data/mohobot-data in the image), never in the
    // app tree, so restart/redeploy/sleep-wake keep the account.
    await fs.mkdir(path.join(root, 'webui'), { recursive: true });
    await fs.writeFile(path.join(root, 'webui', 'index.html'), '<h1>Moho</h1>');
    const volume = path.join(root, 'volume');
    const prevAllow = process.env.MOHO_ADMIN_ALLOW_NON_LOOPBACK;
    const prevPlatform = process.env.MOHO_PLATFORM;
    process.env.MOHO_ADMIN_ALLOW_NON_LOOPBACK = '1';
    process.env.MOHO_PLATFORM = 'maritime';
    const server = new AdminServer({
      rootDir: root, v1DataDir: volume, host: '0.0.0.0', port: 0, token: '', logger: createNullLogger(), storage,
      snapshots: () => [],
    });
    try {
      await server.start();
      const base = `http://127.0.0.1:${server.port}`;
      const status = await fetch(`${base}/api/setup/status`);
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({ initialized: false, setupAllowed: true });

      const init = await fetch(`${base}/api/setup/init`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'owner', password: 'owner password 123' }),
      });
      expect(init.status).toBe(201);
      const body = await init.json() as { ok: boolean; masterToken: string; auth: { principal: { role: string } } };
      expect(body.ok).toBe(true);
      expect(body.auth.principal.role).toBe('developer');

      // Persisted on the volume: master token file + account database,
      // and nothing stateful created in the app tree.
      const envLocal = await fs.readFile(path.join(volume, '.env.local'), 'utf8');
      expect(envLocal).toContain(`MOHO_ADMIN_TOKEN=${body.masterToken}`);
      await fs.access(path.join(volume, 'mohobot.db'));
      await expect(fs.access(path.join(root, 'data'))).rejects.toThrow();
      expect((await auth.listUsers()).map((user) => user.username)).toEqual(['owner']);
      // The created account logs in with its password (dashboard flow).
      expect((await auth.login('owner', 'owner password 123')).auth.principal.role).toBe('developer');

      // Setup closes permanently once initialized, Maritime or not.
      const again = await fetch(`${base}/api/setup/init`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'mallory', password: 'attacker password 1' }),
      });
      expect(again.status).toBe(409);
    } finally {
      await server.stop();
      if (prevAllow === undefined) delete process.env.MOHO_ADMIN_ALLOW_NON_LOOPBACK;
      else process.env.MOHO_ADMIN_ALLOW_NON_LOOPBACK = prevAllow;
      if (prevPlatform === undefined) delete process.env.MOHO_PLATFORM;
      else process.env.MOHO_PLATFORM = prevPlatform;
    }
  });
});
