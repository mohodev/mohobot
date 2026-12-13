// MohoBot 专属页的 v1 客户端（旧 /api 退场第一、二、三批，见
// docs/OLD_API_RETIREMENT.md）：第一批 /api/v1/moho/* 专属域，
// 第二批 B 类已有 v1 等价（logs/bots/plugins/cron/conversations），
// 第三批 C 类补域 /api/v1/moho/*（models/users/sessions/audit/guild/tasks）。
//
// 形状适配只在本层做：后端返回 v1 envelope { status:'ok', data:{...} }，
// 这里摊平成旧 generated client 的 { data: { ok:true, ...payload } }，
// 页面继续读 res.data.<field>，逻辑结构不变。调用签名刻意与旧
// mohoApi.*（@hey-api 生成）保持一致：({ query, body, headers, path })。
//
// confirmation 路由仍走 moho.ts 的 confirmed() 人工输入“确认”流程，
// 只是目标路径换成 v1 路径（nonce 由 POST /api/confirmations
// 发行、绑定 v1 路由；http.ts 的自动补 nonce 见到已有 header 会跳过，
// 不会绕过人工确认）。
import { fetchWithAuth, httpClient } from './http';
import {
  botRows,
  conversationRow,
  futureTaskRow,
  intervalTaskRow,
  logsHistoryData,
  normalizeLogEntry,
  parseSseFrames,
  runtimeStatusData,
} from './mohoV1Adapters.mjs';

export { futureScheduleBody } from './mohoV1Adapters.mjs';

export interface MohoV1CallOptions {
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  path?: Record<string, string>;
}

export interface MohoV1Response {
  data: Record<string, unknown> & { ok: boolean };
}

async function rawCall(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  options: MohoV1CallOptions = {},
): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const res = await httpClient.request({
    method,
    url,
    params: options.query,
    data: options.body,
    headers: options.headers,
  });
  const envelope = (res.data ?? {}) as Record<string, unknown>;
  const payload = envelope.data;
  const fields =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : Array.isArray(payload)
        ? { items: payload }
        : {};
  return { ok: envelope.status === 'ok', data: fields };
}

async function call(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  options: MohoV1CallOptions = {},
): Promise<MohoV1Response> {
  const { ok, data } = await rawCall(method, url, options);
  return { data: { ok, ...data } };
}

/** 形状适配后返回：adapt 把 v1 data 翻成页面读的旧字段。 */
async function adapted(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  options: MohoV1CallOptions,
  adapt: (data: Record<string, unknown>) => Record<string, unknown>,
): Promise<MohoV1Response> {
  const { ok, data } = await rawCall(method, url, options);
  return { data: { ok, ...adapt(data) } };
}

const enc = encodeURIComponent;

export const mohoV1 = {
  // WorldPage
  worldRead: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/world', options),
  worldReadDayPlan: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/world/day-plan', options),
  worldScheduleRead: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/world/schedule', options),
  worldWriteTick: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/world/tick', options),
  worldWriteEvents: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/world/events', options),
  worldScheduleConfirm: (options: MohoV1CallOptions) =>
    call(
      'POST',
      `/api/v1/moho/world/schedule/${enc(options.path?.scheduleId ?? '')}/trust`,
      options,
    ),
  // DevicePage
  deviceRead: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/device', options),
  deviceWrite: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/device/transition', options),
  // AffinityPage
  affinityRead: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/affinity', options),
  affinityAdjust: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/affinity/adjust', options),
  // MemoryPage
  memoryList: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/memory', options),
  memoryGet: (options: MohoV1CallOptions) =>
    call('GET', `/api/v1/moho/memory/${enc(options.path?.memoryKey ?? '')}`, options),
  memoryDelete: (options: MohoV1CallOptions) =>
    call('DELETE', `/api/v1/moho/memory/${enc(options.path?.memoryKey ?? '')}`, options),
  // JargonPage
  jargonList: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/memory/jargon', options),
  jargonApprove: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/memory/jargon/approve', options),
  jargonReject: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/memory/jargon/reject', options),

  // ---- 第二批 B 类：已有 v1 等价 ----
  // ConsolePage：GET /api/v1/logs/history（after 为 seq，非 ts）
  logsHistory: (options?: MohoV1CallOptions) =>
    adapted('GET', '/api/v1/logs/history', options ?? {}, (data) =>
      logsHistoryData(data) as unknown as Record<string, unknown>,
    ),
  // BotsPage / runtimeStatus 四处：GET /api/v1/bots
  botsList: (options?: MohoV1CallOptions) =>
    adapted('GET', '/api/v1/bots', options ?? {}, (data) => ({ bots: botRows(data) })),
  runtimeStatus: (options?: MohoV1CallOptions) =>
    adapted('GET', '/api/v1/bots', options ?? {}, (data) =>
      runtimeStatusData(data) as unknown as Record<string, unknown>,
    ),
  // confirmation 写：页面 confirmed() 人工输入「确认」后带 nonce 调用，
  // http.ts 自动补 nonce 见到已有 header 跳过，不绕过人工确认。
  botRestart: (options: MohoV1CallOptions) =>
    call('POST', `/api/v1/bots/${enc(options.path?.botId ?? '')}/restart`, {
      ...options,
      body: options.body ?? {},
    }),
  // BotsPage 功能开关卡：PUT bot 配置 patch（confirmation 写，页面走
  // confirmed() 人工确认；落 data/config/bots/<id>.yaml，热重载生效）
  botUpdate: (options: MohoV1CallOptions) =>
    call('PUT', `/api/v1/bots/${enc(options.path?.botId ?? '')}`, {
      ...options,
      body: options.body ?? {},
    }),
  // 旧 per-bot reload -> v1 全局 reload（所有加载该插件的 bot 一并重载）
  pluginReload: (options: MohoV1CallOptions) =>
    call('POST', `/api/v1/plugins/${enc(options.path?.pluginId ?? '')}/reload`, {
      ...options,
      body: options.body ?? {},
    }),
  // TasksPage：interval 任务与 future 任务都走 cron/jobs
  tasksRead: (options?: MohoV1CallOptions) =>
    adapted('GET', '/api/v1/cron/jobs', { ...options, query: { type: 'interval' } }, (data) => ({
      tasks: {
        items: (Array.isArray(data.items) ? data.items : []).map((job) =>
          intervalTaskRow(job as Record<string, unknown>),
        ),
      },
    })),
  tasksControlRun: (options: MohoV1CallOptions) =>
    call('POST', `/api/v1/cron/jobs/${enc(`interval:${options.path?.taskId ?? ''}`)}/run`, {
      ...options,
      body: options.body ?? {},
    }),
  // interval 的 PATCH enabled 后端直达 taskControl.pause/resume，等价旧 pause/resume
  tasksControlPause: (options: MohoV1CallOptions) =>
    call('PATCH', `/api/v1/cron/jobs/${enc(`interval:${options.path?.taskId ?? ''}`)}`, {
      ...options,
      body: { enabled: false },
    }),
  tasksControlResume: (options: MohoV1CallOptions) =>
    call('PATCH', `/api/v1/cron/jobs/${enc(`interval:${options.path?.taskId ?? ''}`)}`, {
      ...options,
      body: { enabled: true },
    }),
  futureTasksList: (options?: MohoV1CallOptions) =>
    adapted('GET', '/api/v1/cron/jobs', { ...options, query: { type: 'future' } }, (data) => ({
      tasks: (Array.isArray(data.items) ? data.items : []).map((job) =>
        futureTaskRow(job as Record<string, unknown>),
      ),
    })),
  // body 须先经 futureScheduleBody() 变换（nonce 绑定变换后的 body）
  futureTasksSchedule: (options: MohoV1CallOptions) =>
    call('POST', '/api/v1/cron/jobs', options),
  // TasksPage Cron tab：表达式任务 CRUD（字段 cron_expression/timezone/
  // run_once/run_at/payload 与后端 CronJobRequest 对齐，写操作走
  // 页面 confirmed() 人工确认，nonce 绑定实际 body）
  cronJobsList: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/cron/jobs', { ...options, query: { type: 'cron' } }),
  cronJobCreate: (options: MohoV1CallOptions) =>
    call('POST', '/api/v1/cron/jobs', options),
  cronJobUpdate: (options: MohoV1CallOptions) =>
    call('PATCH', `/api/v1/cron/jobs/${enc(options.path?.jobId ?? '')}`, options),
  cronJobDelete: (options: MohoV1CallOptions) =>
    call('DELETE', `/api/v1/cron/jobs/${enc(options.path?.jobId ?? '')}`, options),
  cronJobRun: (options: MohoV1CallOptions) =>
    call('POST', `/api/v1/cron/jobs/${enc(options.path?.jobId ?? '')}/run`, {
      ...options,
      body: options.body ?? {},
    }),
  // SessionsPage 会话 tab：GET/DELETE /api/v1/conversations
  opsSessionsRead: (options?: MohoV1CallOptions) => {
    const limit = Number(options?.query?.limit) || 50;
    return adapted(
      'GET',
      '/api/v1/conversations',
      { ...options, query: { page: 1, page_size: Math.min(limit, 100) } },
      (data) => ({
        sessions: {
          items: (Array.isArray(data.conversations) ? data.conversations : []).map((conv) =>
            conversationRow(conv as Record<string, unknown>),
          ),
        },
      }),
    );
  },
  // body 须为 { user_id }（后端 requireRef 读 body，nonce 同绑此 body）
  opsSessionsDelete: (options: MohoV1CallOptions) =>
    call('DELETE', `/api/v1/conversations/${enc(options.path?.sessionKey ?? '')}`, options),
  // ModelsPage（第三批 C 类）
  modelsRead: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/models', options),
  modelsHealth: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/models/health', options),
  modelsDashboard: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/models/dashboard', options),
  modelsProviderHealth: (options: MohoV1CallOptions) =>
    call('GET', `/api/v1/moho/models/health/${enc(options.path?.providerId ?? '')}`, options),
  modelsUsage: (options: MohoV1CallOptions) =>
    call('GET', `/api/v1/moho/models/usage/${enc(options.path?.botId ?? '')}`, options),
  // WelcomePage metrics（runtimeStatus 属 B 类，仍走旧 client）
  metricsRead: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/metrics', options),
  // UsersPage（第三批 C 类）
  usersList: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/users', options),
  usersCreate: (options?: MohoV1CallOptions) => call('POST', '/api/v1/moho/users', options),
  usersUpdate: (options: MohoV1CallOptions) =>
    call('PATCH', `/api/v1/moho/users/${enc(options.path?.userId ?? '')}`, options),
  usersPasswordRotate: (options: MohoV1CallOptions) =>
    call('POST', `/api/v1/moho/users/${enc(options.path?.userId ?? '')}/password`, options),
  sessionsList: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/auth/sessions', options),
  sessionsRevoke: (options: MohoV1CallOptions) =>
    call('DELETE', `/api/v1/moho/auth/sessions/${enc(options.path?.sessionId ?? '')}`, options),
  tokensList: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/auth/temporary-tokens', options),
  // SessionsPage 审计类（ops sessions/chat-log 属 B 类，仍走旧 client）
  opsDiscordChatLogRead: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/ops/discord-chat-log', options),
  auditRead: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/admin/audit', options),
  socialDisclosureAuditRead: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/social/disclosure-audit', options),
  opsOperatorAuditRead: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/ops/operator-audit', options),
  // BotsPage gateway/plugins/guild（bots/restart/reload 属 B 类，仍走旧 client）
  gatewayRead: (options: MohoV1CallOptions) =>
    call('GET', `/api/v1/moho/bots/${enc(options.path?.botId ?? '')}/gateway`, options),
  pluginsList: (options: MohoV1CallOptions) =>
    call('GET', `/api/v1/moho/bots/${enc(options.path?.botId ?? '')}/plugins`, options),
  guildInventory: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/guild/inventory', options),
  guildPlan: (options?: MohoV1CallOptions) => call('POST', '/api/v1/moho/guild/plan', options),
  // TasksPage pause/resume/reconcile（tasks/future 列表与 schedule/run 属 B 类）
  mohoTasksPause: (options: MohoV1CallOptions) =>
    call('POST', `/api/v1/moho/tasks/${enc(options.path?.taskId ?? '')}/pause`, options),
  mohoTasksResume: (options: MohoV1CallOptions) =>
    call('POST', `/api/v1/moho/tasks/${enc(options.path?.taskId ?? '')}/resume`, options),
  futureTasksReconcile: (options: MohoV1CallOptions) =>
    call('POST', `/api/v1/moho/tasks/future/${enc(options.path?.taskId ?? '')}/reconcile`, options),

  // ---- MohoBot 功能总览（docs/MOHO_WEBUI.md）：此前无 UI 的 moho 域端点 ----
  featuresRead: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/features', options),
  // 开关写入走已有 bots 更新（深合并 bot 配置文件，热重载生效，confirmation）
  botConfigPatch: (options: MohoV1CallOptions) =>
    call('PUT', `/api/v1/bots/${enc(options.path?.botId ?? '')}`, options),
  guildApply: (options?: MohoV1CallOptions) => call('POST', '/api/v1/moho/guild/apply', options),
  tokensCreate: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/auth/temporary-tokens', options),
  tokensRevoke: (options: MohoV1CallOptions) =>
    call('DELETE', `/api/v1/moho/auth/temporary-tokens/${enc(options.path?.tokenId ?? '')}`, options),
  worldScheduleCreate: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/world/schedule', options),
  worldScheduleDryRun: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/world/schedule/dry-run', options),
  worldTrace: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/world/trace', options),
  expressionsList: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/memory/expressions', options),
  expressionsApprove: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/memory/expressions/approve', options),
  expressionsReject: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/memory/expressions/reject', options),
  expressionsBulkDelete: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/memory/expressions/bulk-delete', options),
  expressionsRecycleBin: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/memory/expressions/recycle-bin', options),
  expressionsRestore: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/memory/expressions/restore', options),
  expressionsExport: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/memory/expressions/export', options),
  semanticBulkDelete: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/memory/semantic/bulk-delete', options),
  semanticRecycleBin: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/memory/semantic/recycle-bin', options),
  semanticRestore: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/memory/semantic/restore', options),
  semanticExport: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/memory/semantic/export', options),
  semanticImportDryRun: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/memory/semantic/import-dry-run', options),
  behaviorDryRun: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/behavior/dry-run', options),
  charactersImport: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/characters/import', options),
  charactersCrossChat: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/characters/cross-chat', options),
  adminActions: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/admin/actions', options),
  operatorTools: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/ops/operator-tools', options),
  mcpPolicy: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/mcp/policy', options),
  mcpAudit: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/mcp/audit', options),
  mcpCall: (options?: MohoV1CallOptions) => call('POST', '/api/v1/moho/mcp/call', options),
  configPublication: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/config/publication', options),
  configPublish: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/config/publish', options),
  configAck: (options?: MohoV1CallOptions) => call('POST', '/api/v1/moho/config/ack', options),
  configRollback: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/config/rollback', options),
  configActivationReceipts: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/config/activation-receipts', options),
  configActivationReceipt: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/moho/config/activation-receipt', options),
  extensionsList: (options?: MohoV1CallOptions) => call('GET', '/api/v1/moho/extensions', options),
  debugChatCapabilities: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/moho/debug/chat/capabilities', options),
  // Neo skills（skills 域，此前无 UI）
  skillsList: (options?: MohoV1CallOptions) => call('GET', '/api/v1/skills', options),
  skillUpdate: (options?: MohoV1CallOptions) => call('PATCH', '/api/v1/skills/by-name', options),
  neoCandidates: (options?: MohoV1CallOptions) =>
    call('GET', '/api/v1/skills/neo/candidates', options),
  neoReleases: (options?: MohoV1CallOptions) => call('GET', '/api/v1/skills/neo/releases', options),
  neoPayload: (options?: MohoV1CallOptions) => call('GET', '/api/v1/skills/neo/payload', options),
  neoEvaluate: (options?: MohoV1CallOptions) => call('POST', '/api/v1/skills/neo/evaluate', options),
  neoPromote: (options?: MohoV1CallOptions) => call('POST', '/api/v1/skills/neo/promote', options),
  neoRollback: (options?: MohoV1CallOptions) => call('POST', '/api/v1/skills/neo/rollback', options),
  neoSync: (options?: MohoV1CallOptions) => call('POST', '/api/v1/skills/neo/sync', options),
  neoCandidateDelete: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/skills/neo/candidates/delete', options),
  neoReleaseDelete: (options?: MohoV1CallOptions) =>
    call('POST', '/api/v1/skills/neo/releases/delete', options),
};

export interface MohoLogEntry {
  id?: number;
  seq?: number;
  ts?: number;
  level: string;
  component?: string;
  msg: string;
  message: string;
  [key: string]: unknown;
}

/**
 * GET /api/v1/logs/live SSE 订阅（ConsolePage 自动刷新）。
 * EventSource 不能带 Authorization 头，走 fetchWithAuth + ReadableStream
 * 手工解析帧；after 为 seq 游标，断开/出错经 onError 交页面降级轮询。
 * 返回 close() 取消订阅。
 */
export function logsLive(
  query: { level?: string; component?: string; after?: number },
  onEntry: (entry: MohoLogEntry) => void,
  onError: (error: unknown) => void,
): () => void {
  const controller = new AbortController();
  const params = new URLSearchParams();
  if (query.level) params.set('level', query.level);
  if (query.component) params.set('component', query.component);
  if (query.after !== undefined) params.set('after', String(query.after));
  const url = `/api/v1/logs/live${params.size ? `?${params}` : ''}`;
  void (async () => {
    try {
      const res = await fetchWithAuth(url, {
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`logs/live ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseFrames(buffer);
        buffer = parsed.rest;
        for (const frame of parsed.frames) {
          try {
            onEntry(normalizeLogEntry(JSON.parse(frame.data)) as MohoLogEntry);
          } catch {
            // 单帧损坏不中断订阅
          }
        }
      }
      if (!controller.signal.aborted) onError(new Error('logs/live stream ended'));
    } catch (error) {
      if (!controller.signal.aborted) onError(error);
    }
  })();
  return () => controller.abort();
}
