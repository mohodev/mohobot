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
import { createHash } from 'node:crypto';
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
    storage?: unknown;
  };
  snapshots?: () => BotSnapshot[];
  rootDir?: string;
  dataDir?: string;
  /** SQLite KV (first-notice read state). */
  storage?: unknown;
  /** Files-domain store, for quota/usage reporting in storage status. */
  filesStore?: FilesQuotaLike;
  files?: FilesQuotaLike;
}

/** Structural slice of FilesStore (avoids a hard import cycle). */
export interface FilesQuotaLike {
  quotaStatus(): {
    bytes: number; files: number; pendingBytes: number; pendingSessions: number;
    quotaBytesTotal: number; quotaBytesPerOwner: number;
  };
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
  // Files domain (<dataDir>/files: objects + tmp + metadata db) is part
  // of the recursive data total already; surface it as its own category
  // plus live quota usage when the store is wired into deps. Files are
  // user content, never a cleanup target here.
  const files = dirStat(path.join(dataDir, 'files'));
  let filesQuota: Rec | null = null;
  const filesStore = deps.filesStore ?? deps.files;
  if (filesStore && typeof filesStore.quotaStatus === 'function') {
    try {
      const quota = filesStore.quotaStatus();
      filesQuota = {
        used_bytes: quota.bytes,
        file_count: quota.files,
        pending_bytes: quota.pendingBytes,
        pending_sessions: quota.pendingSessions,
        // Store convention 0 = unlimited; report null so the UI does
        // not render a literal zero-byte quota.
        quota_total_bytes: quota.quotaBytesTotal > 0 ? quota.quotaBytesTotal : null,
        quota_per_owner_bytes: quota.quotaBytesPerOwner > 0 ? quota.quotaBytesPerOwner : null,
      };
    } catch {
      filesQuota = null;
    }
  }
  return {
    ...categories,
    files,
    files_quota: filesQuota,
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


// ---------------------------------------------------------------------------
// first-notice (real) + ghproxy/pypi probes (degraded) — degraded-sweep 包。
//
// first-notice: 前端只有 ReadmeDialog 的 first-notice 模式与 i18n 文案
// （FIRST_NOTICE.md 不存在/为空时显示 empty），没有页面真调用。做真
// 方式：读 rootDir/dataDir 下真实存在的 FIRST_NOTICE[.locale].md
// （运维放置，限 256KiB），不存在时 content 为空、exists=false；
// 已读状态按内容哈希持久化到 SQLite KV，同一内容第二次起 read=true，
// 内容变更后重新 read=false。无 KV 时 read=null 并注明，不假装已读。
//
// ghproxy/pypi speed/test 保持 degraded：请求体是调用方给的任意
// proxy_url/index_url，做真等于在本地常驻进程里开一个任意 URL 出站
// 探测面（SSRF/DNS rebinding/内网扫描），而 MohoBot 是 Node 运行时：
// 没有 pip 依赖安装、没有 ghproxy 消费者，测速结果无处使用。只测
// 固定官方端点则与「测这个代理/镜像」的语义不符、结果误导。先校验
// URL 形状（400），再明确 409，不发出任何出站请求。
// ---------------------------------------------------------------------------

const FIRST_NOTICE_KEY = 'v1-stats:first-notice:read';
const FIRST_NOTICE_MAX_BYTES = 256 * 1024;

interface FirstNoticeKv {
  get<T>(key: string): Promise<T | undefined>;
  save<T>(key: string, value: T): Promise<void>;
}

function firstNoticeKv(deps: StatsDeps): FirstNoticeKv | undefined {
  const candidate = (deps.storage ?? deps.opts?.storage) as Partial<FirstNoticeKv> | undefined;
  return candidate && typeof candidate.get === 'function' && typeof candidate.save === 'function'
    ? (candidate as FirstNoticeKv)
    : undefined;
}

function readFirstNoticeFile(deps: StatsDeps, locale: string): { content: string; source: string } | undefined {
  const names = locale
    ? [`FIRST_NOTICE.${locale}.md`, 'FIRST_NOTICE.md']
    : ['FIRST_NOTICE.md'];
  const dirs = [dataDirOf(deps), rootDirOf(deps)];
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        if (stat.size > FIRST_NOTICE_MAX_BYTES) continue;
        const content = readFileSync(file, 'utf8');
        if (content.trim()) return { content, source: name };
      } catch {
        // Missing/unreadable: try the next candidate.
      }
    }
  }
  return undefined;
}

async function firstNotice(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const rawLocale = String(queryOf(ctx).locale ?? '').trim();
  const locale = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(rawLocale) ? rawLocale : '';
  const found = readFirstNoticeFile(deps, locale);
  if (!found) {
    return ok({
      content: '',
      exists: false,
      locale: locale || null,
      read: true,
      first_seen_at: null,
    });
  }
  const hash = createHash('sha256').update(found.content).digest('hex');
  const kv = firstNoticeKv(deps);
  let read: boolean | null = null;
  let firstSeenAt: number | null = null;
  if (kv) {
    try {
      const stored = await kv.get<{ hash?: string; first_seen_at?: number }>(FIRST_NOTICE_KEY);
      if (stored && stored.hash === hash) {
        read = true;
        firstSeenAt = typeof stored.first_seen_at === 'number' ? stored.first_seen_at : null;
      } else {
        firstSeenAt = Date.now();
        await kv.save(FIRST_NOTICE_KEY, { hash, first_seen_at: firstSeenAt });
        read = false;
      }
    } catch {
      read = null;
      firstSeenAt = null;
    }
  }
  return ok({
    content: found.content,
    exists: true,
    source: found.source,
    locale: locale || null,
    read,
    first_seen_at: firstSeenAt,
    ...(kv ? {} : { note: 'read state unavailable: storage KV not wired' }),
  });
}

function probeDegraded(ctx: V1Context, field: 'proxy_url' | 'index_url', kind: string): Result {
  const raw = bodyOf(ctx)[field];
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return err(400, `${field} is required`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return err(400, `${field} must be a valid URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return err(400, `${field} must be an http(s) URL`);
  }
  return {
    status: 409,
    body: {
      status: 'error',
      message: `degraded: ${kind} probing is not supported by MohoBot `
        + '(Node.js runtime with no pip/ghproxy consumer; arbitrary-URL '
        + 'outbound probing from a local resident process is an SSRF surface)',
      data: { degraded: true, code: 'PROBE_UNAVAILABLE', probed: false },
    },
  };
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
  defineRoute({
    method: 'GET', path: '/api/v1/stats/first-notice', action: 'v1.stats.get-first-notice', permission: 'status.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => firstNotice(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/stats/ghproxy/test', action: 'v1.stats.test-ghproxy-connection', permission: 'config.write', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => probeDegraded(ctx, 'proxy_url', 'ghproxy'),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/stats/ghproxy/speed', action: 'v1.stats.measure-ghproxy-speed', permission: 'config.write', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => probeDegraded(ctx, 'proxy_url', 'ghproxy'),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/stats/pypi-index/test', action: 'v1.stats.test-pypi-index-connection', permission: 'config.write', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => probeDegraded(ctx, 'index_url', 'pypi-index'),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/stats/pypi-index/speed', action: 'v1.stats.measure-pypi-index-speed', permission: 'config.write', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => probeDegraded(ctx, 'index_url', 'pypi-index'),
  }),
];
