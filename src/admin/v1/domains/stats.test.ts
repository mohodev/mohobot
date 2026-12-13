import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// registry.ts 由框架包提供，尚未落地；defineRoute 在测试里是恒等函数。
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './stats.js';
import { TraceStore } from './trace-store.js';
import type { BotSnapshot } from '../../../bot/runtime.js';

type Rec = Record<string, any>;

function route(method: string, pathName: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === pathName);
  if (!found) throw new Error(`route not registered: ${method} ${pathName}`);
  return found;
}

async function call(method: string, pathName: string, ctx: Rec): Promise<Rec> {
  return route(method, pathName).handler({ params: {}, query: {}, body: {}, ...ctx });
}

function snapshot(overrides: Rec = {}): BotSnapshot {
  return {
    id: 'main',
    name: 'Main Bot',
    running: true,
    adapter: 'discord',
    model: 'mock-model',
    provider: 'mock',
    gateway: { connected: true, ping: 42, reconnects: 0 },
    sessions: 2,
    plugins: [{ id: 'demo', state: 'enabled', errors: 0 }],
    pipeline: { handled: 5, replied: 4, skipped: 1, aiFailures: 0, rateLimited: 0 },
    ...overrides,
  } as BotSnapshot;
}

describe('v1 stats domain', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-v1-stats-'));
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'mohobot', version: '9.9.9-test' }));
    await fs.mkdir(path.join(root, 'dashboard'), { recursive: true });
    await fs.writeFile(path.join(root, 'dashboard', 'package.json'), JSON.stringify({ name: 'dash', version: '8.8.8-test' }));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function deps(bots: BotSnapshot[] = [snapshot()]): Rec {
    return { opts: { snapshots: () => bots, rootDir: root } };
  }

  it('version/versions read real package.json values', async () => {
    const version = await call('GET', '/api/v1/stats/version', { deps: deps() });
    expect(version.body.data.version).toBe('9.9.9-test');
    expect(version.body.data.dashboard_version).toBe('8.8.8-test');
    expect(version.body.data.runtime).toMatchObject({ name: 'mohobot', version: '9.9.9-test' });
    // Settings renders update/restart opt-in state from version, no click needed.
    expect(version.body.data.dashboard_restart).toMatchObject({
      env: 'MOHO_ALLOW_DASHBOARD_RESTART', enabled: false,
    });
    expect(version.body.data.dashboard_restart.how_to_enable)
      .toContain('MOHO_ALLOW_DASHBOARD_RESTART=1');
    expect(version.body.data.dashboard_restart.behavior).toContain('supervisor must relaunch');
    expect(version.body.data.dashboard_update).toMatchObject({
      env: 'MOHO_ALLOW_DASHBOARD_UPDATE', enabled: false,
    });

    const versions = await call('GET', '/api/v1/stats/versions', { deps: deps() });
    expect(versions.body.data).toMatchObject({
      webui_version: '8.8.8-test',
      // 主字段是 mohobot_*；astrbot_* 仅兼容别名，值同为 MohoBot 版本。
      mohobot_version: '9.9.9-test',
      mohobot_code_version: '9.9.9-test',
      astrbot_version: '9.9.9-test',
      astrbot_code_version: '9.9.9-test',
    });
  });

  it('start-time is the real process start, not 0', async () => {
    const res = await call('GET', '/api/v1/stats/start-time', { deps: deps() });
    const startTime = res.body.data.start_time as number;
    expect(startTime).toBeGreaterThan(0);
    expect(Math.abs(Date.now() / 1000 - process.uptime() - startTime)).toBeLessThan(5);
  });

  it('provider-tokens aggregates UsageRecorder totals per bot', async () => {
    const usage = {
      totals: vi.fn(async (_botId: string, _days: number) => [
        { module: 'reply', name: '主回复', calls: 3, input: 100, output: 50 },
        { module: 'summary', name: '上下文总结', calls: 1, input: 20, output: 5 },
      ]),
    };
    const res = await call('GET', '/api/v1/stats/provider-tokens', {
      deps: deps([snapshot({ usage }), snapshot({ id: 'bare' })]),
      query: { days: '3' },
    });
    expect(usage.totals).toHaveBeenCalledWith('main', 3);
    expect(res.body.data.days).toBe(3);
    expect(res.body.data.total_tokens).toBe(175);
    expect(res.body.data.items[0]).toMatchObject({
      bot_id: 'main', provider: 'mock', usage_available: true,
      calls: 4, input_tokens: 120, output_tokens: 55, total_tokens: 175,
    });
    expect(res.body.data.items[1].usage_available).toBe(false);
  });

  it('storage reports real data-dir occupancy by category', async () => {
    await fs.mkdir(path.join(root, 'data', 'logs'), { recursive: true });
    await fs.mkdir(path.join(root, 'data', 'cache'), { recursive: true });
    await fs.writeFile(path.join(root, 'data', 'logs', 'a.log'), 'x'.repeat(100));
    await fs.writeFile(path.join(root, 'data', 'cache', 'b.bin'), 'y'.repeat(50));
    await fs.writeFile(path.join(root, 'data', 'mohobot.db'), 'z'.repeat(1000));

    const res = await call('GET', '/api/v1/stats/storage', { deps: deps() });
    expect(res.body.data.logs).toMatchObject({ size_bytes: 100, file_count: 1, exists: true });
    expect(res.body.data.cache).toMatchObject({ size_bytes: 50, file_count: 1, exists: true });
    expect(res.body.data.traces).toMatchObject({ size_bytes: 0, file_count: 0, exists: false, entries: 0 });
    // A storage read must not create the trace store as a side effect.
    await expect(fs.stat(path.join(root, 'data', 'trace'))).rejects.toThrow();
    expect(res.body.data.total_bytes).toBe(1150);
    expect(res.body.data.cleanable_bytes).toBe(150);
    expect(res.body.data.files).toMatchObject({ size_bytes: 0, exists: false });
    expect(res.body.data.files_quota).toBeNull();
  });

  it('storage surfaces files-domain usage and quota', async () => {
    await fs.mkdir(path.join(root, 'data', 'files', 'objects'), { recursive: true });
    await fs.writeFile(path.join(root, 'data', 'files', 'objects', 'a.txt'), 'x'.repeat(30));
    await fs.writeFile(path.join(root, 'data', 'files', 'files.db'), 'y'.repeat(10));
    const filesStore = {
      quotaStatus: () => ({
        bytes: 30, files: 1, pendingBytes: 5, pendingSessions: 1,
        quotaBytesTotal: 8000, quotaBytesPerOwner: 0,
      }),
    };
    const res = await call('GET', '/api/v1/stats/storage',
      { deps: { ...deps(), filesStore } });
    expect(res.body.data.files).toMatchObject({ size_bytes: 40, file_count: 2, exists: true });
    // Files bytes are already inside the recursive data total.
    expect(res.body.data.total_bytes).toBe(40);
    expect(res.body.data.files_quota).toEqual({
      used_bytes: 30, file_count: 1, pending_bytes: 5, pending_sessions: 1,
      quota_total_bytes: 8000, quota_per_owner_bytes: null,
    });
    // Files are user content: not a cleanup target.
    const invalid = await call('POST', '/api/v1/stats/storage/cleanup',
      { deps: deps(), body: { target: 'files' } });
    expect(invalid.status).toBe(400);
  });

  it('cleanup really deletes only allowlisted categories and reports real amounts', async () => {
    await fs.mkdir(path.join(root, 'data', 'logs', 'nested'), { recursive: true });
    await fs.mkdir(path.join(root, 'data', 'cache'), { recursive: true });
    await fs.writeFile(path.join(root, 'data', 'logs', 'a.log'), 'x'.repeat(100));
    await fs.writeFile(path.join(root, 'data', 'logs', 'nested', 'b.log'), 'x'.repeat(10));
    await fs.writeFile(path.join(root, 'data', 'cache', 'c.bin'), 'y'.repeat(50));
    await fs.writeFile(path.join(root, 'data', 'mohobot.db'), 'z'.repeat(1000));

    const res = await call('POST', '/api/v1/stats/storage/cleanup', { deps: deps(), body: { target: 'logs' } });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ target: 'logs', removed_bytes: 110, processed_files: 2, removed_traces: 0 });
    expect(res.body.data.status.logs.size_bytes).toBe(0);
    // 非白名单文件与其它类别不动。
    await expect(fs.stat(path.join(root, 'data', 'mohobot.db'))).resolves.toBeTruthy();
    await expect(fs.stat(path.join(root, 'data', 'cache', 'c.bin'))).resolves.toBeTruthy();
    await expect(fs.stat(path.join(root, 'data', 'logs', 'a.log'))).rejects.toThrow();

    const all = await call('POST', '/api/v1/stats/storage/cleanup', { deps: deps(), body: { target: 'all' } });
    expect(all.body.data).toMatchObject({ removed_bytes: 50, processed_files: 1 });

    const empty = await call('POST', '/api/v1/stats/storage/cleanup', { deps: deps(), body: { target: 'traces' } });
    expect(empty.body.data).toMatchObject({ removed_bytes: 0, processed_files: 0, removed_traces: 0 });

    const invalid = await call('POST', '/api/v1/stats/storage/cleanup', { deps: deps(), body: { target: 'data' } });
    expect(invalid.status).toBe(400);
    expect(invalid.body.status).toBe('error');
  });

  it('traces category reports the real trace.db and cleanup prunes expired rows', async () => {
    const dataDir = path.join(root, 'data');
    const t0 = Date.now() - 40 * 86_400_000;
    // Seed at t0 (retention 30d: rows are fresh then), then hand stats a
    // store whose clock is now, so the same rows are expired at cleanup.
    const seed = new TraceStore({ dataDir, now: () => t0 });
    for (const id of ['old-1', 'old-2', 'old-3']) {
      seed.record({ id, source: 'chat', status: 'ok', startedAt: t0 });
    }
    seed.close();
    // Legacy traces/ leftovers count and clean as files.
    await fs.mkdir(path.join(dataDir, 'traces'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'traces', 'legacy.txt'), 'x'.repeat(25));

    const store = new TraceStore({ dataDir });
    try {
      const traceDeps = { ...deps(), dataDir, traceStore: store };
      const status = await call('GET', '/api/v1/stats/storage', { deps: traceDeps });
      expect(status.body.data.traces.exists).toBe(true);
      expect(status.body.data.traces.entries).toBe(3);
      expect(status.body.data.traces.db_bytes).toBeGreaterThan(0);
      expect(status.body.data.traces.size_bytes).toBeGreaterThan(25);
      expect(status.body.data.traces.legacy_bytes).toBe(25);
      // trace.db bytes are inside the data total but not promised cleanable.
      expect(status.body.data.cleanable_bytes).toBe(25);

      const cleaned = await call('POST', '/api/v1/stats/storage/cleanup',
        { deps: traceDeps, body: { target: 'traces' } });
      expect(cleaned.status).toBe(200);
      expect(cleaned.body.data).toMatchObject({
        target: 'traces', removed_traces: 3, removed_bytes: 25, processed_files: 1,
      });
      expect(cleaned.body.data.status.traces.entries).toBe(0);
      expect(store.count()).toBe(0);
      // The db itself survives (settings + future rows live there).
      await expect(fs.stat(path.join(dataDir, 'trace', 'trace.db'))).resolves.toBeTruthy();
      await expect(fs.stat(path.join(dataDir, 'traces', 'legacy.txt'))).rejects.toThrow();

      const again = await call('POST', '/api/v1/stats/storage/cleanup',
        { deps: traceDeps, body: { target: 'traces' } });
      expect(again.body.data).toMatchObject({ removed_traces: 0, removed_bytes: 0 });
    } finally {
      store.close();
    }
  });

  it('traces cleanup failure is an explicit 502 and deletes nothing', async () => {
    const dataDir = path.join(root, 'data');
    await fs.mkdir(path.join(dataDir, 'traces'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'traces', 'legacy.txt'), 'x'.repeat(10));
    const brokenStore = {
      prune: () => { throw new Error('db corrupt'); },
      storageInfo: () => { throw new Error('db corrupt'); },
    };
    const res = await call('POST', '/api/v1/stats/storage/cleanup', {
      deps: { ...deps(), dataDir, traceStore: brokenStore },
      body: { target: 'all' },
    });
    expect(res.status).toBe(502);
    expect(res.body.message).toContain('trace cleanup failed');
    await expect(fs.stat(path.join(dataDir, 'traces', 'legacy.txt'))).resolves.toBeTruthy();
  });

  it('cleanup route requires confirmation (destructive)', () => {
    expect(route('POST', '/api/v1/stats/storage/cleanup')).toMatchObject({ risk: 'impact', confirmation: true });
  });

  it('stats overview keeps existing fields and adds real sections', async () => {
    const usage = {
      totals: vi.fn(async (_botId: string, days: number) =>
        days === 1
          ? [{ module: 'reply', calls: 1, input: 10, output: 5 }]
          : [{ module: 'reply', calls: 2, input: 30, output: 10 }]),
    };
    const res = await call('GET', '/api/v1/stats', { deps: deps([snapshot({ usage })]) });
    expect(res.body.data).toMatchObject({ bots: 1, online_bots: 1, total_sessions: 2, message_count: 5 });
    expect(res.body.data.start_time).toBeGreaterThan(0);
    expect(res.body.data.daily_usage.today.tokens).toBe(15);
    expect(res.body.data.daily_usage.yesterday.tokens).toBe(25);
    expect(res.body.data.daily_usage.today.messages).toBeNull();
    expect(res.body.data.system.memory.total).toBeGreaterThan(0);
    expect(res.body.data.platform_count).toBe(1);
    expect(res.body.data.plugin_count).toBe(1);

    const sectioned = await call('GET', '/api/v1/stats', { deps: deps(), query: { sections: 'process' } });
    expect(sectioned.body.data.memory).toBeGreaterThan(0);
    expect(sectioned.body.data.system).toBeUndefined();
    expect(sectioned.body.data.daily_usage).toBeUndefined();

    const bad = await call('GET', '/api/v1/stats', { deps: deps(), query: { sections: 'nope' } });
    expect(bad.status).toBe(400);
  });

  it('system/restart: dangerous+confirmation, default refusal, opt-in graceful signal', async () => {
    // degraded, not real: default deployment only refuses (opt-in off).
    expect(route('POST', '/api/v1/system/restart')).toMatchObject({
      permission: 'runtime.restart', risk: 'dangerous', confirmation: true, status: 'degraded',
    });
    // 默认（opt-in 关）：409 拒绝并明示监督者语义，绝不假装成功。
    const signals: string[] = [];
    const offDeps = {
      opts: {
        ...deps().opts,
        restart: { env: {}, signal: (sig: string) => signals.push(sig), delayMs: 0 },
      },
    };
    const refused = await call('POST', '/api/v1/system/restart', {
      deps: offDeps, body: { confirmed: true },
    });
    expect(refused.status).toBe(409);
    expect(refused.body.status).toBe('error');
    expect(refused.body.data.opt_in).toMatchObject({
      env: 'MOHO_ALLOW_DASHBOARD_RESTART', enabled: false,
      how_to_enable: expect.stringContaining('MOHO_ALLOW_DASHBOARD_RESTART=1'),
      behavior: expect.stringContaining('SIGTERM'),
    });
    expect(refused.body.data.notes.join(' ')).toContain('on-failure');
    expect(signals).toEqual([]);

    // opt-in 开但未 confirmed：400，仍不发信号。
    const onDeps = {
      opts: {
        ...deps().opts,
        restart: {
          env: { MOHO_ALLOW_DASHBOARD_RESTART: '1' },
          signal: (sig: string) => signals.push(sig),
          delayMs: 0,
        },
      },
    };
    const unconfirmed = await call('POST', '/api/v1/system/restart', { deps: onDeps, body: {} });
    expect(unconfirmed.status).toBe(400);
    expect(signals).toEqual([]);

    // opt-in + confirmed：202 后对自身发 SIGTERM（mock 捕获，不真发）。
    const res = await call('POST', '/api/v1/system/restart', {
      deps: onDeps, body: { confirmed: true },
    });
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({
      degraded: false, restarting: true, signal: 'SIGTERM', exit_code: 0,
      graceful: true, supervisor_required: true,
      opt_in: { env: 'MOHO_ALLOW_DASHBOARD_RESTART', enabled: true },
    });
    expect(res.body.data.notes.join(' ')).toContain('maritime');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(signals).toEqual(['SIGTERM']);
  });
});

describe('v1 stats first-notice + ghproxy/pypi probes', () => {
  let root: string;
  const rows = new Map<string, unknown>();
  const kv = {
    async get<T>(key: string): Promise<T | undefined> {
      const value = rows.get(key);
      return value === undefined ? undefined : (structuredClone(value) as T);
    },
    async save<T>(key: string, value: T): Promise<void> {
      rows.set(key, structuredClone(value));
    },
  };

  beforeEach(async () => {
    rows.clear();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-v1-first-notice-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function noticeDeps(): Rec {
    return { rootDir: root, dataDir: path.join(root, 'data'), storage: kv, snapshots: () => [] };
  }

  it('registers first-notice and the 4 probes real', () => {
    const table = [
      'GET /api/v1/stats/first-notice',
      'POST /api/v1/stats/ghproxy/test',
      'POST /api/v1/stats/ghproxy/speed',
      'POST /api/v1/stats/pypi-index/test',
      'POST /api/v1/stats/pypi-index/speed',
    ].map((key) => {
      const [method, pathName] = key.split(' ');
      const r = route(method!, pathName!);
      return `${key} ${r.permission} ${r.risk} ${r.confirmation} ${r.status}`;
    });
    expect(table).toEqual([
      'GET /api/v1/stats/first-notice status.read read false real',
      'POST /api/v1/stats/ghproxy/test config.write read false real',
      'POST /api/v1/stats/ghproxy/speed config.write read false real',
      'POST /api/v1/stats/pypi-index/test config.write read false real',
      'POST /api/v1/stats/pypi-index/speed config.write read false real',
    ]);
  });


  it('first-notice is a real empty state when no FIRST_NOTICE.md exists', async () => {
    const res = await call('GET', '/api/v1/stats/first-notice', { deps: noticeDeps() });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ content: '', exists: false, read: true });
  });

  it('first-notice serves the real file and persists read state by content hash', async () => {
    await fs.writeFile(path.join(root, 'FIRST_NOTICE.md'), '# Welcome\nhello');
    const first = await call('GET', '/api/v1/stats/first-notice', { deps: noticeDeps() });
    expect(first.body.data).toMatchObject({ exists: true, read: false });
    expect(first.body.data.content).toContain('Welcome');
    expect(first.body.data.first_seen_at).toBeGreaterThan(0);

    const second = await call('GET', '/api/v1/stats/first-notice', { deps: noticeDeps() });
    expect(second.body.data.read).toBe(true);
    expect(second.body.data.first_seen_at).toBe(first.body.data.first_seen_at);

    // Content change resets the read state.
    await fs.writeFile(path.join(root, 'FIRST_NOTICE.md'), '# Welcome v2');
    const third = await call('GET', '/api/v1/stats/first-notice', { deps: noticeDeps() });
    expect(third.body.data.read).toBe(false);
  });

  it('first-notice honours a locale file and rejects locale traversal', async () => {
    await fs.writeFile(path.join(root, 'FIRST_NOTICE.md'), 'default notice');
    await fs.writeFile(path.join(root, 'FIRST_NOTICE.zh-CN.md'), 'localized notice');
    const localized = await call('GET', '/api/v1/stats/first-notice', {
      deps: noticeDeps(), query: { locale: 'zh-CN' },
    });
    expect(localized.body.data.content).toBe('localized notice');

    const traversal = await call('GET', '/api/v1/stats/first-notice', {
      deps: noticeDeps(), query: { locale: '../../etc' },
    });
    expect(traversal.body.data.content).toBe('default notice');
    expect(traversal.body.data.locale).toBeNull();
  });

  // --- ghproxy/pypi probing: network is always mocked via mirrorProbe seams ---

  const PUBLIC_ADDR = [{ address: '93.184.216.34', family: 4 }];

  function textBody(text: string): AsyncIterable<Uint8Array> {
    return (async function* () { yield Buffer.from(text); })();
  }

  function probeDeps(request: Rec, extra: Rec = {}): Rec {
    return {
      ...noticeDeps(),
      mirrorProbe: {
        lookup: async () => PUBLIC_ADDR,
        request,
        ...extra,
      },
    };
  }

  it('ghproxy test probes a fixed upstream file through the proxy and reports honestly', async () => {
    const seen: string[] = [];
    const request = async (url: URL) => {
      seen.push(url.href);
      return { status: 200, headers: {}, body: textBody('# readme') };
    };
    const res = await call('POST', '/api/v1/stats/ghproxy/test', {
      deps: probeDeps(request), body: { proxy_url: 'https://proxy.example/' },
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual(['https://proxy.example/https://raw.githubusercontent.com/github/gitignore/main/README.md']);
    expect(res.body.data).toMatchObject({
      kind: 'ghproxy', mode: 'test', ok: true, any_ok: true, ok_count: 1,
      cached: false, applied: false, persisted: false,
      status_code: 200, error: null, speed_bytes_per_sec: null,
    });
    expect(res.body.data.latency_ms).toBeGreaterThanOrEqual(0);
    expect(res.body.data.results[0].measured_at).toBeTruthy();
    expect(res.body.data.probed_url).toContain('raw.githubusercontent.com');
  });

  it('pypi test probes <index>/simple/pip/ and http mirrors are allowed', async () => {
    const seen: string[] = [];
    const request = async (url: URL) => {
      seen.push(url.href);
      return { status: 200, headers: {}, body: textBody('<a href="x.whl">x</a>') };
    };
    const res = await call('POST', '/api/v1/stats/pypi-index/test', {
      deps: probeDeps(request), body: { index_url: 'https://mirror.example/pypi/simple' },
    });
    expect(res.body.data.ok).toBe(true);
    expect(seen).toEqual(['https://mirror.example/pypi/simple/pip/']);

    const httpRes = await call('POST', '/api/v1/stats/pypi-index/test', {
      deps: probeDeps(request), body: { index_url: 'http://mirror.example/simple/' },
    });
    expect(httpRes.body.data.ok).toBe(true);
    expect(seen[1]).toBe('http://mirror.example/simple/pip/');
  });

  it('pypi speed downloads a wheel from the simple page and measures throughput', async () => {
    const seen: string[] = [];
    const request = async (url: URL) => {
      seen.push(url.href);
      if (url.pathname.endsWith('/simple/pip/')) {
        return {
          status: 200, headers: {},
          body: textBody(
            '<a href="../../packages/pip-23.0-py3-none-any.whl#sha256=aa">old</a>'
            + '<a href="../../packages/pip-24.0-py3-none-any.whl#sha256=bb">new</a>',
          ),
        };
      }
      return { status: 200, headers: {}, body: textBody('w'.repeat(10_000)) };
    };
    const res = await call('POST', '/api/v1/stats/pypi-index/speed', {
      deps: probeDeps(request), body: { index_url: 'https://mirror.example/simple' },
    });
    expect(res.status).toBe(200);
    expect(seen[1]).toBe('https://mirror.example/packages/pip-24.0-py3-none-any.whl');
    expect(res.body.data).toMatchObject({ ok: true, bytes_read: 10_000, truncated: false });
    expect(res.body.data.speed_bytes_per_sec).toBeGreaterThan(0);
    expect(res.body.data.speed_mbps).toBeGreaterThan(0);
    expect(res.body.data.results[0].simple_url).toBe('https://mirror.example/simple/pip/');
  });

  it('pypi speed reports NO_WHEEL when the simple page has no wheel link', async () => {
    const request = async () => ({ status: 200, headers: {}, body: textBody('<html>no wheels</html>') });
    const res = await call('POST', '/api/v1/stats/pypi-index/speed', {
      deps: probeDeps(request), body: { index_url: 'https://mirror.example/simple' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ ok: false, error_code: 'NO_WHEEL' });
  });

  it('ghproxy speed caps the download and marks truncation', async () => {
    const seen: string[] = [];
    const request = async (url: URL) => {
      seen.push(url.href);
      return { status: 200, headers: {}, body: textBody('z'.repeat(5_000)) };
    };
    const res = await call('POST', '/api/v1/stats/ghproxy/speed', {
      deps: probeDeps(request, { maxBytes: 1_000 }), body: { proxy_url: 'https://proxy.example' },
    });
    expect(seen[0]).toContain('/https://github.com/github/gitignore/archive/refs/heads/main.zip');
    expect(res.body.data).toMatchObject({ ok: true, bytes_read: 1_000, truncated: true });
    expect(res.body.data.speed_bytes_per_sec).toBeGreaterThan(0);
  });

  it('probe timeout is reported per candidate, not as a fake success', async () => {
    const request = (_url: URL, _addrs: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    const res = await call('POST', '/api/v1/stats/ghproxy/test', {
      deps: probeDeps(request as Rec, { timeoutMs: 20 }), body: { proxy_url: 'https://slow.example' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ ok: false, error_code: 'TIMEOUT', status_code: null });
    expect(res.body.data.duration_ms).toBeLessThan(2_000);
  });

  it('SSRF: non-public DNS answers, IP literals, and private redirects never reach the request seam', async () => {
    const request = vi.fn(async () => ({ status: 200, headers: {}, body: textBody('x') }));

    const metadata = await call('POST', '/api/v1/stats/pypi-index/test', {
      deps: probeDeps(request, { lookup: async () => [{ address: '169.254.169.254', family: 4 }] }),
      body: { index_url: 'https://metadata.example/simple' },
    });
    expect(metadata.body.data).toMatchObject({ ok: false, error_code: 'SSRF_BLOCKED' });

    const mixed = await call('POST', '/api/v1/stats/pypi-index/test', {
      deps: probeDeps(request, {
        lookup: async () => [...PUBLIC_ADDR, { address: '10.0.0.5', family: 4 }],
      }),
      body: { index_url: 'https://mixed.example/simple' },
    });
    expect(mixed.body.data).toMatchObject({ ok: false, error_code: 'SSRF_BLOCKED' });

    const literal = await call('POST', '/api/v1/stats/ghproxy/test', {
      deps: probeDeps(request), body: { proxy_url: 'https://127.0.0.1' },
    });
    expect(literal.body.data).toMatchObject({ ok: false, error_code: 'SSRF_BLOCKED' });
    expect(request).not.toHaveBeenCalled();

    // Redirect hop is re-validated: public -> private is refused before fetching.
    const redirecting = vi.fn(async () => ({
      status: 302, headers: { location: 'https://internal.example/simple/pip/' }, body: textBody(''),
    }));
    const redirected = await call('POST', '/api/v1/stats/pypi-index/test', {
      deps: probeDeps(redirecting, {
        lookup: async (hostname: string) => (hostname === 'internal.example'
          ? [{ address: '192.168.1.1', family: 4 }]
          : PUBLIC_ADDR),
      }),
      body: { index_url: 'https://mirror.example/simple' },
    });
    expect(redirected.body.data).toMatchObject({ ok: false, error_code: 'SSRF_BLOCKED' });
    expect(redirecting).toHaveBeenCalledTimes(1);

    // https -> http downgrade redirect is refused.
    const downgrading = vi.fn(async () => ({
      status: 302, headers: { location: 'http://mirror.example/simple/pip/' }, body: textBody(''),
    }));
    const downgraded = await call('POST', '/api/v1/stats/pypi-index/test', {
      deps: probeDeps(downgrading), body: { index_url: 'https://mirror.example/simple' },
    });
    expect(downgraded.body.data).toMatchObject({ ok: false, error_code: 'SSRF_BLOCKED' });
    expect(downgrading).toHaveBeenCalledTimes(1);
  });

  it('invalid candidates fail per-item without probing; shape errors are 400', async () => {
    const request = vi.fn(async () => ({ status: 200, headers: {}, body: textBody('x') }));
    for (const bad of [
      'not a url',
      'ftp://mirror.example/simple',
      'https://user:pass@mirror.example/simple',
      'https://mirror.example:8443/simple',
      'https://mirror.example/simple?token=secret',
    ]) {
      const res = await call('POST', '/api/v1/stats/pypi-index/test', {
        deps: probeDeps(request), body: { index_url: bad },
      });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ ok: false, error_code: 'INVALID_URL' });
    }
    expect(request).not.toHaveBeenCalled();

    const missing = await call('POST', '/api/v1/stats/pypi-index/test', {
      deps: probeDeps(request), body: {},
    });
    expect(missing.status).toBe(400);

    const tooMany = await call('POST', '/api/v1/stats/pypi-index/test', {
      deps: probeDeps(request),
      body: { index_urls: Array.from({ length: 9 }, (_, i) => `https://m${i}.example/simple`) },
    });
    expect(tooMany.status).toBe(400);

    const wrongType = await call('POST', '/api/v1/stats/ghproxy/test', {
      deps: probeDeps(request), body: { proxy_urls: 'https://proxy.example' },
    });
    expect(wrongType.status).toBe(400);
  });

  it('batch probe: partial failure is honest and concurrency is capped at 4', async () => {
    let inflight = 0;
    let maxInflight = 0;
    const request = async (url: URL) => {
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((resolve) => { setTimeout(resolve, 30); });
      inflight -= 1;
      return url.hostname === 'bad.example'
        ? { status: 404, headers: {}, body: textBody('nope') }
        : { status: 200, headers: {}, body: textBody('ok') };
    };
    const candidates = [
      'https://a.example', 'https://bad.example', 'https://b.example',
      'https://c.example', 'https://d.example', 'https://e.example',
    ];
    const res = await call('POST', '/api/v1/stats/ghproxy/test', {
      deps: probeDeps(request), body: { proxy_urls: candidates },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      candidate_count: 6, ok_count: 5, ok: false, any_ok: true,
    });
    expect(res.body.data.results.map((r: Rec) => r.url)).toEqual(candidates.map((c) => `${c}/`));
    expect(res.body.data.results[1]).toMatchObject({
      ok: false, status_code: 404, error_code: 'HTTP_ERROR',
    });
    expect(maxInflight).toBeLessThanOrEqual(4);
    expect(maxInflight).toBeGreaterThan(1);
  });
});
