import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// registry.ts 由框架包提供，尚未落地；defineRoute 在测试里是恒等函数。
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './bots.js';
import { BotControlFacade } from '../../bot-control.js';
import type { BotSnapshot } from '../../../bot/runtime.js';

type Rec = Record<string, any>;

function snapshot(overrides: Partial<BotSnapshot> = {}): BotSnapshot {
  return {
    id: 'main',
    name: 'Main Bot',
    running: true,
    adapter: 'discord',
    model: 'mock-model',
    provider: 'mock',
    gateway: { connected: true, ping: 42, username: 'moho', guilds: 3, reconnects: 1 },
    sessions: 2,
    plugins: [{ id: 'demo', state: 'enabled', errors: 0 }],
    pipeline: { handled: 5, replied: 4, skipped: 1, aiFailures: 0, rateLimited: 0 },
    ...overrides,
  } as BotSnapshot;
}

function route(method: string, path: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === path);
  if (!found) throw new Error(`route not registered: ${method} ${path}`);
  return found;
}

async function call(method: string, path: string, ctx: Rec): Promise<Rec> {
  return route(method, path).handler({ params: {}, query: {}, body: {}, ...ctx });
}

function depsWith(bots: BotSnapshot[], restart?: (botId: string) => Promise<boolean>): Rec {
  const botControl = new BotControlFacade({
    snapshots: () => bots,
    restart: restart ?? (async () => true),
    reloadPlugin: async () => true,
  });
  return { opts: { snapshots: () => bots, botControl } };
}

describe('v1 bots domain', () => {
  it('registers the full generated-client bot surface', () => {
    const keys = (routes as unknown as Rec[]).map((r) => `${r.method} ${r.path}`);
    for (const expected of [
      'GET /api/v1/bots', 'POST /api/v1/bots', 'GET /api/v1/bots/stats',
      'GET /api/v1/bots/by-id', 'PUT /api/v1/bots/by-id', 'DELETE /api/v1/bots/by-id',
      'PATCH /api/v1/bots/enabled', 'POST /api/v1/bots/test',
      'GET /api/v1/bots/{bot_id}', 'PUT /api/v1/bots/{bot_id}', 'DELETE /api/v1/bots/{bot_id}',
      'PATCH /api/v1/bots/{bot_id}/enabled', 'POST /api/v1/bots/{bot_id}/test',
      'GET /api/v1/bot-types', 'POST /api/v1/bot-types/{bot_type}/registration',
    ]) {
      expect(keys).toContain(expected);
    }
  });

  it('exposes crashed state and last_error so a failed start is not just running=false', async () => {
    const deps = depsWith([
      snapshot(),
      snapshot({
        id: 'bad', running: false, state: 'crashed',
        lastError: 'configured AI provider "nope" is unavailable', restarts: 1,
        gateway: { connected: false, ping: -1, reconnects: 0 },
      }),
    ]);
    const all = await call('GET', '/api/v1/bots', { deps });
    const bad = all.body.data.bots.find((b: Rec) => b.id === 'bad');
    expect(bad).toMatchObject({
      running: false, state: 'crashed',
      last_error: 'configured AI provider "nope" is unavailable', restarts: 1,
    });
    const main = all.body.data.bots.find((b: Rec) => b.id === 'main');
    expect(main).toMatchObject({ running: true, state: 'running', last_error: null });
    const tested = await call('POST', '/api/v1/bots/{bot_id}/test', { deps, params: { bot_id: 'bad' } });
    expect(tested.body.data).toMatchObject({ success: false, state: 'crashed' });
    expect(tested.body.data.error).toContain('bot failed to start');
    expect(tested.body.data.error).toContain('nope');
  });

  it('write routes carry confirmation+risk per existing policy pattern', () => {
    expect(route('POST', '/api/v1/bots')).toMatchObject({ risk: 'impact', confirmation: true });
    expect(route('DELETE', '/api/v1/bots/by-id')).toMatchObject({ risk: 'dangerous', confirmation: true });
    expect(route('POST', '/api/v1/bots/{bot_id}/restart')).toMatchObject({ risk: 'dangerous', confirmation: true });
    expect(route('POST', '/api/v1/bots/test')).toMatchObject({ risk: 'reversible', confirmation: false });
    expect(route('GET', '/api/v1/bots')).toMatchObject({ risk: 'read', confirmation: false, status: 'real' });
  });

  it('lists real bots with type/enabled filters', async () => {
    const deps = depsWith([snapshot(), snapshot({ id: 'side', running: false, gateway: { connected: false, ping: -1, reconnects: 0 } })]);
    const all = await call('GET', '/api/v1/bots', { deps });
    expect(all.status).toBe(200);
    expect(all.body.data.total).toBe(2);
    expect(all.body.data.bots[0]).toMatchObject({ id: 'main', type: 'discord', enabled: true });
    expect(all.body.data.bots[0].gateway).toMatchObject({ connected: true, ping: 42, username: 'moho' });

    const disabled = await call('GET', '/api/v1/bots', { deps, query: { enabled: 'false' } });
    expect(disabled.body.data.bots.map((b: Rec) => b.id)).toEqual(['side']);
    const none = await call('GET', '/api/v1/bots', { deps, query: { type: 'telegram' } });
    expect(none.body.data.total).toBe(0);
  });

  it('stats and bot-types keep existing real shapes', async () => {
    const deps = depsWith([snapshot()]);
    const stats = await call('GET', '/api/v1/bots/stats', { deps });
    expect(stats.body.data.platforms).toEqual([
      expect.objectContaining({ id: 'main', running: true, connected: true }),
    ]);
    const types = await call('GET', '/api/v1/bot-types', { deps });
    expect(types.body.data.bot_types.map((t: Rec) => t.id)).toEqual(['discord']);
  });

  it('by-id detail: found, missing id 400, unknown 404', async () => {
    const deps = depsWith([snapshot()]);
    const found = await call('GET', '/api/v1/bots/by-id', { deps, query: { bot_id: 'main' } });
    expect(found.body.data.bot.id).toBe('main');
    const byPath = await call('GET', '/api/v1/bots/{bot_id}', { deps, params: { bot_id: 'main' } });
    expect(byPath.body.data.bot.id).toBe('main');
    expect((await call('GET', '/api/v1/bots/by-id', { deps })).status).toBe(400);
    const missing = await call('GET', '/api/v1/bots/by-id', { deps, query: { bot_id: 'nope' } });
    expect(missing.status).toBe(404);
    expect(missing.body.status).toBe('error');
  });

  it('test connection reports real gateway state, never fake ok', async () => {
    const deps = depsWith([
      snapshot(),
      snapshot({ id: 'down', running: false, gateway: { connected: false, ping: -1, reconnects: 2 } }),
    ]);
    const up = await call('POST', '/api/v1/bots/test', { deps, body: { bot_id: 'main' } });
    expect(up.body.data).toMatchObject({ success: true, connected: true, ping: 42, error: null });
    const down = await call('POST', '/api/v1/bots/{bot_id}/test', { deps, params: { bot_id: 'down' } });
    expect(down.body.data.success).toBe(false);
    expect(down.body.data.status).toBe('error');
    expect(down.body.data.error).toBeTruthy();
    expect((await call('POST', '/api/v1/bots/test', { deps, body: { bot_id: 'nope' } })).status).toBe(404);
  });

  it('console fallback gateway is explicit, never connected', async () => {
    const deps = depsWith([snapshot({
      provider: 'mock',
      gateway: {
        connected: false, state: 'console-fallback', configured: false,
        fallback: true, fallbackReason: 'missing-discord-token',
        platform: 'console', ping: -1, reconnects: 0,
      },
    })]);
    const all = await call('GET', '/api/v1/bots', { deps });
    expect(all.body.data.bots[0].gateway).toMatchObject({
      connected: false, state: 'console-fallback', configured: false,
      fallback: true, fallbackReason: 'missing-discord-token', platform: 'console',
    });
    const stats = await call('GET', '/api/v1/bots/stats', { deps });
    expect(stats.body.data.platforms[0]).toMatchObject({
      connected: false, gateway_state: 'console-fallback', gateway_fallback: true,
    });
    const tested = await call('POST', '/api/v1/bots/test', { deps, body: { bot_id: 'main' } });
    expect(tested.body.data).toMatchObject({
      success: false, connected: false, state: 'console-fallback', fallback: true,
    });
    expect(tested.body.data.error).toContain('console fallback');
  });

  it('restart goes through the bot-control facade', async () => {
    const restart = vi.fn(async () => true);
    const deps = depsWith([snapshot()], restart);
    const res = await call('POST', '/api/v1/bots/{bot_id}/restart', { deps, params: { bot_id: 'main' } });
    expect(res.status).toBe(200);
    expect(res.body.data.restarted).toBe(true);
    expect(restart).toHaveBeenCalledWith('main');

    const failing = depsWith([snapshot()], async () => false);
    const failed = await call('POST', '/api/v1/bots/{bot_id}/restart', { deps: failing, params: { bot_id: 'main' } });
    expect(failed.status).toBe(502);
    expect(failed.body.status).toBe('error');
  });

  it('enabled: enable stopped bot restarts it; disable running bot is explicit 409', async () => {
    const restart = vi.fn(async () => true);
    const stopped = snapshot({ running: false, gateway: { connected: false, ping: -1, reconnects: 0 } });
    const deps = depsWith([stopped], restart);
    const enabled = await call('PATCH', '/api/v1/bots/enabled', { deps, body: { bot_id: 'main', enabled: true } });
    expect(enabled.status).toBe(200);
    expect(enabled.body.data.changed).toBe(true);
    expect(restart).toHaveBeenCalledWith('main');

    const already = await call('PATCH', '/api/v1/bots/enabled', { deps: depsWith([snapshot()]), body: { bot_id: 'main', enabled: true } });
    expect(already.body.data.changed).toBe(false);

    const disable = await call('PATCH', '/api/v1/bots/{bot_id}/enabled', {
      deps: depsWith([snapshot()]), params: { bot_id: 'main' }, body: { enabled: false },
    });
    expect(disable.status).toBe(409);
    expect(disable.body.status).toBe('error');

    const invalid = await call('PATCH', '/api/v1/bots/enabled', { deps, body: { bot_id: 'main', enabled: 'yes' } });
    expect(invalid.status).toBe(400);

    // AstrBot BotConfigRequest alias: enable (and id for bot_id).
    const aliasRestart = vi.fn(async () => true);
    const alias = await call('PATCH', '/api/v1/bots/enabled', {
      deps: depsWith([stopped], aliasRestart), body: { id: 'main', enable: true },
    });
    expect(alias.status).toBe(200);
    expect(aliasRestart).toHaveBeenCalledWith('main');
    const aliasPath = await call('PATCH', '/api/v1/bots/{bot_id}/enabled', {
      deps: depsWith([snapshot()]), params: { bot_id: 'main' }, body: { enable: false },
    });
    expect(aliasPath.status).toBe(409); // same disable-running semantics, not 400
  });

  it('enabled uses injected setBotEnabled capability when wired', async () => {
    const setBotEnabled = vi.fn(async () => true);
    const deps = { ...depsWith([snapshot()]), setBotEnabled };
    const res = await call('PATCH', '/api/v1/bots/enabled', { deps, body: { bot_id: 'main', enabled: false } });
    expect(res.status).toBe(200);
    expect(setBotEnabled).toHaveBeenCalledWith('main', false);
  });

  it('without a config store, create/update/delete are explicit 409, never fake success', async () => {
    const deps = depsWith([snapshot()]);
    const create = await call('POST', '/api/v1/bots', { deps, body: { type: 'discord', id: 'new' } });
    expect(create.status).toBe(409);
    expect(create.body.status).toBe('error');
    expect(create.body.message).toContain('config store unavailable');
    expect((await call('POST', '/api/v1/bots', { deps, body: { type: 'telegram', id: 'tg' } })).status).toBe(400);

    const update = await call('PUT', '/api/v1/bots/by-id', { deps, body: { bot_id: 'main', config: {} } });
    expect(update.status).toBe(409);
    expect((await call('PUT', '/api/v1/bots/by-id', { deps, body: { bot_id: 'nope', config: {} } })).status).toBe(404);

    const del = await call('DELETE', '/api/v1/bots/{bot_id}', { deps, params: { bot_id: 'main' } });
    expect(del.status).toBe(409);
    expect(del.body.data).toEqual({});

    const registration = await call('POST', '/api/v1/bot-types/{bot_type}/registration', { deps, params: { bot_type: 'discord' } });
    expect(registration.status).toBe(409);
    expect(registration.body.data).toMatchObject({
      registration_supported: false,
      bot_type: 'discord',
      create_endpoint: 'POST /api/v1/bots',
    });
    expect(registration.body.data.steps.join(' ')).toContain('DISCORD_TOKEN');
    // poll: no session exists; unknown action: 400; unknown type: 404.
    const poll = await call('POST', '/api/v1/bot-types/{bot_type}/registration', {
      deps, params: { bot_type: 'discord' }, body: { action: 'poll', device_code: 'x' },
    });
    expect(poll.status).toBe(409);
    expect(poll.body.message).toContain('no Discord registration session');
    expect((await call('POST', '/api/v1/bot-types/{bot_type}/registration', {
      deps, params: { bot_type: 'discord' }, body: { action: 'bogus' },
    })).status).toBe(400);
    expect((await call('POST', '/api/v1/bot-types/{bot_type}/registration', { deps, params: { bot_type: 'qq' } })).status).toBe(404);
    // Plaintext token is refused, never echoed back.
    const secret = await call('POST', '/api/v1/bot-types/{bot_type}/registration', {
      deps, params: { bot_type: 'discord' },
      body: { action: 'start', platform_config: { token: 'plaintext-token-value' } },
    });
    expect(secret.status).toBe(400);
    expect(JSON.stringify(secret.body)).not.toContain('plaintext-token-value');
    expect(secret.body.data.refused_secret_fields).toEqual(['platform_config.token']);

    for (const [method, path] of [
      ['POST', '/api/v1/bots'], ['PUT', '/api/v1/bots/by-id'], ['DELETE', '/api/v1/bots/by-id'],
      ['PUT', '/api/v1/bots/{bot_id}'], ['DELETE', '/api/v1/bots/{bot_id}'],
      ['PATCH', '/api/v1/bots/enabled'], ['PATCH', '/api/v1/bots/{bot_id}/enabled'],
    ] as const) {
      expect(route(method, path).status).toBe('real');
    }
    expect(route('POST', '/api/v1/bot-types/{bot_type}/registration').status).toBe('degraded');
  });
});

describe('v1 bots write paths with a real config store', () => {
  let root: string;
  let botsDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-bots-domain-'));
    botsDir = path.join(root, 'data', 'config', 'bots');
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function depsWithRoot(
    bots: BotSnapshot[],
    opts: { setEnabled?: (botId: string, enabled: boolean) => Promise<boolean> } = {},
  ): Rec {
    const botControl = new BotControlFacade({
      snapshots: () => bots,
      restart: async () => true,
      reloadPlugin: async () => true,
      ...(opts.setEnabled ? { setEnabled: opts.setEnabled } : {}),
    });
    return { opts: { snapshots: () => bots, botControl }, rootDir: root, env: {} };
  }

  async function writeBotFile(id: string, text: string): Promise<void> {
    await fs.mkdir(botsDir, { recursive: true });
    await fs.writeFile(path.join(botsDir, `${id}.yaml`), text, 'utf8');
  }

  it('create writes the config file, lists the bot, and rejects duplicates/secrets', async () => {
    const deps = depsWithRoot([]);
    const created = await call('POST', '/api/v1/bots', {
      deps, body: { id: 'side', type: 'discord', enabled: true, config: { name: 'Side Bot' } },
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      created: true, persisted: true, config_file: 'data/config/bots/side.yaml',
      applied_via: 'config-file-hot-reload-or-restart',
    });
    expect(created.body.data.note).toContain('hot-reload');
    expect(created.body.data.secret_env_hint).toContain('MOHO_BOT_SIDE_DISCORD_TOKEN');
    expect(await fs.readFile(path.join(botsDir, 'side.yaml'), 'utf8')).toContain('name: Side Bot');

    const list = await call('GET', '/api/v1/bots', { deps });
    expect(list.body.data.bots).toEqual([
      expect.objectContaining({ id: 'side', running: false, enabled: true, configured: true }),
    ]);

    expect((await call('POST', '/api/v1/bots', { deps, body: { id: 'side', type: 'discord' } })).status).toBe(409);
    // Non-token plaintext secrets in YAML config are still refused.
    const leaky = await call('POST', '/api/v1/bots', {
      deps, body: { id: 'leaky', type: 'discord', config: { ai: { apiKey: 'fake-ai-key-1234' } } },
    });
    expect(leaky.status).toBe(400);
    expect(leaky.body.message).toContain('secrets');
    expect(JSON.stringify(leaky.body)).not.toContain('fake-ai-key-1234');
  });

  it('dashboard discord_token lands in .env.local (0600), YAML stays clean, API masks', async () => {
    const deps = depsWithRoot([]);
    const fakeToken = 'fake-discord-token-9876';
    const created = await call('POST', '/api/v1/bots', {
      deps,
      body: { id: 'side', type: 'discord', config: { name: 'Side', discord_token: fakeToken } },
    });
    expect(created.status).toBe(201);
    expect(JSON.stringify(created.body)).not.toContain(fakeToken);
    expect(created.body.data.discord_token).toMatchObject({
      configured: true,
      masked: '••••••••9876',
      env_name: 'MOHO_BOT_SIDE_DISCORD_TOKEN',
      stored_in: '<DATA_DIR>/.env.local',
      overridden_by_process_env: false,
      applies: 'config-hot-reload-or-restart',
    });
    const yaml = await fs.readFile(path.join(botsDir, 'side.yaml'), 'utf8');
    expect(yaml).not.toContain(fakeToken);
    expect(yaml).not.toContain('discord_token');
    const envFile = path.join(root, 'data', '.env.local');
    expect(await fs.readFile(envFile, 'utf8')).toContain(`MOHO_BOT_SIDE_DISCORD_TOKEN=${fakeToken}`);
    expect((await fs.stat(envFile)).mode & 0o777).toBe(0o600);
    // List/get expose only the mask.
    const list = await call('GET', '/api/v1/bots', { deps });
    expect(JSON.stringify(list.body)).not.toContain(fakeToken);
    expect(list.body.data.bots[0].discord_token).toMatchObject({
      configured: true, masked: '••••••••9876', source: 'env-file',
    });
    // Token-only update rotates it; config.discord.token shape also works.
    const updated = await call('PUT', '/api/v1/bots/by-id', {
      deps,
      body: { bot_id: 'side', config: { discord: { token: 'fake-discord-token-5432' } } },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.discord_token).toMatchObject({ masked: '••••••••5432' });
    expect(updated.body.data.note).toContain('hot-reload');
    expect(await fs.readFile(envFile, 'utf8')).not.toContain(fakeToken);
    expect(await fs.readFile(path.join(botsDir, 'side.yaml'), 'utf8')).not.toContain('fake-discord-token');
    // Paste error: 400, previous token untouched.
    const bad = await call('PUT', '/api/v1/bots/by-id', {
      deps, body: { bot_id: 'side', config: { discord_token: 'two words' } },
    });
    expect(bad.status).toBe(400);
    expect(await fs.readFile(envFile, 'utf8')).toContain('fake-discord-token-5432');
    // Clear removes the env entry.
    const cleared = await call('PUT', '/api/v1/bots/by-id', {
      deps, body: { bot_id: 'side', config: { discord_token: null } },
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.discord_token).toMatchObject({ configured: false, masked: null });
    expect(await fs.readFile(envFile, 'utf8')).not.toContain('MOHO_BOT_SIDE_DISCORD_TOKEN=');
  });

  it('token write rolls back when bot creation fails; process env override is reported', async () => {
    await writeBotFile('side', 'id: side\nname: Side\nenabled: true\nadapter: discord\n');
    const deps = depsWithRoot([]);
    const dup = await call('POST', '/api/v1/bots', {
      deps, body: { id: 'side', type: 'discord', config: { discord_token: 'fake-discord-token-9876' } },
    });
    expect(dup.status).toBe(409);
    const envText = await fs.readFile(path.join(root, 'data', '.env.local'), 'utf8').catch(() => '');
    expect(envText).not.toContain('fake-discord-token-9876');

    const overridden = depsWithRoot([]);
    overridden.env = { MOHO_BOT_SIDE_DISCORD_TOKEN: 'process-token-1111' };
    const res = await call('PUT', '/api/v1/bots/by-id', {
      deps: overridden, body: { bot_id: 'side', config: { discord_token: 'fake-discord-token-9876' } },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.discord_token).toMatchObject({
      masked: '••••••••9876',
      overridden_by_process_env: true,
      applies: 'restart-required-process-env-override',
    });
    expect(JSON.stringify(res.body)).not.toContain('process-token-1111');
    // Effective status still shows the process-env mask.
    const list = await call('GET', '/api/v1/bots', { deps: overridden });
    expect(list.body.data.bots[0].discord_token).toMatchObject({
      masked: '••••••••1111', source: 'process-env',
    });
  });

  it('update merges into the config file and delete removes it', async () => {
    await writeBotFile('main', 'id: main\nname: Old\nenabled: true\nadapter: discord\n');
    const deps = depsWithRoot([]);
    const updated = await call('PUT', '/api/v1/bots/by-id', {
      deps, body: { bot_id: 'main', config: { name: 'New' } },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ updated: true, persisted: true, runtime: 'not-loaded' });
    expect(await fs.readFile(path.join(botsDir, 'main.yaml'), 'utf8')).toContain('name: New');

    const deleted = await call('DELETE', '/api/v1/bots/{bot_id}', { deps, params: { bot_id: 'main' } });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toMatchObject({ deleted: true, stopped_runtime: false });
    await expect(fs.readFile(path.join(botsDir, 'main.yaml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await call('DELETE', '/api/v1/bots/{bot_id}', { deps, params: { bot_id: 'main' } })).status).toBe(404);
  });

  it('exposes knowledge switch state and toggles it via config update', async () => {
    await writeBotFile('main', 'id: main\nname: Main\nenabled: true\nadapter: discord\n');
    const deps = depsWithRoot([]);
    // Default off, visible, character unset.
    let list = await call('GET', '/api/v1/bots', { deps });
    expect(list.body.data.bots[0].knowledge).toEqual({ enabled: false, character_id: null });

    const on = await call('PUT', '/api/v1/bots/by-id', {
      deps, body: { bot_id: 'main', config: { knowledge: { enabled: true, characterId: 'luotianyi' } } },
    });
    expect(on.status).toBe(200);
    list = await call('GET', '/api/v1/bots', { deps });
    expect(list.body.data.bots[0].knowledge).toEqual({ enabled: true, character_id: 'luotianyi' });
    const yaml = await fs.readFile(path.join(botsDir, 'main.yaml'), 'utf8');
    expect(yaml).toContain('enabled: true');
    expect(yaml).toContain('characterId: luotianyi');

    // Empty characterId clears the optional field; enabled flips back off
    // without dropping the rest of the knowledge block.
    const off = await call('PUT', '/api/v1/bots/by-id', {
      deps, body: { bot_id: 'main', config: { knowledge: { enabled: false, characterId: '' } } },
    });
    expect(off.status).toBe(200);
    list = await call('GET', '/api/v1/bots', { deps });
    expect(list.body.data.bots[0].knowledge).toEqual({ enabled: false, character_id: null });
    expect(await fs.readFile(path.join(botsDir, 'main.yaml'), 'utf8')).not.toContain('characterId');
  });

  it('snapshot-only bot reports knowledge as null (unknown, not fake-off)', async () => {
    const deps = depsWith([snapshot()]);
    const list = await call('GET', '/api/v1/bots', { deps });
    expect(list.body.data.bots[0].knowledge).toBeNull();
  });

  it('disable stops the running bot via the facade and persists enabled=false', async () => {
    await writeBotFile('main', 'id: main\nname: Main\nenabled: true\nadapter: discord\n');
    const bots = [snapshot()];
    const setEnabled = vi.fn(async (_botId: string, enabled: boolean) => {
      bots[0] = snapshot({ running: enabled, gateway: { connected: enabled, ping: -1, reconnects: 0 } });
      return true;
    });
    const deps = depsWithRoot(bots, { setEnabled });
    const res = await call('PATCH', '/api/v1/bots/{bot_id}/enabled', {
      deps, params: { bot_id: 'main' }, body: { enabled: false },
    });
    expect(res.status).toBe(200);
    expect(setEnabled).toHaveBeenCalledWith('main', false);
    expect(res.body.data).toMatchObject({
      enabled: false, changed: true, persisted: true, runtime: 'stopped',
      applied_via: 'runtime+config-file',
    });
    expect(await fs.readFile(path.join(botsDir, 'main.yaml'), 'utf8')).toContain('enabled: false');

    // Disabled bot stays listed (config-merged) so it can be re-enabled.
    const list = await call('GET', '/api/v1/bots', { deps });
    expect(list.body.data.bots[0]).toMatchObject({ id: 'main', running: false, enabled: false });
  });

  it('enable a config-only disabled bot persists and states hot-reload/restart', async () => {
    await writeBotFile('side', 'id: side\nname: Side\nenabled: false\nadapter: discord\n');
    const deps = depsWithRoot([]);
    const res = await call('PATCH', '/api/v1/bots/enabled', { deps, body: { bot_id: 'side', enabled: true } });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      enabled: true, changed: true, persisted: true, runtime: 'not-loaded',
      applied_via: 'config-file-hot-reload-or-restart',
    });
    expect(await fs.readFile(path.join(botsDir, 'side.yaml'), 'utf8')).toContain('enabled: true');
    expect((await call('PATCH', '/api/v1/bots/enabled', { deps, body: { bot_id: 'ghost', enabled: true } })).status).toBe(404);
  });

  it('delete a running bot stops it first; without stop capability it refuses', async () => {
    await writeBotFile('main', 'id: main\nname: Main\nenabled: true\nadapter: discord\n');
    const bots = [snapshot()];
    const setEnabled = vi.fn(async () => true);
    const deps = depsWithRoot(bots, { setEnabled });
    const res = await call('DELETE', '/api/v1/bots/by-id', { deps, query: { bot_id: 'main', cleanup: 'sessions' } });
    expect(res.status).toBe(200);
    expect(setEnabled).toHaveBeenCalledWith('main', false);
    expect(res.body.data).toMatchObject({ deleted: true, stopped_runtime: true });
    expect(res.body.data.cleanup).toMatchObject({ requested: ['sessions'], performed: false });
    await expect(fs.readFile(path.join(botsDir, 'main.yaml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    await writeBotFile('main', 'id: main\nname: Main\nenabled: true\nadapter: discord\n');
    const noStop = depsWithRoot([snapshot()]);
    const refused = await call('DELETE', '/api/v1/bots/by-id', { deps: noStop, query: { bot_id: 'main' } });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain('running');
    expect(await fs.readFile(path.join(botsDir, 'main.yaml'), 'utf8')).toContain('id: main');
  });

  it('update with enabled flip stops the runtime immediately', async () => {
    await writeBotFile('main', 'id: main\nname: Main\nenabled: true\nadapter: discord\n');
    const setEnabled = vi.fn(async () => true);
    const deps = depsWithRoot([snapshot()], { setEnabled });
    const res = await call('PUT', '/api/v1/bots/{bot_id}', {
      deps, params: { bot_id: 'main' }, body: { config: { enabled: false } },
    });
    expect(res.status).toBe(200);
    expect(setEnabled).toHaveBeenCalledWith('main', false);
    expect(res.body.data.runtime).toBe('stopped');
    expect(await fs.readFile(path.join(botsDir, 'main.yaml'), 'utf8')).toContain('enabled: false');
  });

  it('projects per-bot feature switches and persists dashboard toggles', async () => {
    await writeBotFile('main', 'id: main\nname: Main\nenabled: true\nadapter: discord\nemotion:\n  enabled: true\n');
    const deps = depsWithRoot([snapshot()]);
    const list = await call('GET', '/api/v1/bots', { deps });
    const features = list.body.data.bots[0].features as Rec[];
    const byKey = new Map(features.map((f) => [f.key, f]));
    expect(byKey.get('emotion.enabled')).toMatchObject({ enabled: true, explicit: true, default: false });
    expect(byKey.get('songs.enabled')).toMatchObject({ enabled: true, explicit: false, default: true });
    expect(byKey.get('admin.enabled')).toMatchObject({ enabled: false, configOnly: true });

    const toggled = await call('PUT', '/api/v1/bots/{bot_id}', {
      deps, params: { bot_id: 'main' },
      body: { social: { talkGovernor: { governRoomQuestions: true } } },
    });
    expect(toggled.status).toBe(200);
    const after = await call('GET', '/api/v1/bots', { deps });
    const afterByKey = new Map((after.body.data.bots[0].features as Rec[]).map((f) => [f.key, f]));
    expect(afterByKey.get('social.talkGovernor.governRoomQuestions'))
      .toMatchObject({ enabled: true, explicit: true });
    // Untouched explicit settings survive the nested patch.
    expect(afterByKey.get('emotion.enabled')).toMatchObject({ enabled: true, explicit: true });
  });
});
