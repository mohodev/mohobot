/**
 * AstrBot `/api/v1` providers / provider-sources 域（第一波 8/9：读补全 + 写消灭 409）。
 *
 * 数据模型与生效路径（写明，避免假成功）：
 * - Canonical store 是 `<DATA_DIR>/config.json` 的 AstrBot 形状
 *   （`provider[]` / `provider_sources[]` / `provider_settings.default_provider_id`），
 *   因为现有 ConfigLoader 真读它：`#loadDataConfigOverrides` 把 default provider
 *   投影进每个 bot 的 `ai` 配置。选中入口：`PUT /api/v1/providers/default`
 *   （或 create/update provider 时带 `is_default: true`）。热生效链：
 *   落盘 → config publication 激活（同步 loader.reload + 重启配置变化的 bot）
 *   或文件 hot-reload（默认 watch 路径含 data/config.json，debounce 后同路）。
 *   切换前先按 loader 口径校验新 default（chat 类型/启用/source/api_base/
 *   key env 已解析，env 层与 loader 一致含 DATA_DIR/.env*）：校验不过 422
 *   且不落盘，旧 provider 继续工作，绝不半切换。响应 `effective` 区分
 *   saved / applied / restart_required：applied 只在运行时 bot 配置的
 *   model 已实测切到新 default 时为 true，验证窗口内没切到就如实报
 *   hot-reload-pending，禁止假 applied。
 * - 同时（若 deps 提供）向 config publication 发布一版快照（scope `providers`），
 *   做 CAS/审计/activation receipt；publication 的 onActivated 也会触发 reload。
 *   publication payload 本身不被 loader 消费，所以它不是生效的唯一路径，
 *   文件才是 source of truth。payload 只含脱敏后的条目。
 * - `config.json` 不存在且没有任何 provider 时，读路径从现有
 *   ProviderControl（bot 配置投影）合成只读条目（`managed_by:'bot-config'`），
 *   保证 YAML/env 配置的部署在模型商页也能看到真实数据；对其写操作会
 *   materialize 成 config.json 条目（delete 除外，明确 422 说明原因）。
 *
 * 密钥规矩（AGENTS.md）：只接受 `${ENV_NAME}` 占位（或 `env:ENV_NAME` 引用，
 * 落盘统一成 `${ENV_NAME}`），明文 key 一律 400 拒绝，绝不写入配置/日志/响应。
 * 历史文件里已有的明文 key 读时脱敏为哨兵值，回写时哨兵/空表示保留原值；
 * probe/models/embedding 内部解析 env 占位后真调用，密钥不离开本模块。
 * 非 chat 类型处置（runtime_support / runtime_support_detail 明示）：
 * stt 真接 POST /api/v1/chat/transcriptions，tts 真接
 * POST /api/v1/chat/tts（合成音频经 files 域交付），rerank 真接
 * knowledge retrieve 可选重排，embedding 真接 knowledge chunk
 * 向量索引+混合检索（含 dimension probe），decision 真接 opt-in
 * 的 message planner（messagePlanner.useDecisionProvider，默认关，
 * 失败降级回 chat planner；probe 发一条最小 decision 请求真探活）。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { HttpError } from '../../api-errors.js';
import type { ProviderControl } from '../../provider-control.js';
import { registries } from '../../../core/registries.js';
import { registerBuiltinProviders } from '../../../ai/index.js';
import { AIConfigSchema } from '../../../config/schema.js';
import { resolveDataDir } from '../../../core/data-dir.js';
import {
  PROVIDER_RUNTIME_SUPPORT,
  ProviderSelectionError,
  loadProviderEnv,
  parseCustomHeaders,
  storeFromRoot,
  validateDefaultProjection,
  type ConfiguredProvidersStore,
} from '../../../ai/configured-providers.js';
import { DecisionProvider, decisionFlavorFor } from '../../../ai/decision.js';

/** 响应中代替历史明文密钥的哨兵；回写时表示「保留原值」。 */
export const REDACTED_KEY = '__MOHO_KEY_REDACTED__';

const ENV_PLACEHOLDER_RE = /^\$\{([A-Z_][A-Z0-9_]*)\}$/;
const ENV_REF_RE = /^env:([A-Z_][A-Z0-9_]*)$/;
const SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,199}$/;
const SECRET_FIELD_RE = /^(key|api[_-]?key|apikey|token|secret|password|passwd|authorization|auth[_-]?token|access[_-]?token|private[_-]?key)$/i;

const CAPABILITY_TO_PROVIDER_TYPE: Record<string, string> = {
  chat: 'chat_completion',
  agent: 'chat_completion',
  stt: 'speech_to_text',
  tts: 'text_to_speech',
  embedding: 'embedding',
  rerank: 'rerank',
  decision: 'decision',
};
const PROVIDER_TYPE_TO_CAPABILITY: Record<string, string> = {
  chat_completion: 'chat',
  speech_to_text: 'stt',
  text_to_speech: 'tts',
  embedding: 'embedding',
  rerank: 'rerank',
  decision: 'decision',
};
/** AstrBot 旧 type 名 → provider_type；未列出的原生协议类型明确拒绝。 */
const LEGACY_TYPE_TO_PROVIDER_TYPE: Record<string, string> = {
  openai_chat_completion: 'chat_completion',
  openai_embedding: 'embedding',
  openai_whisper_api: 'speech_to_text',
  openai_tts_api: 'text_to_speech',
  openai_rerank: 'rerank',
  openai_decision: 'decision',
  system_one_decision: 'decision',
};
/** 有真运行时消费方的 provider_type（见 PROVIDER_RUNTIME_SUPPORT 明细）。 */
const RUNTIME_PROVIDER_TYPES = new Set(
  Object.entries(PROVIDER_RUNTIME_SUPPORT)
    .filter(([, info]) => info.support === 'runtime')
    .map(([type]) => type),
);
/** probe 能真调用的类型；decision 发最小 decision 请求，其余 GET /models。 */
const PROBEABLE_PROVIDER_TYPES = new Set(['chat_completion', 'speech_to_text', 'text_to_speech', 'rerank', 'embedding', 'decision']);

type JsonRecord = Record<string, unknown>;

/** config publication 的最小接口（与 server.ts ConfigPublicationAdapter 对齐）。 */
export interface ProvidersPublicationAdapter {
  get(scope?: string): Promise<unknown>;
  publish(input: Record<string, unknown>, principal: { id: string }): Promise<unknown>;
}

/**
 * 本域需要的 deps。协调者二选一注入：
 * 1. `ctx.deps.providersDomain = { rootDir, providerControl, configPublication, env?, fetchImpl?, logger? }`
 * 2. 直接把现有 AdminApiRouterDeps 当 deps 传进来——本模块会从
 *    `deps.opts.{rootDir,providers,configPublication,logger}` 自动适配，
 *    无需改 server.ts。
 */
export interface ProvidersDomainDeps {
  rootDir: string;
  /**
   * DATA_DIR holding `config.json` (the same file ConfigLoader projects).
   * Explicit wins, then `MOHO_DATA_DIR`, then `<rootDir>/data`.
   */
  dataDir?: string;
  providerControl?: ProviderControl;
  configPublication?: ProvidersPublicationAdapter;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  logger?: { info?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
  probeTimeoutMs?: number;
  embeddingTimeoutMs?: number;
  /**
   * How long a default-touching write waits to verify the runtime actually
   * switched (bot config model == new default model) before reporting
   * applied:false / hot-reload-pending. Default 1200ms; 0 = check once.
   */
  applyVerifyTimeoutMs?: number;
}

interface ResolvedDeps extends ProvidersDomainDeps {
  env: Record<string, string | undefined>;
  fetchImpl: typeof fetch;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function asRecord(value: unknown): JsonRecord | undefined {
  return isRecord(value) ? value : undefined;
}
function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function resolveDeps(rawDeps: unknown): ResolvedDeps {
  const deps = asRecord(rawDeps) ?? {};
  const domain =
    asRecord(deps['providersDomain']) ?? asRecord(deps['providersDeps']) ?? asRecord(deps['providerDomain']) ?? deps;
  const opts = asRecord(deps['opts']) ?? asRecord(domain['opts']) ?? {};
  const rootDir = asString(domain['rootDir']) ?? asString(opts['rootDir']) ?? asString(deps['rootDir']) ?? process.cwd();
  const dataDir = resolveDataDir({
    rootDir,
    dataDir:
      asString(domain['dataDir']) ?? asString(opts['dataDir']) ?? asString(opts['v1DataDir']) ?? asString(deps['dataDir']),
  });
  let providerControl = (domain['providerControl'] ?? opts['providers']) as ProviderControl | undefined;
  if (!providerControl && isRecord(domain['providers']) && typeof domain['providers']['list'] === 'function') {
    providerControl = domain['providers'] as unknown as ProviderControl;
  }
  const configPublication = (domain['configPublication'] ?? opts['configPublication'] ?? deps['configPublication']) as
    | ProvidersPublicationAdapter
    | undefined;
  return {
    rootDir,
    dataDir,
    providerControl,
    configPublication,
    env: (asRecord(domain['env']) as Record<string, string | undefined> | undefined) ?? process.env,
    fetchImpl: (domain['fetchImpl'] as typeof fetch | undefined) ?? fetch,
    logger: (domain['logger'] ?? opts['logger']) as ProvidersDomainDeps['logger'],
    probeTimeoutMs: typeof domain['probeTimeoutMs'] === 'number' ? domain['probeTimeoutMs'] : undefined,
    embeddingTimeoutMs: typeof domain['embeddingTimeoutMs'] === 'number' ? domain['embeddingTimeoutMs'] : undefined,
    applyVerifyTimeoutMs:
      typeof domain['applyVerifyTimeoutMs'] === 'number' ? domain['applyVerifyTimeoutMs'] : undefined,
  };
}

function queryValue(ctx: V1Context, name: string): string | undefined {
  const query = ctx.query as unknown;
  if (query && typeof (query as { get?: unknown }).get === 'function') {
    const value = (query as { get: (n: string) => string | null }).get(name);
    return value === null || value === '' ? undefined : value;
  }
  const value = asRecord(query)?.[name];
  if (Array.isArray(value)) return asString(value[0]);
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return asString(value);
}
function paramValue(ctx: V1Context, name: string): string | undefined {
  const value = asRecord(ctx.params as unknown)?.[name];
  return asString(value) ? decodeURIComponent(String(value)) : undefined;
}
function bodyRecord(ctx: V1Context): JsonRecord {
  return asRecord(ctx.body) ?? {};
}
function principalId(ctx: V1Context): string {
  const principal = asRecord(ctx.principal as unknown);
  return asString(principal?.['id']) ?? 'admin';
}

/* ------------------------------------------------------------------ store */

interface ProviderStore {
  /** config.json 全文（保留未知顶层键，如 mohobot/platform_settings）。 */
  root: JsonRecord;
  providers: JsonRecord[];
  sources: JsonRecord[];
  settings: JsonRecord;
  existed: boolean;
}

function configFile(deps: ResolvedDeps): string {
  return path.join(deps.dataDir ?? resolveDataDir({ rootDir: deps.rootDir }), 'config.json');
}

async function loadStore(deps: ResolvedDeps): Promise<ProviderStore> {
  let root: JsonRecord = {};
  let existed = false;
  try {
    const parsed: unknown = JSON.parse(await readFile(configFile(deps), 'utf8'));
    if (!isRecord(parsed)) throw new HttpError(500, 'config.json must contain a JSON object; refusing to overwrite it');
    root = parsed;
    existed = true;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new HttpError(500, 'config.json is unreadable or invalid JSON; refusing to overwrite it');
    }
  }
  const providers = Array.isArray(root['provider']) ? root['provider'].filter(isRecord) : [];
  const sources = Array.isArray(root['provider_sources']) ? root['provider_sources'].filter(isRecord) : [];
  const settings = isRecord(root['provider_settings']) ? root['provider_settings'] : {};
  return { root, providers: clone(providers), sources: clone(sources), settings: clone(settings), existed };
}

/** 同进程内串行化 read-modify-write，避免并发写互相覆盖。 */
const writeChains = new Map<string, Promise<unknown>>();
function serializeWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = writeChains.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  writeChains.set(key, next.catch(() => undefined));
  return next;
}

async function saveStore(deps: ResolvedDeps, store: ProviderStore): Promise<void> {
  const file = configFile(deps);
  const root: JsonRecord = {
    ...store.root,
    provider: store.providers,
    provider_sources: store.sources,
    provider_settings: store.settings,
  };
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

function defaultProviderId(store: ProviderStore): string | undefined {
  return asString(store.settings['default_provider_id']);
}

/* ------------------------------------------------------------- validation */

function validateSourceId(id: string): string {
  if (!SOURCE_ID_RE.test(id)) {
    throw new HttpError(400, `invalid provider source id "${id}": use letters, digits, '.', '_' or '-'`);
  }
  return id;
}
function validateProviderId(id: string): string {
  if (!PROVIDER_ID_RE.test(id) || id.includes('..') || id.endsWith('/')) {
    throw new HttpError(400, `invalid provider id "${id}": use letters, digits, '.', '_', '-' or '/' (source/model)`);
  }
  return id;
}

function validateApiBase(value: unknown, field = 'api_base'): string {
  const raw = asString(value);
  if (!raw) throw new HttpError(400, `${field} is required (OpenAI-compatible base URL, e.g. https://api.openai.com/v1)`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, `${field} is not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, `${field} must use http or https`);
  }
  if (url.username || url.password) {
    throw new HttpError(400, `${field} must not embed credentials; use an env placeholder key instead`);
  }
  return raw.replace(/\/+$/, '');
}

/** 归一化单个密钥值：空/哨兵 → undefined（保留/未配置）；占位 → `${NAME}`；明文 → 400。 */
function normalizeSecretValue(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be a string env placeholder like \${AI_API_KEY}`);
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === REDACTED_KEY) return undefined;
  const placeholder = ENV_PLACEHOLDER_RE.exec(trimmed) ?? ENV_REF_RE.exec(trimmed);
  if (placeholder) return `\${${placeholder[1]}}`;
  throw new HttpError(
    400,
    `${field} must be an env placeholder like \${AI_API_KEY}; plaintext API keys are never written to config (put the secret in <DATA_DIR>/.env or process env)`,
  );
}

/** 深扫任意配置对象：密钥命名字段只允许 env 占位，明文一律拒绝。返回清洗后的副本。 */
function sanitizeSecrets(value: unknown, fieldPath: string): unknown {
  if (Array.isArray(value)) return value.map((item, i) => sanitizeSecrets(item, `${fieldPath}[${i}]`));
  if (!isRecord(value)) return value;
  const out: JsonRecord = {};
  for (const [key, child] of Object.entries(value)) {
    const childPath = fieldPath ? `${fieldPath}.${key}` : key;
    if (SECRET_FIELD_RE.test(key)) {
      if (Array.isArray(child)) {
        const normalized = child
          .map((item) => normalizeSecretValue(item, childPath))
          .filter((item): item is string => item !== undefined);
        out[key] = normalized;
      } else {
        const normalized = normalizeSecretValue(child, childPath);
        if (normalized !== undefined) out[key] = normalized;
        else if (child !== undefined) out[key] = '';
      }
      continue;
    }
    out[key] = sanitizeSecrets(child, childPath);
  }
  return out;
}

/** 响应脱敏：密钥命名字段的明文换成哨兵，占位保留。 */
function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!isRecord(value)) return value;
  const out: JsonRecord = {};
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELD_RE.test(key)) {
      const redactOne = (item: unknown): unknown => {
        if (typeof item !== 'string' || item.trim() === '') return item;
        return ENV_PLACEHOLDER_RE.test(item.trim()) || ENV_REF_RE.test(item.trim()) ? item.trim() : REDACTED_KEY;
      };
      out[key] = Array.isArray(child) ? child.map(redactOne) : redactOne(child);
      continue;
    }
    out[key] = redactSecrets(child);
  }
  return out;
}

/** 更新时把哨兵/空密钥恢复成旧值，避免前端回写脱敏视图时清掉历史明文 key。 */
function restoreRedactedSecrets(next: unknown, previous: unknown): unknown {
  if (Array.isArray(next)) {
    return next.map((item, i) => restoreRedactedSecrets(item, Array.isArray(previous) ? previous[i] : undefined));
  }
  if (!isRecord(next)) return next;
  const prev = asRecord(previous);
  const out: JsonRecord = { ...next };
  for (const [key, child] of Object.entries(next)) {
    if (SECRET_FIELD_RE.test(key)) {
      const isBlank = (v: unknown) =>
        v === undefined || v === '' || v === REDACTED_KEY || (Array.isArray(v) && v.length === 0);
      if (isBlank(child) && prev && prev[key] !== undefined) out[key] = clone(prev[key]);
      continue;
    }
    out[key] = restoreRedactedSecrets(child, prev?.[key]);
  }
  return out;
}

function resolveSecret(
  value: unknown,
  deps: ResolvedDeps,
  env: Record<string, string | undefined> = deps.env,
): string {
  const first = Array.isArray(value) ? value.find((v) => typeof v === 'string' && v.trim() !== '') : value;
  if (typeof first !== 'string' || first.trim() === '' || first.trim() === REDACTED_KEY) return '';
  const trimmed = first.trim();
  const placeholder = ENV_PLACEHOLDER_RE.exec(trimmed) ?? ENV_REF_RE.exec(trimmed);
  if (placeholder) return env[placeholder[1]!] ?? '';
  return trimmed; // 历史明文 key：仅内部使用，永不回显
}

/** Env layers merged like ConfigLoader, so probe/selection match reload. */
async function layeredEnv(deps: ResolvedDeps): Promise<Record<string, string | undefined>> {
  const dataDir = deps.dataDir ?? resolveDataDir({ rootDir: deps.rootDir });
  return loadProviderEnv(deps.rootDir, dataDir, deps.env);
}

function keyEnvName(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value.find((v) => typeof v === 'string' && v.trim() !== '') : value;
  if (typeof first !== 'string') return undefined;
  const placeholder = ENV_PLACEHOLDER_RE.exec(first.trim()) ?? ENV_REF_RE.exec(first.trim());
  return placeholder?.[1];
}

function providerTypeOf(entry: JsonRecord): string {
  const explicit = asString(entry['provider_type']);
  if (explicit) return explicit;
  const type = asString(entry['type']);
  if (type && LEGACY_TYPE_TO_PROVIDER_TYPE[type]) return LEGACY_TYPE_TO_PROVIDER_TYPE[type]!;
  if (type && PROVIDER_TYPE_TO_CAPABILITY[type]) return type;
  return 'chat_completion';
}

function assertSupportedSourceType(config: JsonRecord): void {
  const provider = asString(config['provider']);
  const type = asString(config['type']);
  const providerType = asString(config['provider_type']);
  registerBuiltinProviders();
  const knownProviders = new Set([...registries.providers.names(), 'openai', 'kilo']);
  if (provider && !knownProviders.has(provider.toLowerCase())) {
    throw new HttpError(
      422,
      `unsupported provider "${provider}": MohoBot runtime only speaks OpenAI-compatible endpoints (registered: ${[...knownProviders].join(', ')}); register a plugin provider first or use provider "openai-compatible" with a compatible api_base`,
    );
  }
  if (type && !LEGACY_TYPE_TO_PROVIDER_TYPE[type] && !PROVIDER_TYPE_TO_CAPABILITY[type]) {
    throw new HttpError(
      422,
      `unsupported provider type "${type}": only OpenAI-compatible types are supported (openai_chat_completion, openai_embedding, openai_whisper_api, openai_tts_api, openai_rerank, openai_decision, system_one_decision)`,
    );
  }
  if (providerType && !PROVIDER_TYPE_TO_CAPABILITY[providerType]) {
    throw new HttpError(422, `unsupported provider_type "${providerType}"`);
  }
}

/* ------------------------------------------------------------------ views */

interface BotRow {
  botId: string;
  provider: string;
  model: string;
  baseUrlConfigured: boolean;
  apiKeyConfigured: boolean;
  taskRoutes: unknown;
}

function botRows(deps: ResolvedDeps): BotRow[] {
  try {
    return deps.providerControl?.list() ?? [];
  } catch {
    return [];
  }
}

function sourceView(entry: JsonRecord): JsonRecord {
  const view = redactSecrets(clone(entry)) as JsonRecord;
  const providerType = providerTypeOf(entry);
  const key = entry['key'];
  view['provider_type'] = providerType;
  view['type'] = asString(entry['type']) ?? providerType;
  view['provider'] = asString(entry['provider']) ?? 'openai-compatible';
  view['enable'] = entry['enable'] !== false;
  view['enabled'] = view['enable'];
  view['api_base'] = asString(entry['api_base']) ?? asString(entry['baseUrl']) ?? '';
  view['key'] = Array.isArray(view['key']) ? view['key'] : view['key'] ? [view['key']] : [];
  view['key_configured'] = Boolean(resolveSecretPresence(key));
  const envName = keyEnvName(key);
  if (envName) view['key_env'] = envName;
  view['capability'] = PROVIDER_TYPE_TO_CAPABILITY[providerType] ?? 'chat';
  view['runtime_support'] = RUNTIME_PROVIDER_TYPES.has(providerType) ? 'runtime' : 'stored-only';
  view['runtime_support_detail'] = PROVIDER_RUNTIME_SUPPORT[providerType]?.detail ?? 'unknown provider_type';
  return view;
}
function resolveSecretPresence(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((v) => typeof v === 'string' && v.trim() !== '');
  return typeof value === 'string' && value.trim() !== '';
}

function providerView(entry: JsonRecord, store: ProviderStore): JsonRecord {
  const view = redactSecrets(clone(entry)) as JsonRecord;
  const sourceId = asString(entry['provider_source_id']);
  const source = sourceId ? store.sources.find((s) => s['id'] === sourceId) : undefined;
  const providerType = providerTypeOf(entry['provider_type'] || entry['type'] ? entry : (source ?? entry));
  view['provider_type'] = providerType;
  view['type'] = asString(entry['type']) ?? asString(source?.['type']) ?? providerType;
  view['enable'] = entry['enable'] !== false;
  view['enabled'] = view['enable'];
  view['model'] = asString(entry['model']) ?? asString(entry['embedding_model']) ?? '';
  view['provider_source_id'] = sourceId ?? null;
  view['modalities'] = Array.isArray(entry['modalities']) ? entry['modalities'] : ['text'];
  view['custom_extra_body'] = isRecord(entry['custom_extra_body']) ? view['custom_extra_body'] : {};
  view['max_context_tokens'] = typeof entry['max_context_tokens'] === 'number' ? entry['max_context_tokens'] : 0;
  view['capability'] = PROVIDER_TYPE_TO_CAPABILITY[providerType] ?? 'chat';
  view['is_default'] = defaultProviderId(store) === entry['id'];
  view['runtime_support'] = RUNTIME_PROVIDER_TYPES.has(providerType) ? 'runtime' : 'stored-only';
  view['runtime_support_detail'] = PROVIDER_RUNTIME_SUPPORT[providerType]?.detail ?? 'unknown provider_type';
  return view;
}

function syntheticSourceView(row: BotRow): JsonRecord {
  return {
    id: `bot:${row.botId}`,
    type: 'chat_completion',
    provider_type: 'chat_completion',
    provider: row.provider,
    api_base: '',
    api_base_configured: row.baseUrlConfigured,
    key: [],
    key_configured: row.apiKeyConfigured,
    enable: true,
    enabled: true,
    capability: 'chat',
    managed_by: 'bot-config',
    bot_id: row.botId,
    runtime_support: 'runtime',
  };
}
function syntheticProviderView(row: BotRow): JsonRecord {
  return {
    id: row.botId,
    botId: row.botId,
    type: 'chat_completion',
    provider_type: 'chat_completion',
    provider: row.provider,
    provider_source_id: `bot:${row.botId}`,
    model: row.model,
    enable: true,
    enabled: true,
    modalities: ['text'],
    custom_extra_body: {},
    max_context_tokens: 0,
    capability: 'chat',
    managed_by: 'bot-config',
    api_key_configured: row.apiKeyConfigured,
    base_url_configured: row.baseUrlConfigured,
    task_routes: row.taskRoutes ?? {},
    is_default: false,
    runtime_support: 'runtime',
  };
}

function listProviderViews(deps: ResolvedDeps, store: ProviderStore): JsonRecord[] {
  if (store.providers.length > 0) return store.providers.map((p) => providerView(p, store));
  return botRows(deps).map(syntheticProviderView);
}
function listSourceViews(deps: ResolvedDeps, store: ProviderStore): JsonRecord[] {
  if (store.sources.length > 0) return store.sources.map(sourceView);
  return botRows(deps).map(syntheticSourceView);
}

function filterProviders(
  views: JsonRecord[],
  filter: { capability?: string; enabled?: string; sourceId?: string },
): JsonRecord[] {
  return views.filter((view) => {
    if (filter.capability) {
      const wanted = CAPABILITY_TO_PROVIDER_TYPE[filter.capability] ?? filter.capability;
      if (view['provider_type'] !== wanted) return false;
    }
    if (filter.enabled !== undefined && filter.enabled !== '') {
      const wanted = filter.enabled === 'true' || filter.enabled === '1';
      if (view['enable'] !== wanted) return false;
    }
    if (filter.sourceId && view['provider_source_id'] !== filter.sourceId) return false;
    return true;
  });
}

function modelMetadata(views: JsonRecord[]): JsonRecord {
  const metadata: JsonRecord = {};
  for (const view of views) {
    const model = asString(view['model']);
    if (!model || metadata[model]) continue;
    const modalities = Array.isArray(view['modalities']) ? (view['modalities'] as string[]) : [];
    metadata[model] = {
      modalities: { input: modalities.filter((m) => m === 'image' || m === 'audio') },
      tool_call: modalities.includes('tool_use'),
      limit: { context: typeof view['max_context_tokens'] === 'number' ? view['max_context_tokens'] : 0 },
    };
  }
  return metadata;
}

/* ------------------------------------------------------- schema/templates */

function buildConfigSchema(): JsonRecord {
  registerBuiltinProviders();
  const aiDefaults = AIConfigSchema.parse({});
  const templates: JsonRecord = {};
  const registryEntries = registries.providers.list();
  const names = registryEntries.length > 0 ? registryEntries.map((e) => e.name) : ['openai-compatible', 'mock', 'opencode-cli'];
  for (const name of names) {
    const entry = registryEntries.find((e) => e.name === name);
    templates[name] = {
      id: name,
      type: 'openai_chat_completion',
      provider_type: 'chat_completion',
      provider: name,
      api_base: aiDefaults.baseUrl,
      key: ['${AI_API_KEY}'],
      enable: true,
      timeout: Math.round(aiDefaults.timeoutMs / 1000),
      proxy: '',
      description: entry?.description ?? '',
      source: entry?.source ?? 'builtin',
    };
  }
  templates['OpenAI Embedding'] = {
    id: 'openai-embedding',
    type: 'openai_embedding',
    provider_type: 'embedding',
    provider: 'openai-compatible',
    api_base: aiDefaults.baseUrl,
    key: ['${AI_API_KEY}'],
    enable: true,
    embedding_model: 'text-embedding-3-small',
    timeout: 30,
    proxy: '',
  };
  templates['OpenAI TTS'] = {
    id: 'openai-tts',
    type: 'openai_tts_api',
    provider_type: 'text_to_speech',
    provider: 'openai-compatible',
    api_base: aiDefaults.baseUrl,
    key: ['${AI_API_KEY}'],
    enable: true,
    model: 'tts-1',
    voice: 'alloy',
    timeout: 60,
    proxy: '',
  };
  templates['System One Decision'] = {
    id: 'system-one-decision',
    type: 'system_one_decision',
    provider_type: 'decision',
    provider: 'openai-compatible',
    api_base: 'https://api.typesafe.ai/v1',
    key: ['${DECISION_API_KEY}'],
    enable: true,
    model: 'jev-latest',
    total_timeout: 5,
    max_concurrency: 4,
    proxy: '',
  };
  templates['OpenAI Decision'] = {
    id: 'openai-decision',
    type: 'openai_decision',
    provider_type: 'decision',
    provider: 'openai-compatible',
    api_base: aiDefaults.baseUrl,
    key: ['${AI_API_KEY}'],
    enable: true,
    model: 'gpt-6-luna',
    total_timeout: 5,
    max_concurrency: 4,
    proxy: '',
  };
  const items: JsonRecord = {
    id: { type: 'string', description: 'Provider source ID', hint: 'Unique id; providers reference it via provider_source_id' },
    type: { type: 'string', description: 'Provider type', default: 'openai_chat_completion' },
    provider_type: {
      type: 'string',
      description: 'Capability',
      options: Object.keys(PROVIDER_TYPE_TO_CAPABILITY),
      default: 'chat_completion',
    },
    provider: { type: 'string', description: 'Registered MohoBot provider', options: names, default: 'openai-compatible' },
    api_base: { type: 'string', description: 'API base URL', hint: 'OpenAI-compatible base, e.g. https://api.openai.com/v1', default: aiDefaults.baseUrl },
    key: {
      type: 'list',
      description: 'API key (env placeholder only)',
      hint: 'Use ${AI_API_KEY}; plaintext keys are rejected — secrets live in <DATA_DIR>/.env or process env',
      default: ['${AI_API_KEY}'],
    },
    enable: { type: 'bool', description: 'Enabled', default: true },
    timeout: { type: 'int', description: 'Request timeout (seconds)', default: Math.round(aiDefaults.timeoutMs / 1000) },
    proxy: { type: 'string', description: 'Proxy', hint: 'Optional proxy URL without embedded credentials', default: '' },
    model: { type: 'string', description: 'Model', default: aiDefaults.model },
    embedding_model: { type: 'string', description: 'Embedding model' },
    voice: { type: 'string', description: 'TTS voice', hint: 'Default voice for text_to_speech providers, e.g. alloy', default: 'alloy' },
    total_timeout: { type: 'int', description: 'Decision total timeout (seconds)', hint: 'Whole-request budget for one decision call; default 5', default: 5 },
    max_concurrency: { type: 'int', description: 'Decision max concurrency', hint: 'Maximum simultaneous decision requests; default 4', default: 4 },
    custom_headers: { type: 'object', description: 'Custom headers', hint: 'Extra HTTP headers for decision requests (authorization/content-type cannot be overridden)', default: {} },
    modalities: { type: 'list', description: 'Modalities', default: ['text'] },
    max_context_tokens: { type: 'int', description: 'Max context tokens (0 = unknown)', default: 0 },
    custom_extra_body: { type: 'object', description: 'Custom extra body', default: {} },
    temperature: { type: 'float', description: 'Temperature', default: aiDefaults.temperature },
  };
  return {
    provider: {
      type: 'object',
      description: 'Model providers (MohoBot: OpenAI-compatible runtime, secrets via env placeholders)',
      items,
      config_template: templates,
    },
    provider_sources: { type: 'object', description: 'Provider sources', items },
  };
}

/* ------------------------------------------------------ mutation plumbing */

interface MutationResult {
  publication: JsonRecord;
  effective: JsonRecord;
}

/**
 * Build the shared configured-providers view over the in-memory store,
 * with env layers merged exactly like ConfigLoader (DATA_DIR/.env* under
 * the process-env overlay) so pre-save validation matches what the
 * loader will actually resolve at reload time.
 */
async function configuredStore(deps: ResolvedDeps, store: ProviderStore): Promise<ConfiguredProvidersStore> {
  const dataDir = deps.dataDir ?? resolveDataDir({ rootDir: deps.rootDir });
  const env = await loadProviderEnv(deps.rootDir, dataDir, deps.env);
  return storeFromRoot(
    { ...store.root, provider: store.providers, provider_sources: store.sources, provider_settings: store.settings },
    store.existed,
    env,
    deps.rootDir,
    dataDir,
  );
}

interface EffectiveOptions {
  touchesDefault: boolean;
  /** Model the runtime must show once the new default projection lands. */
  expectedModel?: string;
  /** Default was cleared/disabled: runtime falls back to bot/env config. */
  defaultClearedOrDisabled: boolean;
  publication: JsonRecord;
}

/**
 * Truthful saved/applied/restart_required reporting. `applied` is only
 * true when the live bot config (providerControl projection of the
 * runtime config) actually shows the new default model within the
 * verification window; publication activation is synchronous, file
 * hot-reload is debounced, so we poll briefly instead of guessing.
 */
async function effectiveInfo(
  deps: ResolvedDeps,
  store: ProviderStore,
  opts: EffectiveOptions,
): Promise<JsonRecord> {
  const defaultId = defaultProviderId(store);
  if (!opts.touchesDefault) {
    return {
      saved: true,
      applied: false,
      restart_required: false,
      applies: 'on-selection',
      detail:
        'Stored in <DATA_DIR>/config.json. Chat entries take effect when selected as default (PUT /api/v1/providers/default or is_default on create/update) via publication activation / hot-reload projection, or per webchat run via selected_provider; speech_to_text entries are used by POST /api/v1/chat/transcriptions, text_to_speech entries by POST /api/v1/chat/tts, rerank entries by knowledge retrieval reranking, embedding entries by knowledge chunk-vector indexing and hybrid retrieval, and decision entries by the opt-in message planner (messagePlanner.useDecisionProvider) (all resolved fresh, no restart); stored-only types are never called (see runtime_support_detail).',
      default_provider_id: defaultId ?? null,
    };
  }
  if (opts.defaultClearedOrDisabled || !opts.expectedModel) {
    return {
      saved: true,
      applied: false,
      restart_required: false,
      applies: 'hot-reload-pending',
      detail:
        'Default provider cleared or disabled; the loader drops the config.json projection on the next publication activation / hot-reload and bots fall back to their bot/env ai config. Not verified as applied yet.',
      default_provider_id: defaultId ?? null,
    };
  }
  const timeoutMs = deps.applyVerifyTimeoutMs ?? 1200;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const rows = botRows(deps);
    if (rows.length > 0 && rows.every((row) => row.model === opts.expectedModel)) {
      return {
        saved: true,
        applied: true,
        restart_required: false,
        applies: 'hot-reload',
        detail: `Verified: runtime bot config now uses model "${opts.expectedModel}" from default provider "${defaultId}"; the next AI call uses it without a process restart (changed bots were restarted in-process).`,
        default_provider_id: defaultId ?? null,
        model: opts.expectedModel,
      };
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const publicationOk = opts.publication['ok'] === true;
  return {
    saved: true,
    applied: false,
    // Publication activation runs synchronously inside publish; if the
    // runtime still shows the old model afterwards, the reload failed or
    // no bot picked it up and a restart is the honest next step. Without
    // publication the file watcher may simply not have fired yet.
    restart_required: publicationOk,
    applies: 'hot-reload-pending',
    detail: publicationOk
      ? `Saved and published, but the runtime bot config did not switch to model "${opts.expectedModel}" within ${timeoutMs}ms; the previous provider keeps serving. Check reload logs, or restart to apply.`
      : `Saved to <DATA_DIR>/config.json; config publication is unavailable, so application depends on the file hot-reload watcher (default paths include data/config.json). The runtime had not switched to model "${opts.expectedModel}" within ${timeoutMs}ms; if hot reload is disabled, a restart is required.`,
    default_provider_id: defaultId ?? null,
    model: opts.expectedModel,
  };
}

async function publishSnapshot(
  deps: ResolvedDeps,
  store: ProviderStore,
  actor: string,
): Promise<JsonRecord> {
  const adapter = deps.configPublication;
  if (!adapter) {
    return { ok: false, skipped: true, reason: 'config publication unavailable in deps; file + hot-reload path still applies' };
  }
  const payload = {
    kind: 'mohobot.providers.v1',
    provider: store.providers.map((p) => redactSecrets(clone(p))),
    provider_sources: store.sources.map((s) => redactSecrets(clone(s))),
    provider_settings: { default_provider_id: defaultProviderId(store) ?? null },
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const current: unknown = await adapter.get('providers');
      const snapshot = asRecord(asRecord(current)?.['snapshot']) ?? asRecord(current);
      const state = asRecord(snapshot?.['state']);
      const expectedRevision =
        typeof state?.['desiredRevision'] === 'number'
          ? state['desiredRevision']
          : typeof state?.['activeRevision'] === 'number'
            ? state['activeRevision']
            : 0;
      const result: unknown = await adapter.publish(
        { scope: 'providers', expectedRevision, payload, payloadSchemaVersion: 1 },
        { id: actor },
      );
      const resultRecord = asRecord(result);
      if (resultRecord && resultRecord['ok'] === false) {
        if (attempt === 0) continue; // CAS conflict: re-read revision once
        return { ok: false, scope: 'providers', reason: 'publication conflict after retry; file write stands' };
      }
      const resultSnapshot = asRecord(resultRecord?.['snapshot']);
      const resultState = asRecord(resultSnapshot?.['state']);
      return {
        ok: true,
        scope: 'providers',
        revision: typeof resultState?.['desiredRevision'] === 'number' ? resultState['desiredRevision'] : undefined,
      };
    } catch (error) {
      return {
        ok: false,
        scope: 'providers',
        reason: `publication failed (${error instanceof Error ? error.message : 'unknown error'}); file write stands`,
      };
    }
  }
  return { ok: false, scope: 'providers', reason: 'publication conflict; file write stands' };
}

/** 串行化：load → mutate → 校验新 default → save → publish → 实测 applied。 */
async function mutate(
  ctx: V1Context,
  touched: (store: ProviderStore) => { providerId?: string; sourceId?: string },
  fn: (store: ProviderStore, deps: ResolvedDeps) => JsonRecord,
): Promise<JsonRecord> {
  const deps = resolveDeps(ctx.deps);
  return serializeWrite(configFile(deps), async () => {
    const store = await loadStore(deps);
    const beforeDefaultId = defaultProviderId(store);
    const beforeDefault = beforeDefaultId
      ? store.providers.find((p) => p['id'] === beforeDefaultId)
      : undefined;
    const data = fn(store, deps);
    const afterDefaultId = defaultProviderId(store);
    const afterDefault = afterDefaultId
      ? store.providers.find((p) => p['id'] === afterDefaultId)
      : undefined;
    const t = touched(store);
    const touchesDefault =
      afterDefaultId !== beforeDefaultId ||
      (t.providerId !== undefined && (t.providerId === afterDefaultId || t.providerId === beforeDefaultId)) ||
      (t.sourceId !== undefined &&
        (afterDefault?.['provider_source_id'] === t.sourceId ||
          beforeDefault?.['provider_source_id'] === t.sourceId));
    const defaultClearedOrDisabled =
      touchesDefault && (!afterDefaultId || !afterDefault || afterDefault['enable'] === false);
    let expectedModel: string | undefined;
    if (touchesDefault && afterDefaultId && afterDefault && afterDefault['enable'] !== false) {
      // No half-switch: validate the exact projection the loader would
      // apply BEFORE anything reaches disk. On failure the file is
      // untouched and the previously running provider keeps serving.
      try {
        const endpoint = validateDefaultProjection(await configuredStore(deps, store));
        expectedModel = endpoint.model;
      } catch (error) {
        if (error instanceof ProviderSelectionError) {
          throw new HttpError(
            422,
            `default provider switch rejected, nothing saved (previous provider keeps running): ${error.message}`,
          );
        }
        throw error;
      }
    }
    await saveStore(deps, store);
    const publication = await publishSnapshot(deps, store, principalId(ctx));
    const effective = await effectiveInfo(deps, store, {
      touchesDefault,
      expectedModel,
      defaultClearedOrDisabled,
      publication,
    });
    const result: MutationResult = { publication, effective };
    deps.logger?.info?.(
      { publication_ok: publication['ok'], applied: effective['applied'] },
      'providers domain mutation persisted to config.json',
    );
    return { ...data, ...result };
  });
}

/* ------------------------------------------------------------ input parse */

function providerConfigFromBody(body: JsonRecord): JsonRecord {
  const config = asRecord(body['config']);
  const merged: JsonRecord = { ...(config ?? body) };
  if (asString(body['id']) && !asString(merged['id'])) merged['id'] = body['id'];
  if (asString(body['provider_source_id']) && !asString(merged['provider_source_id'])) {
    merged['provider_source_id'] = body['provider_source_id'];
  }
  if (typeof body['enabled'] === 'boolean' && merged['enable'] === undefined) merged['enable'] = body['enabled'];
  if (asString(body['capability']) && !asString(merged['provider_type'])) {
    const providerType = CAPABILITY_TO_PROVIDER_TYPE[body['capability'] as string];
    if (!providerType) throw new HttpError(400, `unknown capability "${String(body['capability'])}"`);
    merged['provider_type'] = providerType;
  }
  delete merged['config'];
  return sanitizeSecrets(merged, 'config') as JsonRecord;
}

function sourceConfigFromBody(body: JsonRecord): JsonRecord {
  const config = asRecord(body['config']);
  const merged: JsonRecord = { ...(config ?? body) };
  if (asString(body['id']) && !asString(merged['id'])) merged['id'] = body['id'];
  delete merged['config'];
  delete merged['source_id'];
  return sanitizeSecrets(merged, 'config') as JsonRecord;
}

function normalizeProviderEntry(config: JsonRecord, store: ProviderStore, fallbackSourceId?: string): JsonRecord {
  const entry: JsonRecord = { ...config };
  const sourceId = asString(entry['provider_source_id']) ?? fallbackSourceId;
  const model = asString(entry['model']) ?? asString(entry['embedding_model']);
  let id = asString(entry['id']);
  if (!id && sourceId && model) id = `${sourceId}/${model}`;
  if (!id) throw new HttpError(400, 'provider id is required (or provide provider_source_id + model to derive it)');
  entry['id'] = validateProviderId(id);
  if (!model) throw new HttpError(400, 'provider model is required');
  entry['model'] = model;
  if (sourceId) {
    if (!store.sources.some((s) => s['id'] === sourceId)) {
      throw new HttpError(422, `provider_source_id "${sourceId}" does not exist; create the provider source first`);
    }
    entry['provider_source_id'] = sourceId;
  } else {
    entry['provider_source_id'] = null;
  }
  const providerType = providerTypeOf(entry);
  if (!PROVIDER_TYPE_TO_CAPABILITY[providerType]) {
    throw new HttpError(422, `unsupported provider_type "${providerType}"`);
  }
  entry['provider_type'] = providerType;
  entry['type'] = asString(entry['type']) ?? providerType;
  entry['enable'] = entry['enable'] !== false && entry['enabled'] !== false;
  delete entry['enabled'];
  if (entry['modalities'] !== undefined && !Array.isArray(entry['modalities'])) {
    throw new HttpError(400, 'modalities must be an array of strings');
  }
  if (entry['max_context_tokens'] !== undefined) {
    const value = entry['max_context_tokens'];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new HttpError(400, 'max_context_tokens must be a non-negative integer');
    }
  }
  if (entry['custom_extra_body'] !== undefined && !isRecord(entry['custom_extra_body'])) {
    throw new HttpError(400, 'custom_extra_body must be an object');
  }
  return entry;
}

function normalizeSourceEntry(config: JsonRecord, idOverride?: string): JsonRecord {
  const entry: JsonRecord = { ...config };
  const id = asString(entry['id']) ?? idOverride;
  if (!id) throw new HttpError(400, 'provider source id is required');
  entry['id'] = validateSourceId(id);
  assertSupportedSourceType(entry);
  entry['api_base'] = validateApiBase(entry['api_base'] ?? entry['baseUrl']);
  delete entry['baseUrl'];
  const providerType = providerTypeOf(entry);
  entry['provider_type'] = providerType;
  entry['type'] = asString(entry['type']) ?? (providerType === 'chat_completion' ? 'openai_chat_completion' : providerType);
  entry['provider'] = asString(entry['provider']) ?? 'openai-compatible';
  entry['enable'] = entry['enable'] !== false && entry['enabled'] !== false;
  delete entry['enabled'];
  if (entry['timeout'] !== undefined) {
    const timeout = entry['timeout'];
    if (typeof timeout !== 'number' || !(timeout > 0)) throw new HttpError(400, 'timeout must be a positive number of seconds');
  }
  if (entry['proxy'] !== undefined && typeof entry['proxy'] === 'string' && entry['proxy'].trim() !== '') {
    const proxy = entry['proxy'].trim();
    if (!ENV_PLACEHOLDER_RE.test(proxy)) {
      let url: URL;
      try {
        url = new URL(proxy);
      } catch {
        throw new HttpError(400, 'proxy must be a valid URL or an env placeholder');
      }
      if (url.username || url.password) {
        throw new HttpError(400, 'proxy must not embed credentials; use an env placeholder like ${PROXY_URL}');
      }
    }
  }
  const key = entry['key'];
  entry['key'] = Array.isArray(key) ? key : key ? [key] : [];
  return entry;
}

/* ----------------------------------------------------------- remote calls */

interface ResolvedEndpoint {
  apiBase: string;
  legacyType?: string;
  timeoutMs?: number;
  maxConcurrency?: number;
  customHeaders?: Record<string, string>;
  apiKey: string;
  keyEnv?: string;
  model: string;
  providerType: string;
}

function endpointForProvider(
  deps: ResolvedDeps,
  store: ProviderStore,
  providerId: string,
  override?: JsonRecord,
  env: Record<string, string | undefined> = deps.env,
): ResolvedEndpoint {
  const entry = store.providers.find((p) => p['id'] === providerId);
  const merged: JsonRecord = { ...(entry ?? {}), ...(override ? (sanitizeSecrets(override, 'provider_config') as JsonRecord) : {}) };
  if (!entry && !override) throw new HttpError(404, `provider not found: ${providerId}`);
  const sourceId = asString(merged['provider_source_id']);
  const source = sourceId ? store.sources.find((s) => s['id'] === sourceId) : undefined;
  const apiBaseRaw = asString(merged['api_base']) ?? asString(merged['baseUrl']) ?? asString(source?.['api_base']);
  if (!apiBaseRaw) {
    throw new HttpError(422, `provider ${providerId} has no api_base (no provider source); cannot probe an endpoint that is not configured`);
  }
  const apiBase = validateApiBase(apiBaseRaw);
  const keyValue = merged['key'] ?? merged['api_key'] ?? merged['apiKey'] ?? source?.['key'];
  const timeoutSeconds =
    typeof merged['total_timeout'] === 'number' ? merged['total_timeout']
    : typeof source?.['total_timeout'] === 'number' ? source['total_timeout']
    : typeof source?.['timeout'] === 'number' ? source['timeout']
    : typeof merged['timeout'] === 'number' ? merged['timeout']
    : undefined;
  const maxConcurrencyRaw =
    typeof merged['max_concurrency'] === 'number' ? merged['max_concurrency']
    : typeof source?.['max_concurrency'] === 'number' ? source['max_concurrency']
    : undefined;
  return {
    apiBase,
    legacyType: asString(merged['type']) ?? asString(source?.['type']),
    ...(timeoutSeconds && timeoutSeconds > 0 ? { timeoutMs: Math.round(timeoutSeconds * 1000) } : {}),
    ...(maxConcurrencyRaw && maxConcurrencyRaw > 0 ? { maxConcurrency: Math.floor(maxConcurrencyRaw) } : {}),
    customHeaders: parseCustomHeaders(merged['custom_headers'] ?? source?.['custom_headers']),
    apiKey: resolveSecret(keyValue, deps, env),
    keyEnv: keyEnvName(keyValue),
    model: asString(merged['model']) ?? asString(merged['embedding_model']) ?? '',
    providerType: providerTypeOf(merged['provider_type'] || merged['type'] ? merged : (source ?? merged)),
  };
}

async function fetchWithTimeout(
  deps: ResolvedDeps,
  url: string,
  init: { method: string; apiKey: string; body?: unknown },
  timeoutMs: number,
): Promise<{ status: number; json: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await deps.fetchImpl(url, {
      method: init.method,
      headers: {
        'content-type': 'application/json',
        ...(init.apiKey ? { authorization: `Bearer ${init.apiKey}` } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: controller.signal,
    });
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      json = undefined;
    }
    return { status: response.status, json };
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw new HttpError(504, `provider request timed out after ${timeoutMs}ms`);
    }
    throw new HttpError(502, `provider request failed: ${error instanceof Error ? error.message : 'network error'}`);
  } finally {
    clearTimeout(timer);
  }
}

function missingKeyDetail(endpoint: ResolvedEndpoint): string | undefined {
  if (endpoint.apiKey) return undefined;
  if (endpoint.keyEnv) return `API key env ${endpoint.keyEnv} is not set in the runtime environment`;
  return 'API key not configured (set an env placeholder key on the provider source)';
}

/* ---------------------------------------------------------------- handlers */

async function handleSchema(ctx: V1Context): Promise<JsonRecord> {
  const deps = resolveDeps(ctx.deps);
  const store = await loadStore(deps);
  const providers = listProviderViews(deps, store);
  return {
    config_schema: buildConfigSchema(),
    providers,
    provider_sources: listSourceViews(deps, store),
    model_metadata: modelMetadata(providers),
  };
}

async function handleListProviders(ctx: V1Context): Promise<JsonRecord> {
  const deps = resolveDeps(ctx.deps);
  const store = await loadStore(deps);
  const providers = filterProviders(listProviderViews(deps, store), {
    capability: queryValue(ctx, 'capability'),
    enabled: queryValue(ctx, 'enabled'),
    sourceId: queryValue(ctx, 'source_id'),
  });
  return { providers, model_metadata: modelMetadata(providers) };
}

async function handleGetProvider(ctx: V1Context, providerId: string | undefined): Promise<JsonRecord> {
  if (!providerId) throw new HttpError(400, 'provider_id required');
  const deps = resolveDeps(ctx.deps);
  const store = await loadStore(deps);
  const entry = store.providers.find((p) => p['id'] === providerId);
  if (entry) {
    const view = providerView(entry, store);
    if (queryValue(ctx, 'merged') === 'true') {
      const sourceId = asString(entry['provider_source_id']);
      const source = sourceId ? store.sources.find((s) => s['id'] === sourceId) : undefined;
      if (source) {
        const sourceRedacted = sourceView(source);
        view['api_base'] = sourceRedacted['api_base'];
        view['key'] = sourceRedacted['key'];
        view['key_configured'] = sourceRedacted['key_configured'];
        if (sourceRedacted['key_env']) view['key_env'] = sourceRedacted['key_env'];
        view['provider'] = sourceRedacted['provider'];
      }
    }
    return { provider: view, model_metadata: modelMetadata([view]) };
  }
  const row = botRows(deps).find((r) => r.botId === providerId);
  if (row) {
    const view = syntheticProviderView(row);
    return { provider: view, model_metadata: modelMetadata([view]) };
  }
  throw new HttpError(404, `provider not found: ${providerId}`);
}

async function handleListSources(ctx: V1Context): Promise<JsonRecord> {
  const deps = resolveDeps(ctx.deps);
  const store = await loadStore(deps);
  return { provider_sources: listSourceViews(deps, store) };
}

async function handleGetSource(ctx: V1Context, sourceId: string | undefined): Promise<JsonRecord> {
  if (!sourceId) throw new HttpError(400, 'source_id required');
  const deps = resolveDeps(ctx.deps);
  const store = await loadStore(deps);
  const entry = store.sources.find((s) => s['id'] === sourceId);
  if (entry) return { source: sourceView(entry), provider_source: sourceView(entry) };
  const row = botRows(deps).find((r) => `bot:${r.botId}` === sourceId);
  if (row) return { source: syntheticSourceView(row), provider_source: syntheticSourceView(row) };
  throw new HttpError(404, `provider source not found: ${sourceId}`);
}

async function handleSourceModels(ctx: V1Context, sourceId: string | undefined): Promise<JsonRecord> {
  if (!sourceId) throw new HttpError(400, 'source_id required');
  const deps = resolveDeps(ctx.deps);
  const store = await loadStore(deps);
  const entry = store.sources.find((s) => s['id'] === sourceId);
  if (!entry) {
    if (botRows(deps).some((r) => `bot:${r.botId}` === sourceId)) {
      throw new HttpError(
        422,
        `provider source ${sourceId} is projected from bot config and its api_base/key are not exposed to this domain; create a managed provider source to list models`,
      );
    }
    throw new HttpError(404, `provider source not found: ${sourceId}`);
  }
  const apiBase = validateApiBase(entry['api_base']);
  const apiKey = resolveSecret(entry['key'], deps, await layeredEnv(deps));
  const { status, json } = await fetchWithTimeout(
    deps,
    `${apiBase}/models`,
    { method: 'GET', apiKey },
    deps.probeTimeoutMs ?? 10_000,
  );
  if (status < 200 || status >= 300) {
    const envName = keyEnvName(entry['key']);
    const hint = !apiKey && envName ? ` (key env ${envName} is not set)` : '';
    throw new HttpError(502, `listing models from ${apiBase}/models failed: HTTP ${status}${hint}`);
  }
  const data = asRecord(json)?.['data'];
  const models = Array.isArray(data)
    ? data.map((item) => asString(asRecord(item)?.['id'])).filter((id): id is string => Boolean(id))
    : [];
  return { models, model_metadata: {} };
}

async function handleListBySource(ctx: V1Context, sourceId: string | undefined): Promise<JsonRecord> {
  if (!sourceId) throw new HttpError(400, 'source_id required');
  const deps = resolveDeps(ctx.deps);
  const store = await loadStore(deps);
  const known =
    store.sources.some((s) => s['id'] === sourceId) || botRows(deps).some((r) => `bot:${r.botId}` === sourceId);
  if (!known) throw new HttpError(404, `provider source not found: ${sourceId}`);
  const providers = filterProviders(listProviderViews(deps, store), {
    capability: queryValue(ctx, 'capability'),
    sourceId,
  });
  return { providers, model_metadata: modelMetadata(providers) };
}

async function handleTestProvider(ctx: V1Context, providerId: string | undefined): Promise<JsonRecord> {
  if (!providerId) throw new HttpError(400, 'provider_id required');
  const deps = resolveDeps(ctx.deps);
  const store = await loadStore(deps);
  const entry = store.providers.find((p) => p['id'] === providerId);
  const started = Date.now();
  const result = (status: string, error: string | null, model: string | null, type: string | null): JsonRecord => ({
    id: providerId,
    name: providerId,
    model,
    type,
    status,
    error,
    latency_ms: Date.now() - started,
    checked_at: Date.now(),
  });
  if (!entry) {
    const row = botRows(deps).find((r) => r.botId === providerId);
    if (!row || !deps.providerControl) throw new HttpError(404, `provider not found: ${providerId}`);
    try {
      const timeoutMs = deps.probeTimeoutMs ?? 5_000;
      const probe = await Promise.race([
        deps.providerControl.probe(providerId),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new HttpError(504, `provider probe timed out after ${timeoutMs}ms`)), timeoutMs),
        ),
      ]);
      return result(probe.ok ? 'ok' : 'error', probe.ok ? null : (probe.detail ?? 'probe failed'), row.model, row.provider);
    } catch (error) {
      if (error instanceof HttpError) return result('error', error.message, row.model, row.provider);
      const code = asRecord(error as unknown)?.['code'];
      if (code === 'not_found') throw new HttpError(404, `provider not found: ${providerId}`);
      return result('error', 'health probe failed', row.model, row.provider);
    }
  }
  const view = providerView(entry, store);
  const model = asString(view['model']) ?? null;
  const type = asString(view['type']) ?? null;
  const providerType = asString(view['provider_type']) ?? '';
  if (!PROBEABLE_PROVIDER_TYPES.has(providerType)) {
    const detail = PROVIDER_RUNTIME_SUPPORT[providerType]?.detail ?? 'stored-only';
    return {
      ...result('error', `degraded: provider_type "${providerType}" is stored-only and has no runtime probe. ${detail}`, model, type),
      runtime_support: 'stored-only',
      runtime_support_detail: detail,
    };
  }
  let endpoint: ResolvedEndpoint;
  try {
    endpoint = endpointForProvider(deps, store, providerId, undefined, await layeredEnv(deps));
  } catch (error) {
    if (error instanceof HttpError) return result('error', error.message, model, type);
    throw error;
  }
  const missing = missingKeyDetail(endpoint);
  if (missing && endpoint.keyEnv) return result('error', missing, model, type);
  if (providerType === 'decision') {
    // 真探活：发一条最小 noul decision 请求（/systemone 或 /decisions
    // 按 legacy type），校验回包；不拿 /models 猜 decision 端点死活。
    if (!endpoint.model) return result('error', `provider ${providerId} has no model configured; cannot probe decision endpoint`, model, type);
    try {
      const client = new DecisionProvider(
        {
          baseUrl: endpoint.apiBase,
          apiKey: endpoint.apiKey || undefined,
          model: endpoint.model,
          flavor: decisionFlavorFor(endpoint.legacyType, endpoint.apiBase),
          timeoutMs: Math.min(endpoint.timeoutMs ?? 5_000, deps.probeTimeoutMs ?? 5_000),
          maxConcurrency: endpoint.maxConcurrency,
          customHeaders: endpoint.customHeaders,
          fetchImpl: deps.fetchImpl,
        },
      );
      await client.decide({
        state: 'probe',
        questions: {
          probe: {
            type: 'noul',
            instructions: 'Is this a connectivity probe?',
            criteria: { true: 'It is a probe', false: 'It is not a probe' },
          },
        },
      });
      return result('ok', null, model, type);
    } catch (error) {
      return result('error', `${error instanceof Error ? error.message : 'decision probe failed'}${missing ? ` (${missing})` : ''}`, model, type);
    }
  }
  try {
    const { status } = await fetchWithTimeout(
      deps,
      `${endpoint.apiBase}/models`,
      { method: 'GET', apiKey: endpoint.apiKey },
      deps.probeTimeoutMs ?? 5_000,
    );
    if (status < 200 || status >= 300) {
      return result('error', `HTTP ${status} from ${endpoint.apiBase}/models${missing ? ` (${missing})` : ''}`, model, type);
    }
    return result('ok', null, model, type);
  } catch (error) {
    if (error instanceof HttpError) return result('error', error.message, model, type);
    throw error;
  }
}

async function handleEmbeddingDimension(ctx: V1Context, providerId: string | undefined): Promise<JsonRecord> {
  const body = bodyRecord(ctx);
  const id = providerId ?? asString(body['provider_id']) ?? asString(body['id']);
  if (!id) throw new HttpError(400, 'provider_id required');
  const deps = resolveDeps(ctx.deps);
  const store = await loadStore(deps);
  const override = asRecord(body['provider_config']) ?? asRecord(body['config']);
  const entry = store.providers.find((p) => p['id'] === id);
  if (!entry && !override) {
    if (botRows(deps).some((r) => r.botId === id)) {
      throw new HttpError(
        422,
        `degraded: provider ${id} is projected from bot config; its endpoint/key are not exposed here, so embedding dimension cannot be measured (create a managed embedding provider source)`,
      );
    }
    throw new HttpError(404, `provider not found: ${id}`);
  }
  const endpoint = endpointForProvider(deps, store, id, override, await layeredEnv(deps));
  if (endpoint.providerType === 'speech_to_text' || endpoint.providerType === 'text_to_speech' || endpoint.providerType === 'rerank') {
    throw new HttpError(422, `degraded: provider_type "${endpoint.providerType}" has no embedding dimension`);
  }
  if (!endpoint.model) throw new HttpError(422, `provider ${id} has no model/embedding_model configured; cannot measure embedding dimension`);
  const missing = missingKeyDetail(endpoint);
  if (missing && endpoint.keyEnv) {
    throw new HttpError(422, `degraded: cannot measure embedding dimension: ${missing}`);
  }
  const { status, json } = await fetchWithTimeout(
    deps,
    `${endpoint.apiBase}/embeddings`,
    { method: 'POST', apiKey: endpoint.apiKey, body: { model: endpoint.model, input: 'dimension probe' } },
    deps.embeddingTimeoutMs ?? 15_000,
  );
  if (status < 200 || status >= 300) {
    throw new HttpError(502, `embedding dimension probe failed: HTTP ${status} from ${endpoint.apiBase}/embeddings${missing ? ` (${missing})` : ''}`);
  }
  const data = asRecord(json)?.['data'];
  const first = Array.isArray(data) ? asRecord(data[0]) : undefined;
  const embedding = first?.['embedding'];
  if (!Array.isArray(embedding) || embedding.length === 0 || embedding.some((v) => typeof v !== 'number')) {
    throw new HttpError(502, 'embedding dimension probe failed: response did not contain a numeric embedding vector');
  }
  return { embedding_dimensions: embedding.length, provider_id: id, model: endpoint.model };
}

/* ------------------------------------------------------------- write ops */

/** Extract is_default/default selection flag; never persisted on the entry. */
function takeDefaultFlag(body: JsonRecord, config: JsonRecord): boolean | undefined {
  const raw = body['is_default'] ?? body['default'] ?? config['is_default'] ?? config['default'];
  delete config['is_default'];
  delete config['default'];
  return typeof raw === 'boolean' ? raw : undefined;
}

function applyDefaultFlag(store: ProviderStore, entryId: string, flag: boolean | undefined): void {
  if (flag === true) store.settings['default_provider_id'] = entryId;
  else if (flag === false && defaultProviderId(store) === entryId) {
    delete store.settings['default_provider_id'];
  }
}

function createProvider(ctx: V1Context, fallbackSourceId?: string): Promise<JsonRecord> {
  const body = bodyRecord(ctx);
  const config = providerConfigFromBody(body);
  const defaultFlag = takeDefaultFlag(body, config);
  const sourceId = fallbackSourceId ?? asString(body['source_id']);
  let createdId: string | undefined;
  return mutate(
    ctx,
    () => ({ providerId: createdId, sourceId }),
    (store) => {
      const entry = normalizeProviderEntry(config, store, sourceId);
      if (store.providers.some((p) => p['id'] === entry['id'])) {
        throw new HttpError(409, `provider already exists: ${String(entry['id'])} (use PUT /api/v1/providers/by-id to update)`);
      }
      store.providers.push(entry);
      createdId = entry['id'] as string;
      applyDefaultFlag(store, createdId, defaultFlag);
      return { provider: providerView(entry, store) };
    },
  );
}

function updateProvider(ctx: V1Context, providerId: string | undefined): Promise<JsonRecord> {
  const body = bodyRecord(ctx);
  const id = providerId ?? asString(body['provider_id']) ?? asString(body['id']);
  if (!id) throw new HttpError(400, 'provider_id required');
  const config = providerConfigFromBody(body);
  const defaultFlag = takeDefaultFlag(body, config);
  let finalId = id;
  return mutate(
    ctx,
    () => ({ providerId: finalId }),
    (store, deps) => {
      const index = store.providers.findIndex((p) => p['id'] === id);
      if (index < 0) {
        const row = botRows(deps).find((r) => r.botId === id);
        if (!row) throw new HttpError(404, `provider not found: ${id}`);
        // materialize bot 投影条目为托管条目
        const entry = normalizeProviderEntry({ model: row.model, ...config, id }, store);
        store.providers.push(entry);
        finalId = entry['id'] as string;
        applyDefaultFlag(store, finalId, defaultFlag);
        return { provider: providerView(entry, store), materialized_from: 'bot-config' };
      }
      const previous = store.providers[index]!;
      const restored = restoreRedactedSecrets(config, previous) as JsonRecord;
      const entry = normalizeProviderEntry({ ...previous, ...restored, id: asString(restored['id']) ?? id }, store);
      if (entry['id'] !== id && store.providers.some((p) => p['id'] === entry['id'])) {
        throw new HttpError(409, `provider already exists: ${String(entry['id'])}`);
      }
      store.providers[index] = entry;
      finalId = entry['id'] as string;
      if (entry['id'] !== id && defaultProviderId(store) === id) {
        store.settings['default_provider_id'] = entry['id'];
      }
      applyDefaultFlag(store, finalId, defaultFlag);
      return { provider: providerView(entry, store) };
    },
  );
}

function deleteProvider(ctx: V1Context, providerId: string | undefined): Promise<JsonRecord> {
  const id = providerId ?? queryValue(ctx, 'provider_id') ?? asString(bodyRecord(ctx)['provider_id']);
  if (!id) throw new HttpError(400, 'provider_id required');
  return mutate(
    ctx,
    () => ({ providerId: id }),
    (store, deps) => {
      const index = store.providers.findIndex((p) => p['id'] === id);
      if (index < 0) {
        if (botRows(deps).some((r) => r.botId === id)) {
          throw new HttpError(
            422,
            `provider ${id} is projected from bot config files and cannot be deleted here; remove/disable the bot in <DATA_DIR>/config/bots or create a managed provider to shadow it`,
          );
        }
        throw new HttpError(404, `provider not found: ${id}`);
      }
      store.providers.splice(index, 1);
      let clearedDefault = false;
      if (defaultProviderId(store) === id) {
        delete store.settings['default_provider_id'];
        clearedDefault = true;
      }
      return { deleted: true, provider_id: id, cleared_default_provider_id: clearedDefault };
    },
  );
}

function setProviderEnabled(ctx: V1Context, providerId: string | undefined): Promise<JsonRecord> {
  const body = bodyRecord(ctx);
  const id = providerId ?? asString(body['provider_id']) ?? asString(body['id']);
  if (!id) throw new HttpError(400, 'provider_id required');
  const enabled = typeof body['enabled'] === 'boolean' ? body['enabled'] : typeof body['enable'] === 'boolean' ? body['enable'] : undefined;
  if (enabled === undefined) throw new HttpError(400, 'enabled (boolean) required');
  return mutate(
    ctx,
    () => ({ providerId: id }),
    (store, deps) => {
      const entry = store.providers.find((p) => p['id'] === id);
      if (!entry) {
        const row = botRows(deps).find((r) => r.botId === id);
        if (!row) throw new HttpError(404, `provider not found: ${id}`);
        const materialized = normalizeProviderEntry({ id, model: row.model, enable: enabled }, store);
        store.providers.push(materialized);
        return {
          provider: providerView(materialized, store),
          materialized_from: 'bot-config',
          warning:
            'Bot still runs from its bot config until this provider is selected as default_provider_id; the stored enable flag applies from then on.',
        };
      }
      entry['enable'] = enabled;
      return { provider: providerView(entry, store) };
    },
  );
}

/**
 * Select (or clear, with provider_id: null) the default chat provider.
 * Validation + applied verification happen in mutate(): a broken switch
 * is rejected before saving and the previous provider keeps serving.
 */
function setDefaultProvider(ctx: V1Context): Promise<JsonRecord> {
  const body = bodyRecord(ctx);
  const raw = body['provider_id'] ?? body['id'] ?? body['default_provider_id'];
  const id = asString(raw);
  if (raw !== null && raw !== '' && !id) {
    throw new HttpError(400, 'provider_id (string, or null to clear the default) required');
  }
  return mutate(
    ctx,
    () => ({ providerId: id }),
    (store, deps) => {
      if (!id) {
        delete store.settings['default_provider_id'];
        return { provider: null, default_provider_id: null };
      }
      const entry = store.providers.find((p) => p['id'] === id);
      if (!entry) {
        if (botRows(deps).some((r) => r.botId === id)) {
          throw new HttpError(
            422,
            `provider ${id} is projected from bot config and cannot be selected as default here; create a managed provider (source + model + env-placeholder key) first, then select it`,
          );
        }
        throw new HttpError(404, `provider not found: ${id}`);
      }
      store.settings['default_provider_id'] = id;
      return { provider: providerView(entry, store), default_provider_id: id };
    },
  );
}

function createSource(ctx: V1Context): Promise<JsonRecord> {
  const config = sourceConfigFromBody(bodyRecord(ctx));
  let createdId: string | undefined;
  return mutate(
    ctx,
    () => ({ sourceId: createdId }),
    (store) => {
      const entry = normalizeSourceEntry(config);
      if (store.sources.some((s) => s['id'] === entry['id'])) {
        throw new HttpError(409, `provider source already exists: ${String(entry['id'])} (use PUT /api/v1/provider-sources/by-id to update)`);
      }
      store.sources.push(entry);
      createdId = entry['id'] as string;
      return { source: sourceView(entry), provider_source: sourceView(entry) };
    },
  );
}

function upsertSource(ctx: V1Context, sourceId: string | undefined): Promise<JsonRecord> {
  const body = bodyRecord(ctx);
  const id = sourceId ?? asString(body['source_id']) ?? asString(body['id']);
  if (!id) throw new HttpError(400, 'source_id required');
  const config = sourceConfigFromBody(body);
  let finalId = id;
  return mutate(
    ctx,
    () => ({ sourceId: finalId }),
    (store, deps) => {
      const index = store.sources.findIndex((s) => s['id'] === id);
      if (index < 0) {
        if (botRows(deps).some((r) => `bot:${r.botId}` === id) && !asString(config['api_base'] ?? config['baseUrl'])) {
          throw new HttpError(
            422,
            `provider source ${id} is projected from bot config and its api_base/key are not exposed here; provide api_base + env-placeholder key to materialize a managed source`,
          );
        }
        const entry = normalizeSourceEntry(config, id.startsWith('bot:') ? undefined : id);
        if (store.sources.some((s) => s['id'] === entry['id'])) {
          throw new HttpError(409, `provider source already exists: ${String(entry['id'])}`);
        }
        store.sources.push(entry);
        finalId = entry['id'] as string;
        return { source: sourceView(entry), provider_source: sourceView(entry), created: true };
      }
      const previous = store.sources[index]!;
      const restored = restoreRedactedSecrets(config, previous) as JsonRecord;
      const entry = normalizeSourceEntry({ ...previous, ...restored, id: asString(restored['id']) ?? id });
      if (entry['id'] !== id && store.sources.some((s) => s['id'] === entry['id'])) {
        throw new HttpError(409, `provider source already exists: ${String(entry['id'])}`);
      }
      store.sources[index] = entry;
      finalId = entry['id'] as string;
      if (entry['id'] !== id) {
        for (const provider of store.providers) {
          if (provider['provider_source_id'] === id) provider['provider_source_id'] = entry['id'];
        }
      }
      return { source: sourceView(entry), provider_source: sourceView(entry), created: false };
    },
  );
}

function deleteSource(ctx: V1Context, sourceId: string | undefined): Promise<JsonRecord> {
  const id = sourceId ?? queryValue(ctx, 'source_id') ?? asString(bodyRecord(ctx)['source_id']);
  if (!id) throw new HttpError(400, 'source_id required');
  return mutate(
    ctx,
    () => ({ sourceId: id }),
    (store, deps) => {
      const index = store.sources.findIndex((s) => s['id'] === id);
      if (index < 0) {
        if (botRows(deps).some((r) => `bot:${r.botId}` === id)) {
          throw new HttpError(
            422,
            `provider source ${id} is projected from bot config files and cannot be deleted here; change the bot config in <DATA_DIR>/config/bots instead`,
          );
        }
        throw new HttpError(404, `provider source not found: ${id}`);
      }
      store.sources.splice(index, 1);
      const removedProviders = store.providers.filter((p) => p['provider_source_id'] === id).map((p) => p['id']);
      store.providers = store.providers.filter((p) => p['provider_source_id'] !== id);
      let clearedDefault = false;
      const defaultId = defaultProviderId(store);
      if (defaultId && removedProviders.includes(defaultId)) {
        delete store.settings['default_provider_id'];
        clearedDefault = true;
      }
      return {
        deleted: true,
        source_id: id,
        deleted_provider_ids: removedProviders,
        cleared_default_provider_id: clearedDefault,
      };
    },
  );
}

function createProviderInSource(ctx: V1Context, sourceId: string | undefined): Promise<JsonRecord> {
  const body = bodyRecord(ctx);
  const id = sourceId ?? asString(body['source_id']);
  if (!id) throw new HttpError(400, 'source_id required');
  return createProvider(ctx, id);
}

/* ------------------------------------------------------------------ routes */

const read = { permission: 'providers.read', risk: 'read', confirmation: false } as const;
const probe = { permission: 'providers.probe', risk: 'reversible', confirmation: false } as const;
const write = { permission: 'providers.write', risk: 'impact', confirmation: true } as const;
const dangerous = { permission: 'providers.write', risk: 'dangerous', confirmation: true } as const;
const base = { auth: 'session', status: 'real', transport: 'json' } as const;

export const routes: V1Route[] = [
  defineRoute({ ...base, ...read, method: 'GET', path: '/api/v1/providers/schema', action: 'v1.providers.schema', handler: handleSchema }),
  defineRoute({ ...base, ...read, method: 'GET', path: '/api/v1/providers', action: 'v1.providers.list', handler: handleListProviders }),
  defineRoute({ ...base, ...write, method: 'POST', path: '/api/v1/providers', action: 'v1.providers.create', successStatus: 201, handler: (ctx) => createProvider(ctx) }),
  defineRoute({
    ...base, ...read, method: 'GET', path: '/api/v1/providers/by-id', action: 'v1.providers.get',
    handler: (ctx) => handleGetProvider(ctx, queryValue(ctx, 'provider_id')),
  }),
  defineRoute({
    ...base, ...write, method: 'PUT', path: '/api/v1/providers/by-id', action: 'v1.providers.update',
    handler: (ctx) => updateProvider(ctx, undefined),
  }),
  defineRoute({
    ...base, ...dangerous, method: 'DELETE', path: '/api/v1/providers/by-id', action: 'v1.providers.delete',
    handler: (ctx) => deleteProvider(ctx, undefined),
  }),
  defineRoute({
    ...base, ...write, method: 'PATCH', path: '/api/v1/providers/enabled', action: 'v1.providers.set-enabled',
    handler: (ctx) => setProviderEnabled(ctx, undefined),
  }),
  // Legacy POST alias (pre-framework shape; the generated client uses
  // PATCH). Same real enable/disable handler and saved/applied
  // reporting, so old callers get the true toggle instead of the
  // former unsupported 409. Action keeps the .post suffix the legacy
  // domain registered it under.
  defineRoute({
    ...base, ...write, method: 'POST', path: '/api/v1/providers/enabled', action: 'v1.providers.set-enabled.post',
    handler: (ctx) => setProviderEnabled(ctx, undefined),
  }),
  defineRoute({
    ...base, ...write, method: 'PUT', path: '/api/v1/providers/default', action: 'v1.providers.set-default',
    handler: (ctx) => setDefaultProvider(ctx),
  }),
  defineRoute({
    ...base, ...probe, method: 'POST', path: '/api/v1/providers/test', action: 'v1.providers.test',
    handler: (ctx) => handleTestProvider(ctx, asString(bodyRecord(ctx)['provider_id']) ?? asString(bodyRecord(ctx)['id'])),
  }),
  defineRoute({
    ...base, ...probe, method: 'POST', path: '/api/v1/providers/embedding-dimension', action: 'v1.providers.embedding-dimension',
    handler: (ctx) => handleEmbeddingDimension(ctx, undefined),
  }),
  defineRoute({
    ...base, ...probe, method: 'GET', path: '/api/v1/providers/embedding-dimension', action: 'v1.providers.embedding-dimension.get',
    handler: (ctx) => handleEmbeddingDimension(ctx, queryValue(ctx, 'provider_id') ?? queryValue(ctx, 'id')),
  }),
  defineRoute({
    ...base, ...read, method: 'GET', path: '/api/v1/providers/{provider_id}', action: 'v1.providers.get-by-path',
    handler: (ctx) => handleGetProvider(ctx, paramValue(ctx, 'provider_id')),
  }),
  defineRoute({
    ...base, ...write, method: 'PUT', path: '/api/v1/providers/{provider_id}', action: 'v1.providers.update-by-path',
    handler: (ctx) => updateProvider(ctx, paramValue(ctx, 'provider_id')),
  }),
  defineRoute({
    ...base, ...dangerous, method: 'DELETE', path: '/api/v1/providers/{provider_id}', action: 'v1.providers.delete-by-path',
    handler: (ctx) => deleteProvider(ctx, paramValue(ctx, 'provider_id')),
  }),
  defineRoute({
    ...base, ...write, method: 'PATCH', path: '/api/v1/providers/{provider_id}/enabled', action: 'v1.providers.set-enabled-by-path',
    handler: (ctx) => setProviderEnabled(ctx, paramValue(ctx, 'provider_id')),
  }),
  defineRoute({
    ...base, ...probe, method: 'POST', path: '/api/v1/providers/{provider_id}/test', action: 'v1.providers.test-by-path',
    handler: (ctx) => handleTestProvider(ctx, paramValue(ctx, 'provider_id')),
  }),
  defineRoute({
    ...base, ...probe, method: 'POST', path: '/api/v1/providers/{provider_id}/embedding-dimension', action: 'v1.providers.embedding-dimension-by-path',
    handler: (ctx) => handleEmbeddingDimension(ctx, paramValue(ctx, 'provider_id')),
  }),

  defineRoute({ ...base, ...read, method: 'GET', path: '/api/v1/provider-sources', action: 'v1.provider-sources.list', handler: handleListSources }),
  defineRoute({ ...base, ...write, method: 'POST', path: '/api/v1/provider-sources', action: 'v1.provider-sources.create', successStatus: 201, handler: createSource }),
  defineRoute({
    ...base, ...read, method: 'GET', path: '/api/v1/provider-sources/by-id', action: 'v1.provider-sources.get',
    handler: (ctx) => handleGetSource(ctx, queryValue(ctx, 'source_id')),
  }),
  defineRoute({
    ...base, ...write, method: 'PUT', path: '/api/v1/provider-sources/by-id', action: 'v1.provider-sources.update',
    handler: (ctx) => upsertSource(ctx, undefined),
  }),
  defineRoute({
    ...base, ...dangerous, method: 'DELETE', path: '/api/v1/provider-sources/by-id', action: 'v1.provider-sources.delete',
    handler: (ctx) => deleteSource(ctx, undefined),
  }),
  defineRoute({
    ...base, ...read, method: 'GET', path: '/api/v1/provider-sources/models', action: 'v1.provider-sources.models',
    handler: (ctx) => handleSourceModels(ctx, queryValue(ctx, 'source_id')),
  }),
  defineRoute({
    ...base, ...read, method: 'GET', path: '/api/v1/provider-sources/providers', action: 'v1.provider-sources.providers',
    handler: (ctx) => handleListBySource(ctx, queryValue(ctx, 'source_id')),
  }),
  defineRoute({
    ...base, ...write, method: 'POST', path: '/api/v1/provider-sources/providers', action: 'v1.provider-sources.create-provider', successStatus: 201,
    handler: (ctx) => createProviderInSource(ctx, undefined),
  }),
  defineRoute({
    ...base, ...read, method: 'GET', path: '/api/v1/provider-sources/{source_id}', action: 'v1.provider-sources.get-by-path',
    handler: (ctx) => handleGetSource(ctx, paramValue(ctx, 'source_id')),
  }),
  defineRoute({
    ...base, ...write, method: 'PUT', path: '/api/v1/provider-sources/{source_id}', action: 'v1.provider-sources.update-by-path',
    handler: (ctx) => upsertSource(ctx, paramValue(ctx, 'source_id')),
  }),
  defineRoute({
    ...base, ...dangerous, method: 'DELETE', path: '/api/v1/provider-sources/{source_id}', action: 'v1.provider-sources.delete-by-path',
    handler: (ctx) => deleteSource(ctx, paramValue(ctx, 'source_id')),
  }),
  defineRoute({
    ...base, ...read, method: 'GET', path: '/api/v1/provider-sources/{source_id}/models', action: 'v1.provider-sources.models-by-path',
    handler: (ctx) => handleSourceModels(ctx, paramValue(ctx, 'source_id')),
  }),
  defineRoute({
    ...base, ...read, method: 'GET', path: '/api/v1/provider-sources/{source_id}/providers', action: 'v1.provider-sources.providers-by-path',
    handler: (ctx) => handleListBySource(ctx, paramValue(ctx, 'source_id')),
  }),
  defineRoute({
    ...base, ...write, method: 'POST', path: '/api/v1/provider-sources/{source_id}/providers', action: 'v1.provider-sources.create-provider-by-path', successStatus: 201,
    handler: (ctx) => createProviderInSource(ctx, paramValue(ctx, 'source_id')),
  }),
];
