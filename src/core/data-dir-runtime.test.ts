/**
 * Stage 1.5 third cut: runtime state stores under DATA_DIR.
 *
 * Covers emotion / persona-ab / context-archiver / public-relationships /
 * model-catalog / world / device / affinity / world-storage, the pipeline
 * stateRoot+dataDir wiring, and logs/.secrets (setup). Inventory and
 * remaining items: docs/DATA_DIR.md.
 *
 * Contract under test:
 *  - MOHO_DATA_DIR=<tmp>  -> every write lands under <tmp>, APP_ROOT stays
 *    completely untouched (so it can be mounted read-only);
 *  - no env               -> historical `<rootDir>/data/...` paths, and
 *    logs/.secrets stay at `<rootDir>/logs` / `<rootDir>/.secrets`;
 *  - explicit dataDir     -> wins over the env var (test isolation).
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveLogsDir, resolveSecretsDir } from './data-dir.js';
import { createNullLogger } from './logger.js';
import { EventBus } from './event.js';
import { EmotionManager, DEFAULT_EMOTION_CONFIG } from '../emotion/manager.js';
import { PersonaAbRepository } from '../pipeline/persona-ab.js';
import { PublicRelationshipStore } from '../pipeline/public-relationships.js';
import { ContextArchiver } from '../context-archiver/index.js';
import { ModelCatalogStore } from '../ai/model-catalog.js';
import { WorldStore } from '../admin/world.js';
import { DeviceStore } from '../admin/device.js';
import { AffinityStore } from '../admin/affinity.js';
import { WorldStorage } from '../admin/world-storage.js';
import { MemoryStorage } from '../storage/memory.js';
import { runSetup } from '../setup.js';
import { MessagePipeline } from '../pipeline/pipeline.js';
import { SessionManager } from '../session/manager.js';
import {
  AIConfigSchema,
  BotConfigSchema,
  MediaConfigSchema,
  MemoryConfigSchema,
  SessionConfigSchema,
} from '../config/schema.js';

const logger = createNullLogger();
const roots: string[] = [];
let savedDataDir: string | undefined;

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function exists(file: string): Promise<boolean> {
  try { await fs.access(file); return true; } catch { return false; }
}

beforeEach(() => {
  savedDataDir = process.env['MOHO_DATA_DIR'];
  delete process.env['MOHO_DATA_DIR'];
});

afterEach(async () => {
  if (savedDataDir === undefined) delete process.env['MOHO_DATA_DIR'];
  else process.env['MOHO_DATA_DIR'] = savedDataDir;
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function emotion(rootDir: string, dataDir?: string): EmotionManager {
  return new EmotionManager({
    rootDir,
    dataDir,
    botId: 'main',
    logger,
    config: { ...DEFAULT_EMOTION_CONFIG },
    chat: async () => null,
  });
}

describe('resolveLogsDir / resolveSecretsDir', () => {
  it('default layout keeps historical APP_ROOT paths', () => {
    expect(resolveLogsDir({ rootDir: '/app', env: {} })).toBe('/app/logs');
    expect(resolveSecretsDir({ rootDir: '/app', env: {} })).toBe('/app/.secrets');
    // Explicitly pointing DATA_DIR at the in-tree dir is still historical.
    expect(resolveLogsDir({ rootDir: '/app', dataDir: '/app/data', env: {} })).toBe('/app/logs');
    expect(resolveSecretsDir({ rootDir: '/app', env: { MOHO_DATA_DIR: 'data' } })).toBe('/app/.secrets');
  });

  it('external DATA_DIR moves both under the volume', () => {
    expect(resolveLogsDir({ rootDir: '/app', env: { MOHO_DATA_DIR: '/data' } })).toBe('/data/logs');
    expect(resolveSecretsDir({ rootDir: '/app', env: { MOHO_DATA_DIR: '/data' } })).toBe('/data/.secrets');
    expect(resolveLogsDir({ rootDir: '/app', dataDir: '/vol', env: { MOHO_DATA_DIR: '/data' } })).toBe('/vol/logs');
  });
});

describe('runtime state stores with MOHO_DATA_DIR', () => {
  it('emotion/persona-ab/archiver/catalog/public-relationships write only under DATA_DIR', async () => {
    const root = await tempDir('moho-dd3-root-');
    const data = await tempDir('moho-dd3-data-');
    process.env['MOHO_DATA_DIR'] = data;

    const emo = emotion(root);
    expect(emo.dir).toBe(path.join(data, 'emotion', 'main'));
    await emo.getState('user-1');
    emo.setFavor('user-1', 5);
    await emo.flush();
    expect(await exists(path.join(data, 'emotion', 'main', 'user_states.json'))).toBe(true);

    const repo = new PersonaAbRepository(root);
    await repo.transaction('main', 'user-1', () => undefined);
    expect(await exists(path.join(data, 'persona-ab', 'main', 'user-1.json'))).toBe(true);

    const archiver = new ContextArchiver({ rootDir: root, logger });
    await archiver.append('main', 'chan-1', { role: 'user', content: 'hi', timestamp: 1 });
    expect(await exists(path.join(data, 'contexts', 'main', 'chan-1.jsonl'))).toBe(true);
    expect(await archiver.count('main', 'chan-1')).toBe(1);

    const catalog = new ModelCatalogStore(root);
    expect(catalog.file).toBe(path.join(data, 'models', 'catalog.json'));
    await catalog.get();
    expect(await exists(catalog.file)).toBe(true);

    const relFile = path.join(data, 'bots', 'main', 'relationships', 'public.json');
    await fs.mkdir(path.dirname(relFile), { recursive: true });
    await fs.writeFile(relFile, JSON.stringify([
      { leftId: 'a', leftName: '阿澈', rightId: 'b', rightName: '小林', relation: 'friends', visibility: 'public', updatedAt: 'x' },
    ]));
    const rel = await PublicRelationshipStore.load(root, 'main');
    expect(rel.describe('阿澈和小林')).toBe('阿澈和小林是朋友');

    // APP_ROOT untouched: no data/, no logs/, nothing.
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('world/device/affinity/world-storage share <DATA_DIR>/mohobot.db and read legacy JSON from DATA_DIR', async () => {
    const root = await tempDir('moho-dd3-root-');
    const data = await tempDir('moho-dd3-data-');
    process.env['MOHO_DATA_DIR'] = data;

    // Legacy JSON migration input lives on the volume too.
    const legacyWorld = path.join(data, 'bots', 'main', 'world', 'state.json');
    await fs.mkdir(path.dirname(legacyWorld), { recursive: true });
    await fs.writeFile(legacyWorld, JSON.stringify({
      clock: new Date().toISOString(), weather: 'rain', location: 'volume-studio',
      activity: 'coding', mood: { energy: 0.5, sociability: 0.5, curiosity: 0.5, stress: 0.1 },
      events: [], schedule: [], appliedPhases: [],
    }));

    const world = new WorldStore(root, 'main');
    const device = new DeviceStore(root, 'main');
    const affinity = new AffinityStore(root);
    try {
      expect((await world.get()).location).toBe('volume-studio');
      await device.transition({ battery: 41 });
      expect((await device.get()).battery).toBe(41);
      await affinity.adjust('main', 'user-1', 3, 'kind');
      expect((await affinity.get('main', 'user-1')).score).toBe(3);
    } finally {
      await world.close();
      await device.close();
      await affinity.close();
    }
    expect(await exists(path.join(data, 'mohobot.db'))).toBe(true);

    const worldStorage = new WorldStorage(
      { rootDir: root, botId: 'other' },
      () => ({
        clock: new Date().toISOString(), weather: 'clear', location: 'default',
        activity: 'idle', mood: {}, events: [], schedule: [], appliedPhases: [],
      }),
    );
    try {
      expect((await worldStorage.get())?.location).toBe('default');
    } finally {
      await worldStorage.close();
    }

    expect(await fs.readdir(root)).toEqual([]);
  });

  it('explicit dataDir wins over MOHO_DATA_DIR', async () => {
    const root = await tempDir('moho-dd3-root-');
    const envData = await tempDir('moho-dd3-env-');
    const explicit = await tempDir('moho-dd3-explicit-');
    process.env['MOHO_DATA_DIR'] = envData;

    const catalog = new ModelCatalogStore(root, { dataDir: explicit });
    expect(catalog.file).toBe(path.join(explicit, 'models', 'catalog.json'));
    expect(emotion(root, explicit).dir).toBe(path.join(explicit, 'emotion', 'main'));
    const archiver = new ContextArchiver({ rootDir: root, dataDir: explicit, logger });
    await archiver.append('main', 'c', { role: 'user', content: 'x', timestamp: 1 });
    expect(await exists(path.join(explicit, 'contexts', 'main', 'c.jsonl'))).toBe(true);
    expect(await fs.readdir(envData)).toEqual([]);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('shared storage: world/device use the main Storage and close() does not close it', async () => {
    const root = await tempDir('moho-dd3-root-');
    const data = await tempDir('moho-dd3-data-');
    const storage = new MemoryStorage({ logger });
    await storage.init();
    const world = new WorldStore(root, 'main', { dataDir: data, storage });
    const device = new DeviceStore(root, 'main', { dataDir: data, storage });
    const state = await world.get();
    state.location = 'shared-db';
    await world.save(state);
    await device.transition({ battery: 55 });
    await world.close();
    await device.close();
    // Main storage still alive and holds both records: no second DB file.
    expect((await storage.get<{ location: string }>('world:main'))?.location).toBe('shared-db');
    expect((await storage.get<{ battery: number }>('device:main'))?.battery).toBe(55);
    expect(await exists(path.join(data, 'mohobot.db'))).toBe(false);
    expect(await fs.readdir(root)).toEqual([]);
    await storage.close();
  });

  it('pipeline stateRoot+dataDir+storage keeps world/device off APP_ROOT', async () => {
    const root = await tempDir('moho-dd3-root-');
    const data = await tempDir('moho-dd3-data-');
    const storage = new MemoryStorage({ logger });
    await storage.init();
    const world = new WorldStore(root, 'dd3bot', { dataDir: data, storage });
    const state = await world.get();
    state.activity = 'rehearsal';
    state.location = 'volume studio';
    const now = Date.now();
    state.schedule = [{
      id: 'dd3-ev', kind: 'rehearsal', title: 'rehearsal',
      startsAt: new Date(now - 3600_000).toISOString(),
      endsAt: new Date(now + 3600_000).toISOString(),
      location: 'volume studio', timezone: 'Asia/Shanghai', trust: 'confirmed',
    }];
    await world.save(state);

    const base = BotConfigSchema.parse({ id: 'dd3bot', adapter: 'console', rateLimit: { enabled: false }, session: { persist: false } });
    const config = {
      ...base,
      ai: AIConfigSchema.parse({ ...base.ai, apiKey: 'test-key' }),
      session: SessionConfigSchema.parse({ ...base.session, persist: false }),
      memory: MemoryConfigSchema.parse(base.memory),
      media: { ...MediaConfigSchema.parse(base.media), vision: { ...MediaConfigSchema.parse(base.media).vision, apiKey: '' }, ocr: { ...MediaConfigSchema.parse(base.media).ocr, apiKey: '' } },
    };
    let prompt = '';
    const provider = {
      name: 'test', model: 'test',
      async chat(messages: Array<{ role: string; content: string }>) {
        prompt = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
        return { content: '收到', model: 'test', ms: 0 };
      },
      async health() { return { ok: true }; },
    };
    const pipeline = new MessagePipeline({
      config,
      provider,
      sessions: new SessionManager({ botId: config.id, config: config.session, logger }),
      events: new EventBus(),
      logger,
      stateRoot: root,
      dataDir: data,
      storage,
      send: async () => {},
    });
    await pipeline.handle({
      id: 'x', platform: 'console', botId: config.id,
      channel: { id: 'c', dm: true }, author: { id: 'u', username: 'u', bot: false },
      content: '状态？', mentionsBot: true, attachments: [], createdAt: 1,
    });
    expect(prompt).toContain('volume studio');
    expect(await fs.readdir(root)).toEqual([]);
    await storage.close();
  });
});

describe('default layout is byte-for-byte historical', () => {
  it('stores resolve under <rootDir>/data without env', async () => {
    const root = await tempDir('moho-dd3-root-');
    expect(emotion(root).dir).toBe(path.join(root, 'data', 'emotion', 'main'));
    expect(new ModelCatalogStore(root).file).toBe(path.join(root, 'data', 'models', 'catalog.json'));

    const repo = new PersonaAbRepository(root);
    await repo.transaction('main', 'u', () => undefined);
    expect(await exists(path.join(root, 'data', 'persona-ab', 'main', 'u.json'))).toBe(true);

    const archiver = new ContextArchiver({ rootDir: root, logger });
    await archiver.append('main', 'c', { role: 'user', content: 'x', timestamp: 1 });
    expect(await exists(path.join(root, 'data', 'contexts', 'main', 'c.jsonl'))).toBe(true);

    const world = new WorldStore(root, 'main');
    try { await world.get(); } finally { await world.close(); }
    expect(await exists(path.join(root, 'data', 'mohobot.db'))).toBe(true);
  });

  it('setup creates logs/.secrets at APP_ROOT by default, .secrets mode 0700', async () => {
    const root = await tempDir('moho-dd3-root-');
    const result = await runSetup({ rootDir: root, nonInteractive: true });
    expect(await exists(path.join(root, 'logs'))).toBe(true);
    expect(await exists(path.join(root, '.secrets'))).toBe(true);
    expect(result.directoriesCreated).toContain('logs');
    expect(result.directoriesCreated).toContain('.secrets');
    const mode = (await fs.stat(path.join(root, '.secrets'))).mode & 0o777;
    expect(mode).toBe(0o700);
  });

  it('setup with external DATA_DIR puts logs/.secrets on the volume only', async () => {
    const root = await tempDir('moho-dd3-root-');
    const data = await tempDir('moho-dd3-data-');
    const result = await runSetup({ rootDir: root, dataDir: data, nonInteractive: true });
    expect(await exists(path.join(data, 'logs'))).toBe(true);
    expect(await exists(path.join(data, '.secrets'))).toBe(true);
    expect(result.directoriesCreated).toContain(path.join(data, 'logs'));
    expect(result.directoriesCreated).toContain(path.join(data, '.secrets'));
    const mode = (await fs.stat(path.join(data, '.secrets'))).mode & 0o777;
    expect(mode).toBe(0o700);
    expect(await fs.readdir(root)).toEqual([]);
  });
});
