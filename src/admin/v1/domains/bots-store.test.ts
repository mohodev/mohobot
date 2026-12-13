import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BotsConfigError, BotsConfigStore, resolveBotsConfigStore } from './bots-store.js';

let root: string;
let store: BotsConfigStore;
let botsDir: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-bots-store-'));
  store = new BotsConfigStore({ rootDir: root });
  botsDir = path.join(root, 'data', 'config', 'bots');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function readBotFile(name: string): Promise<string> {
  return fs.readFile(path.join(botsDir, name), 'utf8');
}

describe('BotsConfigStore', () => {
  it('creates a validated bot config file atomically with defaults', async () => {
    const { record } = await store.create({ id: 'side', type: 'discord', config: { name: 'Side Bot' } });
    expect(record).toMatchObject({ id: 'side', file: 'side.yaml', enabled: true, adapter: 'discord' });
    const text = await readBotFile('side.yaml');
    expect(text).toContain('id: side');
    expect(text).toContain('name: Side Bot');
    expect(text).toContain('enabled: true');
    expect(text).toContain('DISCORD_TOKEN');
    // No temp files left behind.
    expect(await fs.readdir(botsDir)).toEqual(['side.yaml']);
    expect((await store.list()).map((r) => r.id)).toEqual(['side']);
  });

  it('rejects duplicates, bad ids, unknown fields and non-discord types', async () => {
    await store.create({ id: 'main' });
    await expect(store.create({ id: 'main' })).rejects.toMatchObject({ status: 409 });
    await expect(store.create({ id: '../escape' })).rejects.toMatchObject({ status: 400 });
    await expect(store.create({ id: 'x', bogusField: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(store.create({ id: 'tg', type: 'telegram' })).rejects.toMatchObject({ status: 400 });
    await expect(store.create({ name: 'no id' })).rejects.toMatchObject({ status: 400 });
    await expect(store.create({ id: 'bad', discord: { maxReplyLength: 99999 } })).rejects.toMatchObject({ status: 400 });
    expect((await store.list()).map((r) => r.id)).toEqual(['main']);
  });

  it('rejects plaintext secrets and strips env placeholders', async () => {
    await expect(
      store.create({ id: 'leaky', discord: { token: 'real-secret-value' } }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      store.create({ id: 'leaky', ai: { apiKey: 'sk-real' } }),
    ).rejects.toBeInstanceOf(BotsConfigError);

    const { strippedSecretFields } = await store.create({
      id: 'clean',
      discord: { token: '${MOHO_BOT_CLEAN_DISCORD_TOKEN}', respondToDM: false },
      ai: { apiKey: 'env:AI_API_KEY', model: 'm1' },
    });
    expect(strippedSecretFields.sort()).toEqual(['ai.apiKey', 'discord.token']);
    const text = await readBotFile('clean.yaml');
    expect(text).not.toContain('token:');
    expect(text).not.toContain('apiKey');
    expect(text).toContain('respondToDM: false');
    expect(text).toContain('model: m1');
  });

  it('updates by deep merge, preserving comments and untouched fields', async () => {
    await fs.mkdir(botsDir, { recursive: true });
    await fs.writeFile(
      path.join(botsDir, 'main.yaml'),
      '# keep this comment\nid: main\nname: Old\nenabled: true\nadapter: discord\ndiscord:\n  respondToDM: true\n  typingIndicator: true\n',
      'utf8',
    );
    const { record } = await store.update('main', { config: { name: 'New', discord: { respondToDM: false } } });
    expect(record.name).toBe('New');
    const text = await readBotFile('main.yaml');
    expect(text).toContain('# keep this comment');
    expect(text).toContain('name: New');
    expect(text).toContain('respondToDM: false');
    expect(text).toContain('typingIndicator: true');

    await expect(store.update('main', { id: 'renamed' })).rejects.toMatchObject({ status: 400 });
    await expect(store.update('ghost', { name: 'x' })).rejects.toMatchObject({ status: 404 });
    await expect(store.update('main', { discord: { token: 'plaintext' } })).rejects.toMatchObject({ status: 400 });
  });

  it('setEnabled persists the flag and syncs a pinning local override', async () => {
    await store.create({ id: 'main' });
    await fs.writeFile(path.join(botsDir, 'main.local.yaml'), 'enabled: true\nname: Local\n', 'utf8');
    const result = await store.setEnabled('main', false);
    expect(result?.record.enabled).toBe(false);
    expect(await readBotFile('main.yaml')).toContain('enabled: false');
    expect(await readBotFile('main.local.yaml')).toContain('enabled: false');
    expect(await readBotFile('main.local.yaml')).toContain('name: Local');
    expect(await store.setEnabled('ghost', true)).toBeUndefined();
  });

  it('strips pre-existing plaintext secrets on rewrite and reports them', async () => {
    await fs.mkdir(botsDir, { recursive: true });
    await fs.writeFile(
      path.join(botsDir, 'legacy.yaml'),
      'id: legacy\nenabled: true\nadapter: discord\ndiscord:\n  token: old-plaintext\n',
      'utf8',
    );
    const result = await store.setEnabled('legacy', false);
    expect(result?.strippedSecretFields).toEqual(['discord.token']);
    expect(await readBotFile('legacy.yaml')).not.toContain('old-plaintext');
  });

  it('deletes the config and its local override; invalid files can be deleted but not updated', async () => {
    await store.create({ id: 'main' });
    await fs.writeFile(path.join(botsDir, 'main.local.yaml'), 'name: Local\n', 'utf8');
    const removed = await store.remove('main');
    expect(removed).toEqual({ file: 'main.yaml', removedLocalOverride: true });
    expect(await fs.readdir(botsDir)).toEqual([]);
    await expect(store.remove('main')).rejects.toMatchObject({ status: 404 });

    await fs.writeFile(path.join(botsDir, 'broken.yaml'), 'id: [unclosed\n', 'utf8');
    const listed = await store.list();
    expect(listed[0]).toMatchObject({ id: 'broken' });
    expect(listed[0]!.invalid).toBeTruthy();
    await expect(store.update('broken', { name: 'x' })).rejects.toMatchObject({ status: 409 });
    await expect(store.remove('broken')).resolves.toMatchObject({ file: 'broken.yaml' });
  });

  it('resolveBotsConfigStore follows rootDir/dataDir and stays undefined without a directory', () => {
    expect(resolveBotsConfigStore({ rootDir: root })?.botsDir).toBe(botsDir);
    expect(resolveBotsConfigStore({ opts: { rootDir: root } })?.botsDir).toBe(botsDir);
    expect(resolveBotsConfigStore({ dataDir: path.join(root, 'data') })?.botsDir).toBe(botsDir);
    expect(resolveBotsConfigStore({})).toBeUndefined();
  });

  it('external dataDir wins over rootDir: writes land in <dataDir>/config/bots, not APP_ROOT/data', async () => {
    // Production deps carry BOTH rootDir and the resolved dataDir; with an
    // external MOHO_DATA_DIR the hot-reloader watches <dataDir>/config, so
    // rootDir must not shadow it (regression: enable never took effect).
    const external = path.join(root, 'external-data');
    const externalBots = path.join(external, 'config', 'bots');
    expect(resolveBotsConfigStore({ rootDir: root, dataDir: external })?.botsDir).toBe(externalBots);
    expect(resolveBotsConfigStore({ opts: { rootDir: root, dataDir: external } })?.botsDir).toBe(externalBots);
    expect(new BotsConfigStore({ rootDir: root, dataDir: external }).botsDir).toBe(externalBots);
    // Explicit botsConfigDir still wins over both.
    expect(
      resolveBotsConfigStore({ rootDir: root, dataDir: external, botsConfigDir: botsDir })?.botsDir,
    ).toBe(botsDir);

    const externalStore = resolveBotsConfigStore({ rootDir: root, dataDir: external })!;
    await externalStore.create({ id: 'ext' });
    expect(await fs.readFile(path.join(externalBots, 'ext.yaml'), 'utf8')).toContain('id: ext');
    await expect(fs.stat(path.join(botsDir, 'ext.yaml'))).rejects.toMatchObject({ code: 'ENOENT' });

    // Default in-tree layout is unchanged: dataDir=<root>/data resolves to
    // exactly the rootDir-only directory.
    expect(resolveBotsConfigStore({ rootDir: root, dataDir: path.join(root, 'data') })?.botsDir).toBe(botsDir);
  });
});
