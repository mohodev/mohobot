/**
 * AstrBot `/api/v1/agent-configs*` + `/api/v1/agent-runtimes` 域
 * （degraded-sweep 包）。
 *
 * 与 config-profiles 对照后的结论：语义不重叠。config-profile 是
 * provider/platform/plugin 设置集（provider_settings、platform_settings
 * 等）；agent-config 是子 Agent 配置（name/description/enabled/runtime +
 * config.persona.persona_id / config.model.provider_id，见 dashboard
 * AgentConfigManager.vue / NativeAgentConfigForm.vue），并被 config
 * 表单的 subagents 选择器按 config_id 引用。把两者塞进同一份 profile
 * 记录会互相污染，所以这里复用同一 SQLite KV（config 域的 Storage），
 * 用独立前缀 `v1-agent-config:` 存记录，不建第二份存储、不新增 JSON
 * 文件。
 *
 * 运行时消费者说明（2026-12-13 诚实化）：MohoBot 目前没有子 Agent
 * 执行器，所以本域 6 条路由全部 `degraded`，不是 `real`。持久化与
 * 引用完整性（删除时查 config-profiles / system-config 引用）是真
 * 的，但存下的配置没有任何运行时消费：create/update 的响应带
 * `degraded:true, applied:false` 明示「已存、未生效」，delete 带
 * `degraded:true, applied:true`（记录真删）。`runtime` 只接受兼容
 * 标签 `astrbot`（外部运行时明确 409 拒绝），但该标签不代表有可
 * 执行的运行时。agent-runtimes 因此恒返回空数组——没有已注册的
 * 子 Agent 运行时，前端据此禁用创建/启用/保存，只保留查看与删除
 * 存量记录；此前「有 bot 在跑就报告 astrbot 运行时可用」是把主
 * pipeline 冒充子 Agent 执行器，已移除。
 *
 * 密钥规则：config 里 credential 形状的键只接受 `${ENV_NAME}` 占位，
 * 明文值在落盘前丢弃，响应永不回显明文密钥。
 *
 * Envelope：handler 自带 AstrBot envelope `{status:'ok',data}` /
 * `{status:'error',message,data}`，框架不二次包裹。list/runtimes 的
 * data 是裸数组（前端 `res.data.data` 直接当数组用）。
 */
import { randomUUID } from 'node:crypto';
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import {
  resolveConfigStore,
  type ConfigKv,
} from './config-store.js';

type Result = { status: number; body: unknown };
type Rec = Record<string, unknown>;

function ok(data: unknown, status = 200): Result {
  return { status, body: { status: 'ok', data } };
}
function err(status: number, message: string, data: unknown = {}): Result {
  return { status, body: { status: 'error', message, data } };
}
function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
function paramsOf(ctx: V1Context): Rec {
  return rec((ctx as { params?: unknown }).params);
}
function bodyOf(ctx: V1Context): Rec {
  return rec((ctx as { body?: unknown }).body);
}
function depsOf(ctx: V1Context): Rec {
  return rec((ctx as { deps?: unknown }).deps);
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

const PREFIX = 'v1-agent-config:';
export const NATIVE_RUNTIME = 'astrbot';
const ENV_PLACEHOLDER = /^\$\{[A-Z][A-Z0-9_]*\}$/;
const SECRET_KEYS = new Set([
  'apikey', 'api_key', 'token', 'password', 'secret', 'access_token',
  'accesstoken', 'refresh_token', 'private_key', 'client_secret',
]);

/**
 * Drop credential-shaped values before storage/exposure. Only an
 * `${ENV_NAME}` placeholder survives; plaintext secrets never persist.
 */
export function sanitizeAgentConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeAgentConfig);
  if (!value || typeof value !== 'object') return value;
  const out: Rec = {};
  for (const [key, child] of Object.entries(value as Rec)) {
    if (SECRET_KEYS.has(key.toLowerCase())) {
      if (typeof child === 'string' && ENV_PLACEHOLDER.test(child.trim())) {
        out[key] = child.trim();
      }
      continue;
    }
    out[key] = sanitizeAgentConfig(child);
  }
  return out;
}

export interface AgentConfigRecord {
  config_id: string;
  name: string;
  description: string;
  enabled: boolean;
  runtime: string;
  config: Rec;
  created_at: number;
  updated_at: number;
}

function asKv(value: unknown): ConfigKv | undefined {
  const kv = rec(value) as Partial<ConfigKv>;
  return typeof kv.get === 'function' && typeof kv.save === 'function'
    && typeof kv.delete === 'function' && typeof kv.query === 'function'
    ? (value as ConfigKv)
    : undefined;
}

/** Same SQLite KV the config domain uses; undefined when not wired. */
function kvOf(deps: Rec): ConfigKv | undefined {
  const opts = rec(deps['opts']);
  const config = rec(deps['config']);
  return asKv(deps['storage']) ?? asKv(opts['storage'])
    ?? asKv(config['storage']) ?? asKv(config['kv']) ?? asKv(deps['kv']);
}

function isRecordShape(value: unknown): value is AgentConfigRecord {
  const r = rec(value);
  return typeof r['config_id'] === 'string' && typeof r['name'] === 'string'
    && typeof r['runtime'] === 'string';
}

async function listRecords(kv: ConfigKv): Promise<AgentConfigRecord[]> {
  const rows = await kv.query<AgentConfigRecord>({ prefix: PREFIX });
  return rows
    .map((row) => row.value)
    .filter(isRecordShape)
    .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0)
      || a.config_id.localeCompare(b.config_id));
}

export const NO_EXECUTOR_REASON =
  'no subagent executor is registered in MohoBot; agent configs are '
  + 'persisted for compatibility but nothing runs them (applied:false)';

function view(record: AgentConfigRecord): Rec {
  return {
    // Honest degraded marker on every record view: stored, not run.
    degraded: true,
    applied: false,
    degraded_reason: NO_EXECUTOR_REASON,
    config_id: record.config_id,
    name: record.name,
    description: record.description ?? '',
    enabled: record.enabled !== false,
    runtime: record.runtime,
    config: sanitizeAgentConfig(structuredClone(record.config ?? {})),
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

interface ValidatedInput {
  name: string;
  description: string;
  enabled: boolean;
  runtime: string;
  config: Rec;
}

function validateInput(body: Rec): ValidatedInput | Result {
  const name = str(body['name']);
  if (!name) return err(400, 'name is required');
  if (name.length > 128) return err(400, 'name must be at most 128 characters');
  const description = body['description'] === undefined ? '' : body['description'];
  if (typeof description !== 'string') return err(400, 'description must be a string');
  if (description.length > 2000) return err(400, 'description must be at most 2000 characters');
  const enabled = body['enabled'] === undefined ? true : body['enabled'];
  if (typeof enabled !== 'boolean') return err(400, 'enabled must be a boolean');
  const runtime = str(body['runtime']);
  if (!runtime) return err(400, 'runtime is required');
  if (runtime !== NATIVE_RUNTIME) {
    return err(409, `agent runtime '${runtime}' is not registered in MohoBot; `
      + `no subagent runtime is available ('${NATIVE_RUNTIME}' is only a stored compatibility label)`, {
      degraded: true,
      available_runtimes: [],
    });
  }
  const config = body['config'] === undefined ? {} : body['config'];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return err(400, 'config must be an object');
  }
  return {
    name,
    description,
    enabled,
    runtime,
    config: sanitizeAgentConfig(structuredClone(config)) as Rec,
  };
}

function isResult(value: ValidatedInput | Result): value is Result {
  return 'status' in value && 'body' in value;
}

/** Deep string search: is `needle` referenced anywhere inside `value`? */
function referencesId(value: unknown, needle: string, depth = 0): boolean {
  if (depth > 12) return false;
  if (typeof value === 'string') return value === needle;
  if (Array.isArray(value)) return value.some((item) => referencesId(item, needle, depth + 1));
  if (value && typeof value === 'object') {
    return Object.values(value as Rec).some((item) => referencesId(item, needle, depth + 1));
  }
  return false;
}

async function findReferences(
  deps: Rec,
  configId: string,
): Promise<{ references: Array<{ id: string; name: string; type: string }>; checked: boolean }> {
  try {
    const store = resolveConfigStore(deps);
    const references: Array<{ id: string; name: string; type: string }> = [];
    for (const profile of await store.listProfiles()) {
      if (referencesId(profile.config, configId)) {
        references.push({ id: profile.id, name: profile.name, type: 'config-profile' });
      }
    }
    const system = await store.getSystemConfig();
    if (referencesId(system, configId)) {
      references.push({ id: 'system-config', name: 'system-config', type: 'system-config' });
    }
    return { references, checked: true };
  } catch {
    return { references: [], checked: false };
  }
}

async function listAgentConfigs(ctx: V1Context): Promise<Result> {
  const kv = kvOf(depsOf(ctx));
  if (!kv) return err(409, 'agent config store unavailable: deps must provide storage (SQLite KV)');
  return ok((await listRecords(kv)).map(view));
}

async function createAgentConfig(ctx: V1Context): Promise<Result> {
  const kv = kvOf(depsOf(ctx));
  if (!kv) return err(409, 'agent config store unavailable: deps must provide storage (SQLite KV)');
  const input = validateInput(bodyOf(ctx));
  if (isResult(input)) return input;
  const existing = await listRecords(kv);
  if (existing.some((r) => r.name.trim() === input.name)) {
    return err(409, 'agent config name already exists');
  }
  const now = Date.now();
  const record: AgentConfigRecord = {
    config_id: randomUUID(),
    ...input,
    created_at: now,
    updated_at: now,
  };
  await kv.save(PREFIX + record.config_id, record);
  return ok(view(record), 201);
}

async function getAgentConfig(ctx: V1Context): Promise<Result> {
  const kv = kvOf(depsOf(ctx));
  if (!kv) return err(409, 'agent config store unavailable: deps must provide storage (SQLite KV)');
  const id = str(paramsOf(ctx)['config_id']);
  const found = (await listRecords(kv)).find((r) => r.config_id === id);
  if (!found) return err(404, 'agent config not found');
  return ok(view(found));
}

async function updateAgentConfig(ctx: V1Context): Promise<Result> {
  const kv = kvOf(depsOf(ctx));
  if (!kv) return err(409, 'agent config store unavailable: deps must provide storage (SQLite KV)');
  const id = str(paramsOf(ctx)['config_id']);
  const existing = await listRecords(kv);
  const current = existing.find((r) => r.config_id === id);
  if (!current) return err(404, 'agent config not found');
  const input = validateInput(bodyOf(ctx));
  if (isResult(input)) return input;
  if (existing.some((r) => r.config_id !== id && r.name.trim() === input.name)) {
    return err(409, 'agent config name already exists');
  }
  const record: AgentConfigRecord = {
    ...current,
    ...input,
    config_id: id,
    created_at: current.created_at,
    updated_at: Date.now(),
  };
  await kv.save(PREFIX + id, record);
  return ok(view(record));
}

async function deleteAgentConfig(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const kv = kvOf(deps);
  if (!kv) return err(409, 'agent config store unavailable: deps must provide storage (SQLite KV)');
  const id = str(paramsOf(ctx)['config_id']);
  const current = (await listRecords(kv)).find((r) => r.config_id === id);
  if (!current) return err(404, 'agent config not found');
  // AstrBot semantics: only an *unreferenced* agent config may be deleted.
  const { references, checked } = await findReferences(deps, id);
  if (references.length > 0) {
    return err(409, 'agent config is still referenced and cannot be deleted', { references });
  }
  await kv.delete(PREFIX + id);
  return ok({ deleted: true, config_id: id, references_checked: checked, degraded: true, applied: true, degraded_reason: NO_EXECUTOR_REASON });
}

export interface BotSummary {
  id: string;
  name: string;
  adapter: string;
  running: boolean;
  sessions: number;
  provider: string | null;
  model: string | null;
}

export function botSummaries(deps: Rec): BotSummary[] {
  const opts = rec(deps['opts']);
  const snapshotsFn = (deps['snapshots'] ?? opts['snapshots']) as
    | (() => unknown[])
    | undefined;
  let rows: unknown[] = [];
  try {
    if (typeof snapshotsFn === 'function') rows = snapshotsFn() ?? [];
  } catch {
    rows = [];
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    // Fall back to the bot-control facade's narrow view when wired.
    const control = rec(deps['botControl'] ?? opts['botControl']);
    const list = control['list'];
    if (typeof list === 'function') {
      try {
        const listed = (list as () => unknown).call(control);
        if (Array.isArray(listed)) rows = listed;
      } catch {
        rows = [];
      }
    }
  }
  return rows.map((row) => {
    const bot = rec(row);
    return {
      id: str(bot['id']),
      name: str(bot['name']) || str(bot['id']),
      adapter: str(bot['adapter']) || 'discord',
      running: bot['running'] === true,
      sessions: typeof bot['sessions'] === 'number' ? bot['sessions'] : 0,
      provider: typeof bot['provider'] === 'string' ? bot['provider'] : null,
      model: typeof bot['model'] === 'string' ? bot['model'] : null,
    };
  }).filter((bot) => bot.id);
}

async function listAgentRuntimes(_ctx: V1Context): Promise<Result> {
  // No subagent executor is registered, so no runtime is available —
  // regardless of running bots (the main pipeline is not a subagent
  // runtime). The dashboard disables create/enable/save on an empty
  // list, which is the honest state; stored configs stay listable
  // and deletable above.
  return ok([]);
}

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/agent-configs', action: 'v1.agent-configs.list-agent-configs', permission: 'config.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => listAgentConfigs(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/agent-configs', action: 'v1.agent-configs.create-agent-config', permission: 'config.write', risk: 'impact', confirmation: true, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => createAgentConfig(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/agent-configs/{config_id}', action: 'v1.agent-configs.get-agent-config', permission: 'config.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => getAgentConfig(ctx),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/agent-configs/{config_id}', action: 'v1.agent-configs.update-agent-config', permission: 'config.write', risk: 'impact', confirmation: true, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => updateAgentConfig(ctx),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/agent-configs/{config_id}', action: 'v1.agent-configs.delete-agent-config', permission: 'config.write', risk: 'impact', confirmation: true, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => deleteAgentConfig(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/agent-runtimes', action: 'v1.agent-runtimes.list-agent-runtimes', permission: 'status.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => listAgentRuntimes(ctx),
  }),
];
