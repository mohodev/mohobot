/**
 * AstrBot `/api/v1/subagents/*` 域（4.28.0-beta.1 对照补齐）。
 *
 * AstrBot 的子代理模型是「一份 config 文档」：`main_enable` / `enable` /
 * `remove_main_duplicate_tools` / `agents[]`，外加 available-tools 工具
 * 目录。MohoBot 此前只有自有 agent-configs CRUD（多份记录），没有这组
 * 契约。本域把单文档持久化到与 agent-configs 相同的 SQLite KV
 * （`v1-subagents:config`），并把 `agents[]` 同步成 agent-configs 记录
 * （config_id `subagent-<name>`、config.source='subagents-config'），
 * 使既有子代理管理 UI 与 config 表单选择器能看到同一批子代理；反之
 * GET 时若单文档不存在，则从存量 agent-configs 记录派生 agents[]。
 *
 * 诚实性：MohoBot 没有子 Agent 执行器（见 agent-configs.ts），所以
 * config 两条路由标 `degraded`：落盘与同步是真的，响应带
 * `degraded:true, applied:false` 明示「已存、未运行」；available-tools
 * 返回真实工具目录（operator/builtin/MCP + 启停 policy），标 `real`。
 *
 * 密钥规则与 agent-configs 一致：credential 形状的键只保留
 * `${ENV_NAME}` 占位，明文落盘前丢弃、响应不回显。
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { NO_EXECUTOR_REASON, sanitizeAgentConfig } from './agent-configs.js';
import type { ConfigKv } from './config-store.js';
import { listAvailableTools } from './misc.js';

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
function bodyOf(ctx: V1Context): Rec {
  return rec((ctx as { body?: unknown }).body);
}
function depsOf(ctx: V1Context): Rec {
  return rec((ctx as { deps?: unknown }).deps);
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

const CONFIG_KEY = 'v1-subagents:config';
const AGENT_PREFIX = 'v1-agent-config:';
const SYNC_SOURCE = 'subagents-config';
const MAX_AGENTS = 100;

export interface SubagentConfigDoc {
  main_enable: boolean;
  enable: boolean;
  remove_main_duplicate_tools: boolean;
  agents: Rec[];
  updated_at: string | null;
}

function asKv(value: unknown): ConfigKv | undefined {
  const kv = rec(value) as Partial<ConfigKv>;
  return typeof kv.get === 'function' && typeof kv.save === 'function'
    && typeof kv.delete === 'function' && typeof kv.query === 'function'
    ? (value as ConfigKv)
    : undefined;
}

/** Same SQLite KV the config/agent-configs domains use. */
function kvOf(deps: Rec): ConfigKv | undefined {
  const opts = rec(deps['opts']);
  const config = rec(deps['config']);
  return asKv(deps['storage']) ?? asKv(opts['storage'])
    ?? asKv(config['storage']) ?? asKv(config['kv']) ?? asKv(deps['kv']);
}

function agentName(agent: Rec): string {
  return str(agent['name']) || str(agent['id']) || str(agent['agent_id']);
}

function normalizeDoc(value: unknown): SubagentConfigDoc {
  const doc = rec(value);
  const agents = Array.isArray(doc['agents'])
    ? doc['agents'].filter((a): a is Rec => Boolean(a) && typeof a === 'object' && !Array.isArray(a))
    : [];
  return {
    main_enable: doc['main_enable'] === true,
    enable: doc['enable'] === true,
    remove_main_duplicate_tools: doc['remove_main_duplicate_tools'] === true,
    agents: sanitizeAgentConfig(structuredClone(agents)) as Rec[],
    updated_at: typeof doc['updated_at'] === 'string' ? doc['updated_at'] : null,
  };
}

function view(doc: SubagentConfigDoc): Rec {
  return {
    ...doc,
    degraded: true,
    applied: false,
    degraded_reason: NO_EXECUTOR_REASON,
  };
}

/** Derive agents[] from stored agent-configs records (pre-existing UI data). */
async function deriveFromAgentConfigs(kv: ConfigKv): Promise<SubagentConfigDoc> {
  const rows = await kv.query<Rec>({ prefix: AGENT_PREFIX });
  const agents = rows
    .map((row) => row.value)
    .filter((r) => r && typeof r['config_id'] === 'string' && typeof r['name'] === 'string')
    .sort((a, b) => String(a['name']).localeCompare(String(b['name'])))
    .map((r) => {
      const config = rec(r['config']);
      return {
        name: r['name'],
        description: typeof r['description'] === 'string' ? r['description'] : '',
        enabled: r['enabled'] !== false,
        enable: r['enabled'] !== false,
        persona_id: str(rec(config['persona'])['persona_id']),
        provider_id: str(rec(config['model'])['provider_id']),
        tools: Array.isArray(config['tools']) ? config['tools'] : [],
        config_id: r['config_id'],
      } as Rec;
    });
  return {
    main_enable: false,
    enable: false,
    remove_main_duplicate_tools: false,
    agents,
    updated_at: null,
  };
}

async function loadDoc(kv: ConfigKv): Promise<SubagentConfigDoc> {
  const stored = await kv.get<unknown>(CONFIG_KEY);
  if (stored && typeof stored === 'object') return normalizeDoc(stored);
  return deriveFromAgentConfigs(kv);
}

/**
 * Mirror agents[] into agent-configs records so the existing subagent
 * UI / config-form selector sees the same set. Only records this sync
 * owns (config.source === SYNC_SOURCE) are created/updated/removed;
 * hand-made agent-configs are never touched.
 */
async function syncAgentConfigs(kv: ConfigKv, agents: Rec[]): Promise<void> {
  const rows = await kv.query<Rec>({ prefix: AGENT_PREFIX });
  const owned = new Map<string, Rec>();
  for (const row of rows) {
    const record = row.value;
    if (record && rec(record['config'])['source'] === SYNC_SOURCE
      && typeof record['config_id'] === 'string') {
      owned.set(record['config_id'] as string, record);
    }
  }
  const now = Date.now();
  const wanted = new Set<string>();
  for (const agent of agents) {
    const name = agentName(agent);
    const configId = `subagent-${name}`;
    wanted.add(configId);
    const existing = owned.get(configId);
    const enabled = agent['enabled'] !== false && agent['enable'] !== false;
    await kv.save(AGENT_PREFIX + configId, {
      config_id: configId,
      name,
      description: typeof agent['description'] === 'string' ? agent['description'].slice(0, 2000) : '',
      enabled,
      runtime: 'astrbot',
      config: sanitizeAgentConfig({
        source: SYNC_SOURCE,
        persona: { persona_id: str(agent['persona_id']) || str(rec(agent['persona'])['persona_id']) },
        model: { provider_id: str(agent['provider_id']) || str(rec(agent['model'])['provider_id']) },
        tools: Array.isArray(agent['tools']) ? agent['tools'] : [],
        system_prompt: typeof agent['system_prompt'] === 'string' ? agent['system_prompt'] : '',
      }) as Rec,
      created_at: typeof existing?.['created_at'] === 'number' ? existing['created_at'] : now,
      updated_at: now,
    });
  }
  for (const configId of owned.keys()) {
    if (!wanted.has(configId)) await kv.delete(AGENT_PREFIX + configId);
  }
}

async function getConfig(ctx: V1Context): Promise<Result> {
  const kv = kvOf(depsOf(ctx));
  if (!kv) return err(409, 'subagent config store unavailable: deps must provide storage (SQLite KV)');
  return ok(view(await loadDoc(kv)));
}

async function putConfig(ctx: V1Context): Promise<Result> {
  const kv = kvOf(depsOf(ctx));
  if (!kv) return err(409, 'subagent config store unavailable: deps must provide storage (SQLite KV)');
  const body = bodyOf(ctx);
  for (const field of ['main_enable', 'enable', 'remove_main_duplicate_tools'] as const) {
    if (body[field] !== undefined && body[field] !== null && typeof body[field] !== 'boolean') {
      return err(400, `${field} must be a boolean`);
    }
  }
  const current = await loadDoc(kv);
  let agents = current.agents;
  if (body['agents'] !== undefined && body['agents'] !== null) {
    if (!Array.isArray(body['agents'])) return err(400, 'agents must be an array');
    if (body['agents'].length > MAX_AGENTS) {
      return err(400, `too many agents: ${body['agents'].length} (max ${MAX_AGENTS})`);
    }
    const seen = new Set<string>();
    agents = [];
    for (const item of body['agents']) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return err(400, 'each agent must be an object');
      }
      const agent = item as Rec;
      const name = agentName(agent);
      if (!name) return err(400, 'each agent requires a name');
      if (name.length > 128) return err(400, 'agent name must be at most 128 characters');
      if (seen.has(name)) return err(400, `duplicate agent name: ${name}`);
      seen.add(name);
      agents.push({ ...agent, name });
    }
  }
  const doc: SubagentConfigDoc = {
    main_enable: typeof body['main_enable'] === 'boolean' ? body['main_enable'] : current.main_enable,
    enable: typeof body['enable'] === 'boolean' ? body['enable'] : current.enable,
    remove_main_duplicate_tools: typeof body['remove_main_duplicate_tools'] === 'boolean'
      ? body['remove_main_duplicate_tools']
      : current.remove_main_duplicate_tools,
    agents: sanitizeAgentConfig(structuredClone(agents)) as Rec[],
    updated_at: new Date().toISOString(),
  };
  await kv.save(CONFIG_KEY, doc);
  await syncAgentConfigs(kv, doc.agents);
  return ok(view(doc));
}

async function availableTools(ctx: V1Context): Promise<Result> {
  const tools = await listAvailableTools(ctx);
  return ok({
    tools: tools.map((tool) => ({
      id: tool.id,
      name: tool.name,
      description: tool['description'] ?? '',
      origin: tool.origin,
      origin_name: tool.origin_name,
      active: tool['active'] !== false,
      enabled: tool['active'] !== false,
      readonly: tool['readonly'] === true,
      permission: tool['permission'] ?? 'member',
      parameters: tool['parameters'] ?? { properties: {} },
    })),
    total: tools.length,
  });
}

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/subagents/config', action: 'v1.subagents.get-config', permission: 'config.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => getConfig(ctx),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/subagents/config', action: 'v1.subagents.update-config', permission: 'config.write', risk: 'impact', confirmation: true, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => putConfig(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/subagents/available-tools', action: 'v1.subagents.available-tools', permission: 'config.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => availableTools(ctx),
  }),
];
