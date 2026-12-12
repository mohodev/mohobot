import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// registry.ts 由框架包提供，尚未落地；defineRoute 在测试里是恒等函数。
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './stats.js';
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

    const versions = await call('GET', '/api/v1/stats/versions', { deps: deps() });
    expect(versions.body.data).toMatchObject({
      webui_version: '8.8.8-test',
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
    expect(res.body.data.traces).toMatchObject({ size_bytes: 0, file_count: 0, exists: false });
    expect(res.body.data.total_bytes).toBe(1150);
    expect(res.body.data.cleanable_bytes).toBe(150);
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
    expect(empty.body.data).toMatchObject({ removed_bytes: 0, processed_files: 0 });

    const invalid = await call('POST', '/api/v1/stats/storage/cleanup', { deps: deps(), body: { target: 'data' } });
    expect(invalid.status).toBe(400);
    expect(invalid.body.status).toBe('error');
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

  it('system/restart stays dangerous+confirmation and never fake-succeeds', async () => {
    expect(route('POST', '/api/v1/system/restart')).toMatchObject({
      permission: 'runtime.restart', risk: 'dangerous', confirmation: true,
    });
    const res = await call('POST', '/api/v1/system/restart', { deps: deps() });
    expect(res.status).toBe(409);
    expect(res.body.status).toBe('error');
  });
});
