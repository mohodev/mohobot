import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// registry.ts 由框架包提供，尚未落地；defineRoute 在测试里是恒等函数。
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './plugins.js';
import { BotControlFacade } from '../../bot-control.js';
import { ExtensionsControlFacade } from '../../extensions-control.js';
import { createRegistries } from '../../../core/registries.js';
import type { BotSnapshot } from '../../../bot/runtime.js';
import type { ConfigKv } from './config-store.js';

type Rec = Record<string, any>;

class FakeKv implements ConfigKv {
  readonly rows = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    const value = this.rows.get(key);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }
  async save<T>(key: string, value: T): Promise<void> {
    this.rows.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<void> {
    this.rows.delete(key);
  }
  async query<T>(filter: { prefix?: string }): Promise<Array<{ key: string; value: T }>> {
    return [...this.rows.entries()]
      .filter(([key]) => !filter.prefix || key.startsWith(filter.prefix))
      .map(([key, value]) => ({ key, value: structuredClone(value) as T }));
  }
}

let rootDir: string;

async function writePlugin(id: string, manifest: Rec, extra: Record<string, string> = {}): Promise<void> {
  const dir = path.join(rootDir, 'plugins', id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2));
  for (const [name, content] of Object.entries(extra)) {
    await fs.writeFile(path.join(dir, name), content);
  }
}

function snapshot(plugins: BotSnapshot['plugins']): BotSnapshot {
  return {
    id: 'main',
    name: 'Main Bot',
    running: true,
    adapter: 'discord',
    model: 'mock-model',
    provider: 'mock',
    gateway: { connected: true, ping: 42, reconnects: 0 },
    sessions: 0,
    plugins,
    pipeline: { handled: 0, replied: 0, skipped: 0, aiFailures: 0, rateLimited: 0 },
  } as BotSnapshot;
}

function route(method: string, pathName: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === pathName);
  if (!found) throw new Error(`route not registered: ${method} ${pathName}`);
  return found;
}

async function call(method: string, pathName: string, ctx: Rec): Promise<Rec> {
  return route(method, pathName).handler({ params: {}, query: {}, body: {}, principal: { id: 'admin-1' }, ...ctx });
}

interface Fixture {
  deps: Rec;
  kv: FakeKv;
  reloadPlugin: ReturnType<typeof vi.fn>;
}

function fixture(
  bots: BotSnapshot[] = [snapshot([{ id: 'ping', state: 'loaded', errors: 0 }])],
  overrides: Rec = {},
): Fixture {
  const kv = new FakeKv();
  const reloadPlugin = vi.fn(async () => true);
  const registries = createRegistries();
  registries.providers.register('demo-provider', (() => ({})) as never, {
    source: 'plugin:main:ping',
    description: 'demo',
  });
  const botControl = new BotControlFacade({
    snapshots: () => bots,
    restart: async () => true,
    reloadPlugin,
  });
  const deps: Rec = {
    opts: {
      rootDir,
      storage: kv,
      snapshots: () => bots,
      botControl,
      extensions: new ExtensionsControlFacade(registries),
    },
    ...overrides,
  };
  return { deps, kv, reloadPlugin };
}

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-plugins-'));
  await writePlugin('ping', {
    name: 'ping', version: '1.0.0', description: 'Ping plugin', author: 'mohobot',
    enabled: true, priority: 100, config: { reply: 'pong', count: 3, ratio: 0.5, loud: true, tags: ['a'] },
  }, { 'README.md': '# Ping\n' });
  await writePlugin('devtools', {
    name: 'devtools', version: '1.0.0', description: 'Dev tools', enabled: false, config: { replyLimit: 1500 },
  });
  await writePlugin('broken', { name: 'broken', version: '0.1.0' });
  await fs.writeFile(path.join(rootDir, 'plugins', 'broken', 'plugin.json'), '{not json');
});

afterEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe('v1 plugins domain', () => {
  it('registers the generated-client plugin surface except upload install and plugin views', () => {
    const keys = (routes as unknown as Rec[]).map((r) => `${r.method} ${r.path}`);
    for (const expected of [
      'GET /api/v1/plugins', 'GET /api/v1/plugins/by-id', 'DELETE /api/v1/plugins/by-id',
      'GET /api/v1/plugins/config', 'PUT /api/v1/plugins/config', 'GET /api/v1/plugins/config/schema',
      'GET /api/v1/plugins/config-files', 'POST /api/v1/plugins/config-files', 'DELETE /api/v1/plugins/config-files',
      'GET /api/v1/plugins/readme', 'GET /api/v1/plugins/changelog',
      'POST /api/v1/plugins/reload', 'PATCH /api/v1/plugins/enabled',
      'GET /api/v1/plugins/{plugin_id}', 'DELETE /api/v1/plugins/{plugin_id}',
      'GET /api/v1/plugins/{plugin_id}/config', 'PUT /api/v1/plugins/{plugin_id}/config',
      'PUT /api/v1/plugins/{plugin_id}/log-level', 'GET /api/v1/plugins/{plugin_id}/config/schema',
      'GET /api/v1/plugins/{plugin_id}/config-files/{config_key}',
      'POST /api/v1/plugins/{plugin_id}/config-files/{config_key}',
      'DELETE /api/v1/plugins/{plugin_id}/config-files',
      'GET /api/v1/plugins/{plugin_id}/readme', 'GET /api/v1/plugins/{plugin_id}/changelog',
      'POST /api/v1/plugins/{plugin_id}/reload', 'POST /api/v1/plugins/{plugin_id}/source',
      'PATCH /api/v1/plugins/{plugin_id}/enabled', 'POST /api/v1/plugins/{plugin_id}/update',
      'POST /api/v1/plugins/update', 'POST /api/v1/plugins/version-support/check',
      'POST /api/v1/plugins/validate/repo',
      'GET /api/v1/plugins/failed', 'DELETE /api/v1/plugins/failed/{plugin_id}',
      'POST /api/v1/plugins/failed/{plugin_id}/reload',
      'POST /api/v1/plugins/install/github', 'POST /api/v1/plugins/install/git',
      'POST /api/v1/plugins/install/url',
      'GET /api/v1/plugins/market', 'GET /api/v1/plugins/market/categories',
      'GET /api/v1/plugin-sources', 'POST /api/v1/plugin-sources', 'PUT /api/v1/plugin-sources',
      'DELETE /api/v1/plugin-sources/{source_id}', 'DELETE /api/v1/plugin-sources/by-id',
    ]) {
      expect(keys).toContain(expected);
    }
    // Upload install belongs to another package; views/extensions too.
    expect(keys).not.toContain('POST /api/v1/plugins/install/upload');
    expect(keys.some((k) => k.includes('/views') || k.includes('/extensions/'))).toBe(false);
  });

  it('permissions and confirmation+risk follow the frozen contract', () => {
    expect(route('GET', '/api/v1/plugins')).toMatchObject({
      permission: 'plugin.read', risk: 'read', confirmation: false, status: 'real',
    });
    expect(route('POST', '/api/v1/plugins/reload')).toMatchObject({
      permission: 'plugins.write', risk: 'impact', confirmation: true,
    });
    expect(route('DELETE', '/api/v1/plugins/by-id')).toMatchObject({
      permission: 'plugins.write', risk: 'dangerous', confirmation: true, status: 'degraded',
    });
    expect(route('PATCH', '/api/v1/plugins/enabled')).toMatchObject({
      permission: 'plugins.write', confirmation: true,
    });
    expect(route('GET', '/api/v1/plugins/market')).toMatchObject({ status: 'degraded' });
  });

  it('lists installed plugins from disk merged with live snapshot and registry state', async () => {
    const { deps } = fixture();
    const res = await call('GET', '/api/v1/plugins', { deps });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    const list = res.body.data as Rec[];
    expect(Array.isArray(list)).toBe(true);
    const ping = list.find((p) => p.name === 'ping')!;
    expect(ping).toMatchObject({
      version: '1.0.0', author: 'mohobot', desc: 'Ping plugin',
      activated: true, enabled: true, reserved: true, state: 'loaded',
      updates_enabled: false, has_update: false,
    });
    expect(ping.bots).toEqual([{ bot_id: 'main', state: 'loaded', errors: 0 }]);
    expect(ping.extensions.providers).toEqual(['demo-provider']);
    const devtools = list.find((p) => p.name === 'devtools')!;
    expect(devtools).toMatchObject({ activated: false, enabled: false, state: 'not_loaded' });
    expect(devtools.mohobot.manifest_enabled).toBe(false);
    const broken = list.find((p) => p.name === 'broken')!;
    expect(broken.state).toBe('failed');
    expect(broken.error).toBeTruthy();

    const enabledOnly = await call('GET', '/api/v1/plugins', { deps, query: { enabled: 'true' } });
    expect((enabledOnly.body.data as Rec[]).map((p) => p.name)).toContain('ping');
    expect((enabledOnly.body.data as Rec[]).map((p) => p.name)).not.toContain('devtools');
  });

  it('detail by query and by path; missing id 400, unknown 404, traversal 400', async () => {
    const { deps } = fixture();
    const byId = await call('GET', '/api/v1/plugins/by-id', { deps, query: { plugin_id: 'ping' } });
    expect(byId.body.data.name).toBe('ping');
    const byPath = await call('GET', '/api/v1/plugins/{plugin_id}', { deps, params: { plugin_id: 'ping' } });
    expect(byPath.body.data.name).toBe('ping');
    expect((await call('GET', '/api/v1/plugins/by-id', { deps })).status).toBe(400);
    expect((await call('GET', '/api/v1/plugins/by-id', { deps, query: { plugin_id: 'nope' } })).status).toBe(404);
    expect((await call('GET', '/api/v1/plugins/{plugin_id}', { deps, params: { plugin_id: '../etc' } })).status).toBe(400);
  });

  it('failed list reports manifest failures in dashboard dict shape', async () => {
    const { deps } = fixture();
    const res = await call('GET', '/api/v1/plugins/failed', { deps });
    expect(res.body.data.broken).toMatchObject({ name: 'broken', reserved: true });
    expect(res.body.data.broken.error).toBeTruthy();
    expect(res.body.data.ping).toBeUndefined();
  });

  it('reload goes through the bot-control facade for loaded plugins only', async () => {
    const { deps, reloadPlugin } = fixture();
    const res = await call('POST', '/api/v1/plugins/reload', { deps, body: { plugin_id: 'ping' } });
    expect(res.status).toBe(200);
    expect(res.body.data.reloaded_bots).toEqual(['main']);
    expect(reloadPlugin).toHaveBeenCalledWith('main', 'ping');

    // Not loaded in any bot: explicit 409, no fake success.
    const notLoaded = await call('POST', '/api/v1/plugins/{plugin_id}/reload', { deps, params: { plugin_id: 'devtools' } });
    expect(notLoaded.status).toBe(409);
    expect(notLoaded.body.status).toBe('error');
    expect((await call('POST', '/api/v1/plugins/reload', { deps, body: { plugin_id: 'nope' } })).status).toBe(404);

    const failing = fixture([snapshot([{ id: 'ping', state: 'loaded', errors: 0 }])]);
    failing.reloadPlugin.mockResolvedValue(false);
    const failed = await call('POST', '/api/v1/plugins/reload', { deps: failing.deps, body: { plugin_id: 'ping' } });
    expect(failed.status).toBe(502);
    expect(failed.body.data.failures).toEqual([{ bot_id: 'main', error: 'plugin_reload_failed' }]);
  });

  it('reload uses injected reloadPlugin capability for not-loaded plugins', async () => {
    const injected = vi.fn(async () => true);
    const { deps } = fixture([snapshot([])], { reloadPlugin: injected });
    const res = await call('POST', '/api/v1/plugins/failed/{plugin_id}/reload', { deps, params: { plugin_id: 'broken' } });
    expect(res.status).toBe(200);
    expect(injected).toHaveBeenCalledWith('broken');
  });

  it('disable persists deny list via config domain and honestly requires restart', async () => {
    const { deps } = fixture();
    const res = await call('PATCH', '/api/v1/plugins/enabled', { deps, body: { plugin_id: 'ping', enabled: false } });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ enabled: false, persisted: true, restart_required: true, live_applied: false });
    expect(res.body.message).toContain('restart');
    // Written back to the loader's local override file.
    const yaml = await fs.readFile(path.join(rootDir, 'data', 'config', 'global.local.yaml'), 'utf8');
    expect(yaml).toContain('deny');
    expect(yaml).toContain('ping');
    // List now reports enabled=false but activated stays truthfully true.
    const list = await call('GET', '/api/v1/plugins', { deps });
    const ping = (list.body.data as Rec[]).find((p) => p.name === 'ping')!;
    expect(ping.enabled).toBe(false);
    expect(ping.activated).toBe(true);
    expect(ping.mohobot.denied_by_config).toBe(true);

    const enable = await call('PATCH', '/api/v1/plugins/{plugin_id}/enabled', {
      deps, params: { plugin_id: 'ping' }, body: { enabled: true },
    });
    expect(enable.status).toBe(200);
    const after = await call('GET', '/api/v1/plugins', { deps });
    expect((after.body.data as Rec[]).find((p) => p.name === 'ping')!.enabled).toBe(true);
  });

  it('enable/disable validation: manifest-disabled 409, bad body 400, unknown 404', async () => {
    const { deps } = fixture();
    const manifestDisabled = await call('PATCH', '/api/v1/plugins/enabled', { deps, body: { plugin_id: 'devtools', enabled: true } });
    expect(manifestDisabled.status).toBe(409);
    expect(manifestDisabled.body.message).toContain('manifest');
    expect((await call('PATCH', '/api/v1/plugins/enabled', { deps, body: { plugin_id: 'ping', enabled: 'yes' } })).status).toBe(400);
    expect((await call('PATCH', '/api/v1/plugins/enabled', { deps, body: { plugin_id: 'nope', enabled: true } })).status).toBe(404);
  });

  it('enable/disable uses injected live capability when wired', async () => {
    const setPluginEnabled = vi.fn(async () => true);
    const { deps } = fixture(undefined, { setPluginEnabled });
    const res = await call('PATCH', '/api/v1/plugins/enabled', { deps, body: { plugin_id: 'ping', enabled: false } });
    expect(res.body.data).toMatchObject({ live_applied: true, restart_required: false });
    expect(setPluginEnabled).toHaveBeenCalledWith('ping', false);
  });

  it('plugin config: get derives metadata, save rewrites plugin.json and reloads', async () => {
    const { deps, reloadPlugin } = fixture();
    const got = await call('GET', '/api/v1/plugins/config', { deps, query: { plugin_id: 'ping' } });
    expect(got.body.data.config).toEqual({ reply: 'pong', count: 3, ratio: 0.5, loud: true, tags: ['a'] });
    expect(got.body.data.metadata.ping.type).toBe('object');
    expect(got.body.data.metadata.ping.items.reply.type).toBe('string');
    expect(got.body.data.metadata.ping.items.count.type).toBe('int');
    expect(got.body.data.metadata.ping.items.ratio.type).toBe('float');
    expect(got.body.data.metadata.ping.items.loud.type).toBe('bool');
    expect(got.body.data.metadata.ping.items.tags.type).toBe('list');
    expect(got.body.data.log_level).toBeNull();

    const schema = await call('GET', '/api/v1/plugins/{plugin_id}/config/schema', { deps, params: { plugin_id: 'ping' } });
    expect(schema.body.data.ping.items.reply.type).toBe('string');

    const saved = await call('PUT', '/api/v1/plugins/config', {
      deps, body: { plugin_id: 'ping', config: { reply: 'pang', count: 1 } },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ saved: true, applied: true, reloaded_bots: ['main'] });
    expect(reloadPlugin).toHaveBeenCalledWith('main', 'ping');
    const manifest = JSON.parse(await fs.readFile(path.join(rootDir, 'plugins', 'ping', 'plugin.json'), 'utf8'));
    expect(manifest.config).toEqual({ reply: 'pang', count: 1 });
    expect(manifest.version).toBe('1.0.0'); // other manifest fields preserved
    expect(manifest.author).toBe('mohobot');

    expect((await call('PUT', '/api/v1/plugins/config', { deps, body: { plugin_id: 'ping', config: 'x' } })).status).toBe(400);
    expect((await call('GET', '/api/v1/plugins/config', { deps, query: { plugin_id: 'nope' } })).status).toBe(404);
  });

  it('plugin config save reports saved-but-not-applied when reload fails', async () => {
    const failing = fixture();
    failing.reloadPlugin.mockResolvedValue(false);
    const res = await call('PUT', '/api/v1/plugins/{plugin_id}/config', {
      deps: failing.deps, params: { plugin_id: 'ping' }, body: { reply: 'pang' },
    });
    expect(res.status).toBe(502);
    expect(res.body.data).toMatchObject({ saved: true, applied: false });
    const manifest = JSON.parse(await fs.readFile(path.join(rootDir, 'plugins', 'ping', 'plugin.json'), 'utf8'));
    expect(manifest.config).toEqual({ reply: 'pang' });
  });

  it('readme/changelog read real files, empty content when absent', async () => {
    const { deps } = fixture();
    const readme = await call('GET', '/api/v1/plugins/readme', { deps, query: { plugin_id: 'ping' } });
    expect(readme.body.data.content).toContain('# Ping');
    const changelog = await call('GET', '/api/v1/plugins/{plugin_id}/changelog', { deps, params: { plugin_id: 'ping' } });
    expect(changelog.body.data).toEqual({ content: '' });
    expect((await call('GET', '/api/v1/plugins/readme', { deps, query: { plugin_id: 'nope' } })).status).toBe(404);
  });

  it('market/sources are degraded empty states; install/update/uninstall never fake success', async () => {
    const { deps } = fixture();
    const market = await call('GET', '/api/v1/plugins/market', { deps });
    expect(market.status).toBe(200);
    expect(market.body.data).toEqual([]);
    expect((await call('GET', '/api/v1/plugins/market/categories', { deps })).body.data).toEqual([]);
    expect((await call('GET', '/api/v1/plugin-sources', { deps })).body.data).toEqual({ sources: [] });

    for (const [method, pathName, ctx] of [
      ['POST', '/api/v1/plugins/install/github', { body: { repository: 'a/b' } }],
      ['POST', '/api/v1/plugins/install/git', { body: { repository: 'https://example.com/a.git' } }],
      ['POST', '/api/v1/plugins/install/url', { body: { url: 'https://example.com/a.zip' } }],
      ['POST', '/api/v1/plugins/validate/repo', { body: { url: 'https://example.com/a' } }],
      ['POST', '/api/v1/plugins/update', { body: { plugin_id: 'ping' } }],
      ['POST', '/api/v1/plugin-sources', { body: { url: 'https://example.com' } }],
      ['PUT', '/api/v1/plugin-sources', { body: { sources: [] } }],
    ] as const) {
      const res = await call(method, pathName, { deps, ...ctx });
      expect(res.status, `${method} ${pathName}`).toBe(409);
      expect(res.body.status).toBe('error');
    }

    const uninstall = await call('DELETE', '/api/v1/plugins/by-id', { deps, query: { plugin_id: 'ping' } });
    expect(uninstall.status).toBe(409);
    expect(uninstall.body.message).toContain('bundled');
    expect((await call('DELETE', '/api/v1/plugins/{plugin_id}', { deps, params: { plugin_id: 'nope' } })).status).toBe(404);
    const update = await call('POST', '/api/v1/plugins/{plugin_id}/update', { deps, params: { plugin_id: 'ping' } });
    expect(update.status).toBe(409);
    const logLevel = await call('PUT', '/api/v1/plugins/{plugin_id}/log-level', {
      deps, params: { plugin_id: 'ping' }, body: { level: 'DEBUG' },
    });
    expect(logLevel.status).toBe(409);
  });

  it('config-files list is a real empty list; upload/delete degraded', async () => {
    const { deps } = fixture();
    const list = await call('GET', '/api/v1/plugins/config-files', { deps, query: { plugin_id: 'ping', config_key: 'x' } });
    expect(list.body.data).toEqual([]);
    expect((await call('POST', '/api/v1/plugins/config-files', { deps, query: { plugin_id: 'ping', config_key: 'x' } })).status).toBe(409);
    expect((await call('DELETE', '/api/v1/plugins/{plugin_id}/config-files', { deps, params: { plugin_id: 'ping' }, body: { path: 'x' } })).status).toBe(409);
  });

  it('works with no bots and no config store: disk list, writes 409', async () => {
    const deps: Rec = { opts: { rootDir, snapshots: () => [] } };
    const list = await call('GET', '/api/v1/plugins', { deps });
    expect((list.body.data as Rec[]).map((p) => p.name)).toEqual(['broken', 'devtools', 'ping']);
    expect((list.body.data as Rec[]).every((p) => p.activated === false)).toBe(true);
    const disable = await call('PATCH', '/api/v1/plugins/enabled', { deps, body: { plugin_id: 'ping', enabled: false } });
    expect(disable.status).toBe(409);
    const reload = await call('POST', '/api/v1/plugins/reload', { deps, body: { plugin_id: 'ping' } });
    expect(reload.status).toBe(409);
  });
});
