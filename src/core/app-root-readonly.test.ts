/**
 * APP_ROOT read-only smoke (process level, no docker): a temp APP_ROOT
 * shaped like the single-seed image (data-seed/ + webui/, no data/) is
 * chmodded read-only recursively, DATA_DIR/SEED_DIR point at a writable
 * temp volume, and the real boot path runs against it — seed, config
 * loader, SQLite storage, AdminServer setup/status, first-run setup,
 * and the files/chat/trace/backups/logs v1 surfaces. Every write must
 * land on the volume; the APP_ROOT tree snapshot (paths + content
 * hashes) must be byte-identical afterwards. The snapshot assertion
 * also catches writes when the test runner is root and chmod alone
 * would not block them.
 *
 * Not covered here: a real `--read-only` container mount / docker
 * build (needs a machine with disk headroom; see docs/DATA_DIR.md §6).
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SEED_FILES, seedDataDir } from './data-dir.js';
import { LogBuffer } from './log-buffer.js';
import { createNullLogger } from './logger.js';
import { AdminServer } from '../admin/server.js';
import { ConfigLoader } from '../config/loader.js';
import { createStorage } from '../storage/index.js';

const logger = createNullLogger();
const repoDataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data');
const roots: string[] = [];
const ENV_KEYS = [
  'MOHO_DATA_DIR',
  'MOHO_SEED_DIR',
  'DISCORD_TOKEN',
  'MOHO_BOT_MAIN_DISCORD_TOKEN',
  'MOHO_ADAPTER',
  'MOHO_ADMIN_TOKEN',
  'MOHO_STORAGE_PATH',
  'AI_BASE_URL',
  'AI_API_KEY',
  'KILO_API_KEY',
];
const savedEnv: Record<string, string | undefined> = {};

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function write(file: string, body: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, body, 'utf8');
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** relpath -> 'dir' | sha256(content), for the whole tree. */
async function snapshotTree(root: string): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full);
      if (entry.isDirectory()) {
        snapshot.set(relative, 'dir');
        await walk(full);
      } else {
        const hash = createHash('sha256').update(await fs.readFile(full)).digest('hex');
        snapshot.set(relative, hash);
      }
    }
  }
  await walk(root);
  return snapshot;
}

async function chmodTree(root: string, dirMode: number, fileMode: number): Promise<void> {
  const stat = await fs.stat(root);
  if (!stat.isDirectory()) {
    await fs.chmod(root, fileMode);
    return;
  }
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    await chmodTree(path.join(root, entry.name), dirMode, fileMode);
  }
  await fs.chmod(root, dirMode);
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const root of roots.splice(0)) {
    // The APP_ROOT fixture is read-only; make it removable again.
    await chmodTree(root, 0o755, 0o644).catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe('APP_ROOT read-only smoke (external DATA_DIR + SEED_DIR)', () => {
  it('seeds, loads config, serves setup/files/chat/trace/backups/logs without writing APP_ROOT', async () => {
    // Temp APP_ROOT shaped like the Docker image: single seed copy,
    // webui bundle, package metadata, openapi doc — and no data/.
    const rootDir = await tempDir('mohobot-ro-app-');
    const seedDir = path.join(rootDir, 'data-seed');
    for (const relative of SEED_FILES) {
      const to = path.join(seedDir, relative);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.copyFile(path.join(repoDataDir, relative), to);
    }
    await write(path.join(rootDir, 'webui', 'index.html'), '<h1>console</h1>');
    await write(path.join(rootDir, 'package.json'), '{"name":"mohobot","version":"1.0.0"}\n');
    await write(path.join(rootDir, 'dashboard', 'package.json'), '{"name":"dashboard","version":"1.0.0"}\n');
    await write(path.join(rootDir, 'docs', 'openapi.yaml'), "openapi: 3.0.0\ninfo: { title: t, version: '1' }\npaths: {}\n");
    expect(await exists(path.join(rootDir, 'data'))).toBe(false);

    const dataDir = path.join(await tempDir('mohobot-ro-vol-'), 'mohobot-data');
    process.env['MOHO_DATA_DIR'] = dataDir;
    process.env['MOHO_SEED_DIR'] = seedDir;

    // The whole code tree goes read-only before anything boots.
    await chmodTree(rootDir, 0o555, 0o444);
    const before = await snapshotTree(rootDir);

    const seed = await seedDataDir({ rootDir });
    expect(seed.seeded).toEqual([...SEED_FILES]);
    expect(seed.missing).toEqual([]);

    const cfg = await new ConfigLoader({ rootDir, logger }).load();
    expect(cfg.bots).toHaveLength(1);
    expect(cfg.bots[0]?.id).toBe('main');
    // provider.yaml template: no deployment gateway is baked in, and the
    // commented placeholder is never parsed as an endpoint. With no
    // baseUrl configured the loader keeps the framework default, which
    // the kilo plugin maps to its official default endpoint.
    expect(cfg.bots[0]?.ai.provider).toBe('kilo');
    expect(cfg.bots[0]?.ai.baseUrl).toBe('https://api.openai.com/v1');
    const providerTemplate = await fs.readFile(path.join(dataDir, 'provider.yaml'), 'utf8');
    expect(providerTemplate).not.toContain('ntbsd');
    expect(providerTemplate).not.toMatch(/^baseUrl:/m);

    const storage = createStorage(cfg.global.storage, { rootDir, dataDir, logger });
    await storage.init();
    const logs = new LogBuffer();
    logs.write({ level: 'info', time: Date.now(), message: 'readonly smoke', bindings: {}, data: {} });
    const server = new AdminServer({
      rootDir,
      host: '127.0.0.1',
      port: 0,
      token: '',
      logger,
      storage,
      logs,
      snapshots: () => [],
    });
    try {
      expect(server.dataDir).toBe(dataDir);
      await server.start();
      const base = 'http://127.0.0.1:' + String(server.port);
      const call = async (method: string, pathname: string, token?: string, body?: unknown) => {
        const res = await fetch(base + pathname, {
          method,
          headers: {
            ...(token ? { authorization: 'Bearer ' + token } : {}),
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let parsed: Record<string, any> = {};
        try { parsed = JSON.parse(text) as Record<string, any>; } catch { /* static html */ }
        return { status: res.status, body: parsed, text };
      };

      // Setup state: legacy and v1 shapes agree on a fresh deployment
      // (bare AdminServer, no host-injected v1Auth hooks).
      const legacy = await call('GET', '/api/setup/status');
      expect(legacy.status).toBe(200);
      expect(legacy.body).toMatchObject({ ok: true, initialized: false, users: 0 });
      const v1 = await call('GET', '/api/v1/auth/setup-status');
      expect(v1.status).toBe(200);
      expect(v1.body).toMatchObject({
        status: 'ok',
        data: { initialized: false, setup_required: true, users: 0 },
      });

      // First-run setup writes .env.local + the admin account — on the
      // volume, not in the read-only tree.
      const setup = await call('POST', '/api/v1/auth/setup', undefined, {
        username: 'owner',
        password: 'correct horse battery',
      });
      expect(setup.status).toBe(201);
      const token = setup.body.data.token as string;
      expect(typeof token).toBe('string');
      expect(await exists(path.join(dataDir, '.env.local'))).toBe(true);
      const afterSetup = await call('GET', '/api/v1/auth/setup-status');
      expect(afterSetup.body).toMatchObject({
        status: 'ok',
        data: { initialized: true, setup_required: false, users: 1 },
      });

      // Key subsystems, all through the real HTTP surface.
      const backups = await call('GET', '/api/v1/backups', token);
      expect(backups.status).toBe(200);
      expect(backups.body.data).toMatchObject({ total: 0 });

      const logHistory = await call('GET', '/api/v1/logs/history', token);
      expect(logHistory.status).toBe(200);
      expect(JSON.stringify(logHistory.body)).toContain('readonly smoke');

      const chatSessions = await call('GET', '/api/v1/chat/sessions', token);
      expect(chatSessions.status).toBe(200);

      const traceHistory = await call('GET', '/api/v1/trace/history', token);
      expect(traceHistory.status).toBe(200);

      const uploadInit = await call('POST', '/api/v1/files/upload/init', token, {
        filename: 'note.txt',
        total_size: 5,
        content_type: 'text/plain',
      });
      expect(uploadInit.status).toBe(200);

      const consolePage = await call('GET', '/');
      expect(consolePage.status).toBe(200);
      expect(consolePage.text).toContain('console');
    } finally {
      await server.stop();
      await storage.close();
    }

    // All mutable state landed on the volume...
    for (const relative of [
      '.moho-seed.json',
      '.env.local',
      'provider.yaml',
      'mohobot.db',
      'chat/chat.db',
      'files/files.db',
      'trace/trace.db',
    ]) {
      expect(await exists(path.join(dataDir, relative)), relative).toBe(true);
    }
    // ...and the read-only code tree is untouched: no data/ shadow
    // tree, no new files, no modified bytes.
    expect(await exists(path.join(rootDir, 'data'))).toBe(false);
    expect(await snapshotTree(rootDir)).toEqual(before);
  });
});

describe('provider.yaml template migration', () => {
  it('never seeds over an existing volume provider.yaml (deployment gateway stays)', async () => {
    const rootDir = await tempDir('mohobot-provider-app-');
    const seedDir = path.join(rootDir, 'data-seed');
    for (const relative of SEED_FILES) {
      const to = path.join(seedDir, relative);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.copyFile(path.join(repoDataDir, relative), to);
    }
    const dataDir = path.join(await tempDir('mohobot-provider-vol-'), 'data');
    const deployed = 'provider: kilo\nmodel: tencent/hy3:free\nbaseUrl: https://gateway.example/v1\n';
    await write(path.join(dataDir, 'provider.yaml'), deployed);

    const seed = await seedDataDir({ rootDir, dataDir, seedDir, env: {} });
    expect(seed.kept).toContain('provider.yaml');
    expect(seed.seeded).not.toContain('provider.yaml');
    await expect(fs.readFile(path.join(dataDir, 'provider.yaml'), 'utf8')).resolves.toBe(deployed);
  });
});
