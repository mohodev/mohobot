/**
 * AstrBot `/api/v1/stats*` + `/api/v1/system/restart` 域（第一波包 12）。
 *
 * 全部做真：版本号读 package.json（rootDir 优先，其次模块相对路径，
 * src 与 dist 深度一致），start-time 取进程真实启动时刻，
 * provider-tokens 聚合各 bot snapshot 上的 UsageRecorder，
 * storage 递归统计 data 目录真实占用，cleanup 只删白名单子目录
 * （data/logs|cache）内的普通文件并回报真实删除量。traces 类别
 * 对齐 trace store 的真实落点 `<dataDir>/trace/trace.db`（含 WAL）：
 * 统计含其占用与条数，cleanup 对它跑 trace store 的保留策略清理
 * （过期/超量真删，removed_traces 如实计数）；旧版 `<dataDir>/traces`
 * 目录若仍有残留文件，一并计入统计并在 cleanup 时删除。
 * system/restart：dangerous + confirmation，路由标 `degraded`
 * （默认部署只会拒绝，标 real 是注水；2026-12-13 诚实化），默认拒绝（409，重启由
 * 宿主进程管理）；仅当运维显式 opt-in（MOHO_ALLOW_DASHBOARD_RESTART=1，
 * 默认关）+ body confirmed=true 时才真重启——响应先回 202，再对自身
 * 发 SIGTERM 走 index.ts 既有优雅关停（gateway/admin/tasks/storage
 * 顺序关闭，退出码 0），由监督者拉起。无监督者/监督者策略不拉起
 * exit 0（systemd on-failure、docker on-failure）时进程就停下，
 * 响应 notes 逐形态明示，绝不假装成功。Maritime 上进程退出把生命
 * 周期交给平台，拉起时机是平台语义，优先平台重启/重新部署。
 *
 * deps 形状：与现有 AdminApiRouterDeps 对齐（`deps.opts.snapshots` /
 * `deps.opts.rootDir`），同时容忍扁平形状。data 目录默认
 * `<rootDir>/data`，可用 `deps.dataDir` / `deps.opts.dataDir` 覆盖
 * （DATA_DIR 拆分落地后接线层传真实值）。
 */
import { createHash } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statfsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { runtimeMetrics } from '../../../core/runtime-metrics.js';
import { resolveDataDir } from '../../../core/data-dir.js';
import { isPublicIp, type ImportUrlDeps, type ImportUrlResponse, type ResolvedAddress } from '../../../knowledge/import.js';
import { resolveTraceStore, type TraceStore } from './trace-store.js';
import { dashboardUpdateOptIn, optInStatus } from './updates.js';
import type { BotSnapshot } from '../../../bot/runtime.js';

/** Probe seams: same shape as knowledge-import, plus batch limits. */
export interface MirrorProbeDeps extends ImportUrlDeps {
  /** Whole-batch deadline; default 20s (test) / 30s (speed). */
  totalTimeoutMs?: number;
  /** Parallel candidates; clamped to 1..4. */
  concurrency?: number;
}

export interface RestartDeps {
  env?: Record<string, string | undefined>;
  /** 信号接缝（测试注入 mock，绝不真发信号）；默认对自身发 SIGTERM。 */
  signal?: (signal: NodeJS.Signals) => void;
  /** 响应回出后再发信号的延迟毫秒；默认 300，钳 0..10000。 */
  delayMs?: number;
}

export interface StatsDeps {
  opts?: {
    snapshots?: () => BotSnapshot[];
    rootDir?: string;
    dataDir?: string;
    storage?: unknown;
    mirrorProbe?: MirrorProbeDeps;
    traceStore?: TraceStore;
    restart?: RestartDeps;
  };
  restart?: RestartDeps;
  snapshots?: () => BotSnapshot[];
  rootDir?: string;
  dataDir?: string;
  /** SQLite KV (first-notice read state). */
  storage?: unknown;
  /** ghproxy/pypi probe seams (tests); defaults are real DNS + pinned request. */
  mirrorProbe?: MirrorProbeDeps;
  /** Files-domain store, for quota/usage reporting in storage status. */
  filesStore?: FilesQuotaLike;
  files?: FilesQuotaLike;
  /** Trace store override (tests); default resolves per dataDir. */
  traceStore?: TraceStore;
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
function err(status: number, message: string, data: Rec = {}): Result {
  return { status, body: { status: 'error', message, data } };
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

/**
 * The trace store for this dataDir, or undefined when no trace data
 * exists yet. A storage *read* must not create `<dataDir>/trace/` as a
 * side effect, so the shared store is only resolved once trace.db is
 * on disk (an injected store always wins).
 */
function traceStoreOf(deps: StatsDeps, dataDir: string): TraceStore | undefined {
  const injected = deps.traceStore ?? deps.opts?.traceStore;
  if (injected) return injected;
  if (!existsSync(path.join(dataDir, 'trace', 'trace.db'))) return undefined;
  try {
    return resolveTraceStore({ dataDir });
  } catch {
    return undefined;
  }
}

/**
 * traces category = trace store dir (`<dataDir>/trace`, db + WAL) plus
 * any legacy `<dataDir>/traces` leftovers. `entries` is the real trace
 * row count when the store is readable, else null (never invented).
 */
function tracesStat(deps: StatsDeps, dataDir: string): Rec {
  const storeDir = dirStat(path.join(dataDir, 'trace'));
  const legacy = dirStat(path.join(dataDir, 'traces'));
  let entries: number | null = null;
  let dbBytes: number | null = null;
  const store = traceStoreOf(deps, dataDir);
  if (store) {
    try {
      const info = store.storageInfo();
      entries = info.entries;
      dbBytes = info.db_bytes;
    } catch {
      entries = null;
      dbBytes = null;
    }
  } else if (!storeDir.exists && !legacy.exists) {
    entries = 0;
  }
  return {
    size_bytes: storeDir.size_bytes + legacy.size_bytes,
    file_count: storeDir.file_count + legacy.file_count,
    path: path.join(dataDir, 'trace'),
    exists: storeDir.exists || legacy.exists,
    entries,
    db_bytes: dbBytes,
    legacy_bytes: legacy.size_bytes,
    legacy_file_count: legacy.file_count,
  };
}

function storageStatus(deps: StatsDeps): Rec {
  const dataDir = dataDirOf(deps);
  const categories: Record<string, Rec> = {
    logs: { ...dirStat(path.join(dataDir, 'logs')) },
    cache: { ...dirStat(path.join(dataDir, 'cache')) },
    traces: tracesStat(deps, dataDir),
  };
  const data = dirStat(dataDir);
  // Cleanable = bytes a cleanup actually frees as files: logs + cache
  // + legacy traces leftovers. The live trace.db is pruned by row, not
  // deleted, so its size is reported in the traces category but never
  // promised as cleanable bytes.
  const cleanableBytes = (categories['logs'] as unknown as DirStat).size_bytes
    + (categories['cache'] as unknown as DirStat).size_bytes
    + Number(categories['traces']?.['legacy_bytes'] ?? 0);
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
// first-notice (real) + ghproxy/pypi probes (real) — ghproxy-pypi 包。
//
// first-notice: 前端只有 ReadmeDialog 的 first-notice 模式与 i18n 文案
// （FIRST_NOTICE.md 不存在/为空时显示 empty），没有页面真调用。做真
// 方式：读 rootDir/dataDir 下真实存在的 FIRST_NOTICE[.locale].md
// （运维放置，限 256KiB），不存在时 content 为空、exists=false；
// 已读状态按内容哈希持久化到 SQLite KV，同一内容第二次起 read=true，
// 内容变更后重新 read=false。无 KV 时 read=null 并注明，不假装已读。
//
// ghproxy/pypi test/speed 做真探测。摸底结论：generated client 契约是
// 单候选 {proxy_url}/{index_url}，dashboard 非 generated 代码无调用方、
// 无镜像候选列表、无 ghproxy/pypi 配置字段（只有 config 域
// pip_install_arg，标注 unused）；moa 无 pip/ghproxy 消费者。故
// 本包只做测量：结果不缓存、不持久化、不 applied（响应明示
// cached/applied/persisted=false），不假装选了镜像就生效。另接受可选
// proxy_urls/index_urls 数组（<=8）做批量对比，逐个如实报
// ok/latency_ms/error，部分失败仍 200；缺字段/类型错/>8 才 400。
//
// 探测目标：pypi 对 <index>/simple/pip/（index 已含 /simple 时补 pip/，
// 已是 /simple/<pkg> 或其它路径则原样）；speed 再从 simple 页解析
// wheel 链接下载测吞吐（与 SDK "download a wheel" 一致，解析不到
// wheel 如实报 NO_WHEEL）。ghproxy 对 <proxy>/https://raw.
// githubusercontent.com/github/gitignore/main/README.md（test）与
// <proxy>/https://github.com/github/gitignore/archive/refs/heads/
// main.zip（speed）；proxy_url 已含 github 路径/压缩包后缀则原样探。
//
// SSRF 策略（仿 knowledge-import/plugins-market，复用 isPublicIp）：
// http/https 均可（镜像有 http 的；明示不强制 https），但仅默认端口
// （80/443）、禁内嵌凭据、候选 URL 禁 query/fragment；主机名解析后
// 每个地址都必须是公网（内网/环回/链路本地含云元数据/CGNAT 等全
// 拒），连接 pin 住已校验地址防 DNS rebinding（Host/SNI 仍用主机
// 名）；重定向最多 3 跳、逐跳复检、https->http 降级拒绝。并发上限
// 4；单候选超时 test 8s / speed 15s，总时限 test 20s / speed 30s；
// body 读取上限 test 64KiB / speed 512KiB（simple 页解析上限
// 2MiB），超限截断并明示 truncated。无关闭 SSRF 校验的开关。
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

// --- ghproxy/pypi mirror probing (see section comment above) ---

const PROBE_MAX_CANDIDATES = 8;
const PROBE_MAX_CONCURRENCY = 4;
const PROBE_MAX_REDIRECTS = 3;
const PROBE_TEST_TIMEOUT_MS = 8_000;
const PROBE_SPEED_TIMEOUT_MS = 15_000;
const PROBE_TEST_TOTAL_MS = 20_000;
const PROBE_SPEED_TOTAL_MS = 30_000;
const PROBE_TEST_MAX_BYTES = 64 * 1024;
const PROBE_SPEED_MAX_BYTES = 512 * 1024;
const PROBE_SIMPLE_MAX_BYTES = 2 * 1024 * 1024;

type ProbeKind = 'ghproxy' | 'pypi-index';
type ProbeMode = 'test' | 'speed';

class ProbeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

interface ProbeResult {
  url: string;
  probed_url: string | null;
  ok: boolean;
  status_code: number | null;
  latency_ms: number | null;
  duration_ms: number;
  bytes_read: number;
  truncated: boolean;
  speed_bytes_per_sec: number | null;
  speed_mbps: number | null;
  redirects: number;
  measured_at: string;
  error: string | null;
  error_code: string | null;
  simple_url?: string;
}

function probeSeamsOf(deps: StatsDeps): MirrorProbeDeps {
  return deps.mirrorProbe ?? deps.opts?.mirrorProbe ?? {};
}

/** Origin+path only: never echo a query string back (may carry a token). */
function displayUrl(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function parseProbeUrl(raw: string, field: string, candidate: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProbeError('INVALID_URL', `${field} must be a valid URL: ${raw}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ProbeError('INVALID_URL', `${field} must be an http(s) URL (got ${url.protocol})`);
  }
  if (url.username || url.password) {
    throw new ProbeError('INVALID_URL', `${field} must not contain credentials`);
  }
  if (!url.hostname) throw new ProbeError('INVALID_URL', `${field} has no host`);
  const defaultPort = url.protocol === 'https:' ? '443' : '80';
  if (url.port && url.port !== defaultPort) {
    throw new ProbeError('INVALID_URL', `${field} port is not allowed: ${url.port} (default ${defaultPort} only)`);
  }
  if (candidate && (url.search || url.hash)) {
    throw new ProbeError('INVALID_URL', `${field} must not contain a query string or fragment`);
  }
  return url;
}

async function validatedProbeAddresses(
  url: URL,
  lookup: (hostname: string) => Promise<ResolvedAddress[]>,
): Promise<ResolvedAddress[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: ResolvedAddress[];
  if (isIP(hostname)) {
    addresses = [{ address: hostname, family: isIP(hostname) }];
  } else {
    try {
      addresses = await lookup(hostname);
    } catch (error) {
      throw new ProbeError('DNS_FAILED', `cannot resolve ${hostname}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (addresses.length === 0) {
    throw new ProbeError('DNS_FAILED', `cannot resolve ${hostname}: no addresses`);
  }
  for (const { address } of addresses) {
    if (!isPublicIp(address)) {
      throw new ProbeError(
        'SSRF_BLOCKED',
        `${hostname} resolves to a non-public address (${address}); refusing to probe`,
      );
    }
  }
  return addresses;
}

/** Default fetcher: http/https GET pinned to the pre-validated addresses. */
function pinnedProbeRequest(
  url: URL,
  addresses: ResolvedAddress[],
  signal: AbortSignal,
): Promise<ImportUrlResponse> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      url,
      {
        method: 'GET',
        signal,
        headers: {
          accept: '*/*',
          'accept-encoding': 'identity',
          'user-agent': 'moa/1.0 mirror probe (formerly MohoBot)',
        },
        lookup: (_hostname, options, callback) => {
          const wanted = typeof options === 'object' && options !== null ? options.family : undefined;
          const usable = wanted ? addresses.filter((a) => a.family === wanted) : addresses;
          const chosen = usable.length > 0 ? usable : addresses;
          if (typeof options === 'object' && options !== null && options.all) {
            callback(null, chosen.map((a) => ({ address: a.address, family: a.family })));
          } else {
            callback(null, chosen[0]!.address, chosen[0]!.family);
          }
        },
      },
      (res) => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res as AsyncIterable<Uint8Array> });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

interface ProbeFetch {
  status: number;
  finalUrl: URL;
  bytes: number;
  text: string;
  truncated: boolean;
  /** Time from fetch start to first response headers. */
  latencyMs: number;
  /** Time from final response headers to body cap/EOF (throughput window). */
  bodyMs: number;
  redirects: number;
}

async function fetchProbeTarget(
  initial: URL,
  seams: MirrorProbeDeps,
  signal: AbortSignal,
  maxBytes: number,
  collectText: boolean,
): Promise<ProbeFetch> {
  const lookup = seams.lookup ?? (async (hostname: string) => {
    const rows = await dns.lookup(hostname, { all: true, verbatim: true });
    return rows.map((row) => ({ address: row.address, family: row.family }));
  });
  const request = seams.request ?? pinnedProbeRequest;
  const maxRedirects = Math.min(seams.maxRedirects ?? PROBE_MAX_REDIRECTS, PROBE_MAX_REDIRECTS);
  const started = Date.now();
  let latencyMs: number | null = null;
  let url = initial;
  for (let hop = 0; ; hop += 1) {
    const addresses = await validatedProbeAddresses(url, lookup);
    const response = await request(url, addresses, signal);
    if (latencyMs === null) latencyMs = Date.now() - started;
    if (response.status >= 300 && response.status < 400) {
      // Bounded drain so the socket is released before the next hop.
      try {
        let drained = 0;
        for await (const chunk of response.body) {
          drained += chunk.byteLength;
          if (drained > 64 * 1024) break;
        }
      } catch { /* ignore */ }
      const location = response.headers['location'];
      const target = Array.isArray(location) ? location[0] : location;
      if (!target) {
        throw new ProbeError('HTTP_ERROR', `${displayUrl(url)} returned ${response.status} without a Location header`);
      }
      if (hop >= maxRedirects) {
        throw new ProbeError('REDIRECT_LIMIT', `probe exceeded ${maxRedirects} redirects from ${displayUrl(initial)}`);
      }
      const next = parseProbeUrl(new URL(target, url).href, 'redirect target', false);
      if (url.protocol === 'https:' && next.protocol === 'http:') {
        throw new ProbeError('SSRF_BLOCKED', `redirect downgrades https to http: ${displayUrl(next)}; refusing`);
      }
      url = next; // re-validated (public addresses) at the top of the loop
      continue;
    }
    const headersAt = Date.now();
    let bytes = 0;
    let truncated = false;
    const chunks: Buffer[] = [];
    for await (const chunk of response.body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (bytes + buffer.byteLength > maxBytes) {
        if (collectText) chunks.push(buffer.subarray(0, maxBytes - bytes));
        bytes = maxBytes;
        truncated = true;
        break; // destroys the stream; we have our measurement window
      }
      bytes += buffer.byteLength;
      if (collectText) chunks.push(buffer);
      if (bytes >= maxBytes) { truncated = true; break; }
    }
    return {
      status: response.status,
      finalUrl: url,
      bytes,
      text: collectText ? Buffer.concat(chunks).toString('utf8') : '',
      truncated,
      latencyMs: latencyMs ?? Date.now() - started,
      bodyMs: Math.max(1, Date.now() - headersAt),
      redirects: hop,
    };
  }
}

function pypiSimpleUrl(candidate: URL): URL {
  const pathName = candidate.pathname.replace(/\/+$/, '');
  if (pathName === '') return new URL(`${candidate.origin}/simple/pip/`);
  if (pathName.endsWith('/simple')) return new URL(`${candidate.origin}${pathName}/pip/`);
  // /simple/<pkg> or any other explicit path: probe exactly what was given.
  return new URL(`${candidate.origin}${pathName}/`);
}

function ghproxyTargetUrl(candidate: URL, mode: ProbeMode): URL {
  const pathName = candidate.pathname;
  if (
    pathName.includes('github.com/')
    || pathName.includes('raw.githubusercontent.com')
    || /\.(zip|tar\.gz|tgz)$/.test(pathName)
  ) {
    return candidate;
  }
  const base = `${candidate.origin}${pathName.replace(/\/+$/, '')}`;
  const upstream = mode === 'test'
    ? 'https://raw.githubusercontent.com/github/gitignore/main/README.md'
    : 'https://github.com/github/gitignore/archive/refs/heads/main.zip';
  return new URL(`${base}/${upstream}`);
}

/** Last .whl href on a simple-index page (prefer py3-none-any), or null. */
function wheelUrlFromSimplePage(html: string, pageUrl: URL): URL | null {
  const hrefs: string[] = [];
  for (const match of html.matchAll(/href\s*=\s*"([^"]+)"/gi)) {
    const href = match[1]!.replace(/&amp;/g, '&');
    if (/\.whl([?#]|$)/.test(href)) hrefs.push(href);
  }
  if (hrefs.length === 0) return null;
  const preferred = hrefs.filter((href) => href.includes('py3-none-any'));
  const chosen = (preferred.length > 0 ? preferred : hrefs).at(-1)!;
  try {
    const wheel = new URL(chosen, pageUrl);
    wheel.hash = ''; // simple-index #sha256= fragment is not sent to the server
    return parseProbeUrl(wheel.href, 'wheel url', false);
  } catch {
    return null;
  }
}

async function probeCandidate(
  kind: ProbeKind,
  mode: ProbeMode,
  field: string,
  raw: string,
  seams: MirrorProbeDeps,
  totalSignal: AbortSignal,
): Promise<ProbeResult> {
  const started = Date.now();
  const result: ProbeResult = {
    url: raw,
    probed_url: null,
    ok: false,
    status_code: null,
    latency_ms: null,
    duration_ms: 0,
    bytes_read: 0,
    truncated: false,
    speed_bytes_per_sec: null,
    speed_mbps: null,
    redirects: 0,
    measured_at: new Date(started).toISOString(),
    error: null,
    error_code: null,
  };
  const timeoutMs = seams.timeoutMs ?? (mode === 'test' ? PROBE_TEST_TIMEOUT_MS : PROBE_SPEED_TIMEOUT_MS);
  const controller = new AbortController();
  let timedOut = false;
  const onTotalAbort = () => { timedOut = true; controller.abort(totalSignal.reason); };
  if (totalSignal.aborted) onTotalAbort();
  else totalSignal.addEventListener('abort', onTotalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();
  try {
    if (controller.signal.aborted) {
      throw new ProbeError('TIMEOUT', 'probe total time limit reached before this candidate started');
    }
    const candidate = parseProbeUrl(raw, field, true);
    result.url = displayUrl(candidate);
    const maxBytes = Math.min(
      seams.maxBytes ?? (mode === 'test' ? PROBE_TEST_MAX_BYTES : PROBE_SPEED_MAX_BYTES),
      PROBE_SPEED_MAX_BYTES,
    );
    if (kind === 'pypi-index' && mode === 'speed') {
      const simpleUrl = pypiSimpleUrl(candidate);
      result.simple_url = displayUrl(simpleUrl);
      const page = await fetchProbeTarget(simpleUrl, seams, controller.signal, PROBE_SIMPLE_MAX_BYTES, true);
      result.latency_ms = page.latencyMs;
      result.redirects = page.redirects;
      result.status_code = page.status;
      result.probed_url = displayUrl(page.finalUrl);
      if (page.status < 200 || page.status >= 300) {
        throw new ProbeError('HTTP_ERROR', `simple index returned HTTP ${page.status}: ${displayUrl(page.finalUrl)}`);
      }
      const wheel = wheelUrlFromSimplePage(page.text, page.finalUrl);
      if (!wheel) {
        throw new ProbeError('NO_WHEEL', `no wheel link found on simple index page: ${displayUrl(page.finalUrl)}`);
      }
      result.probed_url = displayUrl(wheel);
      const download = await fetchProbeTarget(wheel, seams, controller.signal, maxBytes, false);
      result.status_code = download.status;
      result.bytes_read = download.bytes;
      result.truncated = download.truncated;
      result.redirects += download.redirects;
      if (download.status < 200 || download.status >= 300) {
        throw new ProbeError('HTTP_ERROR', `wheel download returned HTTP ${download.status}: ${displayUrl(download.finalUrl)}`);
      }
      result.speed_bytes_per_sec = Math.round(download.bytes / (download.bodyMs / 1000));
      result.speed_mbps = Math.round((result.speed_bytes_per_sec * 8) / 10_000) / 100;
      result.ok = true;
    } else {
      const target = kind === 'pypi-index' ? pypiSimpleUrl(candidate) : ghproxyTargetUrl(candidate, mode);
      result.probed_url = displayUrl(target);
      const fetched = await fetchProbeTarget(target, seams, controller.signal, maxBytes, false);
      result.status_code = fetched.status;
      result.latency_ms = fetched.latencyMs;
      result.bytes_read = fetched.bytes;
      result.truncated = fetched.truncated;
      result.redirects = fetched.redirects;
      result.probed_url = displayUrl(fetched.finalUrl);
      if (fetched.status < 200 || fetched.status >= 300) {
        throw new ProbeError('HTTP_ERROR', `probe returned HTTP ${fetched.status}: ${displayUrl(fetched.finalUrl)}`);
      }
      if (mode === 'speed') {
        result.speed_bytes_per_sec = Math.round(fetched.bytes / (fetched.bodyMs / 1000));
        result.speed_mbps = Math.round((result.speed_bytes_per_sec * 8) / 10_000) / 100;
      }
      result.ok = true;
    }
  } catch (error) {
    result.ok = false;
    if (timedOut || controller.signal.aborted) {
      result.error_code = 'TIMEOUT';
      result.error = `probe timed out (per-candidate limit ${timeoutMs}ms or batch total limit)`;
    } else if (error instanceof ProbeError) {
      result.error_code = error.code;
      result.error = error.message;
    } else {
      result.error_code = 'NETWORK_ERROR';
      result.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    clearTimeout(timer);
    totalSignal.removeEventListener('abort', onTotalAbort);
    result.duration_ms = Date.now() - started;
  }
  return result;
}

async function probeMirror(
  ctx: V1Context,
  field: 'proxy_url' | 'index_url',
  kind: ProbeKind,
  mode: ProbeMode,
): Promise<Result> {
  const body = bodyOf(ctx);
  const plural = field === 'proxy_url' ? 'proxy_urls' : 'index_urls';
  const candidates: string[] = [];
  const single = body[field];
  if (single !== undefined) {
    if (typeof single !== 'string' || !single.trim()) return err(400, `${field} must be a non-empty string`);
    candidates.push(single.trim());
  }
  const batch = body[plural];
  if (batch !== undefined) {
    if (!Array.isArray(batch) || batch.some((item) => typeof item !== 'string' || !item.trim())) {
      return err(400, `${plural} must be an array of non-empty strings`);
    }
    candidates.push(...batch.map((item) => (item as string).trim()));
  }
  const unique = [...new Set(candidates)];
  if (unique.length === 0) return err(400, `${field} is required`);
  if (unique.length > PROBE_MAX_CANDIDATES) {
    return err(400, `at most ${PROBE_MAX_CANDIDATES} candidates per probe (got ${unique.length})`);
  }
  const seams = probeSeamsOf(depsOf(ctx));
  const concurrency = Math.max(1, Math.min(seams.concurrency ?? PROBE_MAX_CONCURRENCY, PROBE_MAX_CONCURRENCY));
  const totalMs = seams.totalTimeoutMs ?? (mode === 'test' ? PROBE_TEST_TOTAL_MS : PROBE_SPEED_TOTAL_MS);
  const total = new AbortController();
  const totalTimer = setTimeout(() => total.abort(new Error(`probe batch timed out after ${totalMs}ms`)), totalMs);
  totalTimer.unref?.();
  const results: ProbeResult[] = new Array(unique.length) as ProbeResult[];
  let next = 0;
  try {
    const workers = Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
      while (next < unique.length) {
        const index = next;
        next += 1;
        results[index] = await probeCandidate(kind, mode, field, unique[index]!, seams, total.signal);
      }
    });
    await Promise.all(workers);
  } finally {
    clearTimeout(totalTimer);
  }
  const okCount = results.filter((r) => r.ok).length;
  const first = results[0]!;
  return ok({
    kind,
    mode,
    measured_at: new Date().toISOString(),
    cached: false,
    applied: false,
    persisted: false,
    note: 'measurement only: moa has no pip/ghproxy consumer, so the result is not stored or applied',
    candidate_count: results.length,
    ok_count: okCount,
    ok: okCount === results.length,
    any_ok: okCount > 0,
    results,
    // Single-candidate mirror fields (the generated-client contract shape).
    ...(results.length === 1
      ? {
          url: first.url,
          probed_url: first.probed_url,
          status_code: first.status_code,
          latency_ms: first.latency_ms,
          duration_ms: first.duration_ms,
          bytes_read: first.bytes_read,
          truncated: first.truncated,
          speed_bytes_per_sec: first.speed_bytes_per_sec,
          speed_mbps: first.speed_mbps,
          error: first.error,
          error_code: first.error_code,
        }
      : {}),
  });
}

const readStatus = { permission: 'status.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json' } as const;

/* --------------------------------------------------------- system/restart */

export const RESTART_OPT_IN_ENV = 'MOHO_ALLOW_DASHBOARD_RESTART';

export const RESTART_OPT_IN_BEHAVIOR =
  'graceful SIGTERM shutdown (gateway/admin/tasks/storage close in order, exit 0); '
  + 'a supervisor must relaunch the process (pm2 autorestart does; systemd/docker on-failure will not, '
  + 'because the exit code is 0; with no supervisor the process stays down)';

export function dashboardRestartOptIn(
  env: Record<string, string | undefined> = process.env,
) {
  return optInStatus(env, RESTART_OPT_IN_ENV, RESTART_OPT_IN_BEHAVIOR);
}

const RESTART_NOTES = [
  'graceful: SIGTERM runs the normal shutdown path (gateway/admin/tasks/storage close, '
    + 'bounded by shutdownTimeoutMs) and the process exits 0',
  'a supervisor must relaunch it: pm2 autorestart (ecosystem.config.cjs) does; '
    + 'systemd needs Restart=always or on-success — Restart=on-failure will NOT relaunch after exit 0',
  'docker: --restart always/unless-stopped relaunches, --restart on-failure will not (exit 0); '
    + 'maritime: process exit hands the lifecycle to the platform and relaunch timing is platform '
    + 'semantics — prefer a platform restart/redeploy there',
  'bare node with no supervisor: the process exits and stays down',
] as const;

function systemRestart(ctx: V1Context): Result {
  const deps = depsOf(ctx);
  const restart = deps.opts?.restart ?? deps.restart ?? {};
  const env = restart.env ?? process.env;
  const enabled = ['1', 'true', 'yes']
    .includes((env[RESTART_OPT_IN_ENV] ?? '').trim().toLowerCase());
  if (!enabled) {
    return err(409,
      'runtime restart is managed by the host process; '
        + 'in-dashboard restart is disabled (opt-in off)',
      {
        degraded: true,
        opt_in: dashboardRestartOptIn(env),
        notes: [...RESTART_NOTES],
      });
  }
  if (bodyOf(ctx)['confirmed'] !== true) {
    return err(400, 'confirmed=true is required to restart the runtime', {
      degraded: false,
      opt_in: dashboardRestartOptIn(env),
      notes: [...RESTART_NOTES],
    });
  }
  const signal = restart.signal ?? ((sig: NodeJS.Signals) => { process.kill(process.pid, sig); });
  const delayMs = Math.max(0, Math.min(restart.delayMs ?? 300, 10_000));
  // 先回响应再发信号：前端 WaitingForRestart 靠后端短暂无响应感知重启。
  // timer 不 unref——延迟内进程必须活着把信号发出去。
  setTimeout(() => {
    try { signal('SIGTERM'); } catch { /* 响应已回；信号失败则进程继续运行，前端等待超时如实报 */ }
  }, delayMs);
  return ok({
    degraded: false,
    restarting: true,
    signal: 'SIGTERM',
    exit_code: 0,
    graceful: true,
    delay_ms: delayMs,
    supervisor_required: true,
    opt_in: dashboardRestartOptIn(env),
    notes: [...RESTART_NOTES],
  }, 202);
}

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
      const restartEnv = depsOf(ctx).opts?.restart?.env ?? depsOf(ctx).restart?.env ?? process.env;
      return ok({
        version,
        dashboard_version: dashboardVersion(rootDir),
        dashboard_restart: dashboardRestartOptIn(restartEnv),
        dashboard_update: dashboardUpdateOptIn(),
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
      // mohobot_* 是主字段；astrbot_* 仅为 AstrBot 前端兼容形状保留的
      // 别名，值始终是 moa 版本，不是 AstrBot 上游版本。
      return ok({
        webui_version: dashboardVersion(rootDir),
        mohobot_version: version,
        mohobot_code_version: version,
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
      // traces: run the trace store's retention prune first (expired /
      // over-cap rows really deleted, counted in removed_traces). If
      // the store cannot be pruned, fail before deleting anything so
      // the response never claims a cleanup that did not happen. The
      // db file itself stays (settings + surviving rows live there),
      // so its bytes are not counted in removed_bytes.
      let removedTraces = 0;
      if (targets.includes('traces')) {
        const store = traceStoreOf(deps, dataDir);
        if (!store && existsSync(path.join(dataDir, 'trace', 'trace.db'))) {
          // Trace data exists but the store would not open: reporting
          // removed_traces=0 would be a fake success.
          return err(502, 'trace cleanup failed: trace store unavailable');
        }
        if (store) {
          try {
            removedTraces = store.prune();
          } catch (error) {
            return err(502, `trace cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      let removedBytes = 0;
      let processedFiles = 0;
      for (const key of targets) {
        // traces files = legacy `<dataDir>/traces` leftovers only; the
        // live store under `<dataDir>/trace` is pruned above, never
        // file-deleted out from under the open database.
        const dir = path.join(dataDir, key);
        const result = cleanDir(dir);
        removedBytes += result.removed_bytes;
        processedFiles += result.processed_files;
      }
      return ok({
        target,
        cleaned: true,
        removed_bytes: removedBytes,
        processed_files: processedFiles,
        removed_traces: removedTraces,
        status: storageStatus(deps),
      });
    },
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/system/restart', action: 'v1.system.restart',
    permission: 'runtime.restart', risk: 'dangerous', confirmation: true, auth: 'session', status: 'degraded', transport: 'json',
    // 默认拒绝（opt-in 关），故 degraded 而非 real；opt-in + confirmed
    // 后真发 SIGTERM 优雅重启（见 systemRestart，成功 payload 带
    // degraded:false + opt_in.enabled:true 明示真执行）。
    handler: (ctx: V1Context) => systemRestart(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/stats/first-notice', action: 'v1.stats.get-first-notice', permission: 'status.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => firstNotice(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/stats/ghproxy/test', action: 'v1.stats.test-ghproxy-connection', permission: 'config.write', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => probeMirror(ctx, 'proxy_url', 'ghproxy', 'test'),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/stats/ghproxy/speed', action: 'v1.stats.measure-ghproxy-speed', permission: 'config.write', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => probeMirror(ctx, 'proxy_url', 'ghproxy', 'speed'),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/stats/pypi-index/test', action: 'v1.stats.test-pypi-index-connection', permission: 'config.write', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => probeMirror(ctx, 'index_url', 'pypi-index', 'test'),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/stats/pypi-index/speed', action: 'v1.stats.measure-pypi-index-speed', permission: 'config.write', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => probeMirror(ctx, 'index_url', 'pypi-index', 'speed'),
  }),
];
