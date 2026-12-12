/**
 * Seed-template package: MOHO_SEED_DIR source resolution, the templated
 * config/bots/main.yaml (no deployment IDs, placeholders never connect),
 * the persona-library seed decision, and a process-level empty-volume
 * cold-start smoke (temp APP_ROOT copy with a single data-seed/ tree,
 * temp DATA_DIR: seed -> loader -> AdminServer setup-status).
 * Design and decisions: docs/DATA_DIR.md §7.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  SEED_FILES,
  SEED_MARKER,
  SEED_VERSION,
  resolveSeedDir,
  seedDataDir,
} from './data-dir.js';
import { createNullLogger } from './logger.js';
import { AdminServer } from '../admin/server.js';
import { ConfigLoader } from '../config/loader.js';
import { MemoryStorage } from '../storage/memory.js';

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

/** Seed source tree holding every allowlisted file plus decoy state. */
async function seedSourceWithDecoys(): Promise<string> {
  const seedDir = await tempDir('mohobot-seed-src-');
  for (const relative of SEED_FILES) {
    await write(path.join(seedDir, relative), `seed:${relative}\n`);
  }
  await write(path.join(seedDir, '.env.local'), 'SECRET=decoy\n');
  await write(path.join(seedDir, 'config.json'), '{}\n');
  await write(path.join(seedDir, 'prompts', 'moho-persona-acceptance.local.md'), 'operator note\n');
  return seedDir;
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
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('resolveSeedDir precedence', () => {
  it('defaults to <rootDir>/data (historical layout, behaviour unchanged)', () => {
    expect(resolveSeedDir({ rootDir: '/app', env: {} })).toBe('/app/data');
    expect(resolveSeedDir({ rootDir: '/app', env: { MOHO_SEED_DIR: '  ' } })).toBe('/app/data');
  });

  it('MOHO_SEED_DIR wins over the default; explicit seedDir wins over env', () => {
    expect(resolveSeedDir({ rootDir: '/app', env: { MOHO_SEED_DIR: '/app/data-seed' } }))
      .toBe('/app/data-seed');
    expect(resolveSeedDir({
      rootDir: '/app',
      seedDir: '/explicit-seed',
      env: { MOHO_SEED_DIR: '/app/data-seed' },
    })).toBe('/explicit-seed');
  });

  it('relative values resolve against APP_ROOT, not the process cwd', () => {
    expect(resolveSeedDir({ rootDir: '/app', env: { MOHO_SEED_DIR: 'data-seed' } }))
      .toBe('/app/data-seed');
    expect(resolveSeedDir({ rootDir: '/app', seedDir: 'templates', env: {} }))
      .toBe('/app/templates');
  });
});

describe('seedDataDir with MOHO_SEED_DIR', () => {
  it('seeds from the env seed dir when <rootDir>/data does not exist (single-seed image)', async () => {
    const rootDir = await tempDir('mohobot-seed-app-');
    const seedDir = await seedSourceWithDecoys();
    const dataDir = path.join(await tempDir('mohobot-seed-vol-'), 'data');
    const result = await seedDataDir({
      rootDir,
      dataDir,
      env: { MOHO_SEED_DIR: seedDir },
    });
    expect(result.seedDir).toBe(seedDir);
    expect(result.seeded).toEqual([...SEED_FILES]);
    expect(result.missing).toEqual([]);
    expect(await exists(path.join(rootDir, 'data'))).toBe(false);
    // Allowlist only: decoy state in the seed source never crosses over.
    expect(await exists(path.join(dataDir, '.env.local'))).toBe(false);
    expect(await exists(path.join(dataDir, 'config.json'))).toBe(false);
    expect(await exists(path.join(dataDir, 'prompts', 'moho-persona-acceptance.local.md')))
      .toBe(false);
    const marker = JSON.parse(await fs.readFile(path.join(dataDir, SEED_MARKER), 'utf8')) as {
      seedVersion: number;
    };
    expect(marker.seedVersion).toBe(SEED_VERSION);
    expect(SEED_VERSION).toBe(2);
  });

  it('explicit seedDir beats MOHO_SEED_DIR', async () => {
    const rootDir = await tempDir('mohobot-seed-app-');
    const envSeed = await seedSourceWithDecoys();
    const explicitSeed = await tempDir('mohobot-seed-explicit-');
    await write(path.join(explicitSeed, 'config', 'global.yaml'), 'explicit\n');
    const dataDir = path.join(await tempDir('mohobot-seed-vol-'), 'data');
    const result = await seedDataDir({
      rootDir,
      dataDir,
      seedDir: explicitSeed,
      env: { MOHO_SEED_DIR: envSeed },
    });
    expect(result.seedDir).toBe(explicitSeed);
    expect(await fs.readFile(path.join(dataDir, 'config', 'global.yaml'), 'utf8'))
      .toBe('explicit\n');
  });

  it('seeds an in-tree DATA_DIR from a distinct seed dir, and no-ops when they coincide', async () => {
    const rootDir = await tempDir('mohobot-seed-app-');
    const seedDir = await seedSourceWithDecoys();
    // Docker MOHO_DATA_LINK=0 shape: DATA_DIR=<root>/data (absent in the
    // single-seed image), templates in data-seed/.
    const result = await seedDataDir({ rootDir, seedDir, env: {} });
    expect(result.inTree).toBe(true);
    expect(result.dataDir).toBe(path.join(rootDir, 'data'));
    expect(result.seeded).toEqual([...SEED_FILES]);
    expect(await fs.readFile(path.join(rootDir, 'data', 'config', 'global.yaml'), 'utf8'))
      .toBe('seed:config/global.yaml\n');

    // Default layout: seed source IS the data dir -> historical no-op.
    const bare = await tempDir('mohobot-seed-bare-');
    const noop = await seedDataDir({ rootDir: bare, env: {} });
    expect(noop.inTree).toBe(true);
    expect(noop.seedDir).toBe(noop.dataDir);
    expect(noop.seeded).toEqual([]);
    expect(await exists(path.join(bare, 'data', SEED_MARKER))).toBe(false);
  });
});

describe('persona library seed decision', () => {
  it('allowlist carries the 14 generic persona prompts plus provenance, not operator-local notes', () => {
    const persona = SEED_FILES.filter((f) => f.startsWith('prompts/') && f.endsWith('.txt'));
    expect(persona).toHaveLength(14);
    expect(SEED_FILES).toContain('admin/prompt-source.json');
    expect(SEED_FILES).toContain('admin/prompt-source-vc.json');
    expect(SEED_FILES).not.toContain('prompts/moho-persona-acceptance.local.md');
    expect(SEED_FILES.some((f) => f.endsWith('.gitkeep'))).toBe(false);
  });

  it('every allowlisted file exists in the tracked data/ tree and carries no Discord snowflake', async () => {
    for (const relative of SEED_FILES) {
      const body = await fs.readFile(path.join(repoDataDir, relative), 'utf8');
      expect(body, relative).not.toMatch(/\b\d{17,20}\b/);
    }
  });

  it('fill-missing never overwrites a user-edited persona prompt', async () => {
    const rootDir = await tempDir('mohobot-seed-app-');
    const seedDir = await seedSourceWithDecoys();
    const dataDir = path.join(await tempDir('mohobot-seed-vol-'), 'data');
    await seedDataDir({ rootDir, dataDir, seedDir, env: {} });
    const edited = path.join(dataDir, 'prompts', '天依1.0.txt');
    await fs.writeFile(edited, 'my edited persona\n', 'utf8');
    await fs.rm(path.join(dataDir, 'prompts', '龙牙1.0.txt'));
    const second = await seedDataDir({ rootDir, dataDir, seedDir, env: {} });
    expect(second.seeded).toEqual(['prompts/龙牙1.0.txt']);
    expect(second.kept).toContain('prompts/天依1.0.txt');
    expect(await fs.readFile(edited, 'utf8')).toBe('my edited persona\n');
  });
});

describe('templated config/bots/main.yaml', () => {
  it('contains no deployment IDs and parses to empty/disabled placeholders', async () => {
    const template = await fs.readFile(
      path.join(repoDataDir, 'config', 'bots', 'main.yaml'),
      'utf8',
    );
    expect(template).not.toMatch(/\b\d{17,20}\b/);

    const rootDir = await tempDir('mohobot-template-app-');
    const dataDir = await tempDir('mohobot-template-vol-');
    await write(path.join(dataDir, 'config', 'global.yaml'), 'logLevel: info\n');
    await write(path.join(dataDir, 'config', 'bots', 'main.yaml'), template);
    const cfg = await new ConfigLoader({ rootDir, dataDir, logger }).load();
    const bot = cfg.bots[0];
    expect(bot?.id).toBe('main');
    // Placeholders are comments only: nothing here can be connected to
    // or authorized against. Admin stays off until real IDs land in
    // main.local.yaml (empty guildIds would honor the role name in
    // every guild).
    expect(bot?.admin).toEqual({
      enabled: false,
      userIds: [],
      roleNames: ['Bot 管理'],
      guildIds: [],
    });
    expect(bot?.discord.peerBots).toEqual([]);
    expect(bot?.discord.logChannelId).toBeUndefined();
    expect(bot?.discord.token).toBe('');
  });
});

describe('empty-volume cold-start smoke (single seed copy)', () => {
  it('seed -> loader -> AdminServer setup-status, without recreating <APP_ROOT>/data', async () => {
    // Temp APP_ROOT copy shaped like the Docker image: templates only in
    // data-seed/, webui bundle present, no data/ at all.
    const rootDir = await tempDir('mohobot-cold-app-');
    const seedDir = path.join(rootDir, 'data-seed');
    for (const relative of SEED_FILES) {
      const to = path.join(seedDir, relative);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.copyFile(path.join(repoDataDir, relative), to);
    }
    await write(path.join(rootDir, 'webui', 'index.html'), '<h1>console</h1>');
    expect(await exists(path.join(rootDir, 'data'))).toBe(false);

    // Empty volume; env wiring exactly as the image/entrypoint sets it.
    const dataDir = path.join(await tempDir('mohobot-cold-vol-'), 'mohobot-data');
    process.env['MOHO_DATA_DIR'] = dataDir;
    process.env['MOHO_SEED_DIR'] = seedDir;

    const seed = await seedDataDir({ rootDir });
    expect(seed.seedDir).toBe(seedDir);
    expect(seed.dataDir).toBe(dataDir);
    expect(seed.seeded).toEqual([...SEED_FILES]);
    expect(seed.missing).toEqual([]);

    const cfg = await new ConfigLoader({ rootDir, logger }).load();
    expect(cfg.bots).toHaveLength(1);
    expect(cfg.bots[0]?.id).toBe('main');
    expect(cfg.bots[0]?.admin.enabled).toBe(false);
    expect(cfg.bots[0]?.discord.logChannelId).toBeUndefined();
    // Seeded system prompt is the one the loader resolved from the volume.
    expect(cfg.bots[0]?.systemPrompt).toContain('墨染荷韵');
    // Persona library landed on the volume for !换人 / systemPromptFile use.
    expect(await exists(path.join(dataDir, 'prompts', '天依1.0.txt'))).toBe(true);
    expect(await exists(path.join(dataDir, 'admin', 'prompt-source-vc.json'))).toBe(true);

    const storage = new MemoryStorage({ logger });
    await storage.init();
    const server = new AdminServer({
      rootDir,
      host: '127.0.0.1',
      port: 0,
      token: '',
      logger,
      storage,
      snapshots: () => [],
    });
    try {
      expect(server.dataDir).toBe(dataDir);
      await server.start();
      const legacy = await fetch(`http://127.0.0.1:${server.port}/api/setup/status`);
      expect(legacy.status).toBe(200);
      const legacyBody = await legacy.json() as { ok: boolean; initialized: boolean };
      expect(legacyBody.ok).toBe(true);
      expect(legacyBody.initialized).toBe(false);
      // v1 setup-status on a bare AdminServer (no host-injected v1Auth
      // hooks) is the auth domain's real handler via the registry, and
      // agrees with the legacy route: fresh volume, setup required.
      const v1 = await fetch(`http://127.0.0.1:${server.port}/api/v1/auth/setup-status`);
      expect(v1.status).toBe(200);
      expect(await v1.json()).toMatchObject({
        status: 'ok',
        data: { initialized: false, setup_required: true, users: 0 },
      });
    } finally {
      await server.stop();
      await storage.close();
    }
    // Nothing wrote back into the code tree.
    expect(await exists(path.join(rootDir, 'data'))).toBe(false);
  });
});
