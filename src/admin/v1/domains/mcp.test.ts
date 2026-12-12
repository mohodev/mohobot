import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// registry.ts 由框架包提供，尚未落地；defineRoute 在测试里是恒等函数。
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './mcp.js';
import { McpManager, type McpServerConfig } from '../../../mcp/manager.js';
import type { McpTransport } from '../../../mcp/types.js';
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

const silentLogger = {
  child: () => silentLogger,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as never;

function fakeTransport(tools: string[] = ['echo', 'ping']): McpTransport & { close: ReturnType<typeof vi.fn> } {
  return {
    close: vi.fn(async () => undefined),
    async send(method: string) {
      if (method === 'initialize') {
        return { protocolVersion: '2025-06-18', serverInfo: { name: 'fake', version: '1.0.0' } };
      }
      if (method === 'notifications/initialized') return undefined;
      if (method === 'tools/list') return { tools: tools.map((name) => ({ name })) };
      throw new Error(`unexpected method ${method}`);
    },
  };
}

let rootDir: string;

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
}

function fixture(overrides: Rec = {}): Fixture {
  const kv = new FakeKv();
  const deps: Rec = { opts: { rootDir, storage: kv }, ...overrides };
  return { deps, kv };
}

async function seedGlobalConfig(yaml: string): Promise<void> {
  const dir = path.join(rootDir, 'data', 'config');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'global.yaml'), yaml);
}

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-mcp-'));
});

afterEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe('v1 mcp domain', () => {
  it('registers the generated-client mcp surface', () => {
    const keys = (routes as unknown as Rec[]).map((r) => `${r.method} ${r.path}`).sort();
    expect(keys).toEqual([
      'DELETE /api/v1/mcp/servers/by-name',
      'DELETE /api/v1/mcp/servers/{server_name}',
      'GET /api/v1/mcp/servers',
      'PATCH /api/v1/mcp/servers/enabled',
      'PATCH /api/v1/mcp/servers/{server_name}/enabled',
      'POST /api/v1/mcp/providers/modelscope/sync',
      'POST /api/v1/mcp/servers',
      'POST /api/v1/mcp/servers/test',
      'POST /api/v1/mcp/servers/{server_name}/test',
      'PUT /api/v1/mcp/servers/by-name',
      'PUT /api/v1/mcp/servers/{server_name}',
    ]);
  });

  it('permissions and confirmation+risk follow the frozen contract', () => {
    expect(route('GET', '/api/v1/mcp/servers')).toMatchObject({
      permission: 'mcp.read', risk: 'read', confirmation: false, status: 'real',
    });
    // Create/update/test can spawn an arbitrary stdio command.
    for (const [method, pathName] of [
      ['POST', '/api/v1/mcp/servers'],
      ['PUT', '/api/v1/mcp/servers/by-name'],
      ['POST', '/api/v1/mcp/servers/test'],
      ['DELETE', '/api/v1/mcp/servers/by-name'],
    ] as const) {
      expect(route(method, pathName), `${method} ${pathName}`).toMatchObject({
        permission: 'mcp.write', risk: 'dangerous', confirmation: true,
      });
    }
    expect(route('PATCH', '/api/v1/mcp/servers/enabled')).toMatchObject({
      permission: 'mcp.write', risk: 'impact', confirmation: true,
    });
  });

  it('default-off empty state: list is a bare empty array', async () => {
    const { deps } = fixture();
    const res = await call('GET', '/api/v1/mcp/servers', { deps });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', data: [] });
    // No deps at all (manager absent, storage absent) is still shape-correct.
    const bare = await call('GET', '/api/v1/mcp/servers', { deps: {} });
    expect(bare.body.data).toEqual([]);
  });

  it('list merges stored config with live manager status and tools', async () => {
    await seedGlobalConfig([
      'mcp:',
      '  enabled: true',
      '  servers:',
      '    - id: demo',
      '      transport: stdio',
      '      command: node',
      '      args: [server.js]',
      '    - id: remote',
      '      transport: http',
      '      url: https://example.com/mcp',
      '      enabled: false',
      '',
    ].join('\n'));
    const manager = new McpManager({
      servers: [
        { id: 'demo', transport: 'stdio', command: 'node', args: ['server.js'] },
        { id: 'live-only', transport: 'stdio', command: 'node' },
      ],
      logger: silentLogger,
      transportFactory: () => fakeTransport(['echo']),
    });
    await manager.start();
    const { deps } = fixture();
    deps.opts.mcp = manager;
    const res = await call('GET', '/api/v1/mcp/servers', { deps });
    const list = res.body.data as Rec[];
    const demo = list.find((s) => s.name === 'demo');
    expect(demo).toMatchObject({
      active: true, enabled: true, transport: 'stdio', command: 'node',
      args: ['server.js'], connected: true, tools: ['echo'], errlogs: [],
    });
    const remote = list.find((s) => s.name === 'remote');
    expect(remote).toMatchObject({
      active: false, transport: 'streamable_http', url: 'https://example.com/mcp', connected: false,
    });
    const liveOnly = list.find((s) => s.name === 'live-only')!;
    expect(liveOnly.connected).toBe(true);
    expect(liveOnly.mohobot.live_only).toBe(true);
    await manager.stop();
  });

  it('create persists through config domain (yaml write-back) and requires restart', async () => {
    const { deps } = fixture();
    const res = await call('POST', '/api/v1/mcp/servers', {
      deps,
      body: { name: 'demo', active: true, command: 'node', args: ['server.js'], env: { FOO: 'bar' } },
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      name: 'demo', active: true, transport: 'stdio', command: 'node',
      connected: false, saved: true, persisted: true, applied: false, restart_required: true,
    });
    const yaml = await fs.readFile(path.join(rootDir, 'data', 'config', 'global.local.yaml'), 'utf8');
    expect(yaml).toContain('demo');
    expect(yaml).toContain('enabled: true'); // mcp.enabled synced on

    const list = await call('GET', '/api/v1/mcp/servers', { deps });
    expect((list.body.data as Rec[]).map((s) => s.name)).toEqual(['demo']);

    const duplicate = await call('POST', '/api/v1/mcp/servers', {
      deps, body: { name: 'demo', command: 'node' },
    });
    expect(duplicate.status).toBe(409);
  });

  it('create maps streamable_http/sse to http and validates input', async () => {
    const { deps } = fixture();
    const res = await call('POST', '/api/v1/mcp/servers', {
      deps,
      body: { name: 'web', transport: 'streamable_http', url: 'https://example.com/mcp', headers: { 'x-key': 'v' }, timeout: 5 },
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ transport: 'streamable_http', url: 'https://example.com/mcp' });
    expect(res.body.data.mohobot.transport).toBe('http');

    for (const body of [
      { command: 'node' }, // no name
      { name: 'x' }, // no command/url
      { name: 'x', transport: 'carrier-pigeon', command: 'node' },
      { name: 'x', transport: 'stdio' }, // no command
      { name: 'x', transport: 'sse', url: 'ftp://example.com' },
      { name: 'x', command: 'node', args: 'server.js' },
      { name: 'x', command: 'node', env: { FOO: 1 } },
    ]) {
      const invalid = await call('POST', '/api/v1/mcp/servers', { deps, body });
      expect(invalid.status, JSON.stringify(body)).toBe(400);
      expect(invalid.body.status).toBe('error');
    }
  });

  it('update by-name with rename, update by path, unknown 404', async () => {
    const { deps } = fixture();
    await call('POST', '/api/v1/mcp/servers', { deps, body: { name: 'demo', command: 'node', args: ['a.js'] } });
    // Dashboard edit form: { server_name, config: { name, active, ...config, oldName } }
    const renamed = await call('PUT', '/api/v1/mcp/servers/by-name', {
      deps,
      body: { server_name: 'demo', config: { name: 'demo2', active: true, command: 'node', args: ['b.js'], oldName: 'demo' } },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data).toMatchObject({ name: 'demo2', args: ['b.js'], restart_required: true });
    let list = await call('GET', '/api/v1/mcp/servers', { deps });
    expect((list.body.data as Rec[]).map((s) => s.name)).toEqual(['demo2']);

    const byPath = await call('PUT', '/api/v1/mcp/servers/{server_name}', {
      deps, params: { server_name: 'demo2' }, body: { name: 'demo2', active: false, command: 'python3', args: ['-m', 'srv'] },
    });
    expect(byPath.body.data).toMatchObject({ name: 'demo2', active: false, command: 'python3' });
    list = await call('GET', '/api/v1/mcp/servers', { deps });
    expect((list.body.data as Rec[])[0]).toMatchObject({ name: 'demo2', active: false });

    expect((await call('PUT', '/api/v1/mcp/servers/by-name', {
      deps, body: { server_name: 'nope', config: { name: 'nope', command: 'node' } },
    })).status).toBe(404);
  });

  it('enabled toggle and delete persist; mcp.enabled follows last enabled server', async () => {
    const { deps } = fixture();
    await call('POST', '/api/v1/mcp/servers', { deps, body: { name: 'demo', command: 'node' } });
    const disabled = await call('PATCH', '/api/v1/mcp/servers/enabled', {
      deps, body: { server_name: 'demo', enabled: false },
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body.data).toMatchObject({ name: 'demo', active: false, restart_required: true });
    let yaml = await fs.readFile(path.join(rootDir, 'data', 'config', 'global.local.yaml'), 'utf8');
    expect(yaml).toContain('enabled: false');

    expect((await call('PATCH', '/api/v1/mcp/servers/{server_name}/enabled', {
      deps, params: { server_name: 'demo' }, body: { enabled: 'yes' },
    })).status).toBe(400);
    expect((await call('PATCH', '/api/v1/mcp/servers/enabled', {
      deps, body: { server_name: 'nope', enabled: true },
    })).status).toBe(404);

    const deleted = await call('DELETE', '/api/v1/mcp/servers/by-name', { deps, query: { server_name: 'demo' } });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toMatchObject({ name: 'demo', deleted: true, restart_required: true });
    const list = await call('GET', '/api/v1/mcp/servers', { deps });
    expect(list.body.data).toEqual([]);
    yaml = await fs.readFile(path.join(rootDir, 'data', 'config', 'global.local.yaml'), 'utf8');
    expect(yaml).not.toContain('demo');
    expect((await call('DELETE', '/api/v1/mcp/servers/{server_name}', { deps, params: { server_name: 'demo' } })).status).toBe(404);
  });

  it('writes without a config store are explicit 409, never fake success', async () => {
    const deps: Rec = { opts: { rootDir } };
    const created = await call('POST', '/api/v1/mcp/servers', { deps, body: { name: 'demo', command: 'node' } });
    expect(created.status).toBe(409);
    expect(created.body.status).toBe('error');
  });

  it('test probes a draft config for real and returns tool count as data', async () => {
    const transport = fakeTransport(['echo', 'ping', 'pong']);
    const factory = vi.fn((_config: McpServerConfig, _timeoutMs: number) => transport);
    const { deps } = fixture({ mcpTransportFactory: factory });
    const res = await call('POST', '/api/v1/mcp/servers/test', {
      deps,
      body: { server_name: 'draft', mcp_server_config: { command: 'node', args: ['server.js'], timeout: 5 } },
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.data).toBe(3); // dashboard renders `tools: ${data}`
    expect(res.body.tools).toEqual(['echo', 'ping', 'pong']);
    expect(res.body.server_info).toEqual({ name: 'fake', version: '1.0.0' });
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'draft', transport: 'stdio', command: 'node' }),
      5000,
    );
    expect(transport.close).toHaveBeenCalled();
  });

  it('test by stored name; failure is explicit 502 with transport message', async () => {
    const { deps } = fixture({
      mcpTransportFactory: () => ({
        async send() { throw new Error('spawn node ENOENT'); },
      }),
    });
    await call('POST', '/api/v1/mcp/servers', { deps, body: { name: 'demo', command: 'node' } });
    const res = await call('POST', '/api/v1/mcp/servers/{server_name}/test', { deps, params: { server_name: 'demo' } });
    expect(res.status).toBe(502);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toContain('ENOENT');
    expect((await call('POST', '/api/v1/mcp/servers/test', { deps, body: { server_name: 'nope' } })).status).toBe(404);
    expect((await call('POST', '/api/v1/mcp/servers/test', { deps, body: {} })).status).toBe(400);
    const invalidDraft = await call('POST', '/api/v1/mcp/servers/test', {
      deps, body: { server_name: 'draft', mcp_server_config: { transport: 'stdio' } },
    });
    expect(invalidDraft.status).toBe(400);
  });

  it('test with real stdio transport against a real MCP-speaking child process', async () => {
    // Minimal newline JSON-RPC MCP server; proves the default (non-injected)
    // probe path spawns, handshakes, lists tools and cleans up.
    const serverScript = [
      "const readline = require('node:readline');",
      'const rl = readline.createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'real-fake', version: '0.1.0' } } }) + '\\n');",
      "  } else if (msg.method === 'tools/list') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo' }] } }) + '\\n');",
      '  }',
      '});',
    ].join('\n');
    const scriptPath = path.join(rootDir, 'fake-mcp-server.cjs');
    await fs.writeFile(scriptPath, serverScript);
    const { deps } = fixture();
    const res = await call('POST', '/api/v1/mcp/servers/test', {
      deps,
      body: {
        server_name: 'real',
        mcp_server_config: { command: process.execPath, args: [scriptPath], timeout: 5 },
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toBe(1);
    expect(res.body.tools).toEqual(['echo']);
    expect(res.body.server_info).toEqual({ name: 'real-fake', version: '0.1.0' });
  });

  it('modelscope sync imports hosted servers disabled, token never persisted or echoed', async () => {
    const requests: Array<{ url: string; headers: Rec }> = [];
    const { deps } = fixture({
      modelscopeSync: {
        lookup: async () => [{ address: '8.8.8.8', family: 4 }],
        request: async (url: URL, _addresses: unknown, _signal: unknown, headers: Rec) => {
          requests.push({ url: url.href, headers });
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: [Buffer.from(JSON.stringify({
              success: true,
              data: {
                mcp_server_list: [
                  {
                    id: 'alice/fetch-mcp',
                    name: 'fetch-mcp',
                    operational_urls: [
                      { url: 'https://mcp.api-inference.modelscope.net/abc/sse', transport_type: 'sse' },
                      { url: 'https://mcp.api-inference.modelscope.net/abc/mcp', transport_type: 'streamable_http' },
                    ],
                  },
                  {
                    id: 'bob/legacy-mcp',
                    name: 'legacy-mcp',
                    operational_urls: [{ url: 'https://mcp.api-inference.modelscope.net/def/sse' }],
                  },
                  { id: 'carol/no-url', name: 'no-url', operational_urls: [] },
                  {
                    id: 'mallory/evil',
                    name: 'evil',
                    operational_urls: [{ url: 'https://169.254.169.254/latest/meta-data' }],
                  },
                ],
              },
            }))],
          };
        },
      },
    });
    expect(route('POST', '/api/v1/mcp/providers/modelscope/sync')).toMatchObject({
      permission: 'mcp.write', risk: 'impact', confirmation: true, status: 'real',
    });
    const res = await call('POST', '/api/v1/mcp/providers/modelscope/sync', {
      deps, body: { access_token: 'ms-secret-token' },
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.message).toContain('2 imported (disabled');
    expect(res.body.data).toMatchObject({
      provider: 'modelscope',
      upstream_total: 4,
      imported: ['fetch-mcp', 'legacy-mcp'],
      updated: [],
      saved: true,
      persisted: true,
      applied: false,
      restart_required: true,
    });
    expect(res.body.data.skipped).toEqual([
      { name: 'no-url', reason: 'no accessible operational url' },
      { name: 'evil', reason: 'operational url host is not a ModelScope host (169.254.169.254)' },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://www.modelscope.cn/openapi/v1/mcp/servers/operational');
    expect(requests[0]!.headers.authorization).toBe('Bearer ms-secret-token');
    expect(JSON.stringify(res.body)).not.toContain('ms-secret-token');

    const list = await call('GET', '/api/v1/mcp/servers', { deps });
    const byName = new Map((list.body.data as Rec[]).map((row) => [row.name, row]));
    // streamable_http endpoint preferred over SSE; imported disabled.
    expect(byName.get('fetch-mcp')).toMatchObject({
      active: false, transport: 'streamable_http',
      url: 'https://mcp.api-inference.modelscope.net/abc/mcp', connected: false,
    });
    expect(byName.get('legacy-mcp')).toMatchObject({ active: false });
    expect(byName.has('evil')).toBe(false);
    const yaml = await fs.readFile(path.join(rootDir, 'data', 'config', 'global.local.yaml'), 'utf8');
    expect(yaml).not.toContain('ms-secret-token');

    // Connecting is a separate explicit enable (its own confirmation route).
    const enabled = await call('PATCH', '/api/v1/mcp/servers/enabled', {
      deps, body: { server_name: 'fetch-mcp', enabled: true },
    });
    expect(enabled.status).toBe(200);
    expect(enabled.body.data).toMatchObject({ name: 'fetch-mcp', active: true });
  });

  it('modelscope sync refreshes ModelScope URLs in place and never overwrites manual servers', async () => {
    const { deps } = fixture({
      modelscopeSync: {
        lookup: async () => [{ address: '8.8.8.8', family: 4 }],
        request: async () => ({
          status: 200,
          headers: {},
          body: [Buffer.from(JSON.stringify({
            success: true,
            data: {
              mcp_server_list: [
                { name: 'hosted', operational_urls: [{ url: 'https://mcp.api-inference.modelscope.net/new/mcp' }] },
                { name: 'manual', operational_urls: [{ url: 'https://mcp.api-inference.modelscope.net/x/mcp' }] },
              ],
            },
          }))],
        }),
      },
    });
    await call('POST', '/api/v1/mcp/servers', {
      deps,
      body: { name: 'hosted', transport: 'streamable_http', url: 'https://mcp.api-inference.modelscope.net/old/mcp', active: true },
    });
    await call('POST', '/api/v1/mcp/servers', {
      deps, body: { name: 'manual', command: 'node', args: ['server.js'] },
    });
    const res = await call('POST', '/api/v1/mcp/providers/modelscope/sync', {
      deps, body: { access_token: 'tok' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ imported: [], updated: ['hosted'] });
    expect(res.body.data.skipped).toEqual([
      { name: 'manual', reason: 'a manually configured server with this name already exists; not overwritten' },
    ]);
    const list = await call('GET', '/api/v1/mcp/servers', { deps });
    const byName = new Map((list.body.data as Rec[]).map((row) => [row.name, row]));
    // URL rotated, enabled state preserved.
    expect(byName.get('hosted')).toMatchObject({
      active: true, url: 'https://mcp.api-inference.modelscope.net/new/mcp',
    });
    expect(byName.get('manual')).toMatchObject({ transport: 'stdio', command: 'node' });
  });

  it('modelscope sync upstream failure is honest 502, imports nothing, scrubs token', async () => {
    const { deps } = fixture({
      modelscopeSync: {
        lookup: async () => [{ address: '8.8.8.8', family: 4 }],
        request: async () => ({
          status: 401,
          headers: {},
          body: [Buffer.from(JSON.stringify({
            success: false, code: 'InvalidAuthentication',
            message: 'Invalid authentication for ms-secret-token',
          }))],
        }),
      },
    });
    const res = await call('POST', '/api/v1/mcp/providers/modelscope/sync', {
      deps, body: { access_token: 'ms-secret-token' },
    });
    expect(res.status).toBe(502);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toContain('HTTP 401');
    expect(res.body.message).toContain('check the ModelScope access token');
    expect(JSON.stringify(res.body)).not.toContain('ms-secret-token');
    expect(res.body.data).toMatchObject({ upstream_status: 401, imported: [], updated: [] });
    const list = await call('GET', '/api/v1/mcp/servers', { deps });
    expect(list.body.data).toEqual([]);

    // Missing token: 400 before any fetch.
    const noToken = await call('POST', '/api/v1/mcp/providers/modelscope/sync', { deps, body: {} });
    expect(noToken.status).toBe(400);
    expect(noToken.body.message).toContain('access_token required');
  });

  it('modelscope sync SSRF guard: private DNS, cross-origin redirect, http endpoint', async () => {
    const request = vi.fn(async () => ({
      status: 200, headers: {}, body: [Buffer.from('{}')],
    }));
    const privateDns = fixture({
      modelscopeSync: {
        lookup: async () => [{ address: '10.0.0.5', family: 4 }],
        request,
      },
    });
    const blocked = await call('POST', '/api/v1/mcp/providers/modelscope/sync', {
      deps: privateDns.deps, body: { access_token: 'tok' },
    });
    expect(blocked.status).toBe(502);
    expect(blocked.body.data.error_code).toBe('SSRF_BLOCKED');
    expect(request).not.toHaveBeenCalled();

    // Cross-origin redirect: token must not be forwarded.
    let calls = 0;
    const redirect = fixture({
      modelscopeSync: {
        lookup: async () => [{ address: '8.8.8.8', family: 4 }],
        request: async () => {
          calls += 1;
          return {
            status: 302,
            headers: { location: 'https://evil.example.com/steal' },
            body: [Buffer.from('')],
          };
        },
      },
    });
    const redirected = await call('POST', '/api/v1/mcp/providers/modelscope/sync', {
      deps: redirect.deps, body: { access_token: 'tok' },
    });
    expect(redirected.status).toBe(502);
    expect(redirected.body.data.error_code).toBe('SSRF_BLOCKED');
    expect(calls).toBe(1);

    // Non-https endpoint (host wiring) is refused before DNS/fetch.
    const httpEndpoint = fixture({
      modelscopeSync: {
        endpoint: 'http://www.modelscope.cn/openapi/v1/mcp/servers/operational',
        lookup: async () => [{ address: '8.8.8.8', family: 4 }],
        request,
      },
    });
    const downgraded = await call('POST', '/api/v1/mcp/providers/modelscope/sync', {
      deps: httpEndpoint.deps, body: { access_token: 'tok' },
    });
    expect(downgraded.status).toBe(502);
    expect(downgraded.body.data.error_code).toBe('SSRF_BLOCKED');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('v1 mcp domain live apply', () => {
  interface LiveFixture {
    deps: Rec;
    manager: McpManager;
    transports: Array<ReturnType<typeof fakeTransport>>;
    logs: string[];
    fail: { value: boolean };
  }

  function liveFixture(): LiveFixture {
    const transports: LiveFixture['transports'] = [];
    const logs: string[] = [];
    const fail = { value: false };
    const logger = {
      child: () => logger,
      debug: (obj: unknown, msg?: string) => logs.push(JSON.stringify(obj) + String(msg ?? '')),
      info: (obj: unknown, msg?: string) => logs.push(JSON.stringify(obj) + String(msg ?? '')),
      warn: (obj: unknown, msg?: string) => logs.push(JSON.stringify(obj) + String(msg ?? '')),
      error: (obj: unknown, msg?: string) => logs.push(JSON.stringify(obj) + String(msg ?? '')),
    } as never;
    const manager = new McpManager({
      servers: [],
      logger,
      transportFactory: () => {
        if (fail.value) {
          return { close: vi.fn(async () => undefined), async send() { throw new Error('spawn demo ENOENT'); } };
        }
        const transport = fakeTransport(['echo']);
        transports.push(transport);
        return transport;
      },
    });
    const { deps } = fixture();
    deps.opts.mcp = manager;
    // Host fan-out shape (src/index.ts #applyMcpServers): reconcile the
    // shared manager, then per-bot refresh results.
    deps.opts.applyMcpServers = async (servers: McpServerConfig[]) => {
      const result = await manager.reconcile(servers);
      return { ...result, bots: [{ botId: 'bot-1', refreshed: true }, { botId: 'bot-2', refreshed: false }] };
    };
    return { deps, manager, transports, logs, fail };
  }

  it('create/update/disable/delete apply live without restart', async () => {
    const { deps, manager, transports } = liveFixture();
    await manager.start();
    const created = await call('POST', '/api/v1/mcp/servers', {
      deps, body: { name: 'demo', command: 'node', args: ['server.js'] },
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      name: 'demo', connected: true, tools: ['echo'],
      saved: true, applied: true, restart_required: false,
    });
    expect(created.body.data.live.servers).toEqual([
      { id: 'demo', applied: true, connected: true, tools: ['echo'] },
    ]);
    expect(created.body.data.live.bots).toHaveLength(2);
    expect(manager.tools().map((t) => t.name)).toEqual(['echo']);

    // Update with changed args reconnects: old transport closed.
    const updated = await call('PUT', '/api/v1/mcp/servers/by-name', {
      deps, body: { server_name: 'demo', config: { name: 'demo', command: 'node', args: ['other.js'], oldName: 'demo' } },
    });
    expect(updated.body.data).toMatchObject({ applied: true, restart_required: false, connected: true });
    expect(transports).toHaveLength(2);
    expect(transports[0]!.close).toHaveBeenCalled();

    // Disable kills the connection live; list shows disconnected.
    const disabled = await call('PATCH', '/api/v1/mcp/servers/enabled', {
      deps, body: { server_name: 'demo', enabled: false },
    });
    expect(disabled.body.data).toMatchObject({ active: false, applied: true, connected: false, tools: [] });
    expect(transports[1]!.close).toHaveBeenCalled();
    expect(manager.tools()).toEqual([]);

    // Re-enable reconnects; delete removes and closes.
    const enabled = await call('PATCH', '/api/v1/mcp/servers/{server_name}/enabled', {
      deps, params: { server_name: 'demo' }, body: { enabled: true },
    });
    expect(enabled.body.data).toMatchObject({ applied: true, connected: true });
    expect(transports).toHaveLength(3);
    const deleted = await call('DELETE', '/api/v1/mcp/servers/by-name', { deps, query: { server_name: 'demo' } });
    expect(deleted.body.data).toMatchObject({ deleted: true, saved: true, applied: true, restart_required: false });
    expect(transports[2]!.close).toHaveBeenCalled();
    expect(manager.status()).toEqual([]);
    const list = await call('GET', '/api/v1/mcp/servers', { deps });
    expect(list.body.data).toEqual([]);
  });

  it('connect failure: saved but applied:false with error, list shows true state', async () => {
    const { deps, manager, fail } = liveFixture();
    await manager.start();
    fail.value = true;
    const created = await call('POST', '/api/v1/mcp/servers', {
      deps, body: { name: 'demo', command: 'node' },
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      saved: true, applied: false, restart_required: false, connected: false,
    });
    expect(created.body.data.live.servers[0]).toMatchObject({ id: 'demo', applied: false });
    expect(created.body.data.live.servers[0].error).toContain('ENOENT');
    expect(created.body.message).toContain('live apply failed');
    // Persisted (list shows the server) but honestly disconnected + errlogs.
    const list = await call('GET', '/api/v1/mcp/servers', { deps });
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ name: 'demo', connected: false });
    expect(list.body.data[0].errlogs[0]).toContain('ENOENT');
    // Fixing the cause and re-saving the same config retries live.
    fail.value = false;
    const retried = await call('PATCH', '/api/v1/mcp/servers/enabled', {
      deps, body: { server_name: 'demo', enabled: true },
    });
    expect(retried.body.data).toMatchObject({ applied: true, connected: true, tools: ['echo'] });
  });

  it('live apply never logs env/header secret values', async () => {
    const { deps, manager, logs, fail } = liveFixture();
    await manager.start();
    const secret = ['sk', 'live', 'SECRETVALUE', '12345'].join('-');
    const created = await call('POST', '/api/v1/mcp/servers', {
      deps,
      body: { name: 'web', transport: 'streamable_http', url: 'https://example.com/mcp', headers: { authorization: `Bearer ${secret}` } },
    });
    expect(created.body.data.applied).toBe(true);
    fail.value = true;
    await call('PUT', '/api/v1/mcp/servers/by-name', {
      deps,
      body: { server_name: 'web', config: { name: 'web', transport: 'streamable_http', url: 'https://example.com/other', headers: { authorization: `Bearer ${secret}` }, oldName: 'web' } },
    });
    expect(logs.join('\n')).not.toContain(secret);
  });

  it('without live capability: honest restart_required degradation', async () => {
    const { deps } = fixture();
    const created = await call('POST', '/api/v1/mcp/servers', {
      deps, body: { name: 'demo', command: 'node' },
    });
    expect(created.body.data).toMatchObject({
      saved: true, applied: false, restart_required: true, connected: false,
    });
    expect(created.body.data.live).toBeUndefined();
    expect(route('PATCH', '/api/v1/mcp/servers/enabled').status).toBe('real');
  });
});
