/**
 * Stage 1.5 first cut: DATA_DIR resolution, seed-on-first-boot, and the
 * migrated landing spots (v1 files/chat/api-keys stores, main SQLite
 * storage, AdminServer webui static + v1 dataDir injection).
 * Inventory and pending list: docs/DATA_DIR.md.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  SEED_FILES,
  SEED_MARKER,
  SEED_VERSION,
  rebaseDataPath,
  resolveDataDir,
  resolveWebuiDir,
  seedDataDir,
} from './data-dir.js';
import { createNullLogger } from './logger.js';
import { AdminServer } from '../admin/server.js';
import { ApiKeysStore } from '../admin/v1/domains/apikeys-store.js';
import { ChatStore } from '../admin/v1/domains/chat-store.js';
import { FilesStore } from '../admin/v1/domains/files-store.js';
import { createStorage } from '../storage/index.js';
import { MemoryStorage } from '../storage/memory.js';
import type { SqliteStorage } from '../storage/sqlite.js';
import { runSetup } from '../setup.js';

const roots: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function exists(file: string): Promise<boolean> {
  try { await fs.access(file); return true; } catch { return false; }
}

beforeEach(() => {
  for (const key of ['MOHO_DATA_DIR', 'MOHO_WEBUI_DIR']) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const key of ['MOHO_DATA_DIR', 'MOHO_WEBUI_DIR']) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('resolveDataDir precedence', () => {
  it('defaults to <rootDir>/data (historical layout, behaviour unchanged)', () => {
    expect(resolveDataDir({ rootDir: '/app', env: {} })).toBe('/app/data');
    expect(resolveDataDir({ rootDir: '/app', env: { MOHO_DATA_DIR: '  ' } })).toBe('/app/data');
  });

  it('MOHO_DATA_DIR wins over the rootDir-derived default', () => {
    expect(resolveDataDir({ rootDir: '/app', env: { MOHO_DATA_DIR: '/data' } })).toBe('/data');
  });

  it('an explicit dataDir wins over MOHO_DATA_DIR', () => {
    expect(resolveDataDir({ rootDir: '/app', dataDir: '/explicit', env: { MOHO_DATA_DIR: '/data' } }))
      .toBe('/explicit');
  });

  it('relative values resolve against APP_ROOT, not the process cwd', () => {
    expect(resolveDataDir({ rootDir: '/app', env: { MOHO_DATA_DIR: 'volume' } })).toBe('/app/volume');
    expect(resolveDataDir({ rootDir: '/app', dataDir: 'volume', env: {} })).toBe('/app/volume');
  });

  it('falls back to MOHO_ROOT when no rootDir is injected', () => {
    expect(resolveDataDir({ env: { MOHO_ROOT: '/srv/moho' } })).toBe('/srv/moho/data');
    expect(resolveDataDir({ env: { MOHO_ROOT: '/srv/moho', MOHO_DATA_DIR: '/data' } })).toBe('/data');
  });
});

describe('resolveWebuiDir', () => {
  it('stays under APP_ROOT and never follows DATA_DIR', () => {
    expect(resolveWebuiDir({ rootDir: '/app', env: { MOHO_DATA_DIR: '/data' } })).toBe('/app/webui');
  });

  it('explicit option and MOHO_WEBUI_DIR override, in that order', () => {
    expect(resolveWebuiDir({ rootDir: '/app', env: { MOHO_WEBUI_DIR: '/opt/webui' } })).toBe('/opt/webui');
    expect(resolveWebuiDir({ rootDir: '/app', webuiDir: '/srv/ui', env: { MOHO_WEBUI_DIR: '/opt/webui' } }))
      .toBe('/srv/ui');
  });
});

describe('rebaseDataPath (storage SQLite path)', () => {
  const opts = { rootDir: '/app', env: { MOHO_DATA_DIR: '/data' } };

  it('rebases the historical ./data/... default onto DATA_DIR', () => {
    expect(rebaseDataPath('./data/mohobot.db', opts)).toBe('/data/mohobot.db');
    expect(rebaseDataPath('data/backups', opts)).toBe('/data/backups');
    expect(rebaseDataPath('./data', opts)).toBe('/data');
  });

  it('without MOHO_DATA_DIR the result is the historical path', () => {
    expect(rebaseDataPath('./data/mohobot.db', { rootDir: '/app', env: {} })).toBe('/app/data/mohobot.db');
  });

  it('absolute paths and :memory: pass through untouched', () => {
    expect(rebaseDataPath('/elsewhere/x.db', opts)).toBe('/elsewhere/x.db');
    expect(rebaseDataPath(':memory:', opts)).toBe(':memory:');
  });

  it('other relative paths keep resolving against APP_ROOT', () => {
    expect(rebaseDataPath('./elsewhere/x.db', opts)).toBe('/app/elsewhere/x.db');
    expect(rebaseDataPath('data/../x.db', opts)).toBe('/app/x.db');
  });
});

describe('seedDataDir', () => {
  async function appRootWithSeeds(): Promise<string> {
    const root = await tempDir('mohobot-seed-app-');
    for (const relative of SEED_FILES) {
      const file = path.join(root, 'data', relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, `seed:${relative}\n`);
    }
    // Runtime state / secrets that may sit in a deployed source data/:
    // the allowlist must never copy these into a fresh volume.
    await fs.writeFile(path.join(root, 'data', '.env.local'), 'SECRET=1\n');
    await fs.writeFile(path.join(root, 'data', 'config.json'), '{}\n');
    await fs.writeFile(path.join(root, 'data', 'mohobot.db'), 'db');
    return root;
  }

  it('seeds an empty external DATA_DIR and writes a version marker', async () => {
    const root = await appRootWithSeeds();
    const dataDir = path.join(await tempDir('mohobot-seed-vol-'), 'data');
    const result = await seedDataDir({ rootDir: root, dataDir, env: {} });
    expect(result.inTree).toBe(false);
    expect(result.seeded).toEqual([...SEED_FILES]);
    expect(result.missing).toEqual([]);
    expect(await fs.readFile(path.join(dataDir, 'config', 'global.yaml'), 'utf8'))
      .toBe('seed:config/global.yaml\n');
    expect(await exists(path.join(dataDir, '.env.local'))).toBe(false);
    expect(await exists(path.join(dataDir, 'config.json'))).toBe(false);
    expect(await exists(path.join(dataDir, 'mohobot.db'))).toBe(false);
    const marker = JSON.parse(await fs.readFile(path.join(dataDir, SEED_MARKER), 'utf8')) as {
      seedVersion: number; files: string[];
    };
    expect(marker.seedVersion).toBe(SEED_VERSION);
    expect(marker.files).toEqual([...SEED_FILES].sort());
  });

  it('never overwrites user files on re-seed (upgrade fill-missing only)', async () => {
    const root = await appRootWithSeeds();
    const dataDir = path.join(await tempDir('mohobot-seed-vol-'), 'data');
    await seedDataDir({ rootDir: root, dataDir, env: {} });
    await fs.writeFile(path.join(dataDir, 'config', 'global.yaml'), 'user edit\n');
    await fs.rm(path.join(dataDir, 'provider.yaml'));
    const second = await seedDataDir({ rootDir: root, dataDir, env: {} });
    expect(second.seeded).toEqual(['provider.yaml']);
    expect(second.kept).toContain('config/global.yaml');
    expect(await fs.readFile(path.join(dataDir, 'config', 'global.yaml'), 'utf8')).toBe('user edit\n');
  });

  it('is a no-op for the default in-tree layout (no marker, no copies)', async () => {
    const root = await appRootWithSeeds();
    const result = await seedDataDir({ rootDir: root, env: {} });
    expect(result.inTree).toBe(true);
    expect(result.seeded).toEqual([]);
    expect(await exists(path.join(root, 'data', SEED_MARKER))).toBe(false);
  });

  it('skips manifest entries whose source is absent instead of failing', async () => {
    const root = await tempDir('mohobot-seed-bare-');
    const dataDir = path.join(await tempDir('mohobot-seed-vol-'), 'data');
    const result = await seedDataDir({ rootDir: root, dataDir, env: {} });
    expect(result.seeded).toEqual([]);
    expect(result.missing).toEqual([...SEED_FILES]);
    expect(await exists(path.join(dataDir, SEED_MARKER))).toBe(true);
  });
});

describe('migrated landing spots honour MOHO_DATA_DIR', () => {
  it('files/chat/api-keys stores write under DATA_DIR, not <rootDir>/data', async () => {
    const root = await tempDir('mohobot-dd-app-');
    const dataDir = await tempDir('mohobot-dd-vol-');
    process.env['MOHO_DATA_DIR'] = dataDir;

    const files = new FilesStore({ rootDir: root });
    const chat = new ChatStore({ rootDir: root });
    const keys = new ApiKeysStore({ rootDir: root });
    try {
      expect(files.dataDir).toBe(dataDir);
      expect(chat.dataDir).toBe(dataDir);
      expect(keys.dataDir).toBe(dataDir);
      expect(keys.dbPath).toBe(path.join(dataDir, 'api-keys.db'));
      expect(await exists(path.join(dataDir, 'files', 'files.db'))).toBe(true);
      expect(await exists(path.join(dataDir, 'chat', 'chat.db'))).toBe(true);
      expect(await exists(path.join(dataDir, 'api-keys.db'))).toBe(true);
      // Nothing leaked into the historical in-tree location.
      expect(await exists(path.join(root, 'data'))).toBe(false);
    } finally {
      files.close();
      chat.close();
      keys.close();
    }
  });

  it('explicit dataDir injection still wins over the env var', async () => {
    const root = await tempDir('mohobot-dd-app-');
    const envDir = await tempDir('mohobot-dd-env-');
    const explicit = await tempDir('mohobot-dd-explicit-');
    process.env['MOHO_DATA_DIR'] = envDir;
    const keys = new ApiKeysStore({ rootDir: root, dataDir: explicit });
    try {
      expect(keys.dbPath).toBe(path.join(explicit, 'api-keys.db'));
      expect(await exists(path.join(envDir, 'api-keys.db'))).toBe(false);
    } finally {
      keys.close();
    }
  });

  it('default (no env) keeps the historical <rootDir>/data layout', async () => {
    const root = await tempDir('mohobot-dd-app-');
    const keys = new ApiKeysStore({ rootDir: root });
    try {
      expect(keys.dbPath).toBe(path.join(root, 'data', 'api-keys.db'));
    } finally {
      keys.close();
    }
  });

  it('main SQLite storage rebases ./data/mohobot.db onto DATA_DIR', async () => {
    const root = await tempDir('mohobot-dd-app-');
    const dataDir = await tempDir('mohobot-dd-vol-');
    process.env['MOHO_DATA_DIR'] = dataDir;
    const cfg = { driver: 'sqlite', path: './data/mohobot.db', allowEphemeralFallback: false, options: {} };
    const storage = createStorage(cfg, { rootDir: root, logger: createNullLogger() }) as SqliteStorage;
    expect(storage.path).toBe(path.join(dataDir, 'mohobot.db'));
    await storage.init();
    await storage.save('k', { v: 1 });
    await storage.close();
    expect(await exists(path.join(dataDir, 'mohobot.db'))).toBe(true);
    expect(await exists(path.join(root, 'data', 'mohobot.db'))).toBe(false);
  });

  it('main SQLite storage default path is unchanged without the env var', async () => {
    const root = await tempDir('mohobot-dd-app-');
    const cfg = { driver: 'sqlite', path: './data/mohobot.db', allowEphemeralFallback: false, options: {} };
    const storage = createStorage(cfg, { rootDir: root, logger: createNullLogger() }) as SqliteStorage;
    expect(storage.path).toBe(path.join(root, 'data', 'mohobot.db'));
  });
});

describe('empty DATA_DIR cold-start smoke', () => {
  it('seed + setup + stores + storage + webui all land in the right tree', async () => {
    // APP_ROOT with tracked seed templates and a built webui bundle.
    const root = await tempDir('mohobot-cold-app-');
    for (const relative of SEED_FILES) {
      const file = path.join(root, 'data', relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, `seed:${relative}\n`);
    }
    await fs.mkdir(path.join(root, 'webui'), { recursive: true });
    await fs.writeFile(path.join(root, 'webui', 'index.html'), '<h1>console</h1>');

    // Empty volume as DATA_DIR.
    const dataDir = path.join(await tempDir('mohobot-cold-vol-'), 'data');
    process.env['MOHO_DATA_DIR'] = dataDir;

    const setup = await runSetup({ rootDir: root, nonInteractive: true });
    expect(setup.dataDir).toBe(dataDir);
    expect(setup.envFile).toBe(path.join(dataDir, '.env.local'));
    expect(setup.sqlitePath).toBe(path.join(dataDir, 'mohobot.db'));
    expect(await fs.readFile(path.join(dataDir, 'config', 'global.yaml'), 'utf8'))
      .toBe('seed:config/global.yaml\n');
    expect(await exists(path.join(dataDir, SEED_MARKER))).toBe(true);
    expect(await exists(path.join(dataDir, 'config', 'global.local.yaml'))).toBe(true);
    // The in-tree data/ only ever held the seed sources: setup wrote no
    // env file, database or overlay into APP_ROOT.
    expect(await exists(path.join(root, 'data', '.env.local'))).toBe(false);
    expect(await exists(path.join(root, 'data', 'mohobot.db'))).toBe(false);

    // v1 stores + main storage open against the same volume.
    const keys = new ApiKeysStore({ rootDir: root });
    keys.close();
    expect(await exists(path.join(dataDir, 'api-keys.db'))).toBe(true);

    // AdminServer: v1 deps see DATA_DIR, static console still comes from
    // APP_ROOT/webui even though the volume has no webui/.
    const storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    const server = new AdminServer({
      rootDir: root,
      host: '127.0.0.1',
      port: 0,
      token: 'cold-start-master-token',
      logger: createNullLogger(),
      storage,
      snapshots: () => [],
    });
    try {
      expect(server.dataDir).toBe(dataDir);
      expect(server.webuiDir).toBe(path.join(root, 'webui'));
      await server.start();
      const res = await fetch(`http://127.0.0.1:${server.port}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('<h1>console</h1>');
    } finally {
      await server.stop();
      await storage.close();
    }
  });

  it('AdminServer default dataDir/webuiDir are the historical paths', async () => {
    const root = await tempDir('mohobot-cold-app-');
    const storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    const server = new AdminServer({
      rootDir: root,
      host: '127.0.0.1',
      port: 0,
      token: 'cold-start-master-token',
      logger: createNullLogger(),
      storage,
      snapshots: () => [],
    });
    try {
      expect(server.dataDir).toBe(path.join(root, 'data'));
      expect(server.webuiDir).toBe(path.join(root, 'webui'));
    } finally {
      await storage.close();
    }
  });
});
