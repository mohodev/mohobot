/**
 * AstrBot `/api/v1/logs/*` 域（第一波包 13；live 属第二波包 14）。
 *
 * history 接真实 LogBuffer（已脱敏的内存运营日志），条目翻成
 * ConsoleDisplayer 期望的 `{ time, level, data }` 形状并保留结构化字段；
 * 支持 limit/after/level/component 分页过滤。`source=chat&channel_id=`
 * 时接 chatLog 真数据（需接线层注入 deps.chatLogQuery，见 {@link LogsDeps}；
 * 未注入明确 409，不把聊天内容默认混进运营日志）。
 *
 * export 生成真实诊断文本文件内容并以 binary 传输返回下载响应
 * （content-disposition + text/plain），禁止 `{ url: null }` 假装。
 * LogBuffer 入库前已脱敏，redact=false 也无法还原原文，导出头里明说。
 *
 * live 是真 SSE：订阅 LogBuffer（其无 push 接口，按 seq 轮询
 * query），逐条推送 {@link formatSseLogEvent} 帧；`after` /
 * `Last-Event-ID` 续传，`ctx.signal` 断开即退订。未注入 LogBuffer
 * 时明确 501，不假流。
 *
 * deps 形状：与现有 AdminApiRouterDeps 对齐（`deps.opts.logs`），
 * 同时容忍扁平形状（`deps.logs` / `deps.logBuffer`）。
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import type { BufferedLogEntry, LogBuffer } from '../../../core/log-buffer.js';
import type { ChatLogRow } from '../../../storage/chatlog.js';

export interface LogsDeps {
  opts?: {
    logs?: LogBuffer;
    rootDir?: string;
  };
  logs?: LogBuffer;
  logBuffer?: LogBuffer;
  rootDir?: string;
  /**
   * 可选能力：chatLog 查询（storage/chatlog.ts 的 chatLogQuery）。
   * 聊天内容权限面与运营日志不同（chats.log.read vs logs.read），
   * 是否注入由接线层决定；未注入时 source=chat 明确 409。
   */
  chatLogQuery?: (channelId: string, limit?: number, botId?: string) => ChatLogRow[];
}

type Result = { status: number; body: unknown; headers?: Record<string, string> };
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
function depsOf(ctx: V1Context): LogsDeps {
  return rec((ctx as { deps?: unknown }).deps) as LogsDeps;
}
function bufferOf(deps: LogsDeps): LogBuffer | undefined {
  return deps.opts?.logs ?? deps.logs ?? deps.logBuffer;
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
function intOf(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

const LEVEL_TO_ASTRBOT: Record<string, string> = {
  trace: 'DEBUG',
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
  fatal: 'CRITICAL',
};
const LEVEL_FROM_ASTRBOT: Record<string, string> = {
  DEBUG: 'debug',
  INFO: 'info',
  WARNING: 'warn',
  WARN: 'warn',
  ERROR: 'error',
  CRITICAL: 'fatal',
  FATAL: 'fatal',
  TRACE: 'trace',
};
const LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);

/** ConsoleDisplayer 条目：{ time(秒), level(大写), data(文本) } + 结构化字段。 */
export function logEntryToAstrBot(entry: BufferedLogEntry): Rec {
  const dataText = entry.data ? ` ${JSON.stringify(entry.data)}` : '';
  return {
    time: entry.time / 1000,
    timestamp: entry.time,
    level: LEVEL_TO_ASTRBOT[entry.level] ?? 'INFO',
    data: `[${entry.component}] ${entry.message}${dataText}`,
    seq: entry.seq,
    component: entry.component,
    message: entry.message,
    ...(entry.data ? { fields: entry.data } : {}),
  };
}

/** transport SSE 落地后复用的事件格式化（id=seq，data=JSON 条目）。 */
export function formatSseLogEvent(entry: BufferedLogEntry): string {
  return `id: ${entry.seq}\ndata: ${JSON.stringify(logEntryToAstrBot(entry))}\n\n`;
}

async function history(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const query = queryOf(ctx);
  const source = str(query.source) || 'buffer';
  const limitRaw = intOf(query.limit);
  if (limitRaw !== undefined && (limitRaw < 1 || limitRaw > 500)) return err(400, 'invalid limit');
  const limit = limitRaw ?? 500;

  if (source === 'chat') {
    const channelId = str(query.channel_id) || str(query.channelId);
    if (!channelId) return err(400, 'channel_id required for source=chat');
    if (!deps.chatLogQuery) return err(409, 'chat log query is not wired into the v1 logs domain');
    const botId = str(query.bot_id) || str(query.botId) || undefined;
    const rows = deps.chatLogQuery(channelId, limit, botId);
    const logs = rows.map((row) => ({
      time: row.created_at / 1000,
      timestamp: row.created_at,
      level: 'INFO',
      data: `[chat:${row.channel_id}] ${row.username}: ${row.content}`,
      seq: row.id,
      component: 'chat',
      message: row.content,
      channel_id: row.channel_id,
      message_id: row.message_id,
      author_id: row.author_id,
      username: row.username,
      mentions_bot: row.mentions_bot === 1,
      bot_id: row.bot_id,
    }));
    return ok({ logs, items: logs, total: logs.length, source: 'chat' });
  }
  if (source !== 'buffer') return err(400, `invalid source: ${source}`);

  const buffer = bufferOf(deps);
  if (!buffer) return err(409, 'log buffer unavailable');

  let level: string | undefined;
  const levelRaw = str(query.level);
  if (levelRaw) {
    level = LEVEL_FROM_ASTRBOT[levelRaw.toUpperCase()] ?? levelRaw.toLowerCase();
    if (!LEVELS.has(level)) return err(400, 'invalid level');
  }
  const component = str(query.component) || undefined;
  if (component && component.length > 64) return err(400, 'invalid component');
  const after = intOf(query.after);
  if (after !== undefined && after < 0) return err(400, 'invalid after');

  const page = buffer.query({
    after,
    limit,
    level: level as BufferedLogEntry['level'] | undefined,
    component,
  });
  const logs = page.items.map(logEntryToAstrBot);
  return ok({
    logs,
    items: logs,
    total: logs.length,
    source: 'buffer',
    oldest_seq: page.oldestSeq,
    latest_seq: page.latestSeq,
    next_seq: page.nextSeq,
    gap: page.gap,
  });
}

async function exportLogs(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const query = queryOf(ctx);
  const buffer = bufferOf(deps);
  if (!buffer) return err(409, 'log buffer unavailable');

  const startTime = query.start_time === undefined ? undefined : Number(query.start_time);
  const endTime = query.end_time === undefined ? undefined : Number(query.end_time);
  if (startTime !== undefined && !Number.isFinite(startTime)) return err(400, 'invalid start_time');
  if (endTime !== undefined && !Number.isFinite(endTime)) return err(400, 'invalid end_time');
  if (startTime !== undefined && endTime !== undefined && endTime < startTime) {
    return err(400, 'end_time must not be before start_time');
  }
  const redact = query.redact === undefined ? true : !(query.redact === false || query.redact === 'false' || query.redact === '0');

  // LogBuffer 容量有界（默认 500），一次取满再按时间窗过滤。
  const page = buffer.query({ limit: 500 });
  const entries = page.items.filter((entry) => {
    const seconds = entry.time / 1000;
    if (startTime !== undefined && seconds < startTime) return false;
    if (endTime !== undefined && seconds > endTime) return false;
    return true;
  });

  const generatedAt = new Date().toISOString();
  const lines = [
    '# MohoBot diagnostic log export',
    `# generated_at: ${generatedAt}`,
    `# entries: ${entries.length} (buffer latest_seq=${page.latestSeq}, gap=${page.gap})`,
    `# redact: requested=${redact}; note: the in-memory log buffer is pre-redacted, unredacted originals are not retained`,
    ...(startTime !== undefined ? [`# start_time: ${new Date(startTime * 1000).toISOString()}`] : []),
    ...(endTime !== undefined ? [`# end_time: ${new Date(endTime * 1000).toISOString()}`] : []),
    '',
    ...entries.map((entry) => {
      const dataText = entry.data ? ` ${JSON.stringify(entry.data)}` : '';
      return `${new Date(entry.time).toISOString()} ${(LEVEL_TO_ASTRBOT[entry.level] ?? entry.level).padEnd(8)} [${entry.component}] ${entry.message}${dataText}`;
    }),
    '',
  ];
  const filename = `mohobot-logs-${generatedAt.replace(/[:.]/g, '-')}.log`;
  return {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
    },
    body: lines.join('\n'),
  };
}

const LIVE_POLL_MS = 250;
const LIVE_HEARTBEAT_MS = 15_000;

function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * GET /api/v1/logs/live — real SSE over the LogBuffer.
 * LogBuffer has no push/subscribe API, so this polls `query({after})`
 * by seq (bounded capacity, cheap) and yields formatSseLogEvent
 * frames. Without an explicit cursor (`after` query or
 * `Last-Event-ID` header) only entries arriving after connect are
 * pushed; with one, the retained backlog replays first. Aborting
 * `ctx.signal` (client disconnect) ends the generator and unsubscribes.
 * No wired buffer -> explicit 501, never a fake stream.
 */
async function live(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const query = queryOf(ctx);
  const wired = bufferOf(deps);
  if (!wired) return err(501, 'live log streaming unavailable: log buffer is not wired');
  const buffer: LogBuffer = wired;

  let level: string | undefined;
  const levelRaw = str(query.level);
  if (levelRaw) {
    level = LEVEL_FROM_ASTRBOT[levelRaw.toUpperCase()] ?? levelRaw.toLowerCase();
    if (!LEVELS.has(level)) return err(400, 'invalid level');
  }
  const component = str(query.component) || undefined;
  if (component && component.length > 64) return err(400, 'invalid component');

  const headers = (ctx as { headers?: Record<string, unknown> }).headers ?? {};
  const cursorRaw = query.after ?? headers['last-event-id'];
  let cursor: number | undefined;
  if (cursorRaw !== undefined) {
    cursor = intOf(cursorRaw);
    if (cursor === undefined || cursor < 0) return err(400, 'invalid after');
  }
  const signal = (ctx as { signal?: AbortSignal }).signal;

  async function* stream(): AsyncGenerator<string> {
    let after = cursor ?? buffer.query({ limit: 1 }).latestSeq;
    let lastYieldAt = Date.now();
    while (!signal?.aborted) {
      const page = buffer.query({
        after,
        limit: 500,
        level: level as BufferedLogEntry['level'] | undefined,
        component,
      });
      if (page.gap) {
        yield `: gap: entries after seq ${after} were evicted; resuming at seq ${page.oldestSeq}\n\n`;
        after = page.oldestSeq - 1;
        lastYieldAt = Date.now();
        continue;
      }
      for (const entry of page.items) {
        if (signal?.aborted) return;
        after = entry.seq;
        lastYieldAt = Date.now();
        yield formatSseLogEvent(entry);
      }
      if (page.items.length >= 500) continue;
      if (Date.now() - lastYieldAt >= LIVE_HEARTBEAT_MS) {
        lastYieldAt = Date.now();
        yield ': keep-alive\n\n';
        continue;
      }
      await sleepUnlessAborted(LIVE_POLL_MS, signal);
    }
  }
  return { status: 200, body: stream() };
}

const read = { permission: 'logs.read', risk: 'read', confirmation: false, auth: 'session', transport: 'json' } as const;

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/logs/history', action: 'v1.logs.history', ...read, status: 'real',
    handler: (ctx: V1Context) => history(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/logs/export', action: 'v1.logs.export',
    permission: 'logs.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'binary',
    handler: (ctx: V1Context) => exportLogs(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/logs/live', action: 'v1.logs.live',
    permission: 'logs.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'sse',
    handler: (ctx: V1Context) => live(ctx),
  }),
];
