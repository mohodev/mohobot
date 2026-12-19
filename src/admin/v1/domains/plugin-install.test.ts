import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { comparePluginVersions, inspectPluginZip, routes } from './plugin-install.js';

type Rec = Record<string, any>;

// --- minimal zip writer (store/deflate) for fixtures -----------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipFixtureEntry {
  name: string;
  data?: Buffer | string;
  /** Unix mode incl. file type; default regular 0644 (dir 0755). */
  mode?: number;
  method?: 0 | 8;
}

function buildZip(entries: ZipFixtureEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '');
    const method = entry.method ?? 8;
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const isDir = entry.name.endsWith('/');
    const mode = entry.mode ?? (isDir ? 0o040755 : 0o100644);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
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

function manifest(overrides: Rec = {}): string {
  return JSON.stringify({
    name: 'demo-plugin',
    version: '1.2.3',
    description: 'Demo',
    author: 'tester',
    main: 'index.ts',
    ...overrides,
  });
}

function pluginZip(overrides: Rec = {}, extra: ZipFixtureEntry[] = []): Buffer {
  return buildZip([
    { name: 'plugin.json', data: manifest(overrides) },
    { name: 'index.ts', data: 'export default { name: "demo-plugin" };\n' },
    ...extra,
  ]);
}

// --- harness ----------------------------------------------------------------
let rootDir: string;
let dataDir: string;

function deps(overrides: Rec = {}): Rec {
  return { rootDir, dataDir, pluginViewSecret: 'test-secret', ...overrides };
}

function route(method: string, pathName: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === pathName);
  if (!found) throw new Error(`route not registered: ${method} ${pathName}`);
  return found;
}

async function call(method: string, pathName: string, ctx: Rec = {}): Promise<Rec> {
  return route(method, pathName).handler({
    deps: deps(),
    params: {},
    query: new URLSearchParams(),
    body: {},
    headers: {},
    method,
    pathname: pathName,
    ...ctx,
  });
}

async function upload(zip: Buffer, ctx: Rec = {}): Promise<Rec> {
  return call('POST', '/api/v1/plugins/install/upload', {
    body: {
      fields: { ignore_version_check: 'false' },
      files: [{ name: 'file', field: 'file', filename: 'demo-plugin.zip', contentType: 'application/zip', data: zip }],
    },
    ...ctx,
  });
}

const installDir = () => path.join(dataDir, 'plugins-installed');

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-plugin-install-'));
  dataDir = path.join(rootDir, 'data');
  // A bundled plugin that uploads must never shadow or overwrite.
  await fs.mkdir(path.join(rootDir, 'plugins', 'ping'), { recursive: true });
  await fs.writeFile(path.join(rootDir, 'plugins', 'ping', 'plugin.json'), manifest({ name: 'ping' }));
});

afterEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe('v1 plugin-install domain', () => {
  it('registers upload/views/pages/extensions with the required policy', () => {
    const uploadRoute = route('POST', '/api/v1/plugins/install/upload');
    expect(uploadRoute).toMatchObject({
      permission: 'plugins.write',
      risk: 'dangerous',
      confirmation: true,
      auth: 'session',
      status: 'real',
      transport: 'multipart',
    });
    for (const [method, pathName] of [
      ['GET', '/api/v1/plugins/views'],
      ['GET', '/api/v1/plugins/pages'],
      ['GET', '/api/v1/plugins/view'],
      ['GET', '/api/v1/plugins/page'],
      ['GET', '/api/v1/plugins/{plugin_id}/views'],
      ['GET', '/api/v1/plugins/{plugin_id}/pages'],
      ['GET', '/api/v1/plugins/{plugin_id}/views/{view_name}'],
      ['GET', '/api/v1/plugins/{plugin_id}/pages/{view_name}'],
    ] as const) {
      expect(route(method, pathName)).toMatchObject({
        permission: 'plugin.read', risk: 'read', confirmation: false, auth: 'session', status: 'real',
      });
    }
    // Iframe/script loads cannot send the bearer session: token/static SDK.
    expect(route('GET', '/api/v1/plugins/{plugin_id}/views/{view_name}/_t/{token}/{asset_path}'))
      .toMatchObject({ auth: 'public', status: 'real', transport: 'binary' });
    expect(route('GET', '/api/v1/plugins/page-bridge-sdk.js'))
      .toMatchObject({ auth: 'public', status: 'real', transport: 'binary' });
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(route(method, '/api/v1/plugins/extensions/{plugin_path}').status).toBe('real');
    }
    expect(route('GET', '/api/v1/plugins/extensions/{plugin_path}'))
      .toMatchObject({ permission: 'plugin.read', risk: 'read', confirmation: false });
    for (const method of ['POST', 'PUT', 'PATCH']) {
      expect(route(method, '/api/v1/plugins/extensions/{plugin_path}'))
        .toMatchObject({ permission: 'plugins.write', risk: 'impact', confirmation: true });
    }
    expect(route('DELETE', '/api/v1/plugins/extensions/{plugin_path}'))
      .toMatchObject({ permission: 'plugins.write', risk: 'dangerous', confirmation: true });
  });

  it('installs a valid zip into data/plugins-installed without loading it', async () => {
    const result = await upload(pluginZip({}, [
      { name: 'pages/demo/index.html', data: '<h1>demo</h1>' },
      { name: 'README.md', data: '# demo\n' },
    ]));
    expect(result.status).toBe(201);
    expect(result.body.status).toBe('ok');
    expect(result.body.message).toContain('NOT loaded');
    // Loader scans plugins-installed at bot start now; install itself
    // still executes/loads nothing and says how to load it.
    expect(result.body.data.warnings.join('\n')).toContain('scans plugins-installed at bot start');
    expect(result.body.data.warnings.join('\n')).not.toContain('not scanned');
    expect(result.body.data).toMatchObject({
      name: 'demo-plugin',
      plugin_id: 'demo-plugin',
      version: '1.2.3',
      installed: true,
      loaded: false,
      restart_required: true,
      install_dir: path.join('data', 'plugins-installed', 'demo-plugin'),
    });
    const installed = path.join(installDir(), 'demo-plugin');
    await expect(fs.readFile(path.join(installed, 'index.ts'), 'utf8')).resolves.toContain('demo-plugin');
    await expect(fs.readFile(path.join(installed, 'pages/demo/index.html'), 'utf8')).resolves.toBe('<h1>demo</h1>');
    const receipt = JSON.parse(await fs.readFile(path.join(installed, '.mohobot-install.json'), 'utf8'));
    expect(receipt).toMatchObject({ plugin_id: 'demo-plugin', loaded: false });
    expect(receipt.zip_sha256).toMatch(/^[0-9a-f]{64}$/);
    // Bundled tree untouched, no staging leftovers.
    await expect(fs.readdir(path.join(rootDir, 'plugins'))).resolves.toEqual(['ping']);
    await expect(fs.readdir(installDir())).resolves.toEqual(['demo-plugin']);
  });

  it('accepts a single top-level wrapper folder (GitHub archive layout)', async () => {
    const zip = buildZip([
      { name: 'demo-plugin-main/plugin.json', data: manifest() },
      { name: 'demo-plugin-main/index.ts', data: 'export default {};\n' },
    ]);
    const result = await upload(zip);
    expect(result.status).toBe(201);
    await expect(fs.stat(path.join(installDir(), 'demo-plugin', 'plugin.json'))).resolves.toBeTruthy();
  });

  it('accepts ./-prefixed entries and a ./ main path', async () => {
    const zip = buildZip([
      { name: './plugin.json', data: manifest({ main: './index.ts' }) },
      { name: './index.ts', data: 'export default {};\n' },
    ]);
    expect((await upload(zip)).status).toBe(201);
  });

  it('refuses to overwrite an already-installed plugin', async () => {
    expect((await upload(pluginZip())).status).toBe(201);
    const again = await upload(pluginZip({ version: '9.9.9' }));
    expect(again.status).toBe(409);
    expect(again.body.message).toContain('already installed');
    const onDisk = JSON.parse(await fs.readFile(path.join(installDir(), 'demo-plugin', 'plugin.json'), 'utf8'));
    expect(onDisk.version).toBe('1.2.3');
  });

  it('rejects an id colliding with a bundled plugin', async () => {
    const result = await upload(pluginZip({ name: 'ping' }));
    expect(result.status).toBe(409);
    expect(result.body.message).toContain('bundled');
    await expect(fs.readdir(installDir()).catch(() => [])).resolves.toEqual([]);
  });

  it.each([
    ['traversal', [{ name: '../evil.ts', data: 'x' }]],
    ['nested traversal', [{ name: 'sub/../../evil.ts', data: 'x' }]],
    ['absolute path', [{ name: '/tmp/evil.ts', data: 'x' }]],
    ['drive path', [{ name: 'C:/evil.ts', data: 'x' }]],
    ['backslash path', [{ name: 'sub\\evil.ts', data: 'x' }]],
    ['symlink entry', [{ name: 'link.ts', data: '/etc/passwd', mode: 0o120777 }]],
    ['fifo entry', [{ name: 'pipe', data: '', mode: 0o010644 }]],
    ['duplicate entry', [
      { name: 'dup.ts', data: 'a' },
      { name: 'dup.ts', data: 'b' },
    ]],
    ['.git entry', [{ name: '.git/config', data: 'x' }]],
  ])('rejects %s entries and installs nothing', async (_label, extra) => {
    const result = await upload(pluginZip({}, extra as ZipFixtureEntry[]));
    expect(result.status).toBe(400);
    expect(result.body.status).toBe('error');
    await expect(fs.readdir(installDir()).catch(() => [])).resolves.toEqual([]);
    await expect(fs.stat(path.join(rootDir, 'evil.ts')).catch(() => null)).resolves.toBeNull();
  });

  it('rejects a zip bomb by compression ratio and by total size', async () => {
    const bomb = pluginZip({}, [{ name: 'big.bin', data: Buffer.alloc(4 * 1024 * 1024) }]);
    const ratio = await upload(bomb);
    expect(ratio.status).toBe(413);
    expect(ratio.body.message).toContain('zip bomb');

    const capped = await upload(pluginZip({}, [{ name: 'a.txt', data: 'x'.repeat(4096) }]), {
      deps: deps({ pluginInstallLimits: { maxTotalBytes: 1024 } }),
    });
    expect(capped.status).toBe(413);

    const many = pluginZip({}, Array.from({ length: 20 }, (_, i) => ({ name: `f${i}.txt`, data: 'x' })));
    const count = await upload(many, { deps: deps({ pluginInstallLimits: { maxEntries: 8 } }) });
    expect(count.status).toBe(413);
    await expect(fs.readdir(installDir()).catch(() => [])).resolves.toEqual([]);
  });

  it.each([
    ['missing plugin.json', buildZip([{ name: 'index.ts', data: 'x' }])],
    ['plugin.json not at root or single wrapper', buildZip([
      { name: 'a/plugin.json', data: manifest() },
      { name: 'b/index.ts', data: 'x' },
    ])],
    ['invalid JSON manifest', buildZip([
      { name: 'plugin.json', data: '{nope' },
      { name: 'index.ts', data: 'x' },
    ])],
    ['missing name', pluginZip({ name: undefined })],
    ['missing version', pluginZip({ version: undefined })],
    ['bad version', pluginZip({ version: 'latest' })],
    ['unsafe id', pluginZip({ name: '../evil' })],
    ['uppercase id', pluginZip({ name: 'DemoPlugin' })],
    ['reserved id', pluginZip({ name: 'extensions' })],
    ['main escapes plugin', pluginZip({ main: '../outside.ts' })],
    ['main missing from zip', pluginZip({ main: 'src/entry.ts' })],
    ['main not a code entry', pluginZip({ main: 'plugin.json' })],
    ['config not an object', pluginZip({ config: [1, 2] })],
  ])('rejects bad manifest: %s', async (_label, zip) => {
    const result = await upload(zip as Buffer);
    expect(result.status).toBe(400);
    expect(result.body.status).toBe('error');
    await expect(fs.readdir(installDir()).catch(() => [])).resolves.toEqual([]);
  });

  it('rejects non-zip and missing-file uploads', async () => {
    expect((await upload(Buffer.from('not a zip at all'))).status).toBe(400);
    const noFile = await call('POST', '/api/v1/plugins/install/upload', { body: { fields: {}, files: [] } });
    expect(noFile.status).toBe(400);
    const wrongExt = await call('POST', '/api/v1/plugins/install/upload', {
      body: { fields: {}, files: [{ name: 'file', filename: 'plugin.tar.gz', contentType: 'application/gzip', data: pluginZip() }] },
    });
    expect(wrongExt.status).toBe(400);
  });

  it('serves installed plugin views through a scoped token only', async () => {
    await upload(pluginZip({ pages: [{ name: 'demo', title: 'Demo Page' }] }, [
      { name: 'pages/demo/index.html', data: '<h1>demo</h1><link href="style.css">' },
      { name: 'pages/demo/style.css', data: 'h1 { color: red; }' },
    ]));

    const list = await call('GET', '/api/v1/plugins/{plugin_id}/views', { params: { plugin_id: 'demo-plugin' } });
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([
      { name: 'demo', title: 'Demo Page', plugin_id: 'demo-plugin', plugin_name: 'demo-plugin' },
    ]);
    const byId = await call('GET', '/api/v1/plugins/pages', { query: new URLSearchParams({ plugin_id: 'demo-plugin' }) });
    expect(byId.body.data).toHaveLength(1);

    const entry = await call('GET', '/api/v1/plugins/view', {
      query: new URLSearchParams({ plugin_id: 'demo-plugin', page_name: 'demo' }),
    });
    expect(entry.status).toBe(200);
    const contentPath = entry.body.data.content_path as string;
    expect(contentPath).toMatch(/^\/api\/v1\/plugins\/demo-plugin\/views\/demo\/_t\/[^/]+\/index\.html$/);
    const token = contentPath.split('/_t/')[1]!.split('/')[0]!;

    const asset = await call('GET', '/api/v1/plugins/{plugin_id}/views/{view_name}/_t/{token}/{asset_path}', {
      params: { plugin_id: 'demo-plugin', view_name: 'demo', token, asset_path: 'index.html' },
    });
    expect(asset.status).toBe(200);
    expect(Buffer.from(asset.body).toString()).toContain('<h1>demo</h1>');
    expect(asset.headers['content-security-policy']).toContain('sandbox');
    // Same-origin dashboard iframe must be allowed to frame the page.
    expect(asset.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(asset.headers['content-type']).toContain('text/html');

    const css = await call('GET', '/api/v1/plugins/{plugin_id}/views/{view_name}/_t/{token}/{asset_path}', {
      params: { plugin_id: 'demo-plugin', view_name: 'demo', token, asset_path: 'style.css' },
    });
    expect(css.headers['content-type']).toContain('text/css');

    // Tampered token, wrong view scope, and traversal all fail closed.
    const tampered = await call('GET', '/api/v1/plugins/{plugin_id}/views/{view_name}/_t/{token}/{asset_path}', {
      params: { plugin_id: 'demo-plugin', view_name: 'demo', token: `${token}x`, asset_path: 'index.html' },
    });
    expect(tampered.status).toBe(403);
    const traversal = await call('GET', '/api/v1/plugins/{plugin_id}/views/{view_name}/_t/{token}/{asset_path}', {
      params: { plugin_id: 'demo-plugin', view_name: 'demo', token, asset_path: '../plugin.json' },
    });
    expect(traversal.status).toBe(400);
    const escape = await call('GET', '/api/v1/plugins/{plugin_id}/views/{view_name}/_t/{token}/{asset_path}', {
      params: { plugin_id: 'demo-plugin', view_name: 'demo', token, asset_path: '../../demo-plugin/plugin.json' },
    });
    expect([400, 404]).toContain(escape.status);

    // AstrBot 4.28 page-asset contracts: path form + query form, both
    // session-authenticated (no view token), same containment/CSP.
    const pathForm = await call(
      'GET', '/api/v1/plugins/{plugin_id}/pages/{page_name}/assets/{asset_path}',
      { params: { plugin_id: 'demo-plugin', page_name: 'demo', asset_path: 'style.css' } },
    );
    expect(pathForm.status).toBe(200);
    expect(Buffer.from(pathForm.body).toString()).toContain('color: red');
    expect(pathForm.headers['content-security-policy']).toContain('sandbox');
    const queryForm = await call('GET', '/api/v1/plugins/page/assets', {
      query: new URLSearchParams({ plugin_id: 'demo-plugin', page_name: 'demo', asset_path: 'index.html' }),
    });
    expect(queryForm.status).toBe(200);
    expect(Buffer.from(queryForm.body).toString()).toContain('<h1>demo</h1>');
    const queryTraversal = await call('GET', '/api/v1/plugins/page/assets', {
      query: new URLSearchParams({ plugin_id: 'demo-plugin', page_name: 'demo', asset_path: '../plugin.json' }),
    });
    expect(queryTraversal.status).toBe(400);
    const missingParams = await call('GET', '/api/v1/plugins/page/assets', {
      query: new URLSearchParams({ plugin_id: 'demo-plugin' }),
    });
    expect(missingParams.status).toBe(400);
    const unknownPage = await call(
      'GET', '/api/v1/plugins/{plugin_id}/pages/{page_name}/assets/{asset_path}',
      { params: { plugin_id: 'demo-plugin', page_name: 'nope', asset_path: 'index.html' } },
    );
    expect(unknownPage.status).toBe(404);
    // Route policy: session auth + plugin.read, unlike the public token route.
    expect(route('GET', '/api/v1/plugins/page/assets')).toMatchObject({
      auth: 'session', permission: 'plugin.read', status: 'real', transport: 'binary',
    });
    expect(route('GET', '/api/v1/plugins/{plugin_id}/pages/{page_name}/assets/{asset_path}'))
      .toMatchObject({ auth: 'session', permission: 'plugin.read', status: 'real' });
  });

  it('returns empty views for a plugin without pages and 404 for unknown plugins/views', async () => {
    const bundled = await call('GET', '/api/v1/plugins/{plugin_id}/views', { params: { plugin_id: 'ping' } });
    expect(bundled.status).toBe(200);
    expect(bundled.body.data).toEqual([]);

    const unknown = await call('GET', '/api/v1/plugins/{plugin_id}/views', { params: { plugin_id: 'nope' } });
    expect(unknown.status).toBe(404);

    const missingView = await call('GET', '/api/v1/plugins/{plugin_id}/pages/{view_name}', {
      params: { plugin_id: 'ping', view_name: 'demo' },
    });
    expect(missingView.status).toBe(404);
    expect(missingView.body.data.available).toEqual([]);
  });

  it('serves a real bridge SDK; extensions without host wiring are explicit 409', async () => {
    const sdk = await call('GET', '/api/v1/plugins/page-bridge-sdk.js');
    expect(sdk.status).toBe(200);
    expect(String(sdk.body)).toContain('astrbot-plugin-page');
    // Dual compat: moa channel/globals/theme vars alongside legacy names.
    expect(String(sdk.body)).toContain('moa-plugin-page');
    expect(String(sdk.body)).toContain('window.AstrBotPluginView');
    expect(String(sdk.body)).toContain('window.AstrBotPluginPage');
    expect(String(sdk.body)).toContain('window.MoaPluginView');
    expect(String(sdk.body)).toContain('window.MoaPluginPage');
    expect(String(sdk.body)).toContain('--astrbot-color-');
    expect(String(sdk.body)).toContain('--moa-color-');
    expect(sdk.headers['content-type']).toContain('text/javascript');

    // No dispatchPluginHttp capability in this harness: never fake data.
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      const result = await call(method, '/api/v1/plugins/extensions/{plugin_path}', {
        params: { plugin_path: 'demo-plugin/api/items' },
        body: {},
      });
      expect(result.status).toBe(409);
      expect(result.body.status).toBe('error');
      expect(result.body.message).toContain('not wired');
    }
  });

  it('dispatches extensions to the host capability and normalizes responses', async () => {
    const seen: Rec[] = [];
    const dispatchPluginHttp = async (pluginId: string, request: Rec) => {
      seen.push({ pluginId, ...request });
      if (pluginId !== 'demo-plugin') return { kind: 'plugin-not-loaded', pluginId };
      if (request.path === '/items') return { kind: 'handled', response: { items: [1, 2] } };
      if (request.path === '/envelope') {
        return { kind: 'handled', response: { status: 'ok', message: 'hi', data: { a: 1 } } };
      }
      if (request.path === '/created') {
        return {
          kind: 'handled',
          response: {
            status: 201,
            body: { id: 7 },
            headers: { 'x-plugin': 'yes', 'set-cookie': 'evil=1', 'content-length': '999' },
          },
        };
      }
      if (request.path === '/download') {
        return {
          kind: 'handled',
          response: {
            body: new TextEncoder().encode('file-bytes'),
            contentType: 'text/plain',
            headers: { 'content-disposition': 'attachment; filename="a.txt"' },
          },
        };
      }
      if (request.path === '/stream') {
        async function* gen() { yield { n: 1 }; }
        return { kind: 'handled', response: gen() };
      }
      if (request.path === '/missing-route') {
        return { kind: 'route-not-found', pluginId, available: ['GET /items'] };
      }
      if (request.path === '/wrong-method') {
        return { kind: 'method-not-allowed', pluginId, allowed: ['GET'] };
      }
      if (request.path === '/boom') {
        return { kind: 'handler-error', pluginId, message: 'kaboom' };
      }
      return { kind: 'plugin-not-loaded', pluginId };
    };
    const wired = { deps: deps({ dispatchPluginHttp }) };

    const list = await call('GET', '/api/v1/plugins/extensions/{plugin_path}', {
      ...wired,
      params: { plugin_path: 'demo-plugin/items' },
      query: new URLSearchParams('page=2'),
      headers: {
        authorization: 'Bearer secret-token',
        cookie: 'session=abc',
        'x-admin-confirmation': 'nonce-value',
        'x-custom': 'kept',
      },
      principal: { id: 'admin-1', role: 'admin', enabled: true },
    });
    expect(list.status).toBe(200);
    expect(list.body).toEqual({ status: 'ok', data: { items: [1, 2] } });
    // Credentials stripped; principal is id+role only; path/query forwarded.
    expect(seen[0]!.pluginId).toBe('demo-plugin');
    expect(seen[0]!.path).toBe('/items');
    expect(seen[0]!.query.get('page')).toBe('2');
    expect(seen[0]!.headers).toEqual({ 'x-custom': 'kept' });
    expect(seen[0]!.principal).toEqual({ id: 'admin-1', role: 'admin' });

    const envelope = await call('GET', '/api/v1/plugins/extensions/{plugin_path}', {
      ...wired, params: { plugin_path: 'demo-plugin/envelope' },
    });
    expect(envelope.body).toEqual({ status: 'ok', message: 'hi', data: { a: 1 } });

    const created = await call('POST', '/api/v1/plugins/extensions/{plugin_path}', {
      ...wired, params: { plugin_path: 'demo-plugin/created' }, body: { name: 'x' },
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toEqual({ id: 7 });
    expect(created.headers['x-plugin']).toBe('yes');
    expect(created.headers['set-cookie']).toBeUndefined();
    expect(created.headers['content-length']).toBeUndefined();

    const download = await call('GET', '/api/v1/plugins/extensions/{plugin_path}', {
      ...wired, params: { plugin_path: 'demo-plugin/download' },
    });
    expect(Buffer.isBuffer(download.body)).toBe(true);
    expect(download.body.toString()).toBe('file-bytes');
    expect(download.headers['content-type']).toBe('text/plain');
    expect(download.headers['content-disposition']).toContain('a.txt');

    const stream = await call('GET', '/api/v1/plugins/extensions/{plugin_path}', {
      ...wired, params: { plugin_path: 'demo-plugin/stream' },
    });
    expect(stream.headers['content-type']).toContain('text/event-stream');
    const chunks: unknown[] = [];
    for await (const chunk of stream.body) chunks.push(chunk);
    expect(chunks).toEqual([{ n: 1 }]);

    const missingRoute = await call('GET', '/api/v1/plugins/extensions/{plugin_path}', {
      ...wired, params: { plugin_path: 'demo-plugin/missing-route' },
    });
    expect(missingRoute.status).toBe(404);
    expect(missingRoute.body.data.available).toEqual(['GET /items']);

    const wrongMethod = await call('DELETE', '/api/v1/plugins/extensions/{plugin_path}', {
      ...wired, params: { plugin_path: 'demo-plugin/wrong-method' },
    });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.allow).toBe('GET');

    const boom = await call('GET', '/api/v1/plugins/extensions/{plugin_path}', {
      ...wired, params: { plugin_path: 'demo-plugin/boom' },
    });
    expect(boom.status).toBe(500);
    expect(boom.body.message).toContain('kaboom');

    const notLoaded = await call('GET', '/api/v1/plugins/extensions/{plugin_path}', {
      ...wired, params: { plugin_path: 'ghost/items' },
    });
    expect(notLoaded.status).toBe(404);
    expect(notLoaded.body.message).toContain('not loaded');

    // Traversal / malformed paths never reach the capability.
    const before = seen.length;
    for (const bad of ['demo-plugin/../secret', 'demo-plugin//items', '../items', 'demo-plugin/items\\x']) {
      const result = await call('GET', '/api/v1/plugins/extensions/{plugin_path}', {
        ...wired, params: { plugin_path: bad },
      });
      expect(result.status).toBe(400);
    }
    expect(seen.length).toBe(before);
  });
});

describe('v1 plugin-install: re-upload update + inspect', () => {
  async function uploadUpdate(zip: Buffer, ctx: Rec = {}): Promise<Rec> {
    return call('POST', '/api/v1/plugins/install/upload', {
      body: {
        fields: { update: 'true' },
        files: [{ name: 'file', field: 'file', filename: 'demo-plugin.zip', contentType: 'application/zip', data: zip }],
      },
      ...ctx,
    });
  }

  it('comparePluginVersions orders releases and prereleases', () => {
    expect(comparePluginVersions('1.2.3', '1.2.3')).toBe(0);
    expect(comparePluginVersions('1.2.4', '1.2.3')).toBe(1);
    expect(comparePluginVersions('1.2.3', '1.3.0')).toBe(-1);
    expect(comparePluginVersions('2.0.0', '2.0.0-beta.1')).toBe(1);
    expect(comparePluginVersions('2.0.0-beta.2', '2.0.0-beta.10')).toBe(-1);
    expect(comparePluginVersions('1.0.0+build', '1.0.0')).toBe(0);
  });

  it('inspectPluginZip reports conflicts without writing', async () => {
    const fresh = await inspectPluginZip(deps(), pluginZip());
    expect(fresh.status).toBe(200);
    expect((fresh.body as Rec).data).toMatchObject({
      plugin_id: 'demo-plugin', version: '1.2.3', already_installed: false, bundled_conflict: false,
    });
    await expect(fs.stat(path.join(installDir(), 'demo-plugin'))).rejects.toThrow();
    const bundled = await inspectPluginZip(deps(), pluginZip({ name: 'ping' }));
    expect((bundled.body as Rec).data.bundled_conflict).toBe(true);
    const garbage = await inspectPluginZip(deps(), Buffer.from('not a zip'));
    expect(garbage.status).toBe(400);
  });

  it('re-upload with update=true replaces only with a newer version of the same id', async () => {
    expect((await upload(pluginZip())).status).toBe(201);
    // Without update=true the existing install is never replaced.
    expect((await upload(pluginZip({ version: '1.3.0' }))).status).toBe(409);
    // Same / older version with update=true: refused.
    const same = await uploadUpdate(pluginZip());
    expect(same.status).toBe(409);
    expect(same.body.message).toContain('not newer');
    expect((await uploadUpdate(pluginZip({ version: '1.2.2' }))).status).toBe(409);
    // Different id: that plugin is not installed, so no update.
    expect((await uploadUpdate(pluginZip({ name: 'other-plugin', version: '9.9.9' }))).status).toBe(409);
    // Newer version replaces in place.
    const updated = await uploadUpdate(pluginZip({ version: '1.3.0' }, [
      { name: 'new-file.txt', data: 'new\n' },
    ]));
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({
      plugin_id: 'demo-plugin', version: '1.3.0', previous_version: '1.2.3', updated: true,
    });
    const dir = path.join(installDir(), 'demo-plugin');
    await expect(fs.readFile(path.join(dir, 'new-file.txt'), 'utf8')).resolves.toBe('new\n');
    const receipt = JSON.parse(await fs.readFile(path.join(dir, '.mohobot-install.json'), 'utf8'));
    expect(receipt).toMatchObject({ install_method: 'upload', previous_version: '1.2.3' });
    expect(await fs.readdir(installDir())).toEqual(['demo-plugin']);
  });

  it('update=true for a not-installed plugin and loaded plugin without unload both 409', async () => {
    const notInstalled = await uploadUpdate(pluginZip());
    expect(notInstalled.status).toBe(409);
    expect(notInstalled.body.message).toContain('not installed');
    expect((await upload(pluginZip())).status).toBe(201);
    const loadedDeps = deps({ snapshots: () => [{ plugins: [{ id: 'demo-plugin' }] }] });
    const loaded = await uploadUpdate(pluginZip({ version: '1.3.0' }), { deps: loadedDeps });
    expect(loaded.status).toBe(409);
    expect(loaded.body.message).toContain('no live unload capability');
    let unloaded = '';
    const unloadDeps = deps({
      snapshots: () => [{ plugins: [{ id: 'demo-plugin' }] }],
      unloadPlugin: async (id: string) => { unloaded = id; return true; },
    });
    const okRes = await uploadUpdate(pluginZip({ version: '1.3.0' }), { deps: unloadDeps });
    expect(okRes.status).toBe(200);
    expect(unloaded).toBe('demo-plugin');
  });
});
