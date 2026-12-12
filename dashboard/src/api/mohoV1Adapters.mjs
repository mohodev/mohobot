// 旧 /api 退场第二批（B 类）的纯形状适配：把 /api/v1/* 的 AstrBot
// 形状翻回 Moho 专属页一直读的旧字段。只做纯函数，HTTP 在 moho-v1.ts；
// 单测见 dashboard/tests/mohoV1Adapters.test.mjs。
// 背景与逐条处置见 docs/OLD_API_RETIREMENT.md。

function rec(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function arr(value) {
  return Array.isArray(value) ? value : [];
}
function str(value) {
  return typeof value === 'string' ? value : '';
}
function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const LOG_LEVEL_FROM_V1 = {
  TRACE: 'trace',
  DEBUG: 'debug',
  INFO: 'info',
  WARNING: 'warn',
  WARN: 'warn',
  ERROR: 'error',
  CRITICAL: 'fatal',
  FATAL: 'fatal',
};

/**
 * v1 日志条目 { seq, timestamp(ms), time(s), level(大写), component,
 * message, data, fields? } -> ConsolePage 的 LogRow
 * { id, seq, ts(ms), level(小写), component, msg, message }。
 * 旧 /api/logs 的 after 是 seq（页面误当 ts 用且 d.logs 是对象非数组，
 * 日志页实际一直读不到数据）；v1 history/live 的 after 同为 seq。
 */
export function normalizeLogEntry(entry) {
  const e = rec(entry);
  const seq = num(e.seq);
  const ts = num(e.timestamp) ?? (num(e.time) !== undefined ? e.time * 1000 : undefined);
  const message = str(e.message) || str(e.data);
  return {
    id: seq,
    seq,
    ts,
    level: LOG_LEVEL_FROM_V1[str(e.level).toUpperCase()] ?? (str(e.level).toLowerCase() || 'info'),
    component: str(e.component) || undefined,
    msg: message,
    message,
    ...(e.fields !== undefined ? { fields: e.fields } : {}),
  };
}

/** GET /api/v1/logs/history 的 data -> { logs, latestSeq, nextSeq, gap }。 */
export function logsHistoryData(data) {
  const d = rec(data);
  return {
    logs: arr(d.logs).map(normalizeLogEntry),
    latestSeq: num(d.latest_seq),
    nextSeq: num(d.next_seq),
    gap: d.gap === true,
  };
}

/**
 * 解析 SSE 文本块（logs/live）：返回完整帧与未完的余量。
 * 注释帧（: keep-alive / : gap ...）跳过；data 多行按 \n 拼接。
 */
export function parseSseFrames(buffer) {
  const frames = [];
  let rest = String(buffer ?? '');
  for (;;) {
    const idx = rest.indexOf('\n\n');
    if (idx < 0) break;
    const block = rest.slice(0, idx);
    rest = rest.slice(idx + 2);
    let id;
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (dataLines.length) frames.push({ id, data: dataLines.join('\n') });
  }
  return { frames, rest };
}

/** GET /api/v1/bots 的 data.bots 已含页面字段，只补 gateway 缺省。 */
export function botRows(data) {
  return arr(rec(data).bots).map((bot) => {
    const b = rec(bot);
    return { ...b, gateway: rec(b.gateway) };
  });
}

/**
 * 旧 GET /api/status { now, bots: BotSnapshot[] } 的 v1 等价：
 * GET /api/v1/bots（bots 字段同形，另含已配置未加载的 bot）。
 * now 无 v1 字段，用客户端时刻（页面仅作展示/兜底）。
 */
export function runtimeStatusData(data, now = new Date()) {
  return { now: now.toISOString(), bots: botRows(data) };
}

/** cron/jobs 的 interval 项 -> TasksPage TaskRow（id 去 interval: 前缀）。 */
export function intervalTaskRow(job) {
  const j = rec(job);
  const rawId = str(j.id);
  return {
    id: rawId.startsWith('interval:') ? rawId.slice('interval:'.length) : rawId,
    name: str(j.name),
    kind: 'interval',
    state: str(j.status) || (j.enabled === false ? 'paused' : 'pending'),
    runs: num(j.runs) ?? 0,
    errors: num(j.errors) ?? 0,
    lastError: j.last_error ?? undefined,
  };
}

/** cron/jobs?type=future 的 future 项 -> TasksPage FutureRow。 */
export function futureTaskRow(job) {
  const j = rec(job);
  const rawId = str(j.id);
  const runAt = str(j.run_at);
  const scheduledAt = runAt ? Date.parse(runAt) : NaN;
  return {
    id: rawId.startsWith('future:') ? rawId.slice('future:'.length) : rawId,
    type: str(j.type),
    status: str(j.status),
    owner: str(j.owner) || undefined,
    scheduledAt: Number.isFinite(scheduledAt) ? scheduledAt : undefined,
    attempts: num(j.retry_count) ?? 0,
    maxRetries: num(j.max_retries),
    lastError: str(j.error) || undefined,
  };
}

/**
 * 旧 POST /api/tasks/future/schedule 的请求
 * { type, payload, scheduledAt?(ms), maxRetries? } -> POST /api/v1/cron/jobs
 * 的 run_once body。scheduledAt 缺省为立即（旧 store 缺省 now）；
 * maxRetries 经后端 max_retries 透传到 FutureTask（见 misc.ts）。
 * confirmation nonce 绑定此 body，页面须用它同时发 confirmed() 与请求。
 */
export function futureScheduleBody(request, nowMs = Date.now()) {
  const r = rec(request);
  const type = str(r.type);
  const scheduledAt = num(r.scheduledAt) ?? nowMs;
  return {
    name: type,
    run_once: true,
    run_at: new Date(scheduledAt).toISOString(),
    payload: { type, ...rec(r.payload) },
    ...(num(r.maxRetries) !== undefined ? { max_retries: r.maxRetries } : {}),
  };
}

/**
 * GET /api/v1/conversations 项 -> SessionsPage 会话行。
 * user_id 是 UMO（<botId>:<GroupMessage|FriendMessage>:<target>）：
 * 展示列 userId 只取 FriendMessage 的 target，删除所需的完整
 * user_id 单独保留在 user_id 字段。chat_log 来源 append-only 不可删。
 */
export function conversationRow(conv) {
  const c = rec(conv);
  const userIdUmo = str(c.user_id);
  const parts = userIdUmo.split(':');
  const source = str(c.source) || undefined;
  const cid = str(c.cid);
  return {
    id: cid,
    key: cid,
    botId: str(c.platform_id),
    channelId: str(rec(c.umo_info).session_id) || undefined,
    userId: parts[1] === 'FriendMessage' ? parts.slice(2).join(':') : undefined,
    user_id: userIdUmo,
    messageCount: num(c.message_count),
    updatedAt: num(c.updated_at) !== undefined ? c.updated_at * 1000 : undefined,
    source,
    deletable: source ? source !== 'chatlog' : !cid.startsWith('chatlog:'),
  };
}
