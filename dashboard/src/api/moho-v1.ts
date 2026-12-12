// MohoBot 专属页的 /api/v1/moho/* 客户端（旧 /api 退场第一/三批，见
// docs/OLD_API_RETIREMENT.md）。
//
// 形状适配只在本层做：后端返回 v1 envelope { status:'ok', data:{...} }，
// 这里摊平成旧 generated client 的 { data: { ok:true, ...payload } }，
// 页面继续读 res.data.<field>，逻辑结构不变。调用签名刻意与旧
// mohoApi.*（@hey-api 生成）保持一致：({ query, body, headers, path })。
//
// confirmation 路由仍走 moho.ts 的 confirmed() 人工输入“确认”流程，
// 只是目标路径换成 /api/v1/moho/*（nonce 由 POST /api/confirmations
// 发行、绑定 v1 路由；http.ts 的自动补 nonce 见到已有 header 会跳过，
// 不会绕过人工确认）。
import { httpClient } from './http';

export interface MohoV1CallOptions {
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  path?: Record<string, string>;
}

export interface MohoV1Response {
  data: Record<string, unknown> & { ok: boolean };
}

async function call(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  options: MohoV1CallOptions = {},
): Promise<MohoV1Response> {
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
      : {};
  return { data: { ok: envelope.status === 'ok', ...fields } };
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
  tasksControlPause: (options: MohoV1CallOptions) =>
    call('POST', `/api/v1/moho/tasks/${enc(options.path?.taskId ?? '')}/pause`, options),
  tasksControlResume: (options: MohoV1CallOptions) =>
    call('POST', `/api/v1/moho/tasks/${enc(options.path?.taskId ?? '')}/resume`, options),
  futureTasksReconcile: (options: MohoV1CallOptions) =>
    call('POST', `/api/v1/moho/tasks/future/${enc(options.path?.taskId ?? '')}/reconcile`, options),
};
