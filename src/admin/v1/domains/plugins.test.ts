import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// registry.ts 由框架包提供，尚未落地；defineRoute 在测试里是恒等函数。
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './plugins.js';
import { BotControlFacade } from '../../bot-control.js';
import { ExtensionsControlFacade } from '../../extensions-control.js';
import { createRegistries } from '../../../core/registries.js';
import type { BotSnapshot } from '../../../bot/runtime.js';
import type { ConfigKv } from './config-store.js';
import { applyPluginLogLevels, getPluginLogLevel } from '../../../core/logger.js';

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
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
}

/** Uploaded plugin under <rootDir>/data/plugins-installed/<id>. */
async function writeInstalled(id: string, manifest: Rec, extra: Record<string, string> = {}): Promise<string> {
  const dir = path.join(rootDir, 'data', 'plugins-installed', id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2));
  for (const [name, content] of Object.entries(extra)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  return dir;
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

// --- zip fixture + SSRF fetch seam for remote install tests ---------------

const ZIP_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function zipCrc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = ZIP_CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function buildZip(entries: Array<{ name: string; data?: string }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.from(entry.data ?? '');
    const compressed = deflateRawSync(raw);
    const crc = zipCrc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
function remotePluginZip(id: string, version: string, wrapper = ''): Buffer {
  const prefix = wrapper ? `${wrapper}/` : '';
  return buildZip([
    { name: `${prefix}plugin.json`, data: JSON.stringify({ name: id, version, main: 'index.ts', description: 'remote' }) },
    { name: `${prefix}index.ts`, data: `export default { name: '${id}', version: '${version}' };\n` },
  ]);
}

interface FetchSeam {
  calls: string[];
  pluginUrlFetch: Rec;
}
/** Mock https fetcher: public DNS by default, handler decides responses. */
function fetchSeam(
  handler: (url: URL) => { status: number; headers?: Rec; body?: Buffer | string },
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
): FetchSeam {
  const calls: string[] = [];
  return {
    calls,
    pluginUrlFetch: {
      lookup: lookupImpl ?? (async () => [{ address: '93.184.216.34', family: 4 }]),
      request: async (url: URL) => {
        calls.push(url.href);
        const res = handler(url);
        const body = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body ?? '');
        return {
          status: res.status,
          headers: res.headers ?? {},
          body: (async function* () { yield body; })(),
        };
      },
    },
  };
}
const zipSeam = (zip: Buffer) => fetchSeam(() => ({ status: 200, body: zip }));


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
    // Uninstall is real for uploaded plugins (dangerous + confirmation);
    // bundled plugins still get an explicit 409 from the handler.
    expect(route('DELETE', '/api/v1/plugins/by-id')).toMatchObject({
      permission: 'plugins.write', risk: 'dangerous', confirmation: true, status: 'real',
    });
    expect(route('PATCH', '/api/v1/plugins/enabled')).toMatchObject({ status: 'real' });
    expect(route('PATCH', '/api/v1/plugins/enabled')).toMatchObject({
      permission: 'plugins.write', confirmation: true,
    });
    expect(route('GET', '/api/v1/plugins/market')).toMatchObject({ status: 'degraded' });
    expect(route('POST', '/api/v1/plugins/install/url')).toMatchObject({
      permission: 'plugins.write', risk: 'dangerous', confirmation: true, status: 'real',
    });
    expect(route('POST', '/api/v1/plugins/install/github')).toMatchObject({ status: 'real' });
    expect(route('POST', '/api/v1/plugins/install/git')).toMatchObject({
      permission: 'plugins.write', risk: 'dangerous', confirmation: true, status: 'real',
    });
    expect(route('POST', '/api/v1/plugins/{plugin_id}/update')).toMatchObject({
      risk: 'dangerous', confirmation: true, status: 'real',
    });
    // Exactly these seven stay degraded, each with an explicit
    // blocker: market/categories + plugin-sources list are the
    // always-empty catalogue (no MohoBot market/index; AstrBot market
    // plugins are Python-incompatible), and source writes would store
    // state nothing fetches. Labelling the empty reads `real` was
    // inflated (2026-12-13 honesty reclassification).
    const degraded = (routes as unknown as Rec[])
      .filter((r) => r.status === 'degraded')
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    expect(degraded).toEqual([
      'DELETE /api/v1/plugin-sources/by-id',
      'DELETE /api/v1/plugin-sources/{source_id}',
      'GET /api/v1/plugin-sources',
      'GET /api/v1/plugins/market',
      'GET /api/v1/plugins/market/categories',
      'POST /api/v1/plugin-sources',
      'PUT /api/v1/plugin-sources',
    ]);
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

  it('bundled uninstall still 409s; market/remote/update live in their own describe', async () => {
    const { deps } = fixture();
    const uninstall = await call('DELETE', '/api/v1/plugins/by-id', { deps, query: { plugin_id: 'ping' } });
    expect(uninstall.status).toBe(409);
    expect(uninstall.body.message).toContain('bundled');
    expect((await call('DELETE', '/api/v1/plugins/{plugin_id}', { deps, params: { plugin_id: 'nope' } })).status).toBe(404);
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

describe('v1 plugins domain: installed (uploaded) plugins', () => {
  it('lists installed plugins with pages/views, non-reserved, upload source', async () => {
    await writeInstalled('demo-up', {
      name: 'demo-up', version: '2.0.0', description: 'Uploaded demo', author: 'someone',
      pages: [{ name: 'demo', title: 'Demo Page' }],
      config: { greeting: 'hi' },
    }, {
      'index.js': 'export default { name: "demo-up" };',
      'pages/demo/index.html': '<h1>demo</h1>',
      'views/extra/index.html': '<h1>extra</h1>',
      'README.md': '# Demo Up\n',
    });
    const { deps } = fixture([snapshot([
      { id: 'ping', state: 'loaded', errors: 0 },
      { id: 'demo-up', state: 'loaded', errors: 0 },
    ])]);
    const res = await call('GET', '/api/v1/plugins', { deps });
    const list = res.body.data as Rec[];
    const demo = list.find((p) => p.name === 'demo-up')!;
    expect(demo).toMatchObject({
      version: '2.0.0', author: 'someone', activated: true, enabled: true,
      reserved: false, state: 'loaded', updates_enabled: true,
      pages: ['demo', 'extra'],
    });
    expect(demo.views).toEqual([
      { name: 'demo', title: 'Demo Page' },
      { name: 'extra', title: 'extra' },
    ]);
    expect(demo.install_source).toEqual({ install_method: 'upload' });
    expect(demo.mohobot).toMatchObject({ source: 'installed', shadowed_installed_copy: false, on_disk: true });

    const ping = list.find((p) => p.name === 'ping')!;
    expect(ping).toMatchObject({ reserved: true, pages: [], views: [] });
    expect(ping.install_source).toEqual({ install_method: 'bundled' });
    expect(ping.mohobot.source).toBe('bundled');

    // include_reserved=false now actually filters bundled plugins out.
    const nonReserved = await call('GET', '/api/v1/plugins', { deps, query: { include_reserved: 'false' } });
    expect((nonReserved.body.data as Rec[]).map((p) => p.name)).toEqual(['demo-up']);

    // Detail/config/readme resolve against the installed directory.
    const detail = await call('GET', '/api/v1/plugins/{plugin_id}', { deps, params: { plugin_id: 'demo-up' } });
    expect(detail.body.data.pages).toEqual(['demo', 'extra']);
    const config = await call('GET', '/api/v1/plugins/config', { deps, query: { plugin_id: 'demo-up' } });
    expect(config.body.data.config).toEqual({ greeting: 'hi' });
    const readme = await call('GET', '/api/v1/plugins/readme', { deps, query: { plugin_id: 'demo-up' } });
    expect(readme.body.data.content).toContain('# Demo Up');
  });

  it('bundled entry shadows an installed copy in the list and blocks uninstall', async () => {
    const shadowDir = await writeInstalled('ping', { name: 'ping', version: '9.9.9' });
    const { deps } = fixture();
    const list = (await call('GET', '/api/v1/plugins', { deps })).body.data as Rec[];
    const ping = list.find((p) => p.name === 'ping')!;
    expect(ping.version).toBe('1.0.0'); // bundled manifest, not the upload
    expect(ping.reserved).toBe(true);
    expect(ping.mohobot).toMatchObject({ source: 'bundled', shadowed_installed_copy: true });

    const uninstall = await call('DELETE', '/api/v1/plugins/{plugin_id}', { deps, params: { plugin_id: 'ping' } });
    expect(uninstall.status).toBe(409);
    expect(uninstall.body.message).toContain('shadowed');
    // Nothing was deleted.
    await expect(fs.stat(shadowDir)).resolves.toBeTruthy();
    await expect(fs.stat(path.join(rootDir, 'plugins', 'ping'))).resolves.toBeTruthy();
  });

  it('uninstall deletes the installed directory after live unload', async () => {
    const dir = await writeInstalled('demo-up', { name: 'demo-up', version: '2.0.0' }, {
      'index.js': 'export default {};',
    });
    const bots = [snapshot([{ id: 'demo-up', state: 'loaded', errors: 0 }])];
    // Simulate production: live unload removes it from bot snapshots.
    const unloadPlugin = vi.fn(async () => {
      bots[0]!.plugins = [];
      return true;
    });
    const { deps } = fixture(bots, { unloadPlugin });
    const res = await call('DELETE', '/api/v1/plugins/by-id', { deps, query: { plugin_id: 'demo-up' } });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      plugin_id: 'demo-up', uninstalled: true, live_unloaded: true, restart_required: false,
    });
    expect(unloadPlugin).toHaveBeenCalledWith('demo-up');
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    const list = (await call('GET', '/api/v1/plugins', { deps })).body.data as Rec[];
    expect(list.map((p) => p.name)).not.toContain('demo-up');
    // Bundled tree untouched.
    await expect(fs.stat(path.join(rootDir, 'plugins', 'ping'))).resolves.toBeTruthy();
  });

  it('uninstall without live unload honestly requires restart when activated', async () => {
    const dir = await writeInstalled('demo-up', { name: 'demo-up', version: '2.0.0' });
    const { deps } = fixture([snapshot([{ id: 'demo-up', state: 'loaded', errors: 0 }])]);
    const res = await call('DELETE', '/api/v1/plugins/{plugin_id}', { deps, params: { plugin_id: 'demo-up' } });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ uninstalled: true, live_unloaded: false, restart_required: true });
    expect(res.body.message).toContain('restart');
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('uninstall cleans up a leftover deny entry so reinstall is not denied', async () => {
    await writeInstalled('demo-up', { name: 'demo-up', version: '2.0.0' });
    const { deps } = fixture([snapshot([])]);
    const disable = await call('PATCH', '/api/v1/plugins/enabled', {
      deps, body: { plugin_id: 'demo-up', enabled: false },
    });
    expect(disable.status).toBe(200);
    const res = await call('DELETE', '/api/v1/plugins/by-id', { deps, query: { plugin_id: 'demo-up' } });
    expect(res.status).toBe(200);
    expect(res.body.data.deny_removed).toBe(true);
    // Reinstall (same id) is enabled again.
    await writeInstalled('demo-up', { name: 'demo-up', version: '3.0.0' });
    const list = (await call('GET', '/api/v1/plugins', { deps })).body.data as Rec[];
    expect(list.find((p) => p.name === 'demo-up')).toMatchObject({ enabled: true, version: '3.0.0' });
  });

  it('enable/disable and reload work for installed plugins via live capabilities', async () => {
    await writeInstalled('demo-up', { name: 'demo-up', version: '2.0.0' });
    const setPluginEnabled = vi.fn(async () => true);
    const reloadPlugin = vi.fn(async () => true);
    const { deps } = fixture([snapshot([])], { setPluginEnabled, reloadPlugin });

    // Fresh upload, not loaded anywhere: reload loads it via the live cap.
    const reload = await call('POST', '/api/v1/plugins/reload', { deps, body: { plugin_id: 'demo-up' } });
    expect(reload.status).toBe(200);
    expect(reloadPlugin).toHaveBeenCalledWith('demo-up');

    const disable = await call('PATCH', '/api/v1/plugins/{plugin_id}/enabled', {
      deps, params: { plugin_id: 'demo-up' }, body: { enabled: false },
    });
    expect(disable.status).toBe(200);
    expect(disable.body.data).toMatchObject({ enabled: false, persisted: true, live_applied: true, restart_required: false });
    expect(setPluginEnabled).toHaveBeenCalledWith('demo-up', false);
    const list = (await call('GET', '/api/v1/plugins', { deps })).body.data as Rec[];
    expect(list.find((p) => p.name === 'demo-up')).toMatchObject({ enabled: false, reserved: false });

    // A denied plugin cannot be resurrected through reload.
    const deniedReload = await call('POST', '/api/v1/plugins/reload', { deps, body: { plugin_id: 'demo-up' } });
    expect(deniedReload.status).toBe(409);
    expect(deniedReload.body.message).toContain('deny');

    const enable = await call('PATCH', '/api/v1/plugins/enabled', {
      deps, body: { plugin_id: 'demo-up', enabled: true },
    });
    expect(enable.status).toBe(200);
    expect(setPluginEnabled).toHaveBeenCalledWith('demo-up', true);
  });

  it('config save writes the installed plugin.json; disabled plugins are not reloaded', async () => {
    const dir = await writeInstalled('demo-up', {
      name: 'demo-up', version: '2.0.0', config: { greeting: 'hi' },
    });
    const reloadPlugin = vi.fn(async () => true);
    const { deps } = fixture([snapshot([])], { reloadPlugin });
    const saved = await call('PUT', '/api/v1/plugins/config', {
      deps, body: { plugin_id: 'demo-up', config: { greeting: 'yo' } },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ saved: true, applied: true });
    const manifest = JSON.parse(await fs.readFile(path.join(dir, 'plugin.json'), 'utf8'));
    expect(manifest.config).toEqual({ greeting: 'yo' });
    expect(manifest.version).toBe('2.0.0');

    // Disable, then save: persisted but no reload attempt (no resurrection).
    await call('PATCH', '/api/v1/plugins/enabled', { deps, body: { plugin_id: 'demo-up', enabled: false } });
    reloadPlugin.mockClear();
    const savedDisabled = await call('PUT', '/api/v1/plugins/config', {
      deps, body: { plugin_id: 'demo-up', config: { greeting: 'later' } },
    });
    expect(savedDisabled.status).toBe(200);
    expect(savedDisabled.body.data).toMatchObject({ saved: true, applied: false, reload_skipped: 'plugin_disabled' });
    expect(reloadPlugin).not.toHaveBeenCalled();
  });

  it('failed installed plugin is listed as failed and non-reserved', async () => {
    const dir = await writeInstalled('broken-up', { name: 'broken-up', version: '0.1.0' });
    await fs.writeFile(path.join(dir, 'plugin.json'), '{not json');
    const { deps } = fixture([snapshot([])]);
    const failed = await call('GET', '/api/v1/plugins/failed', { deps });
    expect(failed.body.data['broken-up']).toMatchObject({ name: 'broken-up', reserved: false });
    expect(failed.body.data.broken).toMatchObject({ reserved: true });
    // And it can be uninstalled through the failed route.
    const res = await call('DELETE', '/api/v1/plugins/failed/{plugin_id}', {
      deps, params: { plugin_id: 'broken-up' },
    });
    expect(res.status).toBe(200);
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('v1 plugins domain: market / remote install / update / version / config-files', () => {
  it('market, categories and plugin-sources list are the degraded empty set; source writes stay degraded', async () => {
    const { deps } = fixture();
    const market = await call('GET', '/api/v1/plugins/market', { deps });
    expect(market.status).toBe(200);
    expect(market.body.data).toEqual([]);
    expect(market.body.message).toContain('no compatible plugin market');
    expect(market.body.message).toContain('Python');
    const categories = await call('GET', '/api/v1/plugins/market/categories', { deps });
    expect(categories.body.data).toEqual([]);
    expect(categories.body.message).toContain('no compatible plugin market');
    const sources = await call('GET', '/api/v1/plugin-sources', { deps });
    expect(sources.body.data).toEqual({ sources: [], degraded: true });
    expect(sources.body.message).toContain('never be fetched');
    for (const [method, pathName, ctx, expected] of [
      ['POST', '/api/v1/plugin-sources', { body: { url: 'https://example.com' } }, 409],
      ['PUT', '/api/v1/plugin-sources', { body: { sources: [] } }, 409],
      // Delete against the always-empty list is an honest 404.
      ['DELETE', '/api/v1/plugin-sources/by-id', { query: { source_id: 'x' } }, 404],
      ['DELETE', '/api/v1/plugin-sources/{source_id}', { params: { source_id: 'x' } }, 404],
    ] as const) {
      const res = await call(method, pathName, { deps, ...ctx });
      expect(res.status, `${method} ${pathName}`).toBe(expected);
      expect(res.body.message).toContain('never be fetched');
      expect(res.body.message).toContain('/source');
    }
    // Git install is real but https-only: ssh locators are refused
    // before any clone (full coverage in plugin-git-install.test.ts).
    const git = await call('POST', '/api/v1/plugins/install/git', {
      deps, body: { repository: 'git@github.com:acme/demo.git' },
    });
    expect(git.status).toBe(400);
    expect(git.body.message).toContain('https');
    // Source bind is real for installed plugins; bundled stays 409 and
    // unknown plugins 404 (full bind/update-consume flow below).
    const bind = await call('POST', '/api/v1/plugins/{plugin_id}/source', {
      deps, params: { plugin_id: 'ping' }, body: { registry_url: 'https://plugins.example.com/ping.zip' },
    });
    expect(bind.status).toBe(409);
    expect(bind.body.message).toContain('bundled');
    expect((await call('POST', '/api/v1/plugins/{plugin_id}/source', {
      deps, params: { plugin_id: 'nope' }, body: {},
    })).status).toBe(404);
  });

  it('install/url fetches an https zip through the SSRF guard and installs without loading', async () => {
    const seam = zipSeam(remotePluginZip('demo-remote', '1.0.0'));
    const { deps } = fixture([], { pluginUrlFetch: seam.pluginUrlFetch });
    const res = await call('POST', '/api/v1/plugins/install/url', {
      deps, body: { url: 'https://plugins.example.com/demo-remote.zip' },
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      plugin_id: 'demo-remote', version: '1.0.0', installed: true, loaded: false,
      install_method: 'url', updated: false,
    });
    expect(seam.calls).toEqual(['https://plugins.example.com/demo-remote.zip']);
    const installed = path.join(rootDir, 'data', 'plugins-installed', 'demo-remote');
    await expect(fs.readFile(path.join(installed, 'index.ts'), 'utf8')).resolves.toContain('demo-remote');
    const receipt = JSON.parse(await fs.readFile(path.join(installed, '.mohobot-install.json'), 'utf8'));
    expect(receipt).toMatchObject({
      install_method: 'url', source_url: 'https://plugins.example.com/demo-remote.zip',
    });
    const list = await call('GET', '/api/v1/plugins', { deps });
    const demo = (list.body.data as Rec[]).find((p) => p.name === 'demo-remote')!;
    expect(demo).toMatchObject({ reserved: false, updates_enabled: true, has_update: false });
    expect(demo.install_source).toEqual({
      install_method: 'url', source_url: 'https://plugins.example.com/demo-remote.zip',
    });
    // Second install of the same id is a 409 pointing at update, not a replace.
    const again = await call('POST', '/api/v1/plugins/install/url', {
      deps, body: { url: 'https://plugins.example.com/demo-remote.zip' },
    });
    expect(again.status).toBe(409);
    expect(again.body.message).toContain('already installed');
  });

  it('install/url refuses http, credentials, non-default ports, proxy, and non-public addresses', async () => {
    const seam = zipSeam(remotePluginZip('demo-remote', '1.0.0'));
    const { deps } = fixture([], { pluginUrlFetch: seam.pluginUrlFetch });
    for (const body of [
      { url: 'http://plugins.example.com/a.zip' },
      { url: 'https://user:pass@plugins.example.com/a.zip' },
      { url: 'https://plugins.example.com:8443/a.zip' },
      { url: 'https://127.0.0.1/a.zip' },
      { url: 'https://[::1]/a.zip' },
      { url: 'https://plugins.example.com/a.zip', proxy: 'https://proxy.example.com' },
      { url: 'not a url' },
      {},
    ]) {
      const res = await call('POST', '/api/v1/plugins/install/url', { deps, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(seam.calls).toEqual([]);

    // DNS answer that is private: refused before any request is made.
    const privateSeam = fetchSeam(
      () => ({ status: 200, body: remotePluginZip('demo-remote', '1.0.0') }),
      async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }],
    );
    const priv = fixture([], { pluginUrlFetch: privateSeam.pluginUrlFetch });
    const res = await call('POST', '/api/v1/plugins/install/url', {
      deps: priv.deps, body: { url: 'https://plugins.example.com/a.zip' },
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('non-public address');
    expect(privateSeam.calls).toEqual([]);
  });

  it('install/url re-validates redirects and caps the archive size', async () => {
    const zip = remotePluginZip('demo-remote', '1.0.0');
    const redirectSeam = fetchSeam((url) => (url.hostname === 'plugins.example.com'
      ? { status: 302, headers: { location: 'https://cdn.example.com/demo.zip' } }
      : { status: 200, body: zip }));
    const okDeps = fixture([], { pluginUrlFetch: redirectSeam.pluginUrlFetch }).deps;
    const okRes = await call('POST', '/api/v1/plugins/install/url', {
      deps: okDeps, body: { url: 'https://plugins.example.com/demo.zip' },
    });
    expect(okRes.status).toBe(201);
    expect(redirectSeam.calls).toEqual([
      'https://plugins.example.com/demo.zip', 'https://cdn.example.com/demo.zip',
    ]);

    const downgradeSeam = fetchSeam(() => ({
      status: 302, headers: { location: 'http://cdn.example.com/demo.zip' },
    }));
    const downDeps = fixture([], { pluginUrlFetch: downgradeSeam.pluginUrlFetch }).deps;
    const down = await call('POST', '/api/v1/plugins/install/url', {
      deps: downDeps, body: { url: 'https://plugins.example.com/demo.zip' },
    });
    expect(down.status).toBe(400);
    expect(down.body.message).toContain('must use https');

    const bigSeam = fetchSeam(() => ({
      status: 200, headers: { 'content-length': String(64 * 1024 * 1024) }, body: zip,
    }));
    const bigDeps = fixture([], { pluginUrlFetch: bigSeam.pluginUrlFetch }).deps;
    const big = await call('POST', '/api/v1/plugins/install/url', {
      deps: bigDeps, body: { url: 'https://plugins.example.com/big.zip' },
    });
    expect(big.status).toBe(413);

    const missingSeam = fetchSeam(() => ({ status: 404, body: 'nope' }));
    const missDeps = fixture([], { pluginUrlFetch: missingSeam.pluginUrlFetch }).deps;
    const miss = await call('POST', '/api/v1/plugins/install/url', {
      deps: missDeps, body: { url: 'https://plugins.example.com/missing.zip' },
    });
    expect(miss.status).toBe(502);
    expect(miss.body.message).toContain('HTTP 404');
  });

  it('install/github installs the archive zip for owner/repo and refuses non-GitHub locators', async () => {
    const seam = zipSeam(remotePluginZip('demo-gh', '2.0.0', 'demo-gh-main'));
    const { deps } = fixture([], { pluginUrlFetch: seam.pluginUrlFetch });
    const res = await call('POST', '/api/v1/plugins/install/github', {
      deps, body: { repository: 'acme/demo-gh' },
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ plugin_id: 'demo-gh', install_method: 'github' });
    expect(seam.calls).toEqual(['https://github.com/acme/demo-gh/archive/HEAD.zip']);

    const refSeam = zipSeam(remotePluginZip('demo-ref', '1.0.0', 'demo-ref-dev'));
    const refDeps = fixture([], { pluginUrlFetch: refSeam.pluginUrlFetch }).deps;
    const refRes = await call('POST', '/api/v1/plugins/install/github', {
      deps: refDeps, body: { repository: 'https://github.com/acme/demo-ref', ref: 'dev' },
    });
    expect(refRes.status).toBe(201);
    expect(refSeam.calls).toEqual(['https://codeload.github.com/acme/demo-ref/zip/refs/heads/dev']);

    for (const body of [
      { repository: 'https://gitlab.com/acme/demo' },
      { repository: 'acme/demo', ref: '../evil' },
      { repository: 'just-a-name' },
    ]) {
      const bad = await call('POST', '/api/v1/plugins/install/github', { deps, body });
      expect(bad.status, JSON.stringify(body)).toBe(400);
    }

    // An AstrBot Python plugin archive has no plugin.json: explicit 400.
    const pySeam = zipSeam(buildZip([
      { name: 'astrbot-plugin-main/main.py', data: 'print(1)\n' },
      { name: 'astrbot-plugin-main/metadata.yaml', data: 'name: x\n' },
    ]));
    const pyDeps = fixture([], { pluginUrlFetch: pySeam.pluginUrlFetch }).deps;
    const py = await call('POST', '/api/v1/plugins/install/github', {
      deps: pyDeps, body: { repository: 'acme/astrbot-plugin' },
    });
    expect(py.status).toBe(400);
    expect(py.body.message).toContain('AstrBot Python plugins are not compatible');
  });

  it('validate/repo inspects a remote zip without installing it', async () => {
    await writeInstalled('demo-up', { name: 'demo-up', version: '1.0.0', main: 'index.ts' });
    const seam = zipSeam(remotePluginZip('demo-up', '1.1.0'));
    const { deps } = fixture([], { pluginUrlFetch: seam.pluginUrlFetch });
    const res = await call('POST', '/api/v1/plugins/validate/repo', {
      deps, body: { url: 'https://plugins.example.com/demo-up.zip' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      plugin_id: 'demo-up', version: '1.1.0', already_installed: true,
      installed_version: '1.0.0', update_available: true, bundled_conflict: false,
      source_url: 'https://plugins.example.com/demo-up.zip',
    });
    const manifest = JSON.parse(await fs.readFile(
      path.join(rootDir, 'data', 'plugins-installed', 'demo-up', 'plugin.json'), 'utf8',
    ));
    expect(manifest.version).toBe('1.0.0'); // untouched

    const freshSeam = zipSeam(remotePluginZip('demo-fresh', '0.1.0'));
    const freshDeps = fixture([], { pluginUrlFetch: freshSeam.pluginUrlFetch }).deps;
    const fresh = await call('POST', '/api/v1/plugins/validate/repo', {
      deps: freshDeps, body: { repository: 'acme/demo-fresh' },
    });
    expect(fresh.body.data).toMatchObject({ plugin_id: 'demo-fresh', already_installed: false });
    await expect(fs.stat(path.join(rootDir, 'data', 'plugins-installed', 'demo-fresh')))
      .rejects.toThrow();
  });

  it('update replaces an installed plugin only with the same id and a newer version', async () => {
    await writeInstalled('demo-up', { name: 'demo-up', version: '1.0.0', main: 'index.ts' },
      { 'index.ts': 'old\n' });
    const seam = zipSeam(remotePluginZip('demo-up', '1.1.0'));
    const { deps } = fixture([], { pluginUrlFetch: seam.pluginUrlFetch });

    const noSource = await call('POST', '/api/v1/plugins/{plugin_id}/update', {
      deps, params: { plugin_id: 'demo-up' }, body: {},
    });
    expect(noSource.status).toBe(409);
    expect(noSource.body.message).toContain('no plugin market to fetch updates from');
    expect(noSource.body.message).toContain('update=true');

    const res = await call('POST', '/api/v1/plugins/{plugin_id}/update', {
      deps, params: { plugin_id: 'demo-up' },
      body: { url: 'https://plugins.example.com/demo-up-1.1.0.zip' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      plugin_id: 'demo-up', version: '1.1.0', previous_version: '1.0.0',
      updated: true, loaded: false, restart_required: true,
    });
    const dir = path.join(rootDir, 'data', 'plugins-installed', 'demo-up');
    await expect(fs.readFile(path.join(dir, 'index.ts'), 'utf8')).resolves.toContain('1.1.0');
    const receipt = JSON.parse(await fs.readFile(path.join(dir, '.mohobot-install.json'), 'utf8'));
    expect(receipt).toMatchObject({ version: '1.1.0', previous_version: '1.0.0' });
    // No staging/backup leftovers.
    const siblings = await fs.readdir(path.join(rootDir, 'data', 'plugins-installed'));
    expect(siblings).toEqual(['demo-up']);

    // Same version again: not newer.
    const same = await call('POST', '/api/v1/plugins/{plugin_id}/update', {
      deps, params: { plugin_id: 'demo-up' },
      body: { url: 'https://plugins.example.com/demo-up-1.1.0.zip' },
    });
    expect(same.status).toBe(409);
    expect(same.body.message).toContain('not newer');

    // Different plugin id in the package: refused, nothing replaced.
    const otherSeam = zipSeam(remotePluginZip('other-plugin', '9.9.9'));
    const otherDeps = fixture([], { pluginUrlFetch: otherSeam.pluginUrlFetch }).deps;
    const other = await call('POST', '/api/v1/plugins/{plugin_id}/update', {
      deps: otherDeps, params: { plugin_id: 'demo-up' },
      body: { url: 'https://plugins.example.com/other.zip' },
    });
    expect(other.status).toBe(400);
    expect(other.body.message).toContain('not \'demo-up\'');

    // Bundled and unknown plugins.
    const bundled = await call('POST', '/api/v1/plugins/{plugin_id}/update', {
      deps, params: { plugin_id: 'ping' }, body: { url: 'https://plugins.example.com/ping.zip' },
    });
    expect(bundled.status).toBe(409);
    expect(bundled.body.message).toContain('bundled');
    expect((await call('POST', '/api/v1/plugins/{plugin_id}/update', {
      deps, params: { plugin_id: 'nope' }, body: { url: 'https://plugins.example.com/x.zip' },
    })).status).toBe(404);
  });

  it('bind source persists update_source and locator-less update consumes it', async () => {
    const dir = await writeInstalled('demo-bind', { name: 'demo-bind', version: '1.0.0', main: 'index.ts' },
      { 'index.ts': 'old\n' });
    const seam = zipSeam(remotePluginZip('demo-bind', '1.1.0'));
    const { deps } = fixture([], { pluginUrlFetch: seam.pluginUrlFetch });

    // market_plugin_id alone binds nothing; credentialed/query locators refused.
    expect((await call('POST', '/api/v1/plugins/{plugin_id}/source', {
      deps, params: { plugin_id: 'demo-bind' }, body: { market_plugin_id: 'demo-bind' },
    })).status).toBe(400);
    expect((await call('POST', '/api/v1/plugins/{plugin_id}/source', {
      deps, params: { plugin_id: 'demo-bind' },
      body: { registry_url: 'https://user:pass@plugins.example.com/demo-bind.zip' },
    })).status).toBe(400);
    expect((await call('POST', '/api/v1/plugins/{plugin_id}/source', {
      deps, params: { plugin_id: 'demo-bind' },
      body: { registry_url: 'https://plugins.example.com/demo-bind.zip?token=abc' },
    })).status).toBe(400);
    expect((await call('POST', '/api/v1/plugins/{plugin_id}/source', {
      deps, params: { plugin_id: 'demo-bind' },
      body: { registry_url: 'http://plugins.example.com/demo-bind.zip' },
    })).status).toBe(400);

    const bind = await call('POST', '/api/v1/plugins/{plugin_id}/source', {
      deps, params: { plugin_id: 'demo-bind' },
      body: { registry_url: 'https://plugins.example.com/demo-bind.zip' },
    });
    expect(bind.status).toBe(200);
    expect(bind.body.data).toMatchObject({
      plugin_id: 'demo-bind', bound: true, verified: false,
      update_source: 'https://plugins.example.com/demo-bind.zip',
    });
    expect(bind.body.data.consumed_by).toContain('/update');
    const receipt = JSON.parse(await fs.readFile(path.join(dir, '.mohobot-install.json'), 'utf8'));
    expect(receipt).toMatchObject({
      update_source: 'https://plugins.example.com/demo-bind.zip',
      source_url: 'https://plugins.example.com/demo-bind.zip',
    });
    const list = await call('GET', '/api/v1/plugins', { deps });
    const demo = (list.body.data as Rec[]).find((p) => p.name === 'demo-bind')!;
    expect(demo.install_source).toMatchObject({
      update_source: 'https://plugins.example.com/demo-bind.zip',
    });

    // Locator-less update fetches the bound source and compares versions.
    const res = await call('POST', '/api/v1/plugins/{plugin_id}/update', {
      deps, params: { plugin_id: 'demo-bind' }, body: {},
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      version: '1.1.0', previous_version: '1.0.0', updated: true,
      update_source_origin: 'bound-source',
      update_source: 'https://plugins.example.com/demo-bind.zip',
    });
    expect(seam.calls).toEqual(['https://plugins.example.com/demo-bind.zip']);
    // Binding survives the receipt rewrite; same version now 409s.
    const receipt2 = JSON.parse(await fs.readFile(path.join(dir, '.mohobot-install.json'), 'utf8'));
    expect(receipt2.update_source).toBe('https://plugins.example.com/demo-bind.zip');
    const again = await call('POST', '/api/v1/plugins/{plugin_id}/update', {
      deps, params: { plugin_id: 'demo-bind' }, body: {},
    });
    expect(again.status).toBe(409);
    expect(again.body.message).toContain('not newer');

    // Unbind is real and idempotent; locator-less update 409s again.
    const unbind = await call('POST', '/api/v1/plugins/{plugin_id}/source', {
      deps, params: { plugin_id: 'demo-bind' }, body: { registry_url: null },
    });
    expect(unbind.status).toBe(200);
    expect(unbind.body.data).toMatchObject({ bound: false, was_bound: true });
    const receipt3 = JSON.parse(await fs.readFile(path.join(dir, '.mohobot-install.json'), 'utf8'));
    expect(receipt3.update_source).toBeUndefined();
    const noSource = await call('POST', '/api/v1/plugins/{plugin_id}/update', {
      deps, params: { plugin_id: 'demo-bind' }, body: {},
    });
    expect(noSource.status).toBe(409);
    expect(noSource.body.message).toContain('no update source is bound');
  });

  it('batch update handles one plugin with a source and refuses multi-plugin batches', async () => {
    await writeInstalled('demo-up', { name: 'demo-up', version: '1.0.0', main: 'index.ts' });
    const seam = zipSeam(remotePluginZip('demo-up', '1.2.0'));
    const { deps } = fixture([], { pluginUrlFetch: seam.pluginUrlFetch });
    const res = await call('POST', '/api/v1/plugins/update', {
      deps, body: { plugin_id: 'demo-up', url: 'https://plugins.example.com/demo-up.zip' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ version: '1.2.0', updated: true });
    const multi = await call('POST', '/api/v1/plugins/update', {
      deps, body: { plugin_ids: ['demo-up', 'ping'] },
    });
    expect(multi.status).toBe(409);
    expect(multi.body.message).toContain('one plugin at a time');
    expect((await call('POST', '/api/v1/plugins/update', { deps, body: {} })).status).toBe(400);
  });

  it('update of a loaded plugin needs live unload, then reloads when wired', async () => {
    await writeInstalled('demo-up', { name: 'demo-up', version: '1.0.0', main: 'index.ts' });
    const seam = zipSeam(remotePluginZip('demo-up', '1.1.0'));
    const bots = [snapshot([{ id: 'demo-up', state: 'loaded', errors: 0 }])];
    const noCap = fixture(bots, { pluginUrlFetch: seam.pluginUrlFetch });
    const refused = await call('POST', '/api/v1/plugins/{plugin_id}/update', {
      deps: noCap.deps, params: { plugin_id: 'demo-up' },
      body: { url: 'https://plugins.example.com/demo-up.zip' },
    });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain('no live unload capability');

    const unloadPlugin = vi.fn(async () => true);
    const reloadPlugin = vi.fn(async () => true);
    const wired = fixture(bots, { pluginUrlFetch: seam.pluginUrlFetch, unloadPlugin, reloadPlugin });
    const res = await call('POST', '/api/v1/plugins/{plugin_id}/update', {
      deps: wired.deps, params: { plugin_id: 'demo-up' },
      body: { url: 'https://plugins.example.com/demo-up.zip' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ version: '1.1.0', loaded: true, restart_required: false });
    expect(unloadPlugin).toHaveBeenCalledWith('demo-up');
    expect(reloadPlugin).toHaveBeenCalledWith('demo-up');
  });

  it('version-support judges request and manifest constraints against the running version', async () => {
    await writePlugin('engined', {
      name: 'engined', version: '1.0.0', main: 'index.ts',
      engines: { mohobot: '>=1.0,<2', node: '>=18' },
    });
    const { deps } = fixture([], { mohobotVersion: '1.2.0' });
    const okRes = await call('POST', '/api/v1/plugins/version-support/check', {
      deps, body: { astrbot_version: '>=1.0,<2' },
    });
    expect(okRes.body.data).toMatchObject({
      supported: true, checked: true, current_version: '1.2.0', constraint_source: 'request',
    });
    const no = await call('POST', '/api/v1/plugins/version-support/check', {
      deps, body: { mohobot_version: '>=2.0' },
    });
    expect(no.body.data).toMatchObject({ supported: false, checked: true });
    const invalid = await call('POST', '/api/v1/plugins/version-support/check', {
      deps, body: { astrbot_version: 'banana' },
    });
    expect(invalid.body.data).toMatchObject({ supported: false, invalid_constraint: true });
    const fromManifest = await call('POST', '/api/v1/plugins/version-support/check', {
      deps, body: { plugin_id: 'engined' },
    });
    expect(fromManifest.body.data).toMatchObject({
      supported: true, checked: true, constraint: '>=1.0,<2', constraint_source: 'manifest',
    });
    expect(fromManifest.body.data.node).toMatchObject({ constraint: '>=18', supported: true });
    const unconstrained = await call('POST', '/api/v1/plugins/version-support/check', {
      deps, body: { plugin_id: 'ping' },
    });
    expect(unconstrained.body.data).toMatchObject({ supported: true, checked: false, constraint: null });
    expect((await call('POST', '/api/v1/plugins/version-support/check', { deps, body: {} })).status).toBe(400);
    expect((await call('POST', '/api/v1/plugins/version-support/check', {
      deps, body: { plugin_id: 'nope' },
    })).status).toBe(404);
  });

  it('config-files upload/list/delete are real, validated, and cleaned up on uninstall', async () => {
    const { deps } = fixture();
    const upload = await call('POST', '/api/v1/plugins/{plugin_id}/config-files/{config_key}', {
      deps, params: { plugin_id: 'ping', config_key: 'assets' },
      body: {
        fields: {},
        files: [
          { name: 'file0', filename: 'notes.txt', contentType: 'text/plain', data: Buffer.from('hello') },
          { name: 'file1', filename: 'config.yaml', contentType: 'application/yaml', data: Buffer.from('a: 1\n') },
        ],
      },
    });
    expect(upload.status).toBe(200);
    expect(upload.body.data).toMatchObject({
      uploaded: ['assets/notes.txt', 'assets/config.yaml'], errors: [],
    });
    const stored = path.join(rootDir, 'data', 'plugin-config-files', 'ping', 'assets', 'notes.txt');
    await expect(fs.readFile(stored, 'utf8')).resolves.toBe('hello');

    const byPath = await call('GET', '/api/v1/plugins/{plugin_id}/config-files/{config_key}', {
      deps, params: { plugin_id: 'ping', config_key: 'assets' },
    });
    expect(byPath.body.data.files).toEqual(['assets/config.yaml', 'assets/notes.txt']);
    const byQuery = await call('GET', '/api/v1/plugins/config-files', {
      deps, query: { plugin_id: 'ping', config_key: 'assets' },
    });
    expect(byQuery.body.data.files).toEqual(['assets/config.yaml', 'assets/notes.txt']);
    const allKeys = await call('GET', '/api/v1/plugins/config-files', {
      deps, query: { plugin_id: 'ping' },
    });
    expect(allKeys.body.data.files).toEqual(['assets/config.yaml', 'assets/notes.txt']);

    // Traversal and executable names are refused per-file, nothing written.
    const evil = await call('POST', '/api/v1/plugins/config-files', {
      deps, query: { plugin_id: 'ping', config_key: 'assets' },
      body: {
        fields: {},
        files: [
          { name: 'file0', filename: '../evil.txt', contentType: 'text/plain', data: Buffer.from('x') },
          { name: 'file1', filename: 'run.sh', contentType: 'text/x-shellscript', data: Buffer.from('x') },
        ],
      },
    });
    expect(evil.status).toBe(400);
    expect(evil.body.data.uploaded).toEqual([]);
    expect(evil.body.data.errors).toHaveLength(2);
    await expect(fs.stat(path.join(rootDir, 'data', 'plugin-config-files', 'ping', 'evil.txt')))
      .rejects.toThrow();

    expect((await call('GET', '/api/v1/plugins/{plugin_id}/config-files/{config_key}', {
      deps, params: { plugin_id: 'nope', config_key: 'assets' },
    })).status).toBe(404);
    expect((await call('POST', '/api/v1/plugins/{plugin_id}/config-files/{config_key}', {
      deps, params: { plugin_id: 'ping', config_key: '../escape' },
      body: { fields: {}, files: [{ name: 'f', filename: 'a.txt', contentType: 'text/plain', data: Buffer.from('x') }] },
    })).status).toBe(400);

    const del = await call('DELETE', '/api/v1/plugins/{plugin_id}/config-files', {
      deps, params: { plugin_id: 'ping' }, body: { path: 'assets/notes.txt' },
    });
    expect(del.status).toBe(200);
    expect(del.body.data).toMatchObject({ deleted: true, path: 'assets/notes.txt' });
    expect((await call('DELETE', '/api/v1/plugins/{plugin_id}/config-files', {
      deps, params: { plugin_id: 'ping' }, body: { path: 'assets/notes.txt' },
    })).status).toBe(404);
    const delQuery = await call('DELETE', '/api/v1/plugins/config-files', {
      deps, query: { plugin_id: 'ping' }, body: { path: 'assets/config.yaml' },
    });
    expect(delQuery.status).toBe(200);

    // Symlinked key directory is refused.
    const outside = path.join(rootDir, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, path.join(rootDir, 'data', 'plugin-config-files', 'ping', 'link'));
    const linked = await call('GET', '/api/v1/plugins/{plugin_id}/config-files/{config_key}', {
      deps, params: { plugin_id: 'ping', config_key: 'link' },
    });
    expect(linked.status).toBe(409);

    // Uninstall removes the plugin's stored config files.
    await writeInstalled('demo-up', { name: 'demo-up', version: '1.0.0', main: 'index.ts' });
    await call('POST', '/api/v1/plugins/{plugin_id}/config-files/{config_key}', {
      deps, params: { plugin_id: 'demo-up', config_key: 'assets' },
      body: { fields: {}, files: [{ name: 'f', filename: 'a.txt', contentType: 'text/plain', data: Buffer.from('x') }] },
    });
    const uninstall = await call('DELETE', '/api/v1/plugins/by-id', {
      deps, query: { plugin_id: 'demo-up' },
    });
    expect(uninstall.status).toBe(200);
    expect(uninstall.body.data.config_files_removed).toBe(true);
    await expect(fs.stat(path.join(rootDir, 'data', 'plugin-config-files', 'demo-up')))
      .rejects.toThrow();
  });

  it('log-level persists to mohobot.plugins.logLevels and applies live', async () => {
    const { deps, kv } = fixture();
    try {
      expect(route('PUT', '/api/v1/plugins/{plugin_id}/log-level')).toMatchObject({
        permission: 'plugins.write', risk: 'impact', confirmation: true, status: 'real',
      });
      const res = await call('PUT', '/api/v1/plugins/{plugin_id}/log-level', {
        deps, params: { plugin_id: 'ping' }, body: { level: 'WARNING' },
      });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        plugin_id: 'ping', log_level: 'WARNING', persisted: true, applied_live: true,
      });
      // Live registry (what gates the plugin logger) + persisted config.
      expect(getPluginLogLevel('ping')).toBe('warn');
      const stored = kv.rows.get('v1-config:system') as Rec;
      expect(stored.mohobot.plugins.logLevels).toEqual({ ping: 'warn' });
      const localYaml = await fs.readFile(
        path.join(rootDir, 'data', 'config', 'global.local.yaml'), 'utf8',
      );
      expect(localYaml).toContain('logLevels');
      expect(localYaml).toContain('ping: warn');

      // Views report the persisted level in frontend spelling.
      const list = await call('GET', '/api/v1/plugins', { deps });
      expect((list.body.data as Rec[]).find((pl) => pl.name === 'ping')!.log_level)
        .toBe('WARNING');
      const config = await call('GET', '/api/v1/plugins/{plugin_id}/config', {
        deps, params: { plugin_id: 'ping' },
      });
      expect(config.body.data.log_level).toBe('WARNING');

      // null = follow global: explicit null persisted, registry cleared.
      const cleared = await call('PUT', '/api/v1/plugins/{plugin_id}/log-level', {
        deps, params: { plugin_id: 'ping' }, body: { level: null },
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.data.log_level).toBeNull();
      expect(getPluginLogLevel('ping')).toBeNull();
      const storedAfter = kv.rows.get('v1-config:system') as Rec;
      expect(storedAfter.mohobot.plugins.logLevels).toEqual({ ping: null });

      expect((await call('PUT', '/api/v1/plugins/{plugin_id}/log-level', {
        deps, params: { plugin_id: 'ping' }, body: { level: 'LOUD' },
      })).status).toBe(400);
      expect((await call('PUT', '/api/v1/plugins/{plugin_id}/log-level', {
        deps, params: { plugin_id: 'nope' }, body: { level: 'DEBUG' },
      })).status).toBe(404);
    } finally {
      applyPluginLogLevels({});
    }
  });

  it('log-level without a config store is an explicit 409, never runtime-only', async () => {
    const { deps } = fixture();
    const bare = { opts: { rootDir, snapshots: deps.opts.snapshots } };
    const res = await call('PUT', '/api/v1/plugins/{plugin_id}/log-level', {
      deps: bare, params: { plugin_id: 'ping' }, body: { level: 'DEBUG' },
    });
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('config store');
    expect(getPluginLogLevel('ping')).toBeNull();
  });
});
