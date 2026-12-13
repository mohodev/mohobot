/**
 * Stage 1.5 second cut: config loader + hot-reload + providers/config-store
 * + update/preflight + characters catalog on DATA_DIR (docs/DATA_DIR.md §6.1
 * and the characters half of §6.2). Default layout must be unchanged; an
 * external MOHO_DATA_DIR must be where config is read from and written to,
 * and seed-on-first-boot templates must actually be the config that loads.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runPreflight } from '../../scripts/preflight.js';
import { runUpdate, type CommandRunner } from '../../scripts/update.js';
import { ConfigDomainStore, resolveConfigStore, type ConfigKv } from '../admin/v1/domains/config-store.js';
import { routes as providerRoutes } from '../admin/v1/domains/providers.js';
import type { V1Context } from '../admin/v1/registry.js';
import { CharacterCatalog } from '../characters/catalog.js';
import { ConfigLoader } from '../config/loader.js';
import { HotReloadConfigSchema } from '../config/schema.js';
import { seedDataDir } from './data-dir.js';
import { HotReloader } from './hot-reload.js';
import { createNullLogger } from './logger.js';

const logger = createNullLogger();
const roots: string[] = [];
const ENV_KEYS = ['MOHO_DATA_DIR', 'AI_MODEL', 'AI_API_KEY', 'MOHO_STORAGE_PATH', 'MOHO_TEST_PROVIDER_KEY'];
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

describe('ConfigLoader DATA_DIR', () => {
  it('defaults to the historical <root>/data layout', async () => {
    const rootDir = await tempDir('moho-dd2-root-');
    await write(path.join(rootDir, 'data', 'config', 'global.yaml'), 'logLevel: warn\n');
    await write(path.join(rootDir, 'data', 'config', 'bots', 'main.yaml'), 'name: In Tree\n');
    const loader = new ConfigLoader({ rootDir, logger });
    expect(loader.dataDir).toBe(path.join(rootDir, 'data'));
    expect(loader.configDir).toBe(path.join(rootDir, 'data', 'config'));
    const cfg = await loader.load();
    expect(cfg.global.logLevel).toBe('warn');
    expect(cfg.bots[0]?.name).toBe('In Tree');
  });

  it('reads config, bots, env, provider.yaml and systemPromptFile from an explicit DATA_DIR only', async () => {
    const rootDir = await tempDir('moho-dd2-root-');
    const dataDir = await tempDir('moho-dd2-volume-');
    // Decoys in the code tree: in-tree data/ and the legacy config/ tree.
    await write(path.join(rootDir, 'data', 'config', 'global.yaml'), 'logLevel: error\n');
    await write(path.join(rootDir, 'data', '.env.local'), 'AI_MODEL=in-tree-model\n');
    await write(path.join(rootDir, 'config', 'global.yaml'), 'logLevel: trace\n');
    await write(path.join(rootDir, '.env.local'), 'AI_MODEL=root-model\n');
    await write(path.join(rootDir, 'data', 'prompts', 'custom.md'), 'in-tree prompt\n');
    // Canonical volume copies.
    await write(path.join(dataDir, 'config', 'global.yaml'), 'logLevel: warn\n');
    await write(
      path.join(dataDir, 'config', 'bots', 'main.yaml'),
      'name: Volume Bot\nsystemPromptFile: data/prompts/custom.md\n',
    );
    await write(path.join(dataDir, '.env.local'), 'AI_MODEL=volume-model\n');
    await write(path.join(dataDir, 'provider.yaml'), 'provider: kilo\nmodel: provider-model\n');
    await write(path.join(dataDir, 'provider.local.yaml'), 'temperature: 0.25\n');
    await write(path.join(dataDir, 'prompts', 'custom.md'), 'volume prompt\n');

    const loader = new ConfigLoader({ rootDir, dataDir, logger });
    expect(loader.dataDir).toBe(dataDir);
    expect(loader.configDir).toBe(path.join(dataDir, 'config'));
    const cfg = await loader.load();
    expect(cfg.global.logLevel).toBe('warn');
    expect(cfg.bots[0]?.name).toBe('Volume Bot');
    // DATA_DIR .env.local wins over root and in-tree copies; provider.yaml
    // from the volume is merged under it (env still wins for the model).
    expect(cfg.bots[0]?.ai.model).toBe('volume-model');
    expect(cfg.global.ai.provider).toBe('kilo');
    expect(cfg.global.ai.temperature).toBe(0.25);
    expect(cfg.bots[0]?.systemPrompt).toBe('volume prompt');
  });

  it('honours MOHO_DATA_DIR and projects <DATA_DIR>/config.json', async () => {
    const rootDir = await tempDir('moho-dd2-root-');
    const dataDir = await tempDir('moho-dd2-volume-');
    await write(path.join(dataDir, 'config', 'global.yaml'), 'logLevel: info\n');
    await write(path.join(dataDir, 'config', 'bots', 'main.yaml'), 'name: Main\n');
    await write(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        provider_sources: [
          { id: 'vendor', provider: 'vendor', enable: true, api_base: 'https://vendor.example/v1', key: ['${MOHO_TEST_PROVIDER_KEY}'] },
        ],
        provider: [{ id: 'vendor/selected', enable: true, provider_source_id: 'vendor', model: 'selected-model' }],
        provider_settings: { default_provider_id: 'vendor/selected' },
      }),
    );
    process.env['MOHO_DATA_DIR'] = dataDir;
    process.env['MOHO_TEST_PROVIDER_KEY'] = 'volume-key';
    const loader = new ConfigLoader({ rootDir, logger });
    expect(loader.dataDir).toBe(dataDir);
    const cfg = await loader.load();
    expect(cfg.bots[0]?.ai.model).toBe('selected-model');
    expect(cfg.bots[0]?.ai.baseUrl).toBe('https://vendor.example/v1');
  });

  it('seed-on-first-boot templates are the config the loader reads', async () => {
    const rootDir = await tempDir('moho-dd2-root-');
    const dataDir = path.join(await tempDir('moho-dd2-parent-'), 'volume');
    await write(path.join(rootDir, 'data', 'config', 'global.yaml'), 'logLevel: warn\nstorage:\n  path: ./data/mohobot.db\n');
    await write(path.join(rootDir, 'data', 'config', 'bots', 'main.yaml'), 'name: Seed Bot\nadapter: console\n');
    await write(path.join(rootDir, 'data', 'characters', 'moho.md'), '# Moho\n\nA sufficiently long seeded character prompt.\n');
    await write(path.join(rootDir, 'data', 'prompts', 'moho-system.md'), 'seeded system prompt\n');

    const seed = await seedDataDir({ rootDir, dataDir });
    expect(seed.inTree).toBe(false);
    expect(seed.seeded).toContain('config/global.yaml');

    const cfg = await new ConfigLoader({ rootDir, dataDir, logger }).load();
    expect(cfg.global.logLevel).toBe('warn');
    expect(cfg.bots[0]?.name).toBe('Seed Bot');

    const catalog = new CharacterCatalog(rootDir, { dataDir });
    expect(catalog.directory).toBe(path.join(dataDir, 'characters'));
    expect((await catalog.list()).map((c) => c.id)).toContain('moho');
  });
});

describe('HotReloader DATA_DIR', () => {
  it('classifies external DATA_DIR config/characters and keeps legacy roots', () => {
    const watcher = new HotReloader({
      rootDir: '/app',
      dataDir: '/data',
      config: HotReloadConfigSchema.parse({ enabled: true, paths: ['data/config', 'plugins'] }),
      logger,
      onReload: () => {},
    });
    expect(watcher.dataDir).toBe('/data');
    expect(watcher.classify('/data/config/global.yaml')).toBe('config');
    expect(watcher.classify('/data/config/bots/main.yaml')).toBe('config');
    expect(watcher.classify('/data/config.json')).toBe('config');
    expect(watcher.classify('/data/.env.local')).toBe('config');
    expect(watcher.classify('/data/provider.local.yaml')).toBe('config');
    expect(watcher.classify('/data/characters/moho.md')).toBe('character');
    expect(watcher.classify('/data/mohobot.db')).toBe('unknown');
    expect(watcher.classify('/data/bots/main/world/state.json')).toBe('unknown');
    expect(watcher.classify('/app/plugins/foo/index.ts')).toBe('plugin');
    expect(watcher.classify('/app/config/global.yaml')).toBe('config');
  });

  it('default layout classification is unchanged', () => {
    const watcher = new HotReloader({
      rootDir: '/repo',
      config: HotReloadConfigSchema.parse({ enabled: true, paths: ['data/config', 'plugins'] }),
      logger,
      onReload: () => {},
    });
    expect(watcher.dataDir).toBe('/repo/data');
    expect(watcher.classify('/repo/data/config/global.yaml')).toBe('config');
    expect(watcher.classify('/repo/data/config.json')).toBe('config');
    expect(watcher.classify('/repo/data/mohobot.db')).toBe('unknown');
    expect(watcher.classify('/repo/data/characters/moho.md')).toBe('character');
  });
});

describe('characters catalog DATA_DIR', () => {
  it('saves and deletes under DATA_DIR, never creating <root>/data', async () => {
    const rootDir = await tempDir('moho-dd2-root-');
    const dataDir = await tempDir('moho-dd2-volume-');
    const catalog = new CharacterCatalog(rootDir, { dataDir });
    await catalog.save({ id: 'alice', name: 'Alice', prompt: 'A sufficiently long character prompt.' });
    expect(await exists(path.join(dataDir, 'characters', 'alice.md'))).toBe(true);
    expect(await exists(path.join(rootDir, 'data'))).toBe(false);
    expect(await catalog.delete('alice')).toBe(true);
    expect(await exists(path.join(dataDir, 'characters', 'alice.md'))).toBe(false);
  });
});

class FakeKv implements ConfigKv {
  readonly map = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.map.get(key) as T | undefined;
  }
  async save<T>(key: string, value: T): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
  async query<T>(filter: { prefix?: string }): Promise<Array<{ key: string; value: T }>> {
    return [...this.map.entries()]
      .filter(([key]) => !filter.prefix || key.startsWith(filter.prefix))
      .map(([key, value]) => ({ key, value: value as T }));
  }
}

describe('providers + config-store DATA_DIR', () => {
  it('providers domain writes config.json into DATA_DIR', async () => {
    const rootDir = await tempDir('moho-dd2-root-');
    const dataDir = await tempDir('moho-dd2-volume-');
    const deps = { providersDomain: { rootDir, dataDir, env: { TEST_AI_KEY: 'secret' } } };
    const route = providerRoutes.find((r) => r.method === 'POST' && r.path === '/api/v1/provider-sources');
    expect(route).toBeDefined();
    const ctx = {
      deps,
      params: {},
      query: {},
      body: {
        config: {
          id: 'deepseek',
          type: 'openai_chat_completion',
          provider_type: 'chat_completion',
          provider: 'openai-compatible',
          api_base: 'https://api.deepseek.com/v1',
          key: ['env:TEST_AI_KEY'],
          enable: true,
        },
      },
      principal: { id: 'tester' },
      headers: {},
    } as unknown as V1Context;
    await route!.handler(ctx);
    const onDisk = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, unknown>;
    expect((onDisk['provider_sources'] as Array<Record<string, unknown>>)[0]).toMatchObject({ id: 'deepseek' });
    expect(await exists(path.join(rootDir, 'data', 'config.json'))).toBe(false);
  });

  it('config-store reads/writes global(.local).yaml under DATA_DIR', async () => {
    const rootDir = await tempDir('moho-dd2-root-');
    const dataDir = await tempDir('moho-dd2-volume-');
    await write(path.join(dataDir, 'config', 'global.yaml'), 'logLevel: info\nai:\n  model: volume-model\n');
    await write(path.join(rootDir, 'data', 'config', 'global.yaml'), 'logLevel: error\nai:\n  model: in-tree-model\n');
    const store = new ConfigDomainStore(new FakeKv(), { rootDir, dataDir });
    expect(store.dataDir).toBe(dataDir);
    const result = await store.updateSystemConfig({ log_level: 'warn' });
    expect(result.applied.globalLocalYaml).toBe(true);
    const local = await fs.readFile(path.join(dataDir, 'config', 'global.local.yaml'), 'utf8');
    expect(local).toContain('warn');
    expect(local).toContain('volume-model');
    expect(await exists(path.join(rootDir, 'data', 'config', 'global.local.yaml'))).toBe(false);
    // The loader reads back exactly what the store wrote.
    await write(path.join(dataDir, 'config', 'bots', 'main.yaml'), 'name: Main\n');
    const cfg = await new ConfigLoader({ rootDir, dataDir, logger }).load();
    expect(cfg.global.logLevel).toBe('warn');
  });

  it('resolveConfigStore keys its cache by resolved DATA_DIR', async () => {
    const kv = new FakeKv();
    const a = resolveConfigStore({ config: { storage: kv, rootDir: '/app', dataDir: '/data-a' } });
    const b = resolveConfigStore({ config: { storage: kv, rootDir: '/app', dataDir: '/data-b' } });
    expect(a).not.toBe(b);
    expect(a.dataDir).toBe('/data-a');
    expect(b.dataDir).toBe('/data-b');
    expect(resolveConfigStore({ config: { storage: kv, rootDir: '/app', dataDir: '/data-a' } })).toBe(a);
  });
});

describe('preflight + update DATA_DIR', () => {
  it('preflight seeds an empty volume, probes DATA_DIR and opens the rebased DB', async () => {
    const rootDir = await tempDir('moho-dd2-root-');
    const dataDir = path.join(await tempDir('moho-dd2-parent-'), 'volume');
    await write(path.join(rootDir, 'package-lock.json'), '{}');
    await write(path.join(rootDir, 'data', 'config', 'global.yaml'), 'storage:\n  path: ./data/test.db\n');
    await write(path.join(rootDir, 'data', 'config', 'bots', 'main.yaml'), 'id: main\nadapter: console\n');

    const result = await runPreflight(rootDir, 'v22.10.0', { dataDir });
    expect(result.dataDir).toBe(dataDir);
    expect(result.bots).toBe(1);
    expect(result.storage).toMatchObject({ path: path.join(dataDir, 'test.db'), checked: true });
    expect(result.writableDirectories).toEqual([
      dataDir,
      path.join(dataDir, 'backups'),
      path.join(dataDir, 'runtime'),
      path.join(rootDir, 'logs'),
    ]);
    expect(await exists(path.join(dataDir, 'config', 'global.yaml'))).toBe(true);
    expect(await exists(path.join(rootDir, 'data', 'test.db'))).toBe(false);
    expect(await exists(path.join(rootDir, 'data', 'backups'))).toBe(false);
  });

  it('update backs up the DATA_DIR database into DATA_DIR/backups', async () => {
    const rootDir = await tempDir('moho-dd2-root-');
    const dataDir = await tempDir('moho-dd2-volume-');
    await write(path.join(dataDir, 'config', 'global.yaml'), 'storage:\n  driver: sqlite\n  path: ./data/mohobot.db\n');
    await write(path.join(dataDir, 'mohobot.db'), 'fake-db');
    // In-tree decoy database must not be the backup source.
    await write(path.join(rootDir, 'data', 'mohobot.db'), 'decoy-db');

    const runner: CommandRunner = {
      async run(command, args) {
        const key = [command, ...args].join(' ');
        if (key === 'git rev-parse --is-inside-work-tree') return { code: 0, stdout: 'true', stderr: '' };
        if (key.startsWith('git diff')) return { code: 0, stdout: '', stderr: '' };
        if (key === 'git symbolic-ref --quiet --short HEAD') return { code: 0, stdout: 'main', stderr: '' };
        if (key === 'git rev-parse --abbrev-ref --symbolic-full-name @{u}') return { code: 0, stdout: 'origin/main', stderr: '' };
        if (key === 'git rev-parse HEAD') return { code: 0, stdout: 'abc123def456', stderr: '' };
        if (key === 'git rev-list --left-right --count HEAD...@{u}') return { code: 0, stdout: '0 0', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    const backup = vi.fn(async () => {});
    const result = await runUpdate(
      { rootDir, dataDir },
      { runner, backup, nodeVersion: 'v22.0.0', output: { log: vi.fn(), error: vi.fn() } },
    );
    expect(result.dataDir).toBe(dataDir);
    expect(backup).toHaveBeenCalledTimes(1);
    const [source, target] = backup.mock.calls[0] as unknown as [string, string];
    expect(source).toBe(path.join(dataDir, 'mohobot.db'));
    expect(target.startsWith(path.join(dataDir, 'backups') + path.sep)).toBe(true);
    expect(result.backupPath).toBe(target);
  });

  it('update honours MOHO_STORAGE_PATH from <DATA_DIR>/.env.local', async () => {
    const rootDir = await tempDir('moho-dd2-root-');
    const dataDir = await tempDir('moho-dd2-volume-');
    const customDb = path.join(dataDir, 'custom.db');
    await write(path.join(dataDir, '.env.local'), `MOHO_STORAGE_PATH=${customDb}\n`);
    await write(customDb, 'fake-db');
    await write(path.join(rootDir, '.env.local'), `MOHO_STORAGE_PATH=${path.join(rootDir, 'root.db')}\n`);

    const runner: CommandRunner = {
      async run(command, args) {
        const key = [command, ...args].join(' ');
        if (key === 'git rev-parse --is-inside-work-tree') return { code: 0, stdout: 'true', stderr: '' };
        if (key.startsWith('git diff')) return { code: 0, stdout: '', stderr: '' };
        if (key === 'git symbolic-ref --quiet --short HEAD') return { code: 0, stdout: 'main', stderr: '' };
        if (key === 'git rev-parse --abbrev-ref --symbolic-full-name @{u}') return { code: 0, stdout: 'origin/main', stderr: '' };
        if (key === 'git rev-parse HEAD') return { code: 0, stdout: 'abc123def456', stderr: '' };
        if (key === 'git rev-list --left-right --count HEAD...@{u}') return { code: 0, stdout: '0 0', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    const backup = vi.fn(async () => {});
    await runUpdate(
      { rootDir, dataDir },
      { runner, backup, nodeVersion: 'v22.0.0', output: { log: vi.fn(), error: vi.fn() } },
    );
    expect(backup).toHaveBeenCalledTimes(1);
    expect((backup.mock.calls[0] as unknown as [string, string])[0]).toBe(customDb);
  });
});
