// moa /api/v1 手写客户端（dashboard-next 平移自旧 dashboard/src/api/v1.ts）。
//
// 旧版内部委托 generated openapi client（@hey-api）；新版不带 generated
// client，每个 Api 方法直接以 (method, url 模板, { path, query, body,
// headers, ...axiosConfig }) 调 v1Call，端点与参数形状与旧版逐项一致。
// 请求走 httpClient，因此 session Bearer、Accept-Language、confirmation
// nonce 自动补齐与 401 处理（api/http.ts）全部保留。
// 返回 AxiosResponse<ApiEnvelope<T>>，页面读 res.data.data / res.data.status。
import type { AxiosRequestConfig, AxiosResponse } from 'axios';

import { apiV1Client, fetchWithAuth, httpClient } from './http';

// 请求体类型：旧 generated client 的具名类型在此收敛为开放对象，
// 字段形状由后端 /api/v1 契约决定，页面包按需在本地收窄。
export type BackupChunkUploadRequest = Record<string, any>;
export type BackupExportRequest = Record<string, any>;
export type BackupRenameRequest = Record<string, any>;
export type BackupUploadInitRequest = Record<string, any>;
export type BackupUploadRequest = Record<string, any>;
export type BackupUploadSessionRequest = Record<string, any>;
export type BotConfigRequest = Record<string, any>;
export type BotCleanupTarget = Record<string, any>;
export type BotRegistrationRequest = Record<string, any>;
export type ChatChunkUploadRequest = Record<string, any>;
export type ChatMessagePatchRequest = Record<string, any>;
export type ChatMessageRegenerateRequest = Record<string, any>;
export type ChatProjectRequest = Record<string, any>;
export type ChatRequest = Record<string, any>;
export type ChatSessionBatchDeleteRequest = Record<string, any>;
export type ChatSessionPatchRequest = Record<string, any>;
export type ChatThreadCreateRequest = Record<string, any>;
export type ChatThreadMessageRequest = Record<string, any>;
export type ChatUploadInitRequest = Record<string, any>;
export type ChatUploadSessionRequest = Record<string, any>;
export type CommandPatchRequest = Record<string, any>;
export type ConfigRouteUpsertRequest = Record<string, any>;
export type ConfigRoutesReplaceRequest = Record<string, any>;
export type ConversationBatchDeleteRequest = Record<string, any>;
export type ConversationExportRequest = Record<string, any>;
export type ConversationMessagesReplaceRequest = Record<string, any>;
export type ConversationPatchRequest = Record<string, any>;
export type CreateApiKeyRequest = Record<string, any>;
export type CronJobPatchRequest = Record<string, any>;
export type CronJobRequest = Record<string, any>;
export type DynamicConfig = Record<string, any>;
export type EnabledPatch = Record<string, any>;
export type KnowledgeBaseCreateRequest = Record<string, any>;
export type KnowledgeBaseRequest = Record<string, any>;
export type LoginRequest = Record<string, any>;
export interface ListConversationsData { query?: Record<string, any>; [key: string]: any }
export type McpServerConfig = Record<string, any>;
export type PipInstallRequest = Record<string, any>;
export type PluginVersionSupportRequest = Record<string, any>;
export type PluginValidateRepoRequest = Record<string, any>;
export type PluginConfigFileDeleteRequest = Record<string, any>;
export type ProviderConfigRequest = Record<string, any>;
export interface RuntimeInfo { [key: string]: any }
export type SetupAuthRequest = Record<string, any>;
export type SessionGroupRequest = Record<string, any>;
export type SessionRuleRequest = Record<string, any>;
export type UmoListRequest = Record<string, any>;
export interface SuccessEnvelope<T = any> { status: 'ok' | 'error'; message?: string | null; data: T; [key: string]: any }
export type T2iTemplateRequest = Record<string, any>;
export type TotpSetupRequest = Record<string, any>;
export type TraceSettingsRequest = Record<string, any>;
export type UpdateAccountRequest = Record<string, any>;
export type UpdateRequest = Record<string, any>;

export interface V1CallOptions {
  path?: Record<string, string | number>;
  query?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string>;
  [key: string]: unknown;
}

/** plain object 里含 File/Blob 时转 FormData（旧 generated 的 form 序列化语义）。 */
function toFormDataIfNeeded(body: unknown): unknown {
  if (!body || typeof body !== 'object' || body instanceof FormData) return body;
  const entries = Object.entries(body as Record<string, unknown>);
  const hasFile = entries.some(([, v]) =>
    v instanceof Blob || (Array.isArray(v) && v.some((x) => x instanceof Blob)));
  if (!hasFile) return body;
  const form = new FormData();
  for (const [key, value] of entries) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) form.append(key, item as Blob);
    } else if (value instanceof Blob) {
      form.append(key, value);
    } else {
      form.append(key, String(value));
    }
  }
  return form;
}

/**
 * 单个 /api/v1 端点调用：url 模板的 {param} 用 path 填充并逐段编码，
 * query/body/headers 与其余 axios 配置（signal/responseType 等）透传。
 */
export function v1Call(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  urlTemplate: string,
  options: V1CallOptions = {},
) {
  const { path, query, body, headers, ...rest } = options;
  const url = urlTemplate.replace(/\{([^}]+)\}/g, (_m, key: string) =>
    encodeURIComponent(String(path?.[key] ?? '')),
  );
  return httpClient.request({
    method,
    url,
    params: query,
    data: toFormDataIfNeeded(body),
    headers,
    ...(rest as AxiosRequestConfig),
  });
}


export interface ApiEnvelope<T> {
  status: 'ok' | 'error';
  message?: string | null;
  data: T;
}

// 值保留旧名：升级恢复 token 可能已存在用户 localStorage，改名会丢恢复入口。
export const UPGRADE_RECOVERY_EVENT = 'astrbot-upgrade-recovery';
export const UPGRADE_RECOVERY_TOKEN_KEY = 'astrbot-upgrade-recovery-token';

export type OpenConfig = DynamicConfig;

export interface ProviderSchemaData {
  config_schema?: OpenConfig;
  providers?: OpenConfig[];
  provider_sources?: OpenConfig[];
  model_metadata?: Record<string, unknown>;
}

export interface ProviderListData {
  providers?: OpenConfig[];
  model_metadata?: Record<string, unknown>;
}

export interface ProviderByTypeEnvelope extends ApiEnvelope<OpenConfig[]> {
  model_metadata?: Record<string, unknown>;
}

export interface ProviderByIdData {
  provider?: OpenConfig;
  model_metadata?: Record<string, unknown>;
}

export interface ProviderSourceModelsData {
  models?: string[];
  model_metadata?: Record<string, unknown>;
}

export interface ProviderTestData {
  id?: string;
  model?: string | null;
  type?: string | null;
  name?: string;
  status?: string;
  error?: string | null;
}

export interface ProviderEmbeddingDimensionData {
  embedding_dimensions?: number;
  [key: string]: unknown;
}

export interface VersionData {
  version?: string;
  dashboard_version?: string;
  change_pwd_hint?: boolean;
  md5_pwd_hint?: boolean;
  password_upgrade_required?: boolean;
  runtime?: RuntimeInfo;
  [key: string]: unknown;
}

export interface PublicVersionData {
  webui_version?: string | null;
  /** 主字段：moa 版本。 */
  mohobot_version?: string | null;
  mohobot_code_version?: string | null;
  /**
   * 兼容别名（后端保留的旧字段名）：值与 mohobot_version 相同。
   * 新代码读 mohobot_*。
   */
  astrbot_version?: string | null;
  astrbot_code_version?: string | null;
  [key: string]: unknown;
}

type StartTimeData = {
  start_time?: number | string | null;
};

export interface CommandListData {
  items?: any[];
  wake_prefix?: string[];
  summary?: {
    disabled?: number;
    conflicts?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface BotListParams {
  enabled?: boolean;
  type?: string;
}

export interface ProviderListParams {
  capability?: 'chat' | 'stt' | 'tts' | 'embedding' | 'rerank' | 'decision';
  source_id?: string;
  enabled?: boolean;
}

export interface ToolListParams {
  origin?: 'builtin' | 'plugin' | 'mcp';
  enabled?: boolean;
}

export interface SkillListParams extends Record<string, unknown> {
  enabled?: boolean;
  source?: string;
}

export interface BackupListParams {
  page?: number;
  page_size?: number;
}

export interface SessionRuleListParams {
  page?: number;
  page_size?: number;
  search?: string;
}

export interface ChatSessionListParams {
  page?: number;
  page_size?: number;
  username?: string;
}

export interface ChatHistoryPageParams {
  page?: number;
  page_size?: number;
}

export interface CronJobListParams {
  type?: string;
}

type ProviderCapability = NonNullable<ProviderListParams['capability']>;

const PROVIDER_TYPE_TO_CAPABILITY: Record<string, ProviderCapability> = {
  chat_completion: 'chat',
  speech_to_text: 'stt',
  text_to_speech: 'tts',
  embedding: 'embedding',
  rerank: 'rerank',
  decision: 'decision',
};

type V1Response<T> = Promise<AxiosResponse<ApiEnvelope<T>>>;
type ListConversationsQuery = NonNullable<ListConversationsData['query']>;

function typed<T>(response: Promise<unknown>): V1Response<T> {
  return response as unknown as V1Response<T>;
}

function callOptions(
  options: Record<string, unknown>,
  requestConfig?: AxiosRequestConfig,
) {
  return { ...options, ...(requestConfig || {}) } as any;
}

function queryParams<T extends object>(
  params?: T,
): (T & Record<string, unknown>) | undefined {
  return params as (T & Record<string, unknown>) | undefined;
}

function formBody(formData: FormData | Record<string, unknown>) {
  if (typeof FormData !== 'undefined' && formData instanceof FormData) {
    const body: Record<string, unknown> = {};
    formData.forEach((value, key) => {
      const existing = body[key];
      if (existing === undefined) {
        body[key] = value;
      } else if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        body[key] = [existing, value];
      }
    });
    return body as any;
  }
  return formData as any;
}

function botConfig(config: OpenConfig): BotConfigRequest {
  return {
    id: typeof config.id === 'string' ? config.id : undefined,
    type: typeof config.type === 'string' ? config.type : '',
    enabled:
      typeof config.enable === 'boolean'
        ? config.enable
        : typeof config.enabled === 'boolean'
          ? config.enabled
          : undefined,
    config,
  };
}

function providerConfig(config: OpenConfig): ProviderConfigRequest {
  return { config } as ProviderConfigRequest;
}

function providerTypeToCapabilities(providerType: string): ProviderCapability[] {
  return providerType
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => PROVIDER_TYPE_TO_CAPABILITY[item] || (item as ProviderCapability));
}

function pluginExtensionPath(pluginPath: string): string {
  return pluginPath
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export const configProfileApi = {
  schema() {
    return typed<OpenConfig>(v1Call('GET', '/api/v1/config-profiles/schema'));
  },
  list() {
    return typed<{ info_list: OpenConfig[] }>(v1Call('GET', '/api/v1/config-profiles'));
  },
  create(payload: { name?: string | null; config?: OpenConfig | null }) {
    return typed<{ conf_id: string }>(
      v1Call('POST', '/api/v1/config-profiles', {
        body: {
          name: payload.name ?? undefined,
          config: payload.config ?? undefined,
        },
      }),
    );
  },
  get(configId: string) {
    return typed<OpenConfig>(
      v1Call('GET', '/api/v1/config-profiles/{config_id}', { path: { config_id: configId } }),
    );
  },
  update(
    configId: string,
    config: OpenConfig,
    requestConfig?: AxiosRequestConfig,
  ) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/config-profiles/{config_id}', callOptions(
          {
            path: { config_id: configId },
            body: config,
          },
          requestConfig,
        ),),
    );
  },
  rename(configId: string, name: string | null) {
    return typed<OpenConfig>(
      v1Call('PATCH', '/api/v1/config-profiles/{config_id}', {
        path: { config_id: configId },
        body: { name: name ?? '' },
      }),
    );
  },
  delete(configId: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/config-profiles/{config_id}', { path: { config_id: configId } }),
    );
  },
};

export const systemConfigApi = {
  schema() {
    return typed<OpenConfig>(v1Call('GET', '/api/v1/system-config/schema'));
  },
  get() {
    return typed<OpenConfig>(v1Call('GET', '/api/v1/system-config'));
  },
  runtime() {
    return typed<OpenConfig>(v1Call('GET', '/api/v1/system-config/runtime'));
  },
  update(config: OpenConfig, requestConfig?: AxiosRequestConfig) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/system-config', callOptions({ body: config }, requestConfig),),
    );
  },
};

export const configRouteApi = {
  list() {
    return typed<{ routing?: Record<string, string> }>(v1Call('GET', '/api/v1/config-routes'));
  },
  replace(payload: ConfigRoutesReplaceRequest) {
    return typed<OpenConfig>(v1Call('PUT', '/api/v1/config-routes', { body: payload }));
  },
  upsert(umo: string, payload: ConfigRouteUpsertRequest) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/config-routes/{umo}', { path: { umo }, body: payload }),
    );
  },
  delete(umo: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/config-routes/{umo}', { path: { umo } }),
    );
  },
};

export const botApi = {
  types() {
    return typed<{ bot_types: OpenConfig[] }>(v1Call('GET', '/api/v1/bot-types'));
  },
  list(params?: BotListParams) {
    return typed<{ bots: OpenConfig[] }>(
      v1Call('GET', '/api/v1/bots', { query: queryParams(params) }),
    );
  },
  stats() {
    return typed<{ platforms: OpenConfig[] }>(v1Call('GET', '/api/v1/bots/stats'));
  },
  registration(botType: string, payload: BotRegistrationRequest) {
    return typed<any>(
      v1Call('POST', '/api/v1/bot-types/{bot_type}/registration', {
        path: { bot_type: botType },
        body: payload,
      }),
    );
  },
  create(config: OpenConfig) {
    return typed<OpenConfig>(v1Call('POST', '/api/v1/bots', { body: botConfig(config) }));
  },
  get(botId: string) {
    return typed<{ bot: OpenConfig }>(
      v1Call('GET', '/api/v1/bots/by-id', { query: { bot_id: botId } }),
    );
  },
  update(botId: string, config: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/bots/by-id', {
        body: { bot_id: botId, config },
      }),
    );
  },
  setEnabled(botId: string, payload: EnabledPatch) {
    return typed<OpenConfig>(
      v1Call('PATCH', '/api/v1/bots/enabled', {
        body: { bot_id: botId, enabled: payload.enabled },
      }),
    );
  },
  delete(botId: string, cleanup: BotCleanupTarget[] = []) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/bots/by-id', {
        query: { bot_id: botId, cleanup },
        paramsSerializer: { indexes: null },
      }),
    );
  },
  // 测试连接：后端读真实 gateway 状态，不新开连接。
  test(botId: string) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/bots/test', { body: { bot_id: botId } }),
    );
  },
  // 重启单个平台：generated client 无此路径（bots 域登记的 v1 对应物），
  // 直接走 httpClient，confirmation nonce 由 http 拦截器自动补齐。
  restart(botId: string) {
    return typed<OpenConfig>(
      httpClient.post(`/api/v1/bots/${encodeURIComponent(botId)}/restart`, {}),
    );
  },
};

export const providerApi = {
  schema() {
    return typed<ProviderSchemaData>(v1Call('GET', '/api/v1/providers/schema'));
  },
  sources() {
    return typed<{ provider_sources: OpenConfig[] }>(
      v1Call('GET', '/api/v1/provider-sources'),
    );
  },
  createSource(config: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/provider-sources', { body: providerConfig(config) }),
    );
  },
  upsertSource(sourceId: string, config: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/provider-sources/by-id', {
        body: { source_id: sourceId, config },
      }),
    );
  },
  deleteSource(sourceId: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/provider-sources/by-id', { query: { source_id: sourceId } }),
    );
  },
  sourceModels(sourceId: string) {
    return typed<ProviderSourceModelsData>(
      v1Call('GET', '/api/v1/provider-sources/models', {
        query: { source_id: sourceId },
      }),
    );
  },
  list(params?: ProviderListParams) {
    return typed<ProviderListData>(
      v1Call('GET', '/api/v1/providers', { query: queryParams(params) }),
    );
  },
  async listByProviderType(
    providerType: string,
  ): Promise<AxiosResponse<ProviderByTypeEnvelope>> {
    const capabilities = providerTypeToCapabilities(providerType);
    if (capabilities.length === 0) {
      const response = await providerApi.list();
      return {
        ...response,
        data: {
          ...response.data,
          data: response.data.data.providers || [],
          model_metadata: response.data.data.model_metadata || {},
        },
      };
    }

    const responses = await Promise.all(
      capabilities.map((capability) => providerApi.list({ capability })),
    );
    const first = responses[0];
    const modelMetadata = responses.reduce<Record<string, unknown>>(
      (acc, response) => ({
        ...acc,
        ...(response.data.data.model_metadata || {}),
      }),
      {},
    );
    return {
      ...first,
      data: {
        ...first.data,
        data: responses.flatMap(
          (response) => response.data.data.providers || [],
        ),
        model_metadata: modelMetadata,
      },
    };
  },
  create(config: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/providers', { body: providerConfig(config) }),
    );
  },
  listBySource(sourceId: string, params?: Pick<ProviderListParams, 'capability'>) {
    return typed<{ providers: OpenConfig[] }>(
      v1Call('GET', '/api/v1/provider-sources/providers', {
        query: { source_id: sourceId, ...params },
      }),
    );
  },
  createInSource(sourceId: string, config: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/provider-sources/providers', {
        body: { source_id: sourceId, config },
      }),
    );
  },
  get(providerId: string, merged = false) {
    return typed<ProviderByIdData>(
      v1Call('GET', '/api/v1/providers/by-id', {
        query: { provider_id: providerId, merged },
      }),
    );
  },
  update(providerId: string, config: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/providers/by-id', {
        body: { provider_id: providerId, config },
      }),
    );
  },
  setEnabled(providerId: string, payload: EnabledPatch) {
    return typed<OpenConfig>(
      v1Call('PATCH', '/api/v1/providers/enabled', {
        body: { provider_id: providerId, enabled: payload.enabled },
      }),
    );
  },
  // 设默认：generated client 无 PUT /api/v1/providers/default（moa
  // 新增端点，OpenAPI 无此路径），直接走 httpClient，
  // confirmation nonce 由 http 拦截器自动补齐（同 bot restart）。
  // providerId=null 清除默认（回退 bot/env 配置）。
  setDefault(providerId: string | null) {
    return typed<OpenConfig>(
      httpClient.put('/api/v1/providers/default', { provider_id: providerId }),
    );
  },
  delete(providerId: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/providers/by-id', { query: { provider_id: providerId } }),
    );
  },
  test(providerId: string) {
    return typed<ProviderTestData>(
      v1Call('POST', '/api/v1/providers/test', { body: { provider_id: providerId } }),
    );
  },
  embeddingDimension(providerId: string, providerConfig?: OpenConfig) {
    return typed<ProviderEmbeddingDimensionData>(
      v1Call('POST', '/api/v1/providers/embedding-dimension', {
        body: {
          provider_id: providerId,
          ...(providerConfig ? { provider_config: providerConfig } : {}),
        },
      }),
    );
  },
};

// v1 auth 已做真（src/admin/v1/domains/auth.ts + account.ts）：login
// 发 token（TOTP 账户须带 code 第二因子）、logout 撤销 session、
// setup-status/setup 查真实初始化状态、account 改密、TOTP
// setup/recovery 真实现。以下方法不再 fallback 旧 /api 路径。
// TOTP 请求体超出 generated TotpSetupRequest {code, secret}：begin /
// confirm / disable 都须当前密码确认，rotate begin 还须 current_code，
// 故直接走 httpClient（validateStatus 全开，错误 envelope 交调用方读）。
export interface TotpSetupPayload extends TotpSetupRequest {
  password?: string;
  current_code?: string;
  action?: 'begin' | 'disable';
  disable?: boolean;
}
export const authApi = {
  login(payload: LoginRequest) {
    return typed<any>(v1Call('POST', '/api/v1/auth/login', { body: payload }));
  },
  logout() {
    return typed<OpenConfig>(v1Call('POST', '/api/v1/auth/logout'));
  },
  setupStatus() {
    return typed<any>(v1Call('GET', '/api/v1/auth/setup-status'));
  },
  setup(payload: SetupAuthRequest) {
    return typed<OpenConfig>(v1Call('POST', '/api/v1/auth/setup', { body: payload }));
  },
  setupTotp(payload: TotpSetupPayload) {
    return typed<any>(
      httpClient.post('/api/v1/auth/totp/setup', payload, {
        validateStatus: () => true,
      }),
    );
  },
  recoverTotp(payload: { password: string; code: string }) {
    return typed<any>(
      httpClient.post('/api/v1/auth/totp/recovery', payload, {
        validateStatus: () => true,
      }),
    );
  },
  getAccount() {
    return typed<any>(
      httpClient.get('/api/v1/auth/account', { validateStatus: () => true }),
    );
  },
  updateAccount(payload: UpdateAccountRequest) {
    return typed<OpenConfig>(v1Call('PATCH', '/api/v1/auth/account', { body: payload }));
  },
};

export const apiKeyApi = {
  list() {
    return typed<OpenConfig[]>(v1Call('GET', '/api/v1/api-keys'));
  },
  create(payload: CreateApiKeyRequest & { access?: 'read' | 'write' }) {
    return typed<{ api_key?: string }>(v1Call('POST', '/api/v1/api-keys', { body: payload }));
  },
  revoke(keyId: string) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/api-keys/{key_id}/revoke', { path: { key_id: keyId } }),
    );
  },
  delete(keyId: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/api-keys/{key_id}', { path: { key_id: keyId } }),
    );
  },
};

export const traceApi = {
  history(query?: { limit?: number; page?: number; cursor?: string; query?: string; errors?: boolean; models?: boolean; plugins?: boolean }) {
    return typed<OpenConfig>(v1Call('GET', '/api/v1/trace/history', { query }));
  },
  detail(traceId: string) {
    return typed<OpenConfig>(v1Call('GET', '/api/v1/trace/{trace_id}', { path: { trace_id: traceId } }));
  },
  getSettings() {
    return typed<OpenConfig>(v1Call('GET', '/api/v1/trace/settings'));
  },
  updateSettings(settings: TraceSettingsRequest) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/trace/settings', { body: settings }),
    );
  },
};

export const backupApi = {
  list(params?: BackupListParams) {
    return typed<any>(v1Call('GET', '/api/v1/backups', { query: queryParams(params) }));
  },
  create(payload?: BackupExportRequest) {
    return typed<any>(v1Call('POST', '/api/v1/backups', { body: payload }));
  },
  progress(taskId: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/backups/tasks/{task_id}', { path: { task_id: taskId } }),
    );
  },
  upload(formData: FormData | BackupUploadRequest) {
    return typed<any>(
      v1Call('POST', '/api/v1/backups/upload', { body: formBody(formData) }),
    );
  },
  initUpload(payload: BackupUploadInitRequest) {
    return typed<any>(v1Call('POST', '/api/v1/backups/upload/init', { body: payload }));
  },
  uploadChunk(formData: FormData | BackupChunkUploadRequest) {
    return typed<any>(
      v1Call('POST', '/api/v1/backups/upload/chunk', { body: formBody(formData) }),
    );
  },
  completeUpload(payload: BackupUploadSessionRequest) {
    return typed<any>(v1Call('POST', '/api/v1/backups/upload/complete', { body: payload }));
  },
  abortUpload(payload: BackupUploadSessionRequest) {
    return typed<OpenConfig>(v1Call('POST', '/api/v1/backups/upload/abort', { body: payload }));
  },
  statusUpload(payload: BackupUploadSessionRequest) {
    return typed<any>(v1Call('POST', '/api/v1/backups/upload/status', { body: payload }));
  },
  check(filename: string) {
    return typed<any>(
      v1Call('POST', '/api/v1/backups/{filename}/check', { path: { filename } }),
    );
  },
  import(filename: string, confirmed = true) {
    return typed<any>(
      v1Call('POST', '/api/v1/backups/{filename}/import', {
        path: { filename },
        body: { confirmed } as any,
      }),
    );
  },
  delete(filename: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/backups/{filename}', { path: { filename } }),
    );
  },
  rename(filename: string, payload: BackupRenameRequest) {
    return typed<any>(
      v1Call('PATCH', '/api/v1/backups/{filename}', { path: { filename }, body: payload }),
    );
  },
  downloadUrl(filename: string, token: string) {
    return `/api/v1/backups/${encodeURIComponent(filename)}?token=${encodeURIComponent(token)}`;
  },
};

export const chatApi = {
  transcribeAudio(file: File, providerId: string, signal?: AbortSignal) {
    return typed<{ text: string; provider_id: string }>(
      v1Call('POST', '/api/v1/chat/transcriptions', { body: { file, provider_id: providerId }, signal }),
    );
  },
  send(payload: ChatRequest) {
    return typed<any>(v1Call('POST', '/api/v1/chat', { body: payload }));
  },
  sendStreamUrl() {
    return '/api/v1/chat';
  },
  resumeRunStreamUrl(runId: string) {
    return `/api/v1/chat/runs/${encodeURIComponent(runId)}/stream`;
  },
  // WebSocket auth never travels in the query string (it would land
  // in logs): callers pass the session token as the
  // `mohobot.bearer.<token>` subprotocol instead (see useMessages).
  liveWebSocketUrl(host = window.location.host) {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${host}/api/v1/live-chat/ws`;
  },
  unifiedWebSocketUrl(host = window.location.host) {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${host}/api/v1/unified-chat/ws`;
  },
  listSessions(params?: ChatSessionListParams) {
    return typed<any>(
      v1Call('GET', '/api/v1/chat/sessions', { query: queryParams(params) }),
    );
  },
  createSession(platformId?: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/chat/sessions/new', {
        query: platformId ? { platform_id: platformId } : undefined,
      }),
    );
  },
  getSession(sessionId: string, params?: ChatHistoryPageParams) {
    return typed<any>(
      v1Call('GET', '/api/v1/chat/sessions/{session_id}', {
        path: { session_id: sessionId },
        query: queryParams(params),
      }),
    );
  },
  updateSession(sessionId: string, payload: ChatSessionPatchRequest) {
    return typed<any>(
      v1Call('PATCH', '/api/v1/chat/sessions/{session_id}', {
        path: { session_id: sessionId },
        body: payload,
      }),
    );
  },
  deleteSession(sessionId: string) {
    return typed<any>(
      v1Call('DELETE', '/api/v1/chat/sessions/{session_id}', { path: { session_id: sessionId } }),
    );
  },
  batchDeleteSessions(payload: ChatSessionBatchDeleteRequest) {
    return typed<any>(v1Call('POST', '/api/v1/chat/sessions/batch-delete', { body: payload }));
  },
  stopSession(sessionId: string) {
    return typed<any>(
      v1Call('POST', '/api/v1/chat/sessions/{session_id}/stop', { path: { session_id: sessionId } }),
    );
  },
  updateMessage(
    sessionId: string,
    messageId: string | number,
    payload: ChatMessagePatchRequest,
  ) {
    return typed<any>(
      v1Call('PATCH', '/api/v1/chat/sessions/{session_id}/messages/{message_id}', {
        path: { session_id: sessionId, message_id: String(messageId) },
        body: payload,
      }),
    );
  },
  regenerateMessage(
    sessionId: string,
    messageId: string | number,
    payload?: ChatMessageRegenerateRequest,
  ) {
    return typed<any>(
      v1Call('POST', '/api/v1/chat/sessions/{session_id}/messages/{message_id}/regenerate', {
        path: { session_id: sessionId, message_id: String(messageId) },
        body: payload,
      }) as any,
    );
  },
  regenerateMessageUrl(sessionId: string, messageId: string | number) {
    return `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(String(messageId))}/regenerate`;
  },
  createThread(payload: ChatThreadCreateRequest) {
    return typed<any>(v1Call('POST', '/api/v1/chat/threads', { body: payload }));
  },
  getThread(threadId: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/chat/threads/{thread_id}', { path: { thread_id: threadId } }),
    );
  },
  deleteThread(threadId: string) {
    return typed<any>(
      v1Call('DELETE', '/api/v1/chat/threads/{thread_id}', { path: { thread_id: threadId } }),
    );
  },
  sendThreadMessage(threadId: string, payload: ChatThreadMessageRequest) {
    return typed<any>(
      v1Call('POST', '/api/v1/chat/threads/{thread_id}/messages', {
        path: { thread_id: threadId },
        body: payload,
      }) as any,
    );
  },
  sendThreadMessageUrl(threadId: string) {
    return `/api/v1/chat/threads/${encodeURIComponent(threadId)}/messages`;
  },
  listProjects() {
    return typed<any>(v1Call('GET', '/api/v1/chat/projects'));
  },
  createProject(payload: ChatProjectRequest) {
    return typed<any>(v1Call('POST', '/api/v1/chat/projects', { body: payload }));
  },
  getProject(projectId: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/chat/projects/{project_id}', { path: { project_id: projectId } }),
    );
  },
  updateProject(projectId: string, payload: ChatProjectRequest) {
    return typed<any>(
      v1Call('PATCH', '/api/v1/chat/projects/{project_id}', {
        path: { project_id: projectId },
        body: payload,
      }),
    );
  },
  deleteProject(projectId: string) {
    return typed<any>(
      v1Call('DELETE', '/api/v1/chat/projects/{project_id}', { path: { project_id: projectId } }),
    );
  },
  listProjectSessions(projectId: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/chat/projects/{project_id}/sessions', { path: { project_id: projectId } }),
    );
  },
  listProjectWorkspaceFiles(projectId: string, path = '', sessionId?: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/chat/projects/{project_id}/workspace/files', {
        path: { project_id: projectId },
        query: { path, session_id: sessionId },
      }),
    );
  },
  getProjectWorkspaceFile(projectId: string, path: string, sessionId?: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/chat/projects/{project_id}/workspace/file', {
        path: { project_id: projectId },
        query: { path, session_id: sessionId },
      }),
    );
  },
  downloadProjectWorkspaceFile(projectId: string, path: string, sessionId?: string) {
    return v1Call('GET', '/api/v1/chat/projects/{project_id}/workspace/file/download', {
      path: { project_id: projectId },
      query: { path, session_id: sessionId },
      responseType: 'blob',
    }) as Promise<AxiosResponse<Blob>>;
  },
  addProjectSession(projectId: string, sessionId: string) {
    return typed<any>(
      v1Call('POST', '/api/v1/chat/projects/{project_id}/sessions/{session_id}', {
        path: { project_id: projectId, session_id: sessionId },
      }),
    );
  },
  removeProjectSession(sessionId: string) {
    return typed<any>(
      v1Call('DELETE', '/api/v1/chat/projects/sessions/{session_id}', { path: { session_id: sessionId } }),
    );
  },
};

export const fileApi = {
  upload(formData: FormData, signal?: AbortSignal) {
    return typed<any>(
      v1Call('POST', '/api/v1/files', { body: formBody(formData), signal }),
    );
  },
  initUpload(payload: ChatUploadInitRequest) {
    return typed<any>(v1Call('POST', '/api/v1/files/upload/init', { body: payload }));
  },
  uploadChunk(formData: FormData | ChatChunkUploadRequest) {
    return typed<any>(
      v1Call('POST', '/api/v1/files/upload/chunk', { body: formBody(formData) }),
    );
  },
  completeUpload(payload: ChatUploadSessionRequest) {
    return typed<any>(v1Call('POST', '/api/v1/files/upload/complete', { body: payload }));
  },
  abortUpload(payload: ChatUploadSessionRequest) {
    return typed<any>(v1Call('POST', '/api/v1/files/upload/abort', { body: payload }));
  },
  statusUpload(payload: ChatUploadSessionRequest) {
    return typed<any>(v1Call('POST', '/api/v1/files/upload/status', { body: payload }));
  },
  getByName(filename: string) {
    return v1Call('GET', '/api/v1/files/content', {
      query: { filename },
      responseType: 'blob',
    }) as Promise<AxiosResponse<Blob>>;
  },
  byNameUrl(filename: string) {
    return `/api/v1/files/content?filename=${encodeURIComponent(filename)}`;
  },
  contentUrl(attachmentId: string) {
    return `/api/v1/files/${encodeURIComponent(attachmentId)}/content`;
  },
  tokenUrl(fileToken: string) {
    return `/api/v1/files/tokens/${encodeURIComponent(fileToken)}`;
  },
};

export const sessionApi = {
  overrides(umo: string, profileId?: string) {
    return typed<any>(v1Call('GET', '/api/v1/sessions/overrides', { query: { umo, profile_id: profileId } }));
  },
  senders(params?: { search?: string; limit?: number; page?: number; sender_ids?: string[] }) {
    return typed<{ page: number; has_more: boolean; senders: Array<{
      umo: string;
      sender_id: string;
      sender_name: string;
      platform: string;
      display_name: string;
    }> }>(v1Call('GET', '/api/v1/sessions/senders', { query: params }));
  },
  activeUmos(params?: { platform_id?: string }) {
    return typed<any>(v1Call('GET', '/api/v1/sessions/active-umos', { query: params }));
  },
  listRules(params?: SessionRuleListParams) {
    return typed<any>(
      v1Call('GET', '/api/v1/sessions/rules', { query: queryParams(params) }),
    );
  },
  upsertRule(payload: SessionRuleRequest) {
    return typed<any>(v1Call('POST', '/api/v1/sessions/rules', { body: payload }));
  },
  deleteRules(payload: UmoListRequest) {
    return typed<any>(v1Call('POST', '/api/v1/sessions/rules/delete', { body: payload }));
  },
  listGroups() {
    return typed<any>(v1Call('GET', '/api/v1/session-groups'));
  },
  createGroup(payload: SessionGroupRequest) {
    return typed<any>(v1Call('POST', '/api/v1/session-groups', { body: payload }));
  },
  updateGroup(groupId: string, payload: SessionGroupRequest) {
    return typed<any>(
      v1Call('PUT', '/api/v1/session-groups/{group_id}', {
        path: { group_id: groupId },
        body: payload,
      }),
    );
  },
  deleteGroup(groupId: string) {
    return typed<any>(
      v1Call('DELETE', '/api/v1/session-groups/{group_id}', { path: { group_id: groupId } }),
    );
  },
};

export const cronApi = {
  list(params?: CronJobListParams) {
    return typed<any>(v1Call('GET', '/api/v1/cron/jobs', { query: queryParams(params) }));
  },
  create(payload: CronJobRequest) {
    return typed<any>(v1Call('POST', '/api/v1/cron/jobs', { body: payload }));
  },
  update(jobId: string, payload: CronJobPatchRequest) {
    return typed<any>(
      v1Call('PATCH', '/api/v1/cron/jobs/{job_id}', { path: { job_id: jobId }, body: payload }),
    );
  },
  delete(jobId: string) {
    return typed<any>(v1Call('DELETE', '/api/v1/cron/jobs/{job_id}', { path: { job_id: jobId } }));
  },
  run(jobId: string) {
    return typed<any>(v1Call('POST', '/api/v1/cron/jobs/{job_id}/run', { path: { job_id: jobId } }));
  },
};

export type AgentConfig = {
  config_id: string;
  name: string;
  description: string;
  enabled: boolean;
  runtime: string;
  config: Record<string, any>;
};
export type AgentConfigInput = Omit<AgentConfig, 'config_id'>;
export type AgentRuntimeInfo = { runtime: string; config: Record<string, any> };

export const agentConfigApi = {
  list() { return typed<AgentConfig[]>(v1Call('GET', '/api/v1/agent-configs')); },
  runtimes() { return typed<AgentRuntimeInfo[]>(v1Call('GET', '/api/v1/agent-runtimes')); },
  create(body: AgentConfigInput) { return typed<AgentConfig>(v1Call('POST', '/api/v1/agent-configs', { body })); },
  update(configId: string, body: AgentConfigInput) {
    return typed<AgentConfig>(v1Call('PUT', '/api/v1/agent-configs/{config_id}', { path: { config_id: configId }, body }));
  },
  delete(configId: string) {
    return typed<unknown>(v1Call('DELETE', '/api/v1/agent-configs/{config_id}', { path: { config_id: configId } }));
  },
};

/**
 * Subagents surface (hand-written; no generated client in dashboard-next).
 * routes (its baseline is not 4.28), so they are hand-written against
 * httpClient; do not regenerate the client from the 4.28 spec.
 * Config writes are confirmation-gated server-side; http.ts auto-fills
 * the nonce (same flow as other v1 writes in this file).
 */
export interface SubagentConfigData {
  main_enable: boolean;
  enable: boolean;
  remove_main_duplicate_tools: boolean;
  agents: Array<Record<string, any>>;
  degraded?: boolean;
  applied?: boolean;
  degraded_reason?: string;
  updated_at?: string | null;
}

export const subagentApi = {
  getConfig() {
    return typed<SubagentConfigData>(
      httpClient.request({ method: 'GET', url: '/api/v1/subagents/config' }),
    );
  },
  putConfig(body: Partial<SubagentConfigData>) {
    return typed<SubagentConfigData>(
      httpClient.request({ method: 'PUT', url: '/api/v1/subagents/config', data: body }),
    );
  },
  availableTools() {
    return typed<{ tools: Array<Record<string, any>>; total: number }>(
      httpClient.request({ method: 'GET', url: '/api/v1/subagents/available-tools' }),
    );
  },
};

/** Unified session (UMO) surface; hand-written, see above. */
export const umoSessionApi = {
  list(params?: { page?: number; page_size?: number; search?: string; message_type?: string; platform?: string }) {
    return typed<{ sessions: Array<Record<string, any>>; total: number; page: number; page_size: number }>(
      httpClient.request({ method: 'GET', url: '/api/v1/sessions', params }),
    );
  },
  patchProvider(body: Record<string, any>, headers?: Record<string, string>) {
    return typed<Record<string, any>>(
      httpClient.request({ method: 'PATCH', url: '/api/v1/sessions/provider', data: body, headers }),
    );
  },
  patchService(body: Record<string, any>, headers?: Record<string, string>) {
    return typed<Record<string, any>>(
      httpClient.request({ method: 'PATCH', url: '/api/v1/sessions/service', data: body, headers }),
    );
  },
};

export const commandApi = {
  list(configId?: string) {
    return typed<CommandListData>(
      v1Call('GET', '/api/v1/commands', {
        query: configId ? { config_id: configId } : undefined,
      }),
    );
  },
  conflicts() {
    return typed<OpenConfig>(v1Call('GET', '/api/v1/commands/conflicts'));
  },
  update(commandId: string, patch: CommandPatchRequest) {
    return typed<OpenConfig>(
      v1Call('PATCH', '/api/v1/commands/{command_id}', {
        path: { command_id: commandId },
        body: patch,
      }),
    );
  },
};

export const toolApi = {
  list(params?: ToolListParams) {
    return typed<any[]>(v1Call('GET', '/api/v1/tools', { query: queryParams(params) }));
  },
  setEnabled(toolId: string, enabled: boolean) {
    return typed<OpenConfig>(
      v1Call('PATCH', '/api/v1/tools/{tool_id}/enabled', {
        path: { tool_id: toolId },
        body: { enabled },
      }),
    );
  },
  setPermission(toolId: string, permission: 'admin' | 'member') {
    return typed<OpenConfig>(
      v1Call('PATCH', '/api/v1/tools/{tool_id}/permission', {
        path: { tool_id: toolId },
        body: { permission },
      }),
    );
  },
};

export const mcpApi = {
  list() {
    return typed<OpenConfig[]>(v1Call('GET', '/api/v1/mcp/servers'));
  },
  create(config: McpServerConfig) {
    return typed<OpenConfig>(v1Call('POST', '/api/v1/mcp/servers', { body: config }));
  },
  update(serverName: string, config: McpServerConfig) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/mcp/servers/by-name', {
        body: { server_name: serverName, config },
      }),
    );
  },
  delete(serverName: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/mcp/servers/by-name', { query: { server_name: serverName } }),
    );
  },
  setEnabled(serverName: string, enabled: boolean) {
    return typed<OpenConfig>(
      v1Call('PATCH', '/api/v1/mcp/servers/enabled', {
        body: { server_name: serverName, enabled },
      }),
    );
  },
  test(serverName: string, config?: DynamicConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/mcp/servers/test', {
        body: {
          server_name: serverName,
          ...(config ? { mcp_server_config: config } : {}),
        },
      }),
    );
  },
  // ModelScope hosted-server sync: the token is sent once for this call
  // and never stored client-side; imported servers land disabled.
  syncModelScope(accessToken: string) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/mcp/providers/modelscope/sync', {
        body: { access_token: accessToken },
      }),
    );
  },
};

export const t2iApi = {
  listTemplates() {
    return typed<OpenConfig[]>(v1Call('GET', '/api/v1/t2i/templates'));
  },
  getTemplate(name: string) {
    return typed<{ name: string; content: string }>(
      v1Call('GET', '/api/v1/t2i/templates/{name}', { path: { name } }),
    );
  },
  createTemplate(payload: T2iTemplateRequest) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/t2i/templates', { body: payload }),
    );
  },
  updateTemplate(name: string, content: string) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/t2i/templates/{name}', {
        path: { name },
        body: { content },
      }),
    );
  },
  deleteTemplate(name: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/t2i/templates/{name}', { path: { name } }),
    );
  },
  getActiveTemplate() {
    return typed<{ active_template?: string }>(v1Call('GET', '/api/v1/t2i/templates/active'));
  },
  setActiveTemplate(name: string) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/t2i/templates/active', { body: { name } }),
    );
  },
  resetDefaultTemplate() {
    return typed<OpenConfig>(v1Call('POST', '/api/v1/t2i/templates/default/reset'));
  },
  /**
   * Server-side render (SVG-only; format=png is a structured 422 —
   * see capabilities in the response). The generated SDK has no
   * render operation yet, so this goes through httpClient directly.
   * `template_content` renders unsaved editor content without
   * persisting it.
   */
  render(payload: {
    text: string;
    format?: 'svg' | 'html';
    template?: string;
    template_content?: string;
    width?: number;
  }) {
    return httpClient.post('/api/v1/t2i/render', payload);
  },
};

export const logApi = {
  history() {
    return typed<{ logs?: OpenConfig[] }>(v1Call('GET', '/api/v1/logs/history'));
  },
  exportArchive(redact = true, startTime?: number, endTime?: number) {
    return v1Call('GET', '/api/v1/logs/export', {
      query: { redact, start_time: startTime, end_time: endTime },
      responseType: 'blob',
    }) as Promise<AxiosResponse<Blob>>;
  },
  liveUrl() {
    return '/api/v1/logs/live';
  },
};

export const pluginApi = {
  list(params?: { include_reserved?: boolean; enabled?: boolean }) {
    return typed<any[]>(v1Call('GET', '/api/v1/plugins', { query: params }));
  },
  get(pluginId: string) {
    return typed<OpenConfig>(
      v1Call('GET', '/api/v1/plugins/by-id', { query: { plugin_id: pluginId } }),
    );
  },
  failed() {
    return typed<Record<string, OpenConfig>>(v1Call('GET', '/api/v1/plugins/failed'));
  },
  reloadFailed(pluginId: string) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/plugins/failed/{plugin_id}/reload', { path: { plugin_id: pluginId } }),
    );
  },
  uninstallFailed(
    pluginId: string,
    options?: { delete_config?: boolean; delete_data?: boolean },
  ) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/plugins/failed/{plugin_id}', {
        path: { plugin_id: pluginId },
        body: options,
      }),
    );
  },
  uninstall(
    pluginId: string,
    options?: { delete_config?: boolean; delete_data?: boolean },
  ) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/plugins/by-id', {
        query: { plugin_id: pluginId },
        body: options,
      }),
    );
  },
  reload(pluginId: string) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/plugins/reload', { body: { plugin_id: pluginId } }),
    );
  },
  setEnabled(pluginId: string, enabled: boolean) {
    return typed<OpenConfig>(
      v1Call('PATCH', '/api/v1/plugins/enabled', {
        body: { plugin_id: pluginId, enabled },
      }),
    );
  },
  update(pluginId: string, body?: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/plugins/update', {
        body: { plugin_id: pluginId, ...(body || {}) } as any,
      }),
    );
  },
  updateMany(body: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/plugins/update', { body: body as any }),
    );
  },
  checkVersionSupport(payload: PluginVersionSupportRequest) {
    return typed<any>(
      v1Call('POST', '/api/v1/plugins/version-support/check', { body: payload }),
    );
  },
  config(pluginId: string) {
    return typed<OpenConfig>(
      v1Call('GET', '/api/v1/plugins/config', { query: { plugin_id: pluginId } }),
    );
  },
  updateConfig(pluginId: string, config: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/plugins/config', {
        body: { plugin_id: pluginId, config },
      }),
    );
  },
  updateLogLevel(
    pluginId: string,
    level: "DEBUG" | "INFO" | "WARNING" | "ERROR" | "CRITICAL" | null,
  ) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/plugins/{plugin_id}/log-level', {
        path: { plugin_id: pluginId },
        body: { level },
      }),
    );
  },
  listConfigFiles(pluginId: string, configKey: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/plugins/config-files', {
        query: { plugin_id: pluginId, config_key: configKey },
      }),
    );
  },
  uploadConfigFiles(pluginId: string, configKey: string, formData: FormData) {
    return typed<any>(
      v1Call('POST', '/api/v1/plugins/config-files', {
        query: { plugin_id: pluginId, config_key: configKey },
        body: formBody(formData),
      }),
    );
  },
  deleteConfigFile(pluginId: string, payload: PluginConfigFileDeleteRequest) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/plugins/config-files', {
        query: { plugin_id: pluginId },
        body: payload,
      }),
    );
  },
  readme(pluginId: string) {
    return typed<OpenConfig>(
      v1Call('GET', '/api/v1/plugins/readme', { query: { plugin_id: pluginId } }),
    );
  },
  changelog(pluginId: string) {
    return typed<OpenConfig>(
      v1Call('GET', '/api/v1/plugins/changelog', { query: { plugin_id: pluginId } }),
    );
  },
  market(params?: {
    page?: number;
    page_size?: number;
    category?: string;
    sort?: 'recommended' | 'downloads' | 'updated' | 'name';
    keyword?: string;
    force_refresh?: boolean;
    custom_registry?: string;
  }) {
    return typed<any>(v1Call('GET', '/api/v1/plugins/market', { query: params }));
  },
  sources() {
    return typed<any>(v1Call('GET', '/api/v1/plugin-sources'));
  },
  replaceSources(sources: OpenConfig[]) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/plugin-sources', { body: { sources: sources as any } }),
    );
  },
  async installUpload(formData: FormData) {
    const response = await fetchWithAuth('/api/v1/plugins/install/upload', {
      method: 'POST',
      body: formData,
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(
        data?.message || `Plugin upload failed (${response.status})`,
      );
    }
    return { data } as AxiosResponse<ApiEnvelope<OpenConfig>>;
  },
  installGithub(body: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/plugins/install/github', { body: body as any }),
    );
  },
  installGit(body: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/plugins/install/git', { body: body as any }),
    );
  },
  installUrl(body: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/plugins/install/url', { body: body as any }),
    );
  },
  validateRepo(body: PluginValidateRepoRequest) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/plugins/validate/repo', { body }),
    );
  },
  bindSource(pluginId: string, body: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/plugins/{plugin_id}/source', {
        path: { plugin_id: pluginId },
        body: body as any,
      }),
    );
  },
  page(pluginId: string, pageName: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/plugins/view', {
        query: { plugin_id: pluginId, page_name: pageName },
      }) as any,
    );
  },
  views(pluginId: string) {
    return typed<any[]>(
      v1Call('GET', '/api/v1/plugins/views', { query: { plugin_id: pluginId } }),
    );
  },
};

export const pluginExtensionApi = {
  get<T = any>(pluginPath: string, config?: AxiosRequestConfig) {
    return apiV1Client.get<ApiEnvelope<T>>(
      `/plugins/extensions/${pluginExtensionPath(pluginPath)}`,
      config,
    );
  },
  post<T = any>(
    pluginPath: string,
    data?: unknown,
    config?: AxiosRequestConfig,
  ) {
    return apiV1Client.post<ApiEnvelope<T>>(
      `/plugins/extensions/${pluginExtensionPath(pluginPath)}`,
      data,
      config,
    );
  },
  put<T = any>(pluginPath: string, data?: unknown, config?: AxiosRequestConfig) {
    return apiV1Client.put<ApiEnvelope<T>>(
      `/plugins/extensions/${pluginExtensionPath(pluginPath)}`,
      data,
      config,
    );
  },
  patch<T = any>(pluginPath: string, data?: unknown, config?: AxiosRequestConfig) {
    return apiV1Client.patch<ApiEnvelope<T>>(
      `/plugins/extensions/${pluginExtensionPath(pluginPath)}`,
      data,
      config,
    );
  },
  delete<T = any>(pluginPath: string, config?: AxiosRequestConfig) {
    return apiV1Client.delete<ApiEnvelope<T>>(
      `/plugins/extensions/${pluginExtensionPath(pluginPath)}`,
      config,
    );
  },
};

export const knowledgeApi = {
  list(params?: { page?: number; page_size?: number; refresh_stats?: boolean }) {
    return typed<any>(v1Call('GET', '/api/v1/knowledge-bases', { query: params }));
  },
  get(kbId: string) {
    return typed<OpenConfig>(
      v1Call('GET', '/api/v1/knowledge-bases/{kb_id}', { path: { kb_id: kbId } }),
    );
  },
  create(config: KnowledgeBaseCreateRequest) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/knowledge-bases', { body: config }),
    );
  },
  update(kbId: string, config: KnowledgeBaseRequest) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/knowledge-bases/{kb_id}', {
        path: { kb_id: kbId },
        body: config,
      }),
    );
  },
  delete(kbId: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/knowledge-bases/{kb_id}', { path: { kb_id: kbId } }),
    );
  },
  documents(kbId: string, params?: { page?: number; page_size?: number; search?: string }) {
    return typed<any>(
      v1Call('GET', '/api/v1/knowledge-bases/{kb_id}/documents', {
        path: { kb_id: kbId },
        query: params,
      }),
    );
  },
  uploadDocument(kbId: string, formData: FormData) {
    return typed<any>(
      v1Call('POST', '/api/v1/knowledge-bases/{kb_id}/documents', {
        path: { kb_id: kbId },
        body: formBody(formData),
      }),
    );
  },
  importDocumentFromUrl(kbId: string, payload: OpenConfig) {
    return typed<any>(
      v1Call('POST', '/api/v1/knowledge-bases/{kb_id}/documents/import-url', {
        path: { kb_id: kbId },
        body: payload as any,
      }),
    );
  },
  task(taskId: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/knowledge-bases/tasks/{task_id}', { path: { task_id: taskId } }),
    );
  },
  document(kbId: string, documentId: string) {
    return typed<OpenConfig>(
      v1Call('GET', '/api/v1/knowledge-bases/{kb_id}/documents/{document_id}', {
        path: { kb_id: kbId, document_id: documentId },
      }),
    );
  },
  deleteDocument(kbId: string, documentId: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/knowledge-bases/{kb_id}/documents/{document_id}', {
        path: { kb_id: kbId, document_id: documentId },
      }),
    );
  },
  chunks(
    kbId: string,
    params?: { document_id?: string; page?: number; page_size?: number },
  ) {
    return typed<any>(
      v1Call('GET', '/api/v1/knowledge-bases/{kb_id}/chunks', {
        path: { kb_id: kbId },
        query: params,
      }),
    );
  },
  deleteChunk(kbId: string, chunkId: string, documentId: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/knowledge-bases/{kb_id}/chunks/{chunk_id}', {
        path: { kb_id: kbId, chunk_id: chunkId },
        query: { document_id: documentId },
      }),
    );
  },
  retrieve(kbId: string, payload: OpenConfig) {
    return typed<any>(
      v1Call('POST', '/api/v1/knowledge-bases/{kb_id}/retrieve', {
        path: { kb_id: kbId },
        body: payload as any,
      }),
    );
  },
  // 绑定入口：generated client 无 bindings 路径（openapi 已登记、sdk 未
  // 重生成），直接走 httpClient，confirmation nonce 由 http 拦截器补齐，
  // 与 botApi.restart 同例。后端模型：target_type bot|character。
  bindings(kbId: string) {
    return typed<any>(
      httpClient.get(`/api/v1/knowledge-bases/${encodeURIComponent(kbId)}/bindings`),
    );
  },
  bind(kbId: string, targetType: 'bot' | 'character', targetId: string) {
    return typed<any>(
      httpClient.post(`/api/v1/knowledge-bases/${encodeURIComponent(kbId)}/bindings`, {
        target_type: targetType,
        target_id: targetId,
      }),
    );
  },
  unbind(kbId: string, targetType: 'bot' | 'character', targetId: string) {
    return typed<any>(
      httpClient.delete(
        `/api/v1/knowledge-bases/${encodeURIComponent(kbId)}/bindings/${targetType}/${encodeURIComponent(targetId)}`,
      ),
    );
  },
};

export const skillApi = {
  list(params?: SkillListParams) {
    return typed<any>(v1Call('GET', '/api/v1/skills', { query: params }));
  },
  uploadBatch(files: File[], overwrite = false) {
    return typed<any>(
      v1Call('POST', '/api/v1/skills/batch', { body: { files, overwrite } }),
    );
  },
  updateMeta(skillName: string, patch: { display_name?: string; description?: string }) {
    return typed<OpenConfig>(
      v1Call('PATCH', '/api/v1/skills/by-name', {
        body: { skill_name: skillName, ...patch },
      }),
    );
  },
  setEnabled(skillName: string, enabled: boolean) {
    return typed<OpenConfig>(
      v1Call('PATCH', '/api/v1/skills/by-name', {
        body: { skill_name: skillName, enabled },
      }),
    );
  },
  // scripts_enabled: PATCH /api/v1/skills/by-name 的同名字段。后端补上
  // 该字段前页面开关置灰（list 不带字段即视为不支持），不会走到这里；
  // 后端接受后响应 SkillView 带回 scripts_enabled。
  setScriptsEnabled(skillName: string, scriptsEnabled: boolean) {
    return typed<OpenConfig>(
      v1Call('PATCH', '/api/v1/skills/by-name', {
        body: { skill_name: skillName, scripts_enabled: scriptsEnabled },
      }),
    );
  },
  delete(skillName: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/skills/by-name', { query: { skill_name: skillName } }),
    );
  },
  download(skillName: string) {
    return v1Call('GET', '/api/v1/skills/archive', {
      query: { skill_name: skillName },
      responseType: 'blob',
    });
  },
  listFiles(skillName: string, path = '') {
    return typed<any>(
      v1Call('GET', '/api/v1/skills/files', {
        query: { skill_name: skillName, ...(path ? { path } : {}) },
      }),
    );
  },
  getFile(skillName: string, path: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/skills/file', {
        query: { skill_name: skillName, path },
      }),
    );
  },
  updateFile(skillName: string, path: string, content: string) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/skills/file', {
        body: { skill_name: skillName, path, content },
      }),
    );
  },
};

export const personaApi = {
  tree() {
    return typed<any>(v1Call('GET', '/api/v1/personas/tree'));
  },
  folders(parentId?: string | null) {
    return typed<any[]>(
      v1Call('GET', '/api/v1/persona-folders', {
        query:
          parentId === undefined ? undefined : { parent_id: parentId ?? '' },
      }),
    );
  },
  createFolder(folder: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/persona-folders', { body: folder as any }),
    );
  },
  updateFolder(folderId: string, folder: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/persona-folders/{folder_id}', {
        path: { folder_id: folderId },
        body: folder as any,
      }),
    );
  },
  deleteFolder(folderId: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/persona-folders/{folder_id}', { path: { folder_id: folderId } }),
    );
  },
  list(folderId?: string | null) {
    return typed<any[]>(
      v1Call('GET', '/api/v1/personas', {
        query:
          folderId === undefined ? undefined : { folder_id: folderId ?? '' },
      }),
    );
  },
  get(personaId: string) {
    return typed<OpenConfig>(
      v1Call('GET', '/api/v1/personas/by-id', { query: { persona_id: personaId } }),
    );
  },
  create(persona: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/personas', { body: persona as any }),
    );
  },
  update(personaId: string, persona: OpenConfig) {
    return typed<OpenConfig>(
      v1Call('PUT', '/api/v1/personas/by-id', {
        body: { persona_id: personaId, ...persona } as any,
      }),
    );
  },
  delete(personaId: string) {
    return typed<OpenConfig>(
      v1Call('DELETE', '/api/v1/personas/by-id', { query: { persona_id: personaId } }),
    );
  },
  move(personaId: string, folderId: string | null) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/personas/move', {
        body: { persona_id: personaId, folder_id: folderId } as any,
      }),
    );
  },
  reorder(items: any[]) {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/personas/reorder', { body: { items } as any }),
    );
  },
};

export const conversationApi = {
  filterOptions() {
    return typed<{ bots: Array<{ id: string; type: string }> }>(
      v1Call('GET', '/api/v1/conversations/filter-options'),
    );
  },
  list(params?: ListConversationsQuery, requestConfig?: AxiosRequestConfig) {
    return typed<any>(
      v1Call('GET', '/api/v1/conversations', callOptions(
          { query: queryParams(params) },
          requestConfig,
        ),),
    );
  },
  get(userId: string, cid: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/conversations/{conversation_id}', {
        path: { conversation_id: cid },
        query: { user_id: userId },
      }),
    );
  },
  update(userId: string, cid: string, payload: ConversationPatchRequest) {
    return typed<any>(
      v1Call('PATCH', '/api/v1/conversations/{conversation_id}', {
        path: { conversation_id: cid },
        query: { user_id: userId },
        body: payload,
      }),
    );
  },
  replaceMessages(
    userId: string,
    cid: string,
    payload: ConversationMessagesReplaceRequest,
  ) {
    return typed<any>(
      v1Call('PUT', '/api/v1/conversations/{conversation_id}/messages', {
        path: { conversation_id: cid },
        query: { user_id: userId },
        body: payload,
      }),
    );
  },
  delete(userId: string, cid: string) {
    return typed<any>(
      v1Call('DELETE', '/api/v1/conversations/{conversation_id}', {
        path: { conversation_id: cid },
        query: { user_id: userId },
      }),
    );
  },
  batchDelete(payload: ConversationBatchDeleteRequest) {
    return typed<any>(v1Call('POST', '/api/v1/conversations/batch-delete', { body: payload }));
  },
  export(payload: ConversationExportRequest) {
    return v1Call('POST', '/api/v1/conversations/export', {
      body: payload,
      responseType: 'blob',
    }) as Promise<AxiosResponse<Blob>>;
  },
};

export const statsApi = {
  get(offsetSec?: number, sections?: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/stats', {
        query: { offset_sec: offsetSec, sections },
      }),
    );
  },
  firstNotice(locale?: string) {
    // Hand-written: generated client predates the first-notice route.
    return typed<{ exists: boolean; content: string; read: boolean | null }>(
      httpClient.request({
        method: 'GET',
        url: '/api/v1/stats/first-notice',
        params: locale ? { locale } : undefined,
      }),
    );
  },
  providerTokens(days?: number) {
    return typed<any>(
      v1Call('GET', '/api/v1/stats/provider-tokens', {
        query: days === undefined ? undefined : { days },
      }),
    );
  },
  version() {
    return typed<VersionData>(v1Call('GET', '/api/v1/stats/version'));
  },
  startTime() {
    return typed<StartTimeData>(v1Call('GET', '/api/v1/stats/start-time'));
  },
  restart() {
    // Backend requires confirmed=true once the restart opt-in is on;
    // the confirmation nonce is auto-attached by the http interceptor.
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/system/restart', { body: { confirmed: true } as any }),
    );
  },
  storage() {
    return typed<OpenConfig>(v1Call('GET', '/api/v1/stats/storage'));
  },
  cleanupStorage(target: 'logs' | 'cache' | 'traces' | 'all' = 'all') {
    return typed<OpenConfig>(
      v1Call('POST', '/api/v1/stats/storage/cleanup', {
        body: target ? { target } : undefined,
      }),
    );
  },
  // Mirror probes (settings page): measurement only — the backend
  // reports cached/applied/persisted=false and never stores a choice.
  probeGhproxy(mode: 'test' | 'speed', proxyUrl: string) {
    return typed<OpenConfig>(
      v1Call('POST', `/api/v1/stats/ghproxy/${mode}`, {
        body: { proxy_url: proxyUrl } as any,
      }),
    );
  },
  probePypiIndex(mode: 'test' | 'speed', indexUrl: string) {
    return typed<OpenConfig>(
      v1Call('POST', `/api/v1/stats/pypi-index/${mode}`, {
        body: { index_url: indexUrl } as any,
      }),
    );
  },
};

export const updatesApi = {
  check() {
    return typed<any>(v1Call('GET', '/api/v1/updates/check'));
  },
  applyCore() {
    return typed<any>(
      v1Call('POST', '/api/v1/updates/core', { body: { confirmed: true } as any }),
    );
  },
  progress(taskId: string) {
    return typed<any>(
      v1Call('GET', '/api/v1/updates/progress/{task_id}', { path: { task_id: taskId } }),
    );
  },
};

export const publicApi = {
  versions() {
    return typed<PublicVersionData>(v1Call('GET', '/api/v1/stats/versions'));
  },
};

export const changelogApi = {
  listVersions() {
    return typed<{ versions?: string[] }>(v1Call('GET', '/api/v1/changelogs'));
  },
  get(version: string) {
    return typed<{ content?: string }>(
      v1Call('GET', '/api/v1/changelogs/{version}', { path: { version } }),
    );
  },
};
