/**
 * AstrBot `/api/v1/stats*` + `/api/v1/system/restart` 域（第一波包 12）。
 *
 * 全部做真：版本号读 package.json（rootDir 优先，其次模块相对路径，
 * src 与 dist 深度一致），start-time 取进程真实启动时刻，
 * provider-tokens 聚合各 bot snapshot 上的 UsageRecorder，
 * storage 递归统计 data 目录真实占用，cleanup 只删白名单子目录
 * （data/logs|cache|traces）内的普通文件并回报真实删除量。
 * system/restart 保持现有行为：dangerous + confirmation，handler
 * 明确 409（重启由宿主进程管理），不假装成功。
 *
 * deps 形状：与现有 AdminApiRouterDeps 对齐（`deps.opts.snapshots` /
 * `deps.opts.rootDir`），同时容忍扁平形状。data 目录默认
 * `<rootDir>/data`，可用 `deps.dataDir` / `deps.opts.dataDir` 覆盖
 * （DATA_DIR 拆分落地后接线层传真实值）。
 */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statfsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { runtimeMetrics } from '../../../core/runtime-metrics.js';
import { resolveDataDir } from '../../../core/data-dir.js';
import type { BotSnapshot } from '../../../bot/runtime.js';

export interface StatsDeps {
  opts?: {
    snapshots?: () => BotSnapshot[];
    rootDir?: string;
    dataDir?: string;
  };
  snapshots?: () => BotSnapshot[];
  rootDir?: string;
  dataDir?: string;
}

type Result = { status: number; body: unknown };
type Rec = Record<string, unknown>;

function ok(data: unknown, status = 200): Result {
  return { status, body: { status: 'ok', data } };
}
function err(status: number, message: string): Result {
  return { status, body: { status: 'error', message, data: {} } };
}
function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
function queryOf(ctx: V1Context): Rec {
  const q = (ctx as { query?: unknown }).query;
  if (q instanceof URLSearchParams) return Object.fromEntries(q.entries());
  return rec(q);
}
function bodyOf(ctx: V1Context): Rec {
  return rec((ctx as { body?: unknown }).body);
}
function depsOf(ctx: V1Context): StatsDeps {
  return rec((ctx as { deps?: unknown }).deps) as StatsDeps;
}
function snapshotsOf(deps: StatsDeps): BotSnapshot[] {
  const fn = deps.opts?.snapshots ?? deps.snapshots;
  return fn ? fn() : [];
}
function rootDirOf(deps: StatsDeps): string {
  return deps.opts?.rootDir ?? deps.rootDir ?? process.env.MOHO_ROOT ?? process.cwd();
}
function dataDirOf(deps: StatsDeps): string {
  return resolveDataDir({ dataDir: deps.opts?.dataDir ?? deps.dataDir, rootDir: rootDirOf(deps) });
}

/** 进程真实启动时刻（epoch 毫秒）。模块加载时锚定，避免 uptime 漂移。 */
const PROCESS_START_MS = Date.now() - Math.round(process.uptime() * 1000);

function readPackageVersion(file: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Rec;
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/** 真实版本号：rootDir/package.json 优先，其次相对模块位置向上找。 */
export function mohobotVersion(rootDir?: string): string {
  const candidates: string[] = [];
  if (rootDir) candidates.push(path.join(rootDir, 'package.json'));
  // src/admin/v1/domains/ 与 dist/admin/v1/domains/ 距仓库根都是 4 级。
  candidates.push(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'package.json'));
  for (const candidate of candidates) {
    const version = readPackageVersion(candidate);
    if (version) return version;
  }
  return '0.0.0-unknown';
}

function dashboardVersion(rootDir: string): string {
  return readPackageVersion(path.join(rootDir, 'dashboard', 'package.json')) ?? mohobotVersion(rootDir);
}

async function providerTokenItems(deps: StatsDeps, days: number): Promise<{ items: Rec[]; totalTokens: number }> {
  const items: Rec[] = [];
  let totalTokens = 0;
  for (const bot of snapshotsOf(deps)) {
    const usage = (bot as { usage?: { totals: (botId: string, days: number) => Promise<Array<Rec>> } }).usage;
    if (!usage) {
      items.push({
        bot_id: bot.id, provider: bot.provider ?? null, model: bot.model ?? null,
        usage_available: false, calls: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, modules: [],
      });
      continue;
    }
    const rows = await usage.totals(bot.id, days);
    const calls = rows.reduce((n, r) => n + (Number(r.calls) || 0), 0);
    const input = rows.reduce((n, r) => n + (Number(r.input) || 0), 0);
    const output = rows.reduce((n, r) => n + (Number(r.output) || 0), 0);
    totalTokens += input + output;
    items.push({
      bot_id: bot.id, provider: bot.provider ?? null, model: bot.model ?? null,
      usage_available: true, calls, input_tokens: input, output_tokens: output,
      total_tokens: input + output, modules: rows,
    });
  }
  return { items, totalTokens };
}

async function dailyTokens(deps: StatsDeps): Promise<{ today: number; yesterday: number }> {
  let today = 0;
  let twoDays = 0;
  for (const bot of snapshotsOf(deps)) {
    const usage = (bot as { usage?: { totals: (botId: string, days: number) => Promise<Array<Rec>> } }).usage;
    if (!usage) continue;
    const sum = (rows: Array<Rec>) => rows.reduce((n, r) => n + (Number(r.input) || 0) + (Number(r.output) || 0), 0);
    today += sum(await usage.totals(bot.id, 1));
    twoDays += sum(await usage.totals(bot.id, 2));
  }
  return { today, yesterday: Math.max(0, twoDays - today) };
}

interface DirStat { size_bytes: number; file_count: number; path: string; exists: boolean }

function dirStat(dir: string): DirStat {
  let size = 0;
  let files = 0;
  let exists = false;
  const walk = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    exists = true;
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          size += lstatSync(full).size;
          files += 1;
        }
        // 符号链接不跟随、不计数，避免统计/清理越界。
      } catch {
        /* 竞态删除等：跳过 */
      }
    }
  };
  walk(dir);
  if (!exists && existsSync(dir)) exists = true;
  return { size_bytes: size, file_count: files, path: dir, exists };
}

const CLEANABLE = ['logs', 'cache', 'traces'] as const;
type CleanableTarget = (typeof CLEANABLE)[number];

function storageStatus(deps: StatsDeps): Rec {
  const dataDir = dataDirOf(deps);
  const categories = Object.fromEntries(CLEANABLE.map((key) => [key, dirStat(path.join(dataDir, key))]));
  const data = dirStat(dataDir);
  const cleanableBytes = CLEANABLE.reduce((n, key) => n + (categories[key] as DirStat).size_bytes, 0);
  return {
    ...categories,
    data,
    total_bytes: data.size_bytes,
    cleanable_bytes: cleanableBytes,
    file_count: data.file_count,
  };
}

/** 只删白名单目录内的普通文件；返回真实删除字节/文件数。 */
function cleanDir(dir: string): { removed_bytes: number; processed_files: number } {
  let removedBytes = 0;
  let processed = 0;
  const walk = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          const size = lstatSync(full).size;
          rmSync(full);
          removedBytes += size;
          processed += 1;
        }
        // 符号链接/特殊文件：不删。
      } catch {
        /* 单文件失败不中断整体，计数只算真删掉的 */
      }
    }
  };
  walk(dir);
  return { removed_bytes: removedBytes, processed_files: processed };
}

function systemResources(dataDir: string): Rec {
  const totalMem = os.totalmem();
  const usedMem = totalMem - os.freemem();
  let disk: Rec | null = null;
  try {
    const fsStat = statfsSync(existsSync(dataDir) ? dataDir : path.dirname(dataDir));
    const total = Number(fsStat.blocks) * Number(fsStat.bsize);
    const free = Number(fsStat.bavail) * Number(fsStat.bsize);
    if (total > 0) {
      disk = { used: total - free, total, percent: Math.round(((total - free) / total) * 1000) / 10 };
    }
  } catch {
    disk = null;
  }
  const cpu = process.cpuUsage();
  const cpuSeconds = (cpu.user + cpu.system) / 1e6;
  const cpuPercent = process.uptime() > 0
    ? Math.round((cpuSeconds / process.uptime() / Math.max(1, os.cpus().length)) * 1000) / 10
    : 0;
  return {
    uptime_seconds: Math.floor(process.uptime()),
    cpu_percent: cpuPercent,
    memory: {
      used: usedMem,
      total: totalMem,
      percent: totalMem > 0 ? Math.round((usedMem / totalMem) * 1000) / 10 : 0,
    },
    disk,
    load_average: os.loadavg(),
    cpu_count: os.cpus().length,
  };
}

const SECTIONS = new Set(['messages', 'daily_usage', 'process', 'system', 'instances']);

async function statsOverview(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const query = queryOf(ctx);
  const bots = snapshotsOf(deps);

  let sections: Set<string> | undefined;
  if (query.sections !== undefined && String(query.sections).trim() !== '') {
    sections = new Set(String(query.sections).split(',').map((s) => s.trim()).filter(Boolean));
    for (const section of sections) {
      if (!SECTIONS.has(section)) return err(400, `unknown stats section: ${section}`);
    }
    if (sections.size === 0) return err(400, 'sections must not be empty');
  }
  const want = (name: string) => !sections || sections.has(name);

  const data: Rec = {
    bots: bots.length,
    online_bots: bots.filter((b) => b.running).length,
    total_sessions: bots.reduce((n, b) => n + (b.sessions ?? 0), 0),
    metrics: runtimeMetrics.snapshot(),
    now: new Date().toISOString(),
    start_time: Math.floor(PROCESS_START_MS / 1000),
    uptime_seconds: Math.floor(process.uptime()),
  };

  if (want('messages')) {
    data.message_count = bots.reduce((n, b) => n + (b.pipeline?.handled ?? 0), 0);
    data.replied_count = bots.reduce((n, b) => n + (b.pipeline?.replied ?? 0), 0);
    data.platform = bots.map((b) => ({
      id: b.id,
      name: b.name,
      type: b.adapter,
      running: Boolean(b.running),
      messages: b.pipeline?.handled ?? 0,
      sessions: b.sessions ?? 0,
    }));
  }
  if (want('daily_usage')) {
    const daily = await dailyTokens(deps);
    // tokens 是真实用量；messages/active_sessions 没有按日数据源，
    // 明确给 null 而不是编 0。
    data.daily_usage = {
      today: { tokens: daily.today, messages: null, active_sessions: null },
      yesterday: { tokens: daily.yesterday, messages: null, active_sessions: null },
    };
  }
  if (want('process')) {
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    data.cpu_percent = process.uptime() > 0
      ? Math.round((((cpu.user + cpu.system) / 1e6) / process.uptime() / Math.max(1, os.cpus().length)) * 1000) / 10
      : 0;
    data.memory = Math.round((mem.rss / 1024 / 1024) * 10) / 10; // MiB，与 generated 文档一致
    data.running = bots.some((b) => b.running);
    data.thread_count = null; // Node 无可靠线程数来源，不编造
  }
  if (want('system')) {
    data.system = systemResources(dataDirOf(deps));
  }
  if (want('instances')) {
    const plugins = bots.flatMap((b) => (b.plugins ?? []).map((p) => ({ bot_id: b.id, ...p })));
    data.platform_count = bots.length;
    data.plugin_count = plugins.length;
    data.plugins = plugins;
  }
  return ok(data);
}

const readStatus = { permission: 'status.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json' } as const;

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/stats', action: 'v1.stats', ...readStatus,
    handler: (ctx: V1Context) => statsOverview(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/stats/version', action: 'v1.stats.version', ...readStatus,
    handler: async (ctx: V1Context) => {
      const rootDir = rootDirOf(depsOf(ctx));
      const version = mohobotVersion(rootDir);
      return ok({
        version,
        dashboard_version: dashboardVersion(rootDir),
        change_pwd_hint: false,
        md5_pwd_hint: false,
        password_upgrade_required: false,
        runtime: { name: 'mohobot', version, node: process.version, platform: process.platform },
      });
    },
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/stats/versions', action: 'v1.stats.versions', ...readStatus,
    handler: async (ctx: V1Context) => {
      const rootDir = rootDirOf(depsOf(ctx));
      const version = mohobotVersion(rootDir);
      // 只报本地真实版本，不联网核查上游（联网功能优雅降级）。
      return ok({
        webui_version: dashboardVersion(rootDir),
        astrbot_version: version,
        astrbot_code_version: version,
      });
    },
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/stats/start-time', action: 'v1.stats.start-time', ...readStatus,
    handler: async () => ok({ start_time: Math.floor(PROCESS_START_MS / 1000) }),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/stats/provider-tokens', action: 'v1.stats.provider-tokens',
    permission: 'metrics.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx: V1Context) => {
      const rawDays = Number(queryOf(ctx).days);
      const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(30, Math.trunc(rawDays)) : 7;
      const { items, totalTokens } = await providerTokenItems(depsOf(ctx), days);
      return ok({ items, total_tokens: totalTokens, days });
    },
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/stats/storage', action: 'v1.stats.storage', ...readStatus,
    handler: async (ctx: V1Context) => ok(storageStatus(depsOf(ctx))),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/stats/storage/cleanup', action: 'v1.stats.storage.cleanup',
    // 现有 policy 是 reversible+不确认；真删文件是不可逆的，升为
    // impact+confirmation（前端 client 自动 nonce 后不影响体验）。
    // 权限暂沿用 status.read，待框架预登记 storage.cleanup 后替换。
    permission: 'status.read', risk: 'impact', confirmation: true, auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx: V1Context) => {
      const deps = depsOf(ctx);
      const target = String(bodyOf(ctx).target ?? 'all');
      if (target !== 'all' && !(CLEANABLE as readonly string[]).includes(target)) {
        return err(400, `invalid cleanup target: ${target}`);
      }
      const targets: CleanableTarget[] = target === 'all' ? [...CLEANABLE] : [target as CleanableTarget];
      const dataDir = dataDirOf(deps);
      let removedBytes = 0;
      let processedFiles = 0;
      for (const key of targets) {
        const result = cleanDir(path.join(dataDir, key));
        removedBytes += result.removed_bytes;
        processedFiles += result.processed_files;
      }
      return ok({
        target,
        cleaned: true,
        removed_bytes: removedBytes,
        processed_files: processedFiles,
        // MohoBot 没有独立 trace 存储，traces 目录清理只删文件，
        // 没有「条数」概念，明确报 0 而不是编造。
        removed_traces: 0,
        status: storageStatus(deps),
      });
    },
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/system/restart', action: 'v1.system.restart',
    permission: 'runtime.restart', risk: 'dangerous', confirmation: true, auth: 'session', status: 'degraded', transport: 'json',
    // 与现有行为一致：不盲目触发重启，明确报错而不是假装成功。
    handler: async () => err(409, 'runtime restart is managed by the host process'),
  }),
];
