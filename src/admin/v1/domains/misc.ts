/**
 * AstrBot `/api/v1` misc 收口域（第三波 26-30）：
 * config-routes / sessions 规则 / session-groups、cron/jobs、backups、
 * commands / tools、updates / changelogs / pip、trace、t2i，
 * 以及 plugins/page-bridge-sdk.js。
 *
 * 做真原则：
 * - cron 映射现有 TaskControlFacade（interval 任务 pause/resume/run）与
 *   FutureTaskStore（run_once / cron 下一次触发物化为 future task）。
 *   payload 类型：world.tick / discord.deliver / cron.prompt。AstrBot 式
 *   「到点发 prompt 给 session」（session umo + note，无 payload）映射为
 *   cron.prompt：到点走正式 MessagePipeline（作者非 bot manager、限流与
 *   session policy 全生效）；FriendMessage umo 无 DM channel 解析，409
 *   明说。recurring job 触发后由 CronRescheduler 自动续排下一次
 *   （in-process 与 Maritime pollOnce 两条路径，确定性 task id 防重复
 *   物化，删/停 job 停链），响应 `recurring_reschedule: true`。
 * - backups 真打包 data 目录白名单子目录为 zip（自带 manifest + sha256），
 *   存 `<dataDir>/backups/`；分片上传复用 files 域 FilesStore 会话。
 *   恢复要求 route dangerous+confirmation 且 body confirmed=true，
 *   校验 manifest/路径白名单/hash/CRC 后先自动生成恢复前备份再落盘；
 *   外来（无 mohobot manifest）zip 一律 can_import=false 拒绝导入。
 *   密钥文件（.env*、*.db、*.key 等）永不进备份包。自动备份是 cron
 *   payload `backup.auto`（默认无 job 即关，见 backups 段）；保留策略
 *   只删 manifest source=auto 的包，手动/pre-restore/上传永不自动删。
 * - commands/tools 列表接真实注册表（operator tools、builtin chat tools、
 *   admin 命令、MCP tools、可注入的 plugin commands）；启停/改名/别名/
 *   权限持久化到 SQLite KV（`v1-misc:commands-tools-policy`）且运行时
 *   真消费：pipeline `?` 分发逐条读 policy 校验触发词/启停/权限，
 *   chat tool 注册表物理移除禁用工具（多 bot 扇出，saved/applied 区分，
 *   同 MCP 先例），operator 工具经 pipeline `?op` 门 + 插件 live 快照
 *   双重校验。独立 ACP 进程不读该 policy，响应 note 明示。
 * - skills 已迁出到 domains/skills.ts（src/skills/ 真子系统）。
 * - config-routes / session 规则 / session-groups 持久化到 SQLite KV
 *   （`v1-misc:` 前缀）且运行时真消费（src/pipeline/session-policy.ts：
 *   profile 路由、id_blacklist、rate_limit、unique_session、
 *   provider_settings.enable、disabled_plugins/plugin_set），响应带
 *   `applied: true` 与 consumed/stored-only 字段清单；无法按会话强制的
 *   字段（default_provider_id 等）明示 stored-only。
 * - t2i 模板持久化到同一 KV，active 模板被 POST /t2i/render 与聊天
 *   管线（ai.t2i 长回复转图）真消费：纯 Node 把文本按模板呈现提示
 *   排版成 SVG（服务端无光栅化/字体依赖，PNG 结构化 422 明示
 *   SVG-only 不造假；dashboard 编辑器用浏览器 canvas 导出真 PNG）；
 *   format=html 返回消毒+变量替换后的预览 HTML。
 *   模板 markup 永不原样进 SVG，文本始终转义（见 media/t2i-render.ts）。
 * - updates/changelogs 已做真（见 updates.ts）：check 真查本地版本/git +
 *   配置 remote 的 ls-remote（缓存、失败如实报、has_update 不编造），
 *   releases/changelogs 读本地 tag/CHANGELOG/git log，progress 合并
 *   update 锁与任务记录；apply 默认 409 拒绝，运维 opt-in
 *   （MOHO_ALLOW_DASHBOARD_UPDATE=1）+ confirmed 后才以 detached
 *   子进程跑宿主护栏脚本（不自动重启）；pip 无 Python 消费者保持拒绝。
 * - trace 接 trace-store（独立 SQLite `<dataDir>/trace/trace.db`）：
 *   chat-runs / maritime 完成与失败处记录脱敏摘要（内容只记长度+哈希），
 *   history 分页/筛选、detail、settings 开关与保留策略真实生效。
 *
 * deps 形状与现有 AdminApiRouterDeps 对齐（deps.opts.* / deps.futureTasks），
 * 同时容忍扁平形状。handler 返回自带 envelope 的 { status, body }，
 * binary 返回 { status, body: Buffer, headers }，transport 不得二次包装。
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

import { defineRoute, type V1Context, type V1Method, type V1Route } from '../registry.js';
import type { AdminPermission } from '../../rbac.js';
import { ADMIN_COMMAND_ALIASES } from '../../../pipeline/command-tokens.js';
import { listOperatorToolDescriptors } from '../../../operator/tools.js';
import type { FutureTask, FutureTaskStore } from '../../../tasks/future-task.js';
import {
  CronExpressionError,
  nextCronRun as nextCronRunCore,
  scheduleCronOccurrence,
} from '../../../tasks/cron-schedule.js';
import {
  routingKeysForUmo,
  SESSION_POLICY_CONSUMED_FIELDS,
  SESSION_POLICY_STORED_ONLY_FIELDS,
} from '../../../pipeline/session-policy.js';
import type { TaskControlFacade } from '../../task-control.js';
import { FilesStore, FilesStoreError } from './files-store.js';
import { resolveConfigStore } from './config-store.js';
import { renderT2iSvg, substituteTemplate, T2I_BASE_TEMPLATE, T2I_CAPABILITIES } from '../../../media/t2i-render.js';
import {
  resolveTraceStore, TraceStoreError, type TraceStore,
} from './trace-store.js';
import { resolveDataDir } from '../../../core/data-dir.js';
import {
  applyUpdate,
  checkForUpdates,
  getChangelog as getUpdateChangelog,
  listChangelogs as listUpdateChangelogs,
  listReleases as listUpdateReleases,
  pipInstallRefusal,
  updateProgress as readUpdateProgress,
  type UpdatesDeps,
} from './updates.js';
import {
  emptyToolCommandPolicy,
  normalizeToolCommandPolicy,
  setLiveToolCommandPolicy,
  TOOL_COMMAND_POLICY_KEY,
  toolPolicyKey,
  type CommandPermission,
  type ToolCommandPolicy,
} from '../../../pipeline/tool-command-policy.js';

/* ------------------------------------------------------------------ types */

export interface MiscKv {
  get<T>(key: string): Promise<T | undefined>;
  save<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  query<T>(filter: { prefix?: string; limit?: number; offset?: number }): Promise<Array<{ key: string; value: T }>>;
  compareAndSet?<T>(key: string, expected: T | undefined, value: T): Promise<boolean>;
}

export interface MiscMcpPort {
  tools(): Array<{ server: string; name: string; description?: string; inputSchema?: Record<string, unknown> }>;
}

export interface ToolCommandPolicyCapabilityResult {
  applied: boolean;
  bots: Array<{ botId: string; refreshed: boolean; error?: string }>;
}
export type ToolCommandPolicyCapability = (
  policy: ToolCommandPolicy,
) => Promise<ToolCommandPolicyCapabilityResult>;

export interface MiscDeps {
  opts?: {
    rootDir?: string;
    dataDir?: string;
    storage?: MiscKv;
    snapshots?: () => Array<{ id: string }>;
    taskControl?: TaskControlFacade;
    mcp?: MiscMcpPort;
    updates?: UpdatesDeps;
    /** 可选注入：备份目录可用空间（字节），缺省 statfs 实测。 */
    freeSpaceBytes?: () => number;
    applyToolCommandPolicy?: ToolCommandPolicyCapability;
  };
  rootDir?: string;
  dataDir?: string;
  storage?: MiscKv;
  snapshots?: () => Array<{ id: string }>;
  taskControl?: TaskControlFacade;
  mcp?: MiscMcpPort;
  updates?: UpdatesDeps;
  futureTasks?: FutureTaskStore;
  freeSpaceBytes?: () => number;
  filesStore?: FilesStore;
  files?: FilesStore;
  /** 可选注入：trace store（缺省按 dataDir 解析，与记录点共享缓存实例）。 */
  traceStore?: TraceStore;
  /**
   * 可选注入：commands/tools policy 多 bot 扇出（每 bot 注册表 live 应用）。
   * 缺席 = 工具启停/权限只 saved、需重启生效（applied:false 明示）；
   * 命令侧由 pipeline 逐条读 KV，始终 live。
   */
  applyToolCommandPolicy?: ToolCommandPolicyCapability;
  /** 可选注入：插件命令注册表（接线层若能拿到 PluginManager.commands()）。 */
  pluginCommands?:
    | Array<{ pluginId: string; name: string; description?: string }>
    | (() => Array<{ pluginId: string; name: string; description?: string }>);
}

type Result = { status: number; body: unknown; headers?: Record<string, string> };
type Rec = Record<string, unknown>;

class MiscError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Optional machine-readable detail merged into the error body's data. */
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'MiscError';
  }
}
function bad(message: string): MiscError { return new MiscError(400, message); }
function notFound(message: string): MiscError { return new MiscError(404, message); }
function conflict(message: string): MiscError { return new MiscError(409, message); }
function degraded(message: string): MiscError { return new MiscError(409, `degraded: ${message}`); }

function ok(data: unknown, status = 200): Result {
  return { status, body: { status: 'ok', data } };
}
function err(status: number, message: string, data: Record<string, unknown> = {}): Result {
  return { status, body: { status: 'error', message, data } };
}
function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
function strArray(value: unknown, cap = 1000): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const s = str(item);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= cap) break;
  }
  return out;
}
function queryOf(ctx: V1Context): Rec {
  const q = (ctx as { query?: unknown }).query;
  if (q instanceof URLSearchParams) return Object.fromEntries(q.entries());
  return rec(q);
}
function bodyOf(ctx: V1Context): Rec {
  return rec((ctx as { body?: unknown }).body);
}
function paramsOf(ctx: V1Context): Rec {
  return rec((ctx as { params?: unknown }).params);
}
function depsOf(ctx: V1Context): MiscDeps {
  return rec((ctx as { deps?: unknown }).deps) as MiscDeps;
}
function principalId(ctx: V1Context): string {
  const principal = rec((ctx as { principal?: unknown }).principal);
  return str(principal['id']) || 'admin';
}
function rootDirOf(deps: MiscDeps): string {
  return deps.opts?.rootDir ?? deps.rootDir ?? process.env['MOHO_ROOT'] ?? process.cwd();
}
function dataDirOf(deps: MiscDeps): string {
  // Explicit > MOHO_DATA_DIR (relative to APP_ROOT, not cwd) > <root>/data.
  return resolveDataDir({ dataDir: deps.opts?.dataDir ?? deps.dataDir, rootDir: rootDirOf(deps) });
}
function storageOf(deps: MiscDeps): MiscKv | undefined {
  return deps.opts?.storage ?? deps.storage;
}
function requireStorage(deps: MiscDeps): MiscKv {
  const storage = storageOf(deps);
  if (!storage) throw conflict('storage unavailable: deps must provide SQLite KV storage');
  return storage;
}
function snapshotsOf(deps: MiscDeps): Array<{ id: string }> {
  const fn = deps.opts?.snapshots ?? deps.snapshots;
  try { return fn ? fn() : []; } catch { return []; }
}

function guard(handler: (ctx: V1Context) => Promise<Result> | Result) {
  return async (ctx: V1Context): Promise<Result> => {
    try {
      return await handler(ctx);
    } catch (error) {
      if (error instanceof MiscError) return err(error.status, error.message, error.data);
      if (error instanceof FilesStoreError) return err(error.status, error.message);
      throw error;
    }
  };
}

/* ------------------------------------------------------------- KV helpers */

const KV = 'v1-misc:';
function kvKey(kind: string, id: string): string {
  return `${KV}${kind}:${encodeURIComponent(id)}`;
}
async function kvGet<T>(storage: MiscKv, key: string): Promise<T | undefined> {
  const value = await storage.get<T>(key);
  return value ?? undefined;
}
async function kvList<T>(storage: MiscKv, kind: string): Promise<T[]> {
  const rows = await storage.query<T>({ prefix: `${KV}${kind}:`, limit: 10_000 });
  return rows.map((row) => row.value).filter((v) => v && typeof v === 'object');
}

/* --------------------------------------------------------------- versions */

function readPackageVersion(file: string): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Rec;
    return typeof parsed['version'] === 'string' && parsed['version'] ? parsed['version'] : undefined;
  } catch {
    return undefined;
  }
}
export function miscVersion(rootDir?: string): string {
  const candidates: string[] = [];
  if (rootDir) candidates.push(path.join(rootDir, 'package.json'));
  candidates.push(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'package.json'));
  for (const candidate of candidates) {
    const version = readPackageVersion(candidate);
    if (version) return version;
  }
  return '0.0.0-unknown';
}

/* ------------------------------------------- config-routes / session 规则 */

interface ConfigRoutesRecord { routing: Record<string, string>; updated_at: string }
interface SessionRuleRecord {
  umo: string;
  profile_id: string | null;
  user_alias: string;
  rules: Record<string, unknown>;
  updated_at: string;
}
interface SessionGroupRecord {
  id: string;
  name: string;
  umos: string[];
  /** Default config profile for member umos (below route/rule precedence). */
  profile_id?: string | null;
  /** Group-level rules; `config_overrides` is consumed at runtime. */
  rules?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

const APPLIED = {
  applied: true,
  degraded: false,
  consumed_fields: SESSION_POLICY_CONSUMED_FIELDS,
  stored_only_fields: SESSION_POLICY_STORED_ONLY_FIELDS,
  note: 'consumed at runtime by the message pipeline (session-policy); stored_only_fields are persisted but not enforceable per session',
} as const;

async function loadRouting(storage: MiscKv): Promise<Record<string, string>> {
  const record = await kvGet<ConfigRoutesRecord>(storage, `${KV}config-routes`);
  return record && typeof record.routing === 'object' ? { ...record.routing } : {};
}
async function saveRouting(storage: MiscKv, routing: Record<string, string>): Promise<void> {
  await storage.save(`${KV}config-routes`, { routing, updated_at: new Date().toISOString() });
}
async function assertProfileExists(ctx: V1Context, configId: string): Promise<void> {
  if (configId === 'default') return;
  try {
    const store = resolveConfigStore(depsOf(ctx));
    const profile = await store.getProfile(configId);
    if (!profile) throw bad(`config profile not found: ${configId}`);
  } catch (error) {
    if (error instanceof MiscError) throw error;
    // config 域不可用时不阻断路由落盘（接线层补齐后校验自动生效）。
  }
}
function validateRouting(value: unknown): Record<string, string> {
  const routing = rec(value);
  const out: Record<string, string> = {};
  for (const [umo, configId] of Object.entries(routing)) {
    if (!umo || umo.length > 512) throw bad('invalid routing key (umo)');
    if (typeof configId !== 'string' || !configId.trim() || configId.length > 128) {
      throw bad(`invalid config_id for route ${umo}`);
    }
    out[umo] = configId.trim();
  }
  if (Object.keys(out).length > 5000) throw bad('too many config routes');
  return out;
}

async function listConfigRoutes(ctx: V1Context): Promise<Result> {
  const storage = storageOf(depsOf(ctx));
  const routing = storage ? await loadRouting(storage) : {};
  return ok({ routing, ...APPLIED });
}
async function replaceConfigRoutes(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const routing = validateRouting(bodyOf(ctx)['routing']);
  for (const configId of new Set(Object.values(routing))) await assertProfileExists(ctx, configId);
  await saveRouting(storage, routing);
  return ok({ routing, ...APPLIED });
}
async function upsertConfigRoute(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const umo = str(paramsOf(ctx)['umo']);
  if (!umo || umo.length > 512) throw bad('invalid umo');
  const configId = str(bodyOf(ctx)['config_id']);
  if (!configId) throw bad('config_id is required');
  await assertProfileExists(ctx, configId);
  const routing = await loadRouting(storage);
  if (configId === 'default') delete routing[umo];
  else routing[umo] = configId;
  await saveRouting(storage, routing);
  return ok({ umo, config_id: configId, routing, ...APPLIED });
}
async function deleteConfigRoute(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const umo = str(paramsOf(ctx)['umo']);
  const routing = await loadRouting(storage);
  const existed = umo in routing;
  delete routing[umo];
  await saveRouting(storage, routing);
  return ok({ umo, deleted: existed, routing, ...APPLIED });
}

/* session 规则 */

function ruleView(record: SessionRuleRecord): Rec {
  return {
    umo: record.umo,
    profile_id: record.profile_id,
    user_alias: record.user_alias,
    display_name: record.user_alias || record.umo,
    rules: record.rules,
    overrides: rec(record.rules['config_overrides']),
    updated_at: record.updated_at,
  };
}
async function loadRule(storage: MiscKv, umo: string): Promise<SessionRuleRecord | undefined> {
  return kvGet<SessionRuleRecord>(storage, kvKey('session-rule', umo));
}
function flattenConfig(value: unknown, prefix = '', out: Record<string, unknown> = {}, depth = 0): Record<string, unknown> {
  if (depth > 6 || Object.keys(out).length > 500) return out;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value as Rec)) {
      flattenConfig(child, prefix ? `${prefix}.${key}` : key, out, depth + 1);
    }
  } else if (prefix) {
    out[prefix] = value;
  }
  return out;
}
async function sessionOverridesDetail(ctx: V1Context, umo: string, previewProfileId?: string): Promise<Rec> {
  const deps = depsOf(ctx);
  const storage = storageOf(deps);
  const rule = storage ? await loadRule(storage, umo) : undefined;
  const routing = storage ? await loadRouting(storage) : {};
  const routedId = routingKeysForUmo(umo).map((k) => routing[k]).find((v) => typeof v === 'string' && v);
  const groups = storage ? await kvList<SessionGroupRecord>(storage, 'session-group') : [];
  const group = groups.find((g) => Array.isArray(g.umos) && g.umos.includes(umo));
  const profileId = previewProfileId !== undefined
    ? previewProfileId
    : (rule?.profile_id ?? routedId ?? group?.profile_id ?? '');
  let profiles: Rec[] = [];
  let inherited: Record<string, unknown> = {};
  let routingProfile: Rec | null = null;
  try {
    const store = resolveConfigStore(deps);
    const list = await store.listProfiles();
    profiles = list.map((p) => ({ id: p.id, conf_id: p.id, name: p.name }));
    const effective = profileId || 'default';
    const profile = await store.getProfile(effective);
    if (profile) inherited = flattenConfig(profile.config);
    const routed = routedId ? await store.getProfile(routedId) : undefined;
    if (routed) routingProfile = { id: routed.id, name: routed.name };
  } catch {
    // config 域未接线时 profiles/inherited 为空，不编造。
  }
  return {
    umo,
    display_name: rule?.user_alias || umo,
    user_alias: rule?.user_alias ?? '',
    profile_id: profileId,
    routing_profile: routingProfile,
    profiles,
    overrides: rec(rule?.rules['config_overrides']),
    inherited,
    ...APPLIED,
  };
}
async function listSessionRules(ctx: V1Context): Promise<Result> {
  const storage = storageOf(depsOf(ctx));
  const query = queryOf(ctx);
  const page = Math.max(1, Math.trunc(Number(query['page'])) || 1);
  const pageSize = Math.min(500, Math.max(1, Math.trunc(Number(query['page_size'])) || 100));
  const search = str(query['search']).toLowerCase();
  let rules = storage ? await kvList<SessionRuleRecord>(storage, 'session-rule') : [];
  rules = rules.filter((r) => typeof r.umo === 'string');
  if (search) {
    rules = rules.filter((r) => r.umo.toLowerCase().includes(search)
      || (r.user_alias ?? '').toLowerCase().includes(search));
  }
  rules.sort((a, b) => a.umo.localeCompare(b.umo));
  const total = rules.length;
  const items = rules.slice((page - 1) * pageSize, page * pageSize).map(ruleView);
  return ok({ rules: items, items, total, page, page_size: pageSize, ...APPLIED });
}
async function upsertSessionRule(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const body = bodyOf(ctx);
  const umo = str(body['umo']);
  const ruleKey = str(body['rule_key']);
  if (!umo || umo.length > 512) throw bad('umo is required');
  if (!ruleKey || ruleKey.length > 128) throw bad('rule_key is required');
  const existing = await loadRule(storage, umo);
  const record: SessionRuleRecord = existing ?? {
    umo, profile_id: null, user_alias: '', rules: {}, updated_at: '',
  };
  if (body['rule_value'] !== undefined) {
    if (ruleKey === 'config_overrides' && (typeof body['rule_value'] !== 'object' || body['rule_value'] === null || Array.isArray(body['rule_value']))) {
      throw bad('config_overrides rule_value must be an object');
    }
    record.rules = { ...record.rules, [ruleKey]: body['rule_value'] };
  }
  if ('profile_id' in body) {
    const profileId = body['profile_id'];
    if (profileId !== null && typeof profileId !== 'string') throw bad('profile_id must be a string or null');
    if (typeof profileId === 'string' && profileId) await assertProfileExists(ctx, profileId);
    record.profile_id = profileId === '' ? null : profileId;
  }
  if (typeof body['user_alias'] === 'string') record.user_alias = body['user_alias'].slice(0, 128);
  record.updated_at = new Date().toISOString();
  await storage.save(kvKey('session-rule', umo), record);
  return ok(await sessionOverridesDetail(ctx, umo));
}
async function deleteSessionRules(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const body = bodyOf(ctx);
  let umos = strArray(body['umos']);
  if (str(body['umo'])) umos = [str(body['umo'])];
  const scope = str(body['scope']);
  if (scope === 'all') {
    umos = (await kvList<SessionRuleRecord>(storage, 'session-rule')).map((r) => r.umo);
  } else if (scope === 'custom_group') {
    const group = await kvGet<SessionGroupRecord>(storage, kvKey('session-group', str(body['group_id'])));
    if (!group) throw notFound('session group not found');
    umos = group.umos;
  } else if (scope === 'group' || scope === 'private') {
    const all = await kvList<SessionRuleRecord>(storage, 'session-rule');
    umos = all.map((r) => r.umo).filter((umo) => scope === 'group'
      ? umo.includes(':GroupMessage:') : !umo.includes(':GroupMessage:'));
  }
  if (umos.length === 0) throw bad('umo/umos/scope is required');
  const ruleKey = str(body['rule_key']);
  let deleted = 0;
  for (const umo of umos) {
    const record = await loadRule(storage, umo);
    if (!record) continue;
    if (ruleKey === 'config_binding') {
      await storage.delete(kvKey('session-rule', umo));
      deleted += 1;
    } else {
      const key = ruleKey || 'config_overrides';
      if (!(key in record.rules)) continue;
      const rules = { ...record.rules };
      delete rules[key];
      record.rules = rules;
      record.updated_at = new Date().toISOString();
      if (Object.keys(rules).length === 0 && !record.profile_id && !record.user_alias) {
        await storage.delete(kvKey('session-rule', umo));
      } else {
        await storage.save(kvKey('session-rule', umo), record);
      }
      deleted += 1;
    }
  }
  return ok({ deleted, umos, ...APPLIED });
}

/* active umos / senders：接真实 session KV（session:<botId>:<channelId>[:<userId>]） */

interface SessionKeyInfo { umo: string; platform: string; sender_id: string; channel_id: string; session_key: string }
async function sessionKeys(storage: MiscKv): Promise<SessionKeyInfo[]> {
  const rows = await storage.query<unknown>({ prefix: 'session:', limit: 10_000 });
  const out: SessionKeyInfo[] = [];
  for (const row of rows) {
    const parts = row.key.split(':');
    if (parts.length < 3) continue;
    const botId = parts[1] ?? '';
    const channelId = parts[2] ?? '';
    const userId = parts.slice(3).join(':');
    out.push({
      umo: userId ? `${botId}:FriendMessage:${userId}` : `${botId}:GroupMessage:${channelId}`,
      platform: botId,
      sender_id: userId,
      channel_id: channelId,
      session_key: row.key,
    });
  }
  return out;
}
async function listActiveUmos(ctx: V1Context): Promise<Result> {
  const storage = storageOf(depsOf(ctx));
  const platformId = str(queryOf(ctx)['platform_id']);
  let infos = storage ? await sessionKeys(storage) : [];
  if (platformId) infos = infos.filter((i) => i.platform === platformId);
  const seen = new Map<string, SessionKeyInfo>();
  for (const info of infos) if (!seen.has(info.umo)) seen.set(info.umo, info);
  const umoInfos = [...seen.values()].map((info) => ({
    umo: info.umo,
    platform: info.platform,
    display_name: info.umo,
    auto_name: info.umo,
    user_alias: '',
    session_key: info.session_key,
  }));
  return ok({ umos: umoInfos.map((i) => i.umo), umo_infos: umoInfos, total: umoInfos.length });
}
async function listSessionSenders(ctx: V1Context): Promise<Result> {
  const storage = storageOf(depsOf(ctx));
  const query = queryOf(ctx);
  const search = str(query['search']).toLowerCase();
  const limit = Math.min(500, Math.max(1, Math.trunc(Number(query['limit'])) || 100));
  const page = Math.max(1, Math.trunc(Number(query['page'])) || 1);
  const infos = storage ? await sessionKeys(storage) : [];
  const bySender = new Map<string, Rec>();
  for (const info of infos) {
    if (!info.sender_id) continue;
    const key = `${info.platform}:${info.sender_id}`;
    if (!bySender.has(key)) {
      bySender.set(key, {
        umo: info.umo,
        sender_id: info.sender_id,
        sender_name: info.sender_id,
        platform: info.platform,
        display_name: info.sender_id,
      });
    }
  }
  let senders = [...bySender.values()];
  if (search) {
    senders = senders.filter((s) => String(s['sender_id']).toLowerCase().includes(search)
      || String(s['umo']).toLowerCase().includes(search));
  }
  const total = senders.length;
  const items = senders.slice((page - 1) * limit, page * limit);
  return ok({ senders: items, total, page, has_more: page * limit < total });
}

/* session-groups */

function groupView(record: SessionGroupRecord): Rec {
  return {
    id: record.id,
    group_id: record.id,
    name: record.name,
    umos: record.umos,
    profile_id: record.profile_id ?? null,
    rules: record.rules ?? {},
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}
async function applyGroupFields(ctx: V1Context, record: SessionGroupRecord, body: Rec): Promise<void> {
  if ('profile_id' in body) {
    const profileId = body['profile_id'];
    if (profileId !== null && typeof profileId !== 'string') throw bad('profile_id must be a string or null');
    if (typeof profileId === 'string' && profileId) await assertProfileExists(ctx, profileId);
    record.profile_id = profileId === '' ? null : profileId;
  }
  if ('rules' in body) {
    if (!body['rules'] || typeof body['rules'] !== 'object' || Array.isArray(body['rules'])) {
      throw bad('rules must be an object');
    }
    record.rules = body['rules'] as Record<string, unknown>;
  }
  if ('config_overrides' in body) {
    const overrides = body['config_overrides'];
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw bad('config_overrides must be an object');
    }
    record.rules = { ...(record.rules ?? {}), config_overrides: overrides };
  }
}
async function listSessionGroups(ctx: V1Context): Promise<Result> {
  const storage = storageOf(depsOf(ctx));
  const groups = storage ? await kvList<SessionGroupRecord>(storage, 'session-group') : [];
  groups.sort((a, b) => a.name.localeCompare(b.name));
  return ok({ groups: groups.map(groupView), total: groups.length, ...APPLIED });
}
async function createSessionGroup(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const body = bodyOf(ctx);
  const name = str(body['name']);
  if (!name || name.length > 128) throw bad('name is required');
  const now = new Date().toISOString();
  const record: SessionGroupRecord = {
    id: randomUUID(), name, umos: strArray(body['umos']), profile_id: null, rules: {},
    created_at: now, updated_at: now,
  };
  await applyGroupFields(ctx, record, body);
  await storage.save(kvKey('session-group', record.id), record);
  return ok({ ...groupView(record), ...APPLIED }, 201);
}
async function updateSessionGroup(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const id = str(paramsOf(ctx)['group_id']);
  const record = await kvGet<SessionGroupRecord>(storage, kvKey('session-group', id));
  if (!record) throw notFound('session group not found');
  const body = bodyOf(ctx);
  if (typeof body['name'] === 'string') {
    if (!str(body['name'])) throw bad('name must not be empty');
    record.name = str(body['name']).slice(0, 128);
  }
  if (Array.isArray(body['umos'])) record.umos = strArray(body['umos']);
  for (const umo of strArray(body['add_umos'])) {
    if (!record.umos.includes(umo)) record.umos.push(umo);
  }
  const remove = new Set(strArray(body['remove_umos']));
  if (remove.size) record.umos = record.umos.filter((umo) => !remove.has(umo));
  await applyGroupFields(ctx, record, body);
  record.updated_at = new Date().toISOString();
  await storage.save(kvKey('session-group', id), record);
  return ok({ ...groupView(record), ...APPLIED });
}
async function deleteSessionGroup(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const id = str(paramsOf(ctx)['group_id']);
  const record = await kvGet<SessionGroupRecord>(storage, kvKey('session-group', id));
  if (!record) throw notFound('session group not found');
  await storage.delete(kvKey('session-group', id));
  return ok({ id, deleted: true, ...APPLIED });
}

/* ------------------------------------------------------------------- cron */

interface CronJobRecord {
  id: string;
  name: string;
  cron_expression: string | null;
  timezone: string;
  session: string;
  note: string;
  description: string;
  persona_id: string;
  provider_id: string;
  enabled: boolean;
  run_once: boolean;
  run_at: string | null;
  payload: Record<string, unknown>;
  /** 旧 future/schedule 的 maxRetries 透传（缺省走 FutureTaskStore 默认 3）。 */
  max_retries?: number;
  future_task_id: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
}

const SUPPORTED_CRON_PAYLOADS = ['world.tick', 'discord.deliver', 'cron.prompt', 'backup.auto'] as const;

/** Shared cron engine (src/tasks/cron-schedule.ts); domain errors are 400. */
export function nextCronRun(expression: string, timezone: string, fromMs: number): number {
  try {
    return nextCronRunCore(expression, timezone, fromMs);
  } catch (error) {
    if (error instanceof CronExpressionError) throw bad(error.message);
    throw error;
  }
}

function validateCronPayload(ctx: V1Context, body: Rec): Record<string, unknown> {
  const payload = { ...rec(body['payload']) };
  let type = str(payload['type']) || str(body['task_type']) || str(body['type']);
  // AstrBot shape: session umo + note, no payload. Map to cron.prompt;
  // the prompt runs through the formal pipeline at fire time.
  const session = str(body['session']) || str(payload['session']);
  if ((!type || type === 'cron') && session && (str(body['note']) || str(payload['prompt']))) type = 'cron.prompt';
  if (!(SUPPORTED_CRON_PAYLOADS as readonly string[]).includes(type)) {
    throw degraded(
      `cron job payload type "${type || '(none)'}" has no executor in MohoBot; `
      + `supported payload types: ${SUPPORTED_CRON_PAYLOADS.join(', ')}`,
    );
  }
  payload['type'] = type;
  if (type === 'backup.auto') {
    // System auto-backup job: no bot/channel. Optional per-job retention
    // overrides; absent fields fall back to env/default policy.
    const out: Record<string, unknown> = { type };
    const retainCount = payload['retain_count'] ?? body['retain_count'];
    if (retainCount !== undefined) {
      if (!Number.isInteger(retainCount) || (retainCount as number) < 1 || (retainCount as number) > 100) {
        throw bad('payload.retain_count must be an integer between 1 and 100');
      }
      out['retain_count'] = retainCount;
    }
    const retainBytes = payload['retain_max_bytes'] ?? body['retain_max_bytes'];
    if (retainBytes !== undefined) {
      if (!Number.isInteger(retainBytes) || (retainBytes as number) < 0
        || (retainBytes as number) > 64 * 1024 * 1024 * 1024) {
        throw bad('payload.retain_max_bytes must be an integer between 0 (no cap) and 64GiB');
      }
      out['retain_max_bytes'] = retainBytes;
    }
    return out;
  }
  let botId = str(payload['botId']) || str(payload['bot_id']);
  let channelId = str(payload['channelId']) || str(payload['channel_id']);
  if (type === 'cron.prompt' && session && (!botId || !channelId)) {
    const parts = session.split(':');
    const [head, kind, target] = [parts[0] ?? '', parts[1] ?? '', parts.slice(2).join(':')];
    if (kind === 'FriendMessage') {
      throw degraded(
        'cron prompt jobs to a FriendMessage session are not supported: '
        + 'MohoBot has no DM channel resolution for a user id; use a GroupMessage session or payload.channelId',
      );
    }
    if (kind !== 'GroupMessage' || !target) throw bad('session must be a umo like <botId>:GroupMessage:<channelId>');
    botId = botId || head;
    channelId = channelId || target;
  }
  if (!botId) throw bad('payload.botId is required');
  const bots = snapshotsOf(depsOf(ctx));
  if (bots.length > 0 && !bots.some((b) => b.id === botId)) throw notFound(`bot not found: ${botId}`);
  if (type === 'world.tick') {
    return { type, botId };
  }
  if (type === 'cron.prompt') {
    const prompt = typeof payload['prompt'] === 'string' ? payload['prompt'] : str(body['note']);
    if (!/^\d{1,32}$/.test(channelId)) throw bad('payload.channelId must be a numeric Discord channel id');
    if (!prompt || prompt.length > 2000) throw bad('payload.prompt (or note) is required, max 2000 chars');
    return { type, botId, channelId, prompt };
  }
  const content = typeof payload['content'] === 'string' ? payload['content'] : str(body['note']);
  if (!/^\d{1,32}$/.test(channelId)) throw bad('payload.channelId must be a numeric Discord channel id');
  if (!content || content.length > 2000) throw bad('payload.content (or note) is required, max 2000 chars');
  const dedupeKey = str(payload['dedupeKey']) || `cron:${randomUUID()}`;
  if (!/^[\w:.\-]{1,160}$/.test(dedupeKey)) throw bad('invalid payload.dedupeKey');
  return { type, botId, channelId, dedupeKey, content };
}

function futureTasksOf(deps: MiscDeps): FutureTaskStore | undefined {
  return deps.futureTasks;
}
async function scheduleCronFuture(
  ctx: V1Context, record: CronJobRecord, scheduledAtMs: number,
  opts: { occurrence?: boolean } = {},
): Promise<string> {
  const store = futureTasksOf(depsOf(ctx));
  if (!store) throw conflict('future task store unavailable: deps.futureTasks is required to schedule cron jobs');
  if (opts.occurrence) {
    // Deterministic id + cronJobId: the runner advances the recurring
    // chain when this task settles, and duplicate materialisation of
    // the same occurrence collides instead of duplicating.
    return scheduleCronOccurrence(store, record, scheduledAtMs, principalId(ctx));
  }
  // Manual "run now": no cronJobId, so it never forks the recurring chain.
  const { type, ...payload } = record.payload;
  if (type === 'discord.deliver' && typeof payload['dedupeKey'] === 'string') {
    payload['dedupeKey'] = `${payload['dedupeKey'].slice(0, 120)}:${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  }
  const task = await store.schedule({
    type: String(type),
    payload: payload as Record<string, unknown>,
    scheduledAt: scheduledAtMs,
    ...(type === 'cron.prompt' || type === 'backup.auto' ? { timeoutMs: 120_000 } : {}),
    ...(record.max_retries !== undefined ? { maxRetries: record.max_retries } : {}),
    owner: principalId(ctx),
  });
  return task.id;
}
async function cancelFuture(ctx: V1Context, taskId: string | null): Promise<void> {
  if (!taskId) return;
  const deps = depsOf(ctx);
  const store = futureTasksOf(deps);
  const storage = storageOf(deps);
  if (storage) {
    const task = await kvGet<FutureTask>(storage, `future-task:${taskId}`);
    if (task && task.status === 'pending') {
      await storage.delete(`future-task:${taskId}`);
      return;
    }
    if (task) return; // 已 claim/完成，不动
  }
  if (store) {
    const task = await store.get(taskId).catch(() => undefined);
    if (task && task.status === 'pending') await store.expire(taskId);
  }
}
function cronNextMs(record: CronJobRecord, fromMs = Date.now()): number {
  if (record.run_once || !record.cron_expression) {
    const at = record.run_at ? Date.parse(record.run_at) : NaN;
    if (!Number.isFinite(at)) throw bad('run_at is required for run_once cron jobs');
    return at;
  }
  return nextCronRun(record.cron_expression, record.timezone, fromMs);
}
async function armCronJob(ctx: V1Context, record: CronJobRecord): Promise<void> {
  if (!record.enabled) {
    record.future_task_id = null;
    record.next_run_at = null;
    return;
  }
  const nextMs = cronNextMs(record);
  record.future_task_id = await scheduleCronFuture(ctx, record, nextMs, { occurrence: !record.run_once });
  record.next_run_at = new Date(nextMs).toISOString();
}
function cronJobView(record: CronJobRecord): Rec {
  return {
    id: record.id,
    job_id: record.id,
    name: record.name,
    type: 'cron',
    cron_expression: record.cron_expression,
    timezone: record.timezone,
    session: record.session,
    note: record.note,
    description: record.description,
    persona_id: record.persona_id,
    provider_id: record.provider_id,
    enabled: record.enabled,
    run_once: record.run_once,
    run_at: record.run_at,
    payload: record.payload,
    max_retries: record.max_retries ?? null,
    future_task_id: record.future_task_id,
    next_run_at: record.next_run_at,
    next_run_time: record.next_run_at,
    last_run_at: record.last_run_at,
    last_run_time: record.last_run_at,
    status: record.enabled ? 'scheduled' : 'paused',
    recurring_reschedule: !record.run_once,
    stored_only_fields: [
      ...(record.persona_id ? ['persona_id'] : []),
      ...(record.provider_id ? ['provider_id'] : []),
    ],
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}
function intervalJobView(task: Rec): Rec {
  const paused = task['paused'] === true;
  return {
    id: `interval:${String(task['id'])}`,
    job_id: `interval:${String(task['id'])}`,
    name: String(task['controlName'] ?? task['name'] ?? ''),
    type: 'interval',
    cron_expression: null,
    enabled: !paused,
    run_once: false,
    status: String(task['state'] ?? (paused ? 'paused' : 'pending')),
    runs: task['runs'] ?? 0,
    errors: task['errors'] ?? 0,
    last_error: task['lastError'] ?? null,
    history: task['history'] ?? [],
    system: true,
  };
}
function futureJobView(task: FutureTask): Rec {
  return {
    id: `future:${task.id}`,
    job_id: `future:${task.id}`,
    name: task.type,
    type: task.type,
    cron_expression: null,
    enabled: task.status === 'pending',
    run_once: true,
    run_at: new Date(task.scheduledAt).toISOString(),
    next_run_at: task.status === 'pending' ? new Date(task.scheduledAt).toISOString() : null,
    next_run_time: task.status === 'pending' ? new Date(task.scheduledAt).toISOString() : null,
    payload: { type: task.type, ...task.payload },
    status: task.status,
    owner: task.owner,
    retry_count: task.retryCount,
    max_retries: task.maxRetries,
    error: task.error ?? null,
    created_at: new Date(task.createdAt).toISOString(),
  };
}

async function listCronJobs(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const typeFilter = str(queryOf(ctx)['type']);
  const items: Rec[] = [];
  const storage = storageOf(deps);
  const referenced = new Set<string>();
  if (storage && (!typeFilter || typeFilter === 'cron')) {
    const records = await kvList<CronJobRecord>(storage, 'cron');
    records.sort((a, b) => a.created_at.localeCompare(b.created_at));
    for (const record of records) {
      if (record.future_task_id) referenced.add(record.future_task_id);
      items.push(cronJobView(record));
    }
  } else if (storage) {
    for (const record of await kvList<CronJobRecord>(storage, 'cron')) {
      if (record.future_task_id) referenced.add(record.future_task_id);
    }
  }
  const taskControl = deps.opts?.taskControl ?? deps.taskControl;
  if (taskControl && (!typeFilter || typeFilter === 'interval')) {
    for (const task of taskControl.list()) items.push(intervalJobView(task as unknown as Rec));
  }
  const store = futureTasksOf(deps);
  if (store && typeFilter !== 'interval' && typeFilter !== 'cron') {
    const tasks = await store.list({ limit: 500 });
    for (const task of tasks) {
      // type=future 是旧 /api/tasks/future 的等价视图：含 cron job
      // 物化的 occurrence（真实 status/attempts），不去重、不按
      // task.type 过滤；无 type 时维持去重，避免 cron 页重复行。
      if (typeFilter !== 'future' && referenced.has(task.id)) continue;
      if (typeFilter && typeFilter !== 'future' && task.type !== typeFilter) continue;
      items.push(futureJobView(task));
    }
  }
  return ok({ items, jobs: items, total: items.length });
}

async function createCronJob(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const storage = requireStorage(deps);
  const body = bodyOf(ctx);
  const payload = validateCronPayload(ctx, body);
  const cronExpression = str(body['cron_expression']) || null;
  const runOnce = body['run_once'] === true || !cronExpression;
  let runAt: string | null = null;
  if (typeof body['run_at'] === 'string' && body['run_at']) {
    const parsed = Date.parse(body['run_at']);
    if (!Number.isFinite(parsed)) throw bad('invalid run_at');
    runAt = new Date(parsed).toISOString();
  } else if (typeof body['run_at'] === 'number' && Number.isFinite(body['run_at'])) {
    runAt = new Date(body['run_at']).toISOString();
  }
  if (runOnce && !runAt) throw bad('run_at is required when run_once is true or cron_expression is absent');
  const timezone = str(body['timezone']) || 'UTC';
  if (cronExpression) nextCronRun(cronExpression, timezone, Date.now()); // 校验表达式/时区
  const maxRetriesRaw = body['max_retries'] ?? body['maxRetries'];
  if (maxRetriesRaw !== undefined
    && (!Number.isInteger(maxRetriesRaw) || (maxRetriesRaw as number) < 0 || (maxRetriesRaw as number) > 20)) {
    throw bad('max_retries must be an integer between 0 and 20');
  }
  const now = new Date().toISOString();
  const record: CronJobRecord = {
    id: randomUUID(),
    name: str(body['name']) || String(payload['type']),
    cron_expression: cronExpression,
    timezone,
    session: str(body['session']),
    note: str(body['note']),
    description: str(body['description']),
    persona_id: str(body['persona_id']),
    provider_id: str(body['provider_id']),
    enabled: body['enabled'] !== false,
    run_once: runOnce,
    run_at: runAt,
    payload,
    ...(maxRetriesRaw !== undefined ? { max_retries: maxRetriesRaw as number } : {}),
    future_task_id: null,
    next_run_at: null,
    last_run_at: null,
    created_at: now,
    updated_at: now,
  };
  await armCronJob(ctx, record);
  await storage.save(kvKey('cron', record.id), record);
  return ok(cronJobView(record), 201);
}

function parseJobId(raw: string): { kind: 'cron' | 'interval' | 'future'; id: string } {
  if (raw.startsWith('interval:')) return { kind: 'interval', id: raw.slice('interval:'.length) };
  if (raw.startsWith('future:')) return { kind: 'future', id: raw.slice('future:'.length) };
  return { kind: 'cron', id: raw };
}

async function updateCronJob(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const { kind, id } = parseJobId(str(paramsOf(ctx)['job_id']));
  const body = bodyOf(ctx);
  if (kind === 'interval') {
    const taskControl = deps.opts?.taskControl ?? deps.taskControl;
    if (!taskControl) throw conflict('task control unavailable');
    if (typeof body['enabled'] !== 'boolean') throw degraded('interval system tasks only support enabled pause/resume');
    try {
      const task = body['enabled'] ? taskControl.resume(id) : taskControl.pause(id);
      return ok(intervalJobView(task as unknown as Rec));
    } catch {
      throw conflict('interval task cannot change state (unknown id or already in that state)');
    }
  }
  if (kind === 'future') {
    if (body['enabled'] === false) {
      await cancelFuture(ctx, id);
      return ok({ id: `future:${id}`, job_id: `future:${id}`, enabled: false, status: 'expired' });
    }
    throw degraded('future tasks cannot be edited or resumed; create a new cron job instead');
  }
  const storage = requireStorage(deps);
  const record = await kvGet<CronJobRecord>(storage, kvKey('cron', id));
  if (!record) throw notFound('cron job not found');
  const scheduleChanged = ['cron_expression', 'timezone', 'run_once', 'run_at', 'payload', 'enabled']
      .some((key) => key in body)
    || (record.payload['type'] === 'cron.prompt' && ('session' in body || 'note' in body));
  if (typeof body['name'] === 'string') record.name = str(body['name']) || record.name;
  if (typeof body['note'] === 'string') record.note = body['note'];
  if (typeof body['description'] === 'string') record.description = body['description'];
  if (typeof body['session'] === 'string') record.session = body['session'];
  if (typeof body['persona_id'] === 'string') record.persona_id = body['persona_id'];
  if (typeof body['provider_id'] === 'string') record.provider_id = body['provider_id'];
  if ('payload' in body) record.payload = validateCronPayload(ctx, { ...body, note: record.note });
  else if (record.payload['type'] === 'cron.prompt' && ('session' in body || 'note' in body)) {
    record.payload = validateCronPayload(ctx, { session: record.session, note: record.note });
  }
  if ('cron_expression' in body) record.cron_expression = str(body['cron_expression']) || null;
  if ('timezone' in body) record.timezone = str(body['timezone']) || 'UTC';
  if ('run_once' in body) record.run_once = body['run_once'] === true;
  if ('run_at' in body) {
    const parsed = typeof body['run_at'] === 'number' ? body['run_at'] : Date.parse(str(body['run_at']));
    if (!Number.isFinite(parsed)) throw bad('invalid run_at');
    record.run_at = new Date(parsed).toISOString();
  }
  if ('enabled' in body) record.enabled = body['enabled'] === true;
  if (record.cron_expression) nextCronRun(record.cron_expression, record.timezone, Date.now());
  if (scheduleChanged) {
    await cancelFuture(ctx, record.future_task_id);
    record.future_task_id = null;
    record.next_run_at = null;
    await armCronJob(ctx, record);
  }
  record.updated_at = new Date().toISOString();
  await storage.save(kvKey('cron', id), record);
  return ok(cronJobView(record));
}

async function deleteCronJob(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const { kind, id } = parseJobId(str(paramsOf(ctx)['job_id']));
  if (kind === 'interval') throw degraded('interval system tasks cannot be deleted; pause them instead');
  if (kind === 'future') {
    const store = futureTasksOf(deps);
    const task = store ? await store.get(id).catch(() => undefined) : undefined;
    if (!task) throw notFound('future task not found');
    if (task.status !== 'pending') throw conflict(`future task in status ${task.status} cannot be deleted`);
    await cancelFuture(ctx, id);
    return ok({ id: `future:${id}`, job_id: `future:${id}`, deleted: true });
  }
  const storage = requireStorage(deps);
  const record = await kvGet<CronJobRecord>(storage, kvKey('cron', id));
  if (!record) throw notFound('cron job not found');
  await cancelFuture(ctx, record.future_task_id);
  await storage.delete(kvKey('cron', id));
  return ok({ id, job_id: id, deleted: true });
}

async function runCronJob(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const { kind, id } = parseJobId(str(paramsOf(ctx)['job_id']));
  if (kind === 'interval') {
    const taskControl = deps.opts?.taskControl ?? deps.taskControl;
    if (!taskControl) throw conflict('task control unavailable');
    try {
      const task = await taskControl.runNow(id);
      return ok({ ...intervalJobView(task as unknown as Rec), ran: true });
    } catch {
      throw conflict('interval task cannot run now (unknown id, paused, or already running)');
    }
  }
  if (kind === 'future') {
    const storage = storageOf(deps);
    const store = futureTasksOf(deps);
    const task = store ? await store.get(id).catch(() => undefined) : undefined;
    if (!task) throw notFound('future task not found');
    if (task.status !== 'pending') throw conflict(`future task in status ${task.status} cannot be run`);
    if (!storage) throw degraded('rescheduling a future task requires storage access');
    await storage.save(`future-task:${id}`, { ...task, scheduledAt: Date.now() });
    return ok({ id: `future:${id}`, job_id: `future:${id}`, scheduled: true, run_at: new Date().toISOString() });
  }
  const storage = requireStorage(deps);
  const record = await kvGet<CronJobRecord>(storage, kvKey('cron', id));
  if (!record) throw notFound('cron job not found');
  const futureTaskId = await scheduleCronFuture(ctx, record, Date.now());
  record.last_run_at = new Date().toISOString();
  record.updated_at = record.last_run_at;
  await storage.save(kvKey('cron', id), record);
  return ok({
    ...cronJobView(record),
    scheduled: true,
    run_future_task_id: futureTaskId,
    note: 'queued as an immediate future task; the runner executes it asynchronously',
  });
}

/* ---------------------------------------------------------------- backups */

/** 允许进备份包的 data 子目录（密钥/DB/缓存永不打包）。 */
const BACKUP_DIRS = ['config', 'prompts', 'external-prompts', 'characters', 'memory', 'world'] as const;
const BACKUP_ROOT_EXTS = new Set(['.yaml', '.yml', '.json', '.md', '.txt']);
const BACKUP_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const BACKUP_MAX_FILE_BYTES = 64 * 1024 * 1024;
const BACKUP_MAX_ENTRIES = 10_000;
const MANIFEST_NAME = 'mohobot-backup.json';

/**
 * 自动备份（backup.auto cron payload）。
 *
 * 默认关：没有 backup.auto cron job 就永不自动打包。理由是部署盘
 * 常常很紧（Maritime/小盘 VPS），静默开始写 zip 比没有自动备份更
 * 危险；开启方式是显式建一个 recurring cron job
 * （payload {type:'backup.auto'}，间隔=cron_expression，开关=job
 * enabled），续排走既有 CronRescheduler，in-process 与 Maritime
 * pollOnce 两条路径同链。手动 run-now 同样可触发一次。
 *
 * 保留策略（每次自动备份成功后执行）：只删 manifest
 * source='auto' 且文件名仍是 mohobot-backup-*.zip 的包（改过名 =
 * 用户认领，自动退出保留清理）；手动 export、pre-restore、上传、
 * 外来 zip 永不自动删。默认值：保留最近 7 份且自动包总大小
 * <=512MiB（单包上限 256MiB，7 份小配置包可忽略、大包被总量
 * 兜住），env MOHO_AUTO_BACKUP_RETAIN_COUNT /
 * MOHO_AUTO_BACKUP_RETAIN_MAX_BYTES（0=不限总量）或 job payload
 * retain_count/retain_max_bytes 可覆盖。最新一份永远保留，哪怕
 * 它自己就超过总量上限。
 */
export const AUTO_BACKUP_TASK_TYPE = 'backup.auto';
export const AUTO_BACKUP_DEFAULT_RETAIN_COUNT = 7;
export const AUTO_BACKUP_DEFAULT_RETAIN_MAX_BYTES = 512 * 1024 * 1024;
const AUTO_BACKUP_STATE_KEY = `${KV}backup-auto-state`;
const AUTO_BACKUP_FILENAME = /^mohobot-backup-[A-Za-z0-9._-]*\.zip$/i;

function isSecretName(name: string): boolean {
  const base = path.basename(name).toLowerCase();
  return base.startsWith('.env')
    || base.endsWith('.db') || base.endsWith('.db-wal') || base.endsWith('.db-shm')
    || base.endsWith('.sqlite') || base.endsWith('.sqlite3')
    || base.endsWith('.key') || base.endsWith('.pem') || base.endsWith('.p12')
    || base === 'id_rsa' || base.startsWith('credentials') || base.includes('secret');
}
function backupDirOf(deps: MiscDeps): string {
  return path.join(dataDirOf(deps), 'backups');
}
function validateBackupFilename(raw: unknown): string {
  const filename = str(raw);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.zip$/i.test(filename) || filename.includes('..') || filename.length > 180) {
    throw bad('invalid backup filename');
  }
  return filename;
}
function backupPath(deps: MiscDeps, filename: string): string {
  const dir = backupDirOf(deps);
  const resolved = path.resolve(dir, filename);
  if (!resolved.startsWith(path.resolve(dir) + path.sep)) throw bad('invalid backup filename');
  return resolved;
}

/* 最小 ZIP（store 写 / store+deflate 读），无第三方依赖。 */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
export function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
export function zipStore(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, entry.data);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(entry.data.length, 20);
    header.writeUInt32LE(entry.data.length, 24);
    header.writeUInt16LE(nameBuf.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, nameBuf);
    offset += local.length + nameBuf.length + entry.data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

interface ZipEntry { name: string; method: number; crc: number; compressedSize: number; size: number; localOffset: number }
export function parseZip(data: Buffer): ZipEntry[] {
  if (data.length < 22) throw bad('not a zip file');
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65_536); i -= 1) {
    if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw bad('not a zip file (no end of central directory)');
  const count = data.readUInt16LE(eocd + 10);
  if (count > BACKUP_MAX_ENTRIES) throw bad(`zip has too many entries (${count})`);
  let offset = data.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  let totalSize = 0;
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) {
      throw bad('corrupt zip central directory');
    }
    const method = data.readUInt16LE(offset + 10);
    const crc = data.readUInt32LE(offset + 16);
    const compressedSize = data.readUInt32LE(offset + 20);
    const size = data.readUInt32LE(offset + 24);
    const nameLen = data.readUInt16LE(offset + 28);
    const extraLen = data.readUInt16LE(offset + 30);
    const commentLen = data.readUInt16LE(offset + 32);
    const externalAttrs = data.readUInt32LE(offset + 38);
    const localOffset = data.readUInt32LE(offset + 42);
    const name = data.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    const unixMode = externalAttrs >>> 16;
    if ((unixMode & 0o170000) === 0o120000) throw bad(`zip entry is a symlink: ${name}`);
    if (name.includes('\\') || name.startsWith('/') || name.split('/').includes('..')) {
      throw bad(`unsafe zip entry path: ${name}`);
    }
    totalSize += size;
    if (totalSize > BACKUP_MAX_TOTAL_BYTES) throw bad('zip uncompressed size exceeds backup limit');
    entries.push({ name, method, crc, compressedSize, size, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
function decompressZipEntry(compressed: Buffer, entry: ZipEntry): Buffer {
  let out: Buffer;
  if (entry.method === 0) out = Buffer.from(compressed);
  else if (entry.method === 8) out = inflateRawSync(compressed, { maxOutputLength: BACKUP_MAX_FILE_BYTES + 1 });
  else throw bad(`unsupported zip compression method ${entry.method}: ${entry.name}`);
  if (out.length !== entry.size) throw bad(`zip entry size mismatch: ${entry.name}`);
  if (crc32(out) !== entry.crc) throw bad(`zip entry CRC mismatch: ${entry.name}`);
  return out;
}
function extractZipEntry(data: Buffer, entry: ZipEntry): Buffer {
  const offset = entry.localOffset;
  if (offset + 30 > data.length || data.readUInt32LE(offset) !== 0x04034b50) {
    throw bad(`corrupt zip local header: ${entry.name}`);
  }
  const nameLen = data.readUInt16LE(offset + 26);
  const extraLen = data.readUInt16LE(offset + 28);
  const start = offset + 30 + nameLen + extraLen;
  return decompressZipEntry(data.subarray(start, start + entry.compressedSize), entry);
}

interface BackupManifest {
  format: string;
  version: number;
  created_at: string;
  astrbot_version: string;
  source: string;
  files: Array<{ path: string; size: number; sha256: string }>;
}
function readManifest(data: Buffer, entries: ZipEntry[]): BackupManifest | undefined {
  const entry = entries.find((e) => e.name === MANIFEST_NAME);
  if (!entry) return undefined;
  try {
    const parsed = JSON.parse(extractZipEntry(data, entry).toString('utf8')) as BackupManifest;
    return parsed && parsed.format === 'mohobot-backup' && Array.isArray(parsed.files) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
/**
 * 只读 zip 尾部中央目录 + manifest 条目本身（有界 IO），不把整个
 * 备份读进内存：大包（>32MiB）也要能判定归属，保留清理与列表
 * type 都靠它。任何解析失败返回 undefined（= 不是可信的
 * MohoBot 备份，保留清理绝不碰）。
 */
function readManifestFromFile(abs: string, size: number): BackupManifest | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(abs, 'r');
    const tailLen = Math.min(size, 22 + 65_536);
    if (tailLen < 22) return undefined;
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return undefined;
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (count > BACKUP_MAX_ENTRIES || cdSize > 16 * 1024 * 1024 || cdOffset + cdSize > size) {
      return undefined;
    }
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOffset);
    let manifestEntry: ZipEntry | undefined;
    let offset = 0;
    for (let i = 0; i < count; i += 1) {
      if (offset + 46 > cd.length || cd.readUInt32LE(offset) !== 0x02014b50) return undefined;
      const nameLen = cd.readUInt16LE(offset + 28);
      const extraLen = cd.readUInt16LE(offset + 30);
      const commentLen = cd.readUInt16LE(offset + 32);
      const name = cd.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
      if (name === MANIFEST_NAME) {
        manifestEntry = {
          name,
          method: cd.readUInt16LE(offset + 10),
          crc: cd.readUInt32LE(offset + 16),
          compressedSize: cd.readUInt32LE(offset + 20),
          size: cd.readUInt32LE(offset + 24),
          localOffset: cd.readUInt32LE(offset + 42),
        };
        break;
      }
      offset += 46 + nameLen + extraLen + commentLen;
    }
    if (!manifestEntry || manifestEntry.size > 1024 * 1024
      || manifestEntry.compressedSize > 1024 * 1024) return undefined;
    const local = Buffer.alloc(30);
    fs.readSync(fd, local, 0, 30, manifestEntry.localOffset);
    if (local.readUInt32LE(0) !== 0x04034b50) return undefined;
    const dataStart = manifestEntry.localOffset + 30
      + local.readUInt16LE(26) + local.readUInt16LE(28);
    if (dataStart + manifestEntry.compressedSize > size) return undefined;
    const compressed = Buffer.alloc(manifestEntry.compressedSize);
    fs.readSync(fd, compressed, 0, compressed.length, dataStart);
    const parsed = JSON.parse(
      decompressZipEntry(compressed, manifestEntry).toString('utf8'),
    ) as BackupManifest;
    return parsed && parsed.format === 'mohobot-backup' && Array.isArray(parsed.files)
      && typeof parsed.source === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function collectBackupFiles(
  dataDir: string, include: string[], exclude: string[],
): Array<{ rel: string; abs: string; size: number }> {
  const includeSet = include.length ? new Set(include) : null;
  const excludeSet = new Set(exclude);
  const out: Array<{ rel: string; abs: string; size: number }> = [];
  let total = 0;
  const push = (rel: string, abs: string, size: number) => {
    if (size > BACKUP_MAX_FILE_BYTES) throw new MiscError(413, `file too large for backup: ${rel}`);
    total += size;
    if (total > BACKUP_MAX_TOTAL_BYTES) throw new MiscError(413, 'backup exceeds size limit');
    if (out.length >= BACKUP_MAX_ENTRIES - 1) throw new MiscError(413, 'too many files for backup');
    out.push({ rel, abs, size });
  };
  const walk = (absDir: string, relDir: string) => {
    let names: string[];
    try { names = fs.readdirSync(absDir); } catch { return; }
    for (const name of names.sort()) {
      if (isSecretName(name)) continue;
      const abs = path.join(absDir, name);
      const rel = `${relDir}/${name}`;
      if (excludeSet.has(rel) || excludeSet.has(relDir)) continue;
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(abs, rel);
      else if (stat.isFile()) push(rel, abs, stat.size);
    }
  };
  for (const dir of BACKUP_DIRS) {
    if (includeSet && !includeSet.has(dir)) continue;
    if (excludeSet.has(dir)) continue;
    walk(path.join(dataDir, dir), dir);
  }
  if (!includeSet || includeSet.has('.')) {
    let names: string[] = [];
    try { names = fs.readdirSync(dataDir); } catch { /* empty */ }
    for (const name of names.sort()) {
      if (isSecretName(name) || excludeSet.has(name)) continue;
      if (!BACKUP_ROOT_EXTS.has(path.extname(name).toLowerCase())) continue;
      const abs = path.join(dataDir, name);
      const stat = fs.lstatSync(abs);
      if (stat.isFile() && !stat.isSymbolicLink()) push(name, abs, stat.size);
    }
  }
  return out;
}

const backupTasks = new Map<string, Rec>();
function recordBackupTask(result: Rec): string {
  const taskId = randomUUID();
  backupTasks.set(taskId, {
    task_id: taskId, status: 'completed',
    progress: { current: 100, total: 100, message: 'completed' },
    result,
  });
  if (backupTasks.size > 100) {
    const oldest = backupTasks.keys().next().value;
    if (oldest) backupTasks.delete(oldest);
  }
  return taskId;
}

/* 磁盘护栏 + 原子落盘：打包前估算，不足明确 507 且不写半成品。 */
function freeSpaceBytesOf(deps: MiscDeps, dir: string): number | undefined {
  const injected = deps.opts?.freeSpaceBytes ?? deps.freeSpaceBytes;
  if (injected) {
    try {
      const value = injected();
      return Number.isFinite(value) && value >= 0 ? value : undefined;
    } catch {
      return undefined;
    }
  }
  try {
    const target = fs.existsSync(dir) ? dir : path.dirname(dir);
    const stat = fs.statfsSync(target);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return undefined; // 平台不支持 statfs 时不编造数字，放行并靠写错误兜底
  }
}
function assertDiskSpace(deps: MiscDeps, estimatedBytes: number, what: string): void {
  const free = freeSpaceBytesOf(deps, backupDirOf(deps));
  if (free === undefined) return;
  // store 模式 zip 大小≈明文+条目开销；5% + 1MiB 余量覆盖 manifest
  // 与打包期间的并发写入。宁可提前明确失败，不写到一半 ENOSPC。
  const required = Math.ceil(estimatedBytes * 1.05) + 1024 * 1024;
  if (free < required) {
    throw new MiscError(507,
      `insufficient disk space for ${what}: estimated ${estimatedBytes} bytes, `
      + `need ~${required} bytes free, only ${free} available; no file written`);
  }
}
function writeBackupAtomic(deps: MiscDeps, filename: string, data: Buffer): void {
  const dir = backupDirOf(deps);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${filename}.${randomUUID()}.tmp`);
  const target = path.join(dir, filename);
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx' });
    try {
      fs.linkSync(tmp, target); // 原子且不覆盖已有同名包
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw error;
      if (!fs.existsSync(target)) fs.renameSync(tmp, target);
      else throw error;
    }
    fs.rmSync(tmp, { force: true });
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
      throw new MiscError(507,
        `insufficient disk space writing backup ${filename}; partial file removed`);
    }
    throw error;
  }
}

function createBackupFile(
  deps: MiscDeps, include: string[], exclude: string[], source: string,
): { filename: string; size: number; fileCount: number } {
  const dataDir = dataDirOf(deps);
  const files = collectBackupFiles(dataDir, include, exclude);
  // 先估算再读内容：磁盘不足时在任何写入/大内存占用前明确失败。
  const estimated = files.reduce(
    (sum, file) => sum + file.size + 76 + 2 * (file.rel.length + 5), 22 + 512,
  ) + files.length * 200;
  assertDiskSpace(deps, estimated, 'backup');
  const manifest: BackupManifest = {
    format: 'mohobot-backup',
    version: 1,
    created_at: new Date().toISOString(),
    astrbot_version: miscVersion(rootDirOf(deps)),
    source,
    files: [],
  };
  const entries: Array<{ name: string; data: Buffer }> = [];
  for (const file of files) {
    const data = fs.readFileSync(file.abs);
    manifest.files.push({
      path: file.rel, size: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
    });
    entries.push({ name: `data/${file.rel}`, data });
  }
  entries.unshift({ name: MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest, null, 2)) });
  const zip = zipStore(entries);
  const dir = backupDirOf(deps);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let filename = `mohobot-backup-${stamp}.zip`;
  let counter = 1;
  for (;;) {
    while (fs.existsSync(path.join(dir, filename))) {
      filename = `mohobot-backup-${stamp}-${counter}.zip`;
      counter += 1;
    }
    try {
      writeBackupAtomic(deps, filename, zip);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      filename = `mohobot-backup-${stamp}-${counter}.zip`;
      counter += 1;
    }
  }
  return { filename, size: zip.length, fileCount: files.length };
}

async function createBackup(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const body = bodyOf(ctx);
  const include = strArray(body['include'], 64);
  const exclude = strArray(body['exclude'], 64);
  for (const item of include) {
    if (item !== '.' && !(BACKUP_DIRS as readonly string[]).includes(item)) {
      throw bad(`include not in backup allowlist: ${item} (allowed: ${BACKUP_DIRS.join(', ')})`);
    }
  }
  const created = createBackupFile(deps, include, exclude, 'export');
  const result = {
    filename: created.filename, size: created.size, file_count: created.fileCount,
    type: 'export', source: 'export', astrbot_version: miscVersion(rootDirOf(deps)),
  };
  const taskId = recordBackupTask(result);
  return ok({ task_id: taskId, status: 'completed', ...result });
}

function backupItem(deps: MiscDeps, filename: string): Rec | undefined {
  const abs = backupPath(deps, filename);
  let stat: fs.Stats;
  try { stat = fs.statSync(abs); } catch { return undefined; }
  if (!stat.isFile()) return undefined;
  let version = 'unknown';
  let source = 'uploaded';
  const manifest = readManifestFromFile(abs, stat.size);
  if (manifest) {
    version = manifest.astrbot_version || version;
    source = ['export', 'pre-restore', 'auto', 'uploaded'].includes(manifest.source)
      ? manifest.source : 'export';
  }
  return {
    filename, size: stat.size, created_at: stat.mtime.toISOString(),
    astrbot_version: version, type: source, source, auto: source === 'auto',
  };
}
async function listBackups(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const dir = backupDirOf(deps);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { /* no backups yet */ }
  const items = names
    .filter((name) => name.toLowerCase().endsWith('.zip'))
    .map((name) => backupItem(deps, name))
    .filter((item): item is Rec => item !== undefined)
    .sort((a, b) => String(b['created_at']).localeCompare(String(a['created_at'])));
  const query = queryOf(ctx);
  const page = Math.max(1, Math.trunc(Number(query['page'])) || 1);
  const pageSize = Math.min(500, Math.max(1, Math.trunc(Number(query['page_size'])) || items.length || 1));
  return ok({
    items: items.slice((page - 1) * pageSize, page * pageSize),
    total: items.length, page, page_size: pageSize,
    total_bytes: items.reduce((sum, item) => sum + Number(item['size'] ?? 0), 0),
    auto_backup: await autoBackupStatus(deps),
  });
}
async function backupProgress(ctx: V1Context): Promise<Result> {
  const taskId = str(paramsOf(ctx)['task_id']);
  const task = backupTasks.get(taskId);
  if (task) return ok(task);
  // 同步完成模型：进程重启后以文件名兜底确认已完成。
  try {
    const item = backupItem(depsOf(ctx), validateBackupFilename(taskId));
    if (item) {
      return ok({
        task_id: taskId, status: 'completed',
        progress: { current: 100, total: 100, message: 'completed' }, result: item,
      });
    }
  } catch { /* fall through */ }
  throw notFound('backup task not found');
}
async function downloadBackup(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const filename = validateBackupFilename(paramsOf(ctx)['filename']);
  const abs = backupPath(deps, filename);
  if (!fs.existsSync(abs)) throw notFound('backup not found');
  const data = fs.readFileSync(abs);
  return {
    status: 200,
    body: data,
    headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'content-length': String(data.length),
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  };
}
async function renameBackup(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const filename = validateBackupFilename(paramsOf(ctx)['filename']);
  let newName = str(bodyOf(ctx)['new_name']);
  if (!newName) throw bad('new_name is required');
  if (!newName.toLowerCase().endsWith('.zip')) newName = `${newName}.zip`;
  newName = validateBackupFilename(newName);
  const from = backupPath(deps, filename);
  const to = backupPath(deps, newName);
  if (!fs.existsSync(from)) throw notFound('backup not found');
  if (newName !== filename && fs.existsSync(to)) throw conflict('backup filename already exists');
  fs.renameSync(from, to);
  return ok({ filename: newName, old_filename: filename, renamed: true });
}
async function deleteBackup(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const filename = validateBackupFilename(paramsOf(ctx)['filename']);
  const abs = backupPath(deps, filename);
  if (!fs.existsSync(abs)) throw notFound('backup not found');
  fs.rmSync(abs);
  return ok({ filename, deleted: true });
}

interface BackupCheck {
  valid: boolean;
  can_import: boolean;
  error?: string;
  warnings: string[];
  manifest?: BackupManifest;
  entries?: ZipEntry[];
  data?: Buffer;
}
function checkBackupData(deps: MiscDeps, data: Buffer): BackupCheck {
  const warnings: string[] = [];
  let entries: ZipEntry[];
  try {
    entries = parseZip(data);
  } catch (error) {
    return { valid: false, can_import: false, warnings, error: error instanceof Error ? error.message : String(error) };
  }
  const manifest = readManifest(data, entries);
  if (!manifest) {
    return {
      valid: false, can_import: false, warnings, entries, data,
      error: 'not a MohoBot backup (missing mohobot-backup.json manifest); foreign/AstrBot backups cannot be imported',
    };
  }
  const byName = new Map(entries.map((e) => [e.name, e]));
  for (const file of manifest.files) {
    const rel = file.path;
    const top = rel.split('/')[0] ?? '';
    const isRootFile = !rel.includes('/') && BACKUP_ROOT_EXTS.has(path.extname(rel).toLowerCase());
    if (rel.includes('..') || rel.startsWith('/') || isSecretName(rel)
      || (!isRootFile && !(BACKUP_DIRS as readonly string[]).includes(top))) {
      return { valid: false, can_import: false, warnings, manifest, entries, data, error: `backup contains disallowed path: ${rel}` };
    }
    const entry = byName.get(`data/${rel}`);
    if (!entry) {
      return { valid: false, can_import: false, warnings, manifest, entries, data, error: `backup manifest file missing in zip: ${rel}` };
    }
    let content: Buffer;
    try {
      content = extractZipEntry(data, entry);
    } catch (error) {
      return { valid: false, can_import: false, warnings, manifest, entries, data, error: error instanceof Error ? error.message : String(error) };
    }
    if (content.length !== file.size
      || createHash('sha256').update(content).digest('hex') !== file.sha256) {
      return { valid: false, can_import: false, warnings, manifest, entries, data, error: `backup file hash mismatch: ${rel}` };
    }
  }
  const manifestNames = new Set(manifest.files.map((f) => `data/${f.path}`));
  const extra = entries.filter((e) => e.name !== MANIFEST_NAME && !manifestNames.has(e.name));
  if (extra.length) warnings.push(`${extra.length} zip entries are not in the manifest and will be ignored on import`);
  const current = miscVersion(rootDirOf(deps));
  if (manifest.astrbot_version !== current) {
    warnings.push(`backup version ${manifest.astrbot_version} differs from current ${current}`);
  }
  return { valid: true, can_import: true, warnings, manifest, entries, data };
}
function checkView(deps: MiscDeps, filename: string, check: BackupCheck): Rec {
  const manifest = check.manifest;
  const directories = manifest
    ? [...new Set(manifest.files.map((f) => f.path.split('/')[0] ?? '').filter(Boolean))]
    : [];
  return {
    filename,
    valid: check.valid,
    can_import: check.can_import,
    error: check.error ?? null,
    warnings: check.warnings,
    backup_version: manifest?.astrbot_version ?? 'unknown',
    current_version: miscVersion(rootDirOf(deps)),
    version_status: !manifest ? 'unknown'
      : manifest.astrbot_version === miscVersion(rootDirOf(deps)) ? 'same' : 'different',
    backup_time: manifest?.created_at ?? null,
    backup_summary: {
      tables: [],
      has_knowledge_bases: false,
      has_config: directories.includes('config'),
      directories,
      file_count: manifest?.files.length ?? 0,
    },
  };
}
async function checkBackup(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const filename = validateBackupFilename(paramsOf(ctx)['filename']);
  const abs = backupPath(deps, filename);
  if (!fs.existsSync(abs)) throw notFound('backup not found');
  return ok(checkView(deps, filename, checkBackupData(deps, fs.readFileSync(abs))));
}
async function importBackup(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const filename = validateBackupFilename(paramsOf(ctx)['filename']);
  if (bodyOf(ctx)['confirmed'] !== true) {
    throw bad('confirmed=true is required to import (restore) a backup');
  }
  const abs = backupPath(deps, filename);
  if (!fs.existsSync(abs)) throw notFound('backup not found');
  const check = checkBackupData(deps, fs.readFileSync(abs));
  if (!check.valid || !check.can_import || !check.manifest || !check.entries || !check.data) {
    throw new MiscError(422, check.error ?? 'backup cannot be imported');
  }
  const dataDir = dataDirOf(deps);
  // 恢复前自动备份当前白名单数据，失败则中止恢复。
  const preRestore = createBackupFile(deps, [], [], 'pre-restore');
  const staging = path.join(dataDir, `.backup-restore-${randomUUID()}`);
  fs.mkdirSync(staging, { recursive: true });
  try {
    const byName = new Map(check.entries.map((e) => [e.name, e]));
    for (const file of check.manifest.files) {
      const content = extractZipEntry(check.data, byName.get(`data/${file.path}`)!);
      const staged = path.join(staging, file.path);
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      fs.writeFileSync(staged, content, { flag: 'wx' });
    }
    for (const file of check.manifest.files) {
      const staged = path.join(staging, file.path);
      const target = path.join(dataDir, file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(staged, target);
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  const result = {
    filename,
    restored_files: check.manifest.files.length,
    pre_restore_backup: preRestore.filename,
    restart_required: true,
    note: 'files restored under data/; restart the runtime to reload configuration',
  };
  const taskId = recordBackupTask(result);
  return ok({ task_id: taskId, status: 'completed', ...result });
}

/* ------------------------------------------------- 自动备份与保留策略 */

export interface AutoBackupRetention {
  retainCount: number;
  retainMaxBytes: number; // 0 = 不限总量
  warnings: string[];
}
function envInt(name: string, fallback: number, min: number, max: number, warnings: string[]): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    warnings.push(`${name}="${raw}" is invalid (integer ${min}..${max}); using default ${fallback}`);
    return fallback;
  }
  return value;
}
/** 保留策略解析：job payload 覆盖 > env > 默认；非法值如实进 warnings。 */
export function resolveAutoBackupRetention(payload: Rec = {}): AutoBackupRetention {
  const warnings: string[] = [];
  let retainCount = envInt('MOHO_AUTO_BACKUP_RETAIN_COUNT',
    AUTO_BACKUP_DEFAULT_RETAIN_COUNT, 1, 100, warnings);
  let retainMaxBytes = envInt('MOHO_AUTO_BACKUP_RETAIN_MAX_BYTES',
    AUTO_BACKUP_DEFAULT_RETAIN_MAX_BYTES, 0, 64 * 1024 * 1024 * 1024, warnings);
  const pc = payload['retain_count'];
  if (pc !== undefined) {
    if (Number.isInteger(pc) && (pc as number) >= 1 && (pc as number) <= 100) retainCount = pc as number;
    else warnings.push(`payload.retain_count=${JSON.stringify(pc)} is invalid; using ${retainCount}`);
  }
  const pb = payload['retain_max_bytes'];
  if (pb !== undefined) {
    if (Number.isInteger(pb) && (pb as number) >= 0 && (pb as number) <= 64 * 1024 * 1024 * 1024) {
      retainMaxBytes = pb as number;
    } else {
      warnings.push(`payload.retain_max_bytes=${JSON.stringify(pb)} is invalid; using ${retainMaxBytes}`);
    }
  }
  return { retainCount, retainMaxBytes, warnings };
}

interface AutoBackupFile { filename: string; size: number; createdMs: number }
/**
 * 可被保留清理的候选集：文件名仍是系统命名 + manifest 可解析且
 * source='auto'。手动/pre-restore/上传/外来/改名包一律不在内。
 */
function scanAutoBackups(deps: MiscDeps): AutoBackupFile[] {
  const dir = backupDirOf(deps);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: AutoBackupFile[] = [];
  for (const name of names) {
    if (!AUTO_BACKUP_FILENAME.test(name)) continue;
    const abs = path.join(dir, name);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(abs); } catch { continue; }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    const manifest = readManifestFromFile(abs, stat.size);
    if (!manifest || manifest.source !== 'auto') continue;
    const parsed = Date.parse(manifest.created_at);
    out.push({
      filename: name, size: stat.size,
      createdMs: Number.isFinite(parsed) ? parsed : stat.mtimeMs,
    });
  }
  // 排序以文件名 stamp（落盘时刻）为准、counter 次之：manifest
  // created_at 在收集文件前生成，可能与上一包同毫秒而 stamp 已
  // 跨毫秒，此时只比 createdMs+counter 会把最新包误判为旧包删掉。
  const stampOf = (name: string): { ms: number; counter: number } => {
    const m = /^mohobot-backup-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-(\d+))?\.zip$/i.exec(name);
    if (!m) return { ms: Number.NaN, counter: 0 };
    return {
      ms: Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!, +m[7]!),
      counter: Number(m[8] ?? 0),
    };
  };
  out.sort((a, b) => {
    const sa = stampOf(a.filename);
    const sb = stampOf(b.filename);
    const ma = Number.isFinite(sa.ms) ? sa.ms : a.createdMs;
    const mb = Number.isFinite(sb.ms) ? sb.ms : b.createdMs;
    return mb - ma
      || sb.counter - sa.counter
      || b.createdMs - a.createdMs
      || b.filename.localeCompare(a.filename);
  });
  return out;
}

/**
 * 保留清理：保留最近 retainCount 份且总量 <= retainMaxBytes，
 * 超限删最旧；最新一份永远保留。删除前逐个复验 manifest 归属
 * （防扫描后文件被替换/改名），复验不过只跳过并记录，绝不误删。
 */
export function applyAutoBackupRetention(
  deps: MiscDeps, policy: AutoBackupRetention,
): Rec {
  const candidates = scanAutoBackups(deps);
  const bytesBefore = candidates.reduce((sum, f) => sum + f.size, 0);
  const deleted: string[] = [];
  const skipped: Array<{ filename: string; reason: string }> = [];
  let keptCount = 0;
  let keptBytes = 0;
  for (const file of candidates) {
    const overCount = keptCount >= policy.retainCount;
    const overBytes = policy.retainMaxBytes > 0 && keptCount > 0
      && keptBytes + file.size > policy.retainMaxBytes;
    if (!overCount && !overBytes) {
      keptCount += 1;
      keptBytes += file.size;
      continue;
    }
    const abs = backupPath(deps, file.filename);
    try {
      const stat = fs.lstatSync(abs);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        skipped.push({ filename: file.filename, reason: 'not a regular file' });
        continue;
      }
      const manifest = readManifestFromFile(abs, stat.size);
      if (!manifest || manifest.source !== 'auto'
        || !AUTO_BACKUP_FILENAME.test(file.filename)) {
        skipped.push({ filename: file.filename, reason: 'manifest no longer marks it as auto backup' });
        continue;
      }
      fs.rmSync(abs);
      deleted.push(file.filename);
    } catch (error) {
      skipped.push({
        filename: file.filename,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    retain_count: policy.retainCount,
    retain_max_bytes: policy.retainMaxBytes,
    auto_count_before: candidates.length,
    auto_bytes_before: bytesBefore,
    kept_count: keptCount,
    kept_bytes: keptBytes,
    deleted,
    skipped,
    config_warnings: policy.warnings,
  };
}

interface AutoBackupState {
  last_run_at: string;
  last_status: 'completed' | 'failed' | 'skipped';
  last_filename: string | null;
  last_error: string | null;
  last_deleted: string[];
  updated_at: string;
}
async function saveAutoBackupState(deps: MiscDeps, state: AutoBackupState): Promise<string | null> {
  const storage = storageOf(deps);
  if (!storage) return 'storage unavailable; auto-backup state not persisted';
  try {
    await storage.save(AUTO_BACKUP_STATE_KEY, state);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * backup.auto future-task handler（index.ts 注册；in-process 定时
 * 与 Maritime pollOnce 共用同一 runner）。job 已删/停用时已物化
 * 的 occurrence 跳过执行（开关真实生效）；手动 run-now 无
 * cronJobId，照常执行。打包失败：状态落盘 last_status=failed 且
 * 向上抛，runner 记 task failed/重试，绝不静默。保留清理失败不
 * 否定已成功的备份，但如实进结果与状态。
 */
export async function runAutoBackup(
  deps: MiscDeps,
  opts: { cronJobId?: string; payload?: Rec } = {},
): Promise<Rec> {
  const storage = storageOf(deps);
  let payload: Rec = { ...(opts.payload ?? {}) };
  if (opts.cronJobId && storage) {
    const record = await kvGet<CronJobRecord>(storage, kvKey('cron', opts.cronJobId));
    if (!record || !record.enabled || record.payload['type'] !== AUTO_BACKUP_TASK_TYPE) {
      const reason = !record
        ? 'auto-backup cron job was deleted; occurrence skipped'
        : 'auto-backup cron job is disabled; occurrence skipped';
      const now = new Date().toISOString();
      const prev = await kvGet<AutoBackupState>(storage, AUTO_BACKUP_STATE_KEY);
      await saveAutoBackupState(deps, {
        last_run_at: now, last_status: 'skipped',
        last_filename: prev?.last_filename ?? null,
        last_error: reason, last_deleted: prev?.last_deleted ?? [],
        updated_at: now,
      });
      return { skipped: true, reason };
    }
    payload = { ...record.payload, ...payload };
  }
  const now = new Date().toISOString();
  let created: { filename: string; size: number; fileCount: number };
  try {
    created = createBackupFile(deps, [], [], 'auto');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const prev = storage
      ? await kvGet<AutoBackupState>(storage, AUTO_BACKUP_STATE_KEY).catch(() => undefined)
      : undefined;
    await saveAutoBackupState(deps, {
      last_run_at: now, last_status: 'failed',
      last_filename: prev?.last_filename ?? null,
      last_error: message, last_deleted: prev?.last_deleted ?? [],
      updated_at: now,
    });
    throw error;
  }
  const policy = resolveAutoBackupRetention(payload);
  let retention: Rec;
  let retentionError: string | null = null;
  try {
    retention = applyAutoBackupRetention(deps, policy);
  } catch (error) {
    retentionError = error instanceof Error ? error.message : String(error);
    retention = { deleted: [], skipped: [], error: retentionError };
  }
  const stateError = await saveAutoBackupState(deps, {
    last_run_at: now, last_status: 'completed',
    last_filename: created.filename,
    last_error: retentionError ? `retention failed: ${retentionError}` : null,
    last_deleted: Array.isArray(retention['deleted']) ? retention['deleted'] as string[] : [],
    updated_at: now,
  });
  return {
    filename: created.filename, size: created.size, file_count: created.fileCount,
    type: 'auto', source: 'auto', retention,
    ...(retentionError ? { retention_error: retentionError } : {}),
    ...(stateError ? { state_error: stateError } : {}),
  };
}

/** backups 列表里的 auto_backup 状态块：开关/下次时间/保留/上次结果。 */
async function autoBackupStatus(deps: MiscDeps): Promise<Rec> {
  const storage = storageOf(deps);
  const jobs = storage
    ? (await kvList<CronJobRecord>(storage, 'cron'))
      .filter((record) => record.payload?.['type'] === AUTO_BACKUP_TASK_TYPE)
    : [];
  const state = storage
    ? await kvGet<AutoBackupState>(storage, AUTO_BACKUP_STATE_KEY).catch(() => undefined)
    : undefined;
  const policy = resolveAutoBackupRetention();
  const autos = scanAutoBackups(deps);
  const nextRuns = jobs
    .filter((job) => job.enabled && job.next_run_at)
    .map((job) => job.next_run_at as string)
    .sort();
  return {
    enabled: jobs.some((job) => job.enabled),
    task_type: AUTO_BACKUP_TASK_TYPE,
    jobs: jobs.map((job) => ({
      id: job.id, name: job.name, enabled: job.enabled,
      cron_expression: job.cron_expression, timezone: job.timezone,
      next_run_at: job.enabled ? job.next_run_at : null,
      last_run_at: job.last_run_at,
      ...(job.payload['retain_count'] !== undefined
        ? { retain_count: job.payload['retain_count'] } : {}),
      ...(job.payload['retain_max_bytes'] !== undefined
        ? { retain_max_bytes: job.payload['retain_max_bytes'] } : {}),
    })),
    next_run_at: nextRuns[0] ?? null,
    retention: {
      retain_count: policy.retainCount,
      retain_max_bytes: policy.retainMaxBytes,
      auto_count: autos.length,
      auto_bytes: autos.reduce((sum, f) => sum + f.size, 0),
      only_auto: true,
      note: 'retention deletes only manifest source=auto backups with system filenames; '
        + 'manual/pre-restore/uploaded/renamed backups are never auto-deleted',
    },
    last_run: state ?? null,
    config_warnings: policy.warnings,
    note: jobs.length === 0
      ? 'auto backup is off by default; enable it by creating a recurring cron job '
        + 'with payload {type:"backup.auto"} (interval = cron_expression)'
      : 'auto backup is driven by the backup.auto cron job(s) above; '
        + 'toggle via the job enabled flag',
  };
}

/* backup 上传：单文件直传 + FilesStore 分片会话复用 */

const filesStoreCache = new Map<string, FilesStore>();
function filesStoreOf(ctx: V1Context): FilesStore {
  const deps = depsOf(ctx);
  const injected = deps.filesStore ?? deps.files;
  if (injected) return injected;
  const dataDir = dataDirOf(deps);
  let store = filesStoreCache.get(dataDir);
  if (!store) {
    store = new FilesStore({ dataDir });
    filesStoreCache.set(dataDir, store);
  }
  return store;
}
interface MultipartFile { name: string; filename: string; contentType: string; data: Buffer }
function multipartOf(ctx: V1Context): { fields: Record<string, string>; files: MultipartFile[] } {
  const body = (ctx as { body?: unknown }).body as
    { fields?: Record<string, string>; files?: MultipartFile[] } | undefined;
  if (!body || !Array.isArray(body.files)) throw bad('multipart file upload required');
  return { fields: body.fields ?? {}, files: body.files };
}
function storeUploadedBackup(deps: MiscDeps, rawFilename: string, data: Buffer): Rec {
  const filename = validateBackupFilename(path.basename(rawFilename));
  parseZip(data); // 校验是真 zip；manifest 缺失允许上传，check/import 时拒绝
  assertDiskSpace(deps, data.length, 'backup upload');
  const dir = backupDirOf(deps);
  fs.mkdirSync(dir, { recursive: true });
  let target = filename;
  let counter = 1;
  while (fs.existsSync(path.join(dir, target))) {
    target = filename.replace(/\.zip$/i, `-${counter}.zip`);
    counter += 1;
  }
  writeBackupAtomic(deps, target, data);
  return { filename: target, size: data.length, type: 'uploaded', source: 'uploaded' };
}
async function uploadBackup(ctx: V1Context): Promise<Result> {
  const { files } = multipartOf(ctx);
  const file = files.find((f) => f.name === 'file') ?? files[0];
  if (!file) throw bad('file field is required');
  return ok(storeUploadedBackup(depsOf(ctx), file.filename, file.data));
}
async function initBackupUpload(ctx: V1Context): Promise<Result> {
  const body = bodyOf(ctx);
  const filename = validateBackupFilename(body['filename']);
  const session = filesStoreOf(ctx).initUpload({
    filename,
    totalSize: body['total_size'],
    contentType: 'application/zip',
    owner: `backup:${principalId(ctx)}`,
  });
  return ok({
    upload_id: session.uploadId, filename: session.originalName,
    total_size: session.totalSize, chunk_size: session.chunkSize,
    total_chunks: session.totalChunks, received_chunks: session.receivedChunks,
    expires_at: session.expiresAt,
  });
}
async function uploadBackupChunk(ctx: V1Context): Promise<Result> {
  const { fields, files } = multipartOf(ctx);
  const chunk = files.find((f) => f.name === 'chunk') ?? files[0];
  if (!chunk) throw bad('chunk field is required');
  const session = filesStoreOf(ctx).putChunk(fields['upload_id'] ?? '', fields['chunk_index'], chunk.data);
  return ok({
    upload_id: session.uploadId, received_chunks: session.receivedChunks,
    received_count: session.receivedChunks.length, total_chunks: session.totalChunks,
  });
}
async function completeBackupUpload(ctx: V1Context): Promise<Result> {
  const store = filesStoreOf(ctx);
  const meta = await store.completeUpload(str(bodyOf(ctx)['upload_id']));
  try {
    const { data } = store.read(meta.id);
    return ok(storeUploadedBackup(depsOf(ctx), meta.originalName, data));
  } finally {
    store.delete(meta.id);
  }
}
async function abortBackupUpload(ctx: V1Context): Promise<Result> {
  const uploadId = str(bodyOf(ctx)['upload_id']);
  const aborted = filesStoreOf(ctx).abortUpload(uploadId);
  return ok({ upload_id: uploadId, aborted });
}
async function statusBackupUpload(ctx: V1Context): Promise<Result> {
  const session = filesStoreOf(ctx).uploadStatus(str(bodyOf(ctx)['upload_id']));
  return ok({
    upload_id: session.uploadId, filename: session.originalName,
    total_size: session.totalSize, chunk_size: session.chunkSize,
    total_chunks: session.totalChunks, received_chunks: session.receivedChunks,
    received_count: session.receivedChunks.length,
    complete: session.receivedChunks.length === session.totalChunks,
    expires_at: session.expiresAt,
  });
}

/* ------------------------------------------------- commands / tools / skills */

async function loadToolCommandPolicy(ctx: V1Context): Promise<ToolCommandPolicy> {
  const storage = storageOf(depsOf(ctx));
  if (!storage) return emptyToolCommandPolicy();
  const policy = normalizeToolCommandPolicy(
    await kvGet<unknown>(storage, TOOL_COMMAND_POLICY_KEY),
  );
  setLiveToolCommandPolicy(policy);
  return policy;
}

async function saveToolCommandPolicy(
  ctx: V1Context,
  policy: ToolCommandPolicy,
): Promise<void> {
  const storage = requireStorage(depsOf(ctx));
  policy.updated_at = new Date().toISOString();
  await storage.save(TOOL_COMMAND_POLICY_KEY, policy);
  setLiveToolCommandPolicy(policy);
}

/**
 * Fan the saved policy out to every bot's chat-tool registry (MCP
 * precedent: `saved` is persistence, `applied` is live effect). Without
 * the capability, tool changes apply on next bot start.
 */
async function applyToolCommandPolicyLive(
  ctx: V1Context,
  policy: ToolCommandPolicy,
): Promise<{ applied: boolean; restart_required: boolean; bots: unknown[]; live_error?: string }> {
  const deps = depsOf(ctx);
  const capability = deps.applyToolCommandPolicy ?? deps.opts?.applyToolCommandPolicy;
  if (!capability) return { applied: false, restart_required: true, bots: [] };
  try {
    const result = await capability(policy);
    return {
      applied: result.applied,
      restart_required: !result.applied,
      bots: result.bots,
    };
  } catch (error) {
    return {
      applied: false,
      restart_required: true,
      bots: [],
      live_error: error instanceof Error ? error.message : String(error),
    };
  }
}

function commandItems(ctx: V1Context, policy: ToolCommandPolicy): Rec[] {
  const items: Rec[] = [];
  const base = {
    type: 'command',
    parent_signature: '',
    parent_group_handler: '',
    plugin_activated: true,
    is_group: false,
    has_conflict: false,
    reserved: false,
    sub_commands: [] as Rec[],
  };
  for (const tool of listOperatorToolDescriptors()) {
    const entry = policy.commands[`operator.${tool.name}`];
    const toolEntry = policy.tools[`operator:${tool.name}`];
    const fragment = entry?.alias ?? tool.name;
    items.push({
      ...base,
      handler_full_name: `operator.${tool.name}`,
      handler_name: tool.name,
      plugin: 'mohobot.operator',
      plugin_display_name: 'MohoBot Operator',
      module_path: 'src/operator/tools.ts',
      description: `${tool.description} (${tool.usage})`,
      original_command: `?op ${tool.name}`,
      current_fragment: fragment,
      effective_command: `?op ${fragment}`,
      aliases: entry?.aliases ?? [],
      enabled: entry?.enabled !== false && toolEntry?.enabled !== false,
      permission: toolEntry?.permission ?? entry?.permission ?? 'admin',
    });
  }
  const aliasesByCommand = new Map<string, string[]>();
  for (const [alias, command] of Object.entries(ADMIN_COMMAND_ALIASES)) {
    const list = aliasesByCommand.get(command) ?? [];
    list.push(alias);
    aliasesByCommand.set(command, list);
  }
  for (const [command, chineseAliases] of aliasesByCommand) {
    const entry = policy.commands[`admin.${command}`];
    const fragment = entry?.alias ?? command;
    items.push({
      ...base,
      handler_full_name: `admin.${command}`,
      handler_name: command,
      plugin: 'mohobot.admin',
      plugin_display_name: 'MohoBot Admin Commands',
      module_path: 'src/pipeline/command-tokens.ts',
      description: '',
      original_command: command,
      current_fragment: fragment,
      effective_command: fragment,
      aliases: entry?.alias ? (entry.aliases ?? []) : [...chineseAliases, ...(entry?.aliases ?? [])],
      enabled: entry?.enabled !== false,
      permission: entry?.permission ?? 'admin',
    });
  }
  const deps = depsOf(ctx);
  const pluginCommands = typeof deps.pluginCommands === 'function'
    ? deps.pluginCommands() : deps.pluginCommands ?? [];
  for (const command of pluginCommands) {
    const entry = policy.commands[`${command.pluginId}.${command.name}`];
    const fragment = entry?.alias ?? command.name;
    items.push({
      ...base,
      handler_full_name: `${command.pluginId}.${command.name}`,
      handler_name: command.name,
      plugin: command.pluginId,
      plugin_display_name: command.pluginId,
      module_path: '',
      description: command.description ?? '',
      original_command: command.name,
      current_fragment: fragment,
      effective_command: fragment,
      aliases: entry?.aliases ?? [],
      enabled: entry?.enabled !== false,
      permission: entry?.permission
        ?? (command.pluginId === 'operator' && command.name === 'op' ? 'admin' : 'member'),
    });
  }
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = String(item['effective_command']).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const item of items) {
    item['has_conflict'] = (counts.get(String(item['effective_command']).toLowerCase()) ?? 0) > 1;
  }
  return items;
}
async function listCommands(ctx: V1Context): Promise<Result> {
  const policy = await loadToolCommandPolicy(ctx);
  const items = commandItems(ctx, policy);
  const conflicts = items.filter((i) => i['has_conflict']).length;
  const disabled = items.filter((i) => i['enabled'] === false).length;
  return ok({
    items,
    summary: { total: items.length, disabled, conflicts },
  });
}
async function listCommandConflicts(ctx: V1Context): Promise<Result> {
  const policy = await loadToolCommandPolicy(ctx);
  const items = commandItems(ctx, policy).filter((i) => i['has_conflict']);
  return ok({ items, conflicts: items, total: items.length });
}

const COMMAND_PERMISSIONS = new Set([
  'admin', 'member', 'everyone', 'group_admin', 'shared_group_admin',
]);
function validateTrigger(raw: unknown, field: string): string {
  const value = str(raw).toLowerCase();
  if (!value || value.length > 64 || /[\s?/]/.test(value)) {
    throw bad(`${field} must be a single trigger word (no spaces, ? or /)`);
  }
  return value;
}

async function updateCommand(ctx: V1Context): Promise<Result> {
  const commandId = str(paramsOf(ctx)['command_id']);
  const policy = await loadToolCommandPolicy(ctx);
  const items = commandItems(ctx, policy);
  const item = items.find((i) => i['handler_full_name'] === commandId);
  if (!item) throw notFound(`command not found: ${commandId}`);
  const body = bodyOf(ctx);
  const entry = { ...(policy.commands[commandId] ?? {}) };
  let touched = false;
  if ('enabled' in body) {
    if (typeof body['enabled'] !== 'boolean') throw bad('enabled must be a boolean');
    entry.enabled = body['enabled'];
    touched = true;
  }
  if ('alias' in body) {
    // Empty alias clears the rename, restoring the original trigger.
    if (str(body['alias']) === '') delete entry.alias;
    else entry.alias = validateTrigger(body['alias'], 'alias');
    touched = true;
  }
  if ('aliases' in body) {
    if (!Array.isArray(body['aliases'])) throw bad('aliases must be an array');
    const aliases = [...new Set(body['aliases'].map((a) => validateTrigger(a, 'aliases')))];
    if (aliases.length > 0) entry.aliases = aliases;
    else delete entry.aliases;
    touched = true;
  }
  const permissionRaw = body['permission_group'] ?? body['permission'];
  if (permissionRaw !== undefined) {
    const permission = str(permissionRaw);
    if (!COMMAND_PERMISSIONS.has(permission)) {
      throw bad('permission_group must be admin, member, everyone, group_admin or shared_group_admin');
    }
    entry.permission = permission as CommandPermission;
    touched = true;
  }
  if (!touched) throw bad('no updatable field: enabled, alias, aliases, permission_group');

  // Trigger collision check against every other command's live triggers.
  const ownTriggers = new Set([
    ...(entry.alias ? [entry.alias] : [String(item['handler_name']).toLowerCase()]),
    ...(entry.aliases ?? []),
  ]);
  for (const other of items) {
    if (other['handler_full_name'] === commandId) continue;
    const otherTriggers = [
      String(other['current_fragment']).toLowerCase(),
      ...(other['aliases'] as string[]).map((a) => a.toLowerCase()),
    ];
    for (const trigger of otherTriggers) {
      if (ownTriggers.has(trigger)) {
        throw conflict(
          `trigger '${trigger}' already belongs to ${String(other['handler_full_name'])}`,
        );
      }
    }
  }

  if (Object.keys(entry).length > 0) policy.commands[commandId] = entry;
  else delete policy.commands[commandId];
  await saveToolCommandPolicy(ctx, policy);
  const updated = commandItems(ctx, policy)
    .find((i) => i['handler_full_name'] === commandId);
  return ok({
    ...updated,
    saved: true,
    persisted: true,
    // Pipeline `?` dispatch re-reads the policy per command message.
    applied: true,
    restart_required: false,
    note: 'applied live: trigger/enabled/permission checked at dispatch; '
      + 'group_admin/shared_group_admin enforce as bot-manager-only '
      + '(MohoBot has no group-admin identity)',
  });
}

interface ToolItem extends Rec {
  id: string;
  name: string;
  origin: string;
  origin_name: string;
}
function toolItems(ctx: V1Context, policy: ToolCommandPolicy): ToolItem[] {
  const items: ToolItem[] = [];
  const push = (item: ToolItem): void => {
    const entry = policy.tools[item.id];
    item['active'] = entry?.enabled !== false;
    if (entry?.permission) {
      item['permission'] = entry.permission;
      item['permission_configured'] = true;
    }
    items.push(item);
  };
  for (const tool of listOperatorToolDescriptors()) {
    push({
      id: toolPolicyKey('operator', 'MohoBot Operator', tool.name),
      name: tool.name,
      description: `${tool.description} (${tool.usage})`,
      active: true,
      readonly: tool.risk === 'read',
      origin: 'operator',
      origin_name: 'MohoBot Operator',
      permission: 'admin',
      permission_configured: true,
      parameters: { properties: {} },
    });
  }
  push({
    id: toolPolicyKey('builtin', 'MohoBot Builtin', 'search_song'),
    name: 'search_song',
    description: '查询虚拟歌手歌曲库，按歌名或关键词返回歌曲信息（chat tool，歌曲库启用时注册）',
    active: true,
    readonly: true,
    origin: 'builtin',
    origin_name: 'MohoBot Builtin',
    permission: 'member',
    permission_configured: false,
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: '歌名或搜索关键词' } },
      required: ['query'],
    },
  });
  for (const [name, description, readonly, properties, required] of [
    ['workspace_write_file', '把文本写入当前项目工作区（chat tool，仅关联项目的 webchat 会话可用）', false,
      { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']],
    ['workspace_read_file', '读取当前项目工作区文本文件（chat tool，仅关联项目的 webchat 会话可用）', true,
      { path: { type: 'string' } }, ['path']],
    ['workspace_list_files', '列出当前项目工作区目录（chat tool，仅关联项目的 webchat 会话可用）', true,
      { path: { type: 'string' } }, []],
  ] as const) {
    push({
      id: toolPolicyKey('builtin', 'MohoBot Builtin', name),
      name,
      description,
      active: true,
      readonly,
      origin: 'builtin',
      origin_name: 'MohoBot Builtin',
      permission: 'member',
      permission_configured: false,
      parameters: { type: 'object', properties, required },
    });
  }
  const deps = depsOf(ctx);
  const mcp = deps.opts?.mcp ?? deps.mcp;
  if (mcp) {
    for (const tool of mcp.tools()) {
      push({
        id: toolPolicyKey('mcp', tool.server, tool.name),
        name: tool.name,
        description: tool.description ?? '',
        active: true,
        readonly: false,
        origin: 'mcp',
        origin_name: tool.server,
        permission: 'member',
        permission_configured: false,
        parameters: tool.inputSchema ?? { properties: {} },
      });
    }
  }
  return items;
}
async function listTools(ctx: V1Context): Promise<Result> {
  const policy = await loadToolCommandPolicy(ctx);
  let items = toolItems(ctx, policy);
  const enabled = queryOf(ctx)['enabled'];
  if (enabled !== undefined) {
    const want = enabled === true || enabled === 'true';
    items = items.filter((i) => i['active'] === want);
  }
  return ok(items);
}
function findTool(ctx: V1Context, policy: ToolCommandPolicy, toolId: string): ToolItem {
  const tool = toolItems(ctx, policy).find((i) => i.id === toolId
    || i.name === toolId
    || `${i.origin_name}.${i.name}` === toolId
    || `${i.origin}.${i.name}` === toolId);
  if (!tool) throw notFound(`tool not found: ${toolId}`);
  return tool;
}
async function setToolEnabled(ctx: V1Context): Promise<Result> {
  const policy = await loadToolCommandPolicy(ctx);
  const tool = findTool(ctx, policy, str(paramsOf(ctx)['tool_id']));
  if (typeof bodyOf(ctx)['enabled'] !== 'boolean') throw bad('enabled must be a boolean');
  const enabled = bodyOf(ctx)['enabled'] as boolean;
  policy.tools[tool.id] = { ...(policy.tools[tool.id] ?? {}), enabled };
  await saveToolCommandPolicy(ctx, policy);
  const live = await applyToolCommandPolicyLive(ctx, policy);
  // Operator tools are gated per dispatch from KV + live snapshot, so
  // they apply even without the registry fan-out capability.
  const applied = tool.origin === 'operator' ? true : live.applied;
  return ok({
    id: tool.id,
    name: tool.name,
    origin: tool.origin,
    origin_name: tool.origin_name,
    enabled,
    active: enabled,
    saved: true,
    persisted: true,
    applied,
    restart_required: !applied,
    bots: live.bots,
    ...(live.live_error ? { live_error: live.live_error } : {}),
    note: applied
      ? 'applied live (disabled tools are removed from the chat-tool registry; operator tools are gated at ?op dispatch)'
      : 'saved, but no live registry fan-out is wired; applies on next bot start',
  });
}
async function setToolPermission(ctx: V1Context): Promise<Result> {
  const policy = await loadToolCommandPolicy(ctx);
  const tool = findTool(ctx, policy, str(paramsOf(ctx)['tool_id']));
  const permission = str(bodyOf(ctx)['permission']);
  if (permission !== 'admin' && permission !== 'member') throw bad('permission must be admin or member');
  policy.tools[tool.id] = {
    ...(policy.tools[tool.id] ?? {}),
    permission: permission as 'admin' | 'member',
  };
  await saveToolCommandPolicy(ctx, policy);
  const live = await applyToolCommandPolicyLive(ctx, policy);
  const applied = tool.origin === 'operator' ? true : live.applied;
  return ok({
    id: tool.id,
    name: tool.name,
    origin: tool.origin,
    origin_name: tool.origin_name,
    permission,
    permission_configured: true,
    saved: true,
    persisted: true,
    applied,
    restart_required: !applied,
    bots: live.bots,
    ...(live.live_error ? { live_error: live.live_error } : {}),
    note: applied
      ? 'applied live: admin tools are only offered to and callable by bot-manager authors'
      : 'saved, but no live registry fan-out is wired; applies on next bot start',
  });
}

/* ------------------------------------------- updates / changelogs / pip */

/* 实现在 updates.ts：check/releases/changelogs/progress 做真；
 * apply dangerous+confirmation，默认拒绝，opt-in 后受控子进程执行。 */
function updatesDepsOf(deps: MiscDeps): UpdatesDeps {
  return deps.opts?.updates ?? deps.updates ?? {};
}
async function checkUpdate(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const refresh = ['1', 'true'].includes(str(queryOf(ctx)['refresh']).toLowerCase());
  return checkForUpdates(rootDirOf(deps), updatesDepsOf(deps), { refresh });
}
async function listReleases(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  return listUpdateReleases(rootDirOf(deps), updatesDepsOf(deps));
}
async function updateCore(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  return applyUpdate(rootDirOf(deps), dataDirOf(deps), 'core', bodyOf(ctx), updatesDepsOf(deps));
}
async function updateDashboard(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  return applyUpdate(rootDirOf(deps), dataDirOf(deps), 'dashboard', bodyOf(ctx), updatesDepsOf(deps));
}
async function updateProgress(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  return readUpdateProgress(
    rootDirOf(deps), str(paramsOf(ctx)['task_id']), updatesDepsOf(deps), dataDirOf(deps),
  );
}
async function pipInstallDegraded(): Promise<Result> {
  return pipInstallRefusal();
}
async function listChangelogs(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  return listUpdateChangelogs(rootDirOf(deps), updatesDepsOf(deps));
}
async function getChangelog(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  return getUpdateChangelog(rootDirOf(deps), str(paramsOf(ctx)['version']), updatesDepsOf(deps));
}

/* ------------------------------------------------------------------ trace */

function traceStoreOf(ctx: V1Context): TraceStore {
  const deps = depsOf(ctx);
  return resolveTraceStore({
    traceStore: deps.traceStore,
    dataDir: dataDirOf(deps),
    rootDir: rootDirOf(deps),
  });
}
function traceBool(value: unknown): boolean | undefined {
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return undefined;
}
async function listTraces(ctx: V1Context): Promise<Result> {
  const query = queryOf(ctx);
  const store = traceStoreOf(ctx);
  try {
    const result = store.list({
      page: Number(query['page']) || undefined,
      limit: Number(query['limit']) || undefined,
      cursor: str(query['cursor']) || undefined,
      query: str(query['query']) || undefined,
      errors: traceBool(query['errors']),
      models: traceBool(query['models']),
      plugins: traceBool(query['plugins']),
      source: str(query['source']) || undefined,
      status: str(query['status']) || undefined,
      botId: str(query['bot_id']) || undefined,
      sessionId: str(query['session_id']) || undefined,
      provider: str(query['provider']) || undefined,
      model: str(query['model']) || undefined,
    });
    return ok({
      ...result,
      storage: store.storageInfo(),
      settings: store.getSettings(),
    });
  } catch (error) {
    if (error instanceof TraceStoreError) throw new MiscError(error.status, error.message);
    throw error;
  }
}
async function getTraceDetail(ctx: V1Context): Promise<Result> {
  const traceId = str(paramsOf(ctx)['trace_id']);
  const record = traceStoreOf(ctx).get(traceId);
  if (!record) throw notFound(`trace not found: ${traceId}`);
  // Summary trace: one root span plus start/finish events. Plugin/agent
  // sub-spans are not instrumented yet, so none are fabricated here.
  return ok({
    ...record,
    trace: record,
    spans: [{
      name: `${record.source}.chat`,
      status: record.status,
      started_at: record.started_at,
      finished_at: record.finished_at,
      duration_ms: record.duration_ms,
      attributes: {
        source: record.source,
        outcome: record.outcome,
        bot_id: record.bot_id,
        session_id: record.session_id,
        provider: record.provider,
        model: record.model,
        input_tokens: record.input_tokens,
        output_tokens: record.output_tokens,
        tool_calls: record.tool_calls,
        plugin_calls: record.plugin_calls,
        error_code: record.error_code,
      },
    }],
    events: [
      { type: 'trace.started', at: record.started_at },
      {
        type: record.status === 'error' ? 'trace.error' : 'trace.finished',
        at: record.finished_at,
        outcome: record.outcome,
        ...(record.error_code ? { error_code: record.error_code } : {}),
      },
    ],
  });
}
async function getTraceSettings(ctx: V1Context): Promise<Result> {
  const store = traceStoreOf(ctx);
  return ok({ ...store.getSettings(), storage: store.storageInfo() });
}
async function updateTraceSettings(ctx: V1Context): Promise<Result> {
  const store = traceStoreOf(ctx);
  try {
    const settings = store.updateSettings(bodyOf(ctx));
    return ok({ ...settings, storage: store.storageInfo() });
  } catch (error) {
    if (error instanceof TraceStoreError) throw new MiscError(error.status, error.message);
    throw error;
  }
}

/* -------------------------------------------------------------------- t2i */

const T2I_BASE_CONTENT = T2I_BASE_TEMPLATE;
interface T2iRecord { name: string; content: string; updated_at: string }
function validateT2iName(raw: unknown): string {
  const name = str(raw);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw bad('invalid template name');
  return name;
}
async function loadT2i(storage: MiscKv | undefined, name: string): Promise<T2iRecord | undefined> {
  if (!storage) return undefined;
  return kvGet<T2iRecord>(storage, kvKey('t2i', name));
}
async function listT2iTemplates(ctx: V1Context): Promise<Result> {
  const storage = storageOf(depsOf(ctx));
  const records = storage ? await kvList<T2iRecord>(storage, 't2i') : [];
  const names = ['base', ...records.map((r) => r.name).filter((n) => n !== 'base').sort()];
  return ok(names);
}
async function getT2iTemplate(ctx: V1Context): Promise<Result> {
  const name = validateT2iName(paramsOf(ctx)['name']);
  const record = await loadT2i(storageOf(depsOf(ctx)), name);
  if (record) return ok({ name, content: record.content, applied: true });
  if (name === 'base') return ok({ name, content: T2I_BASE_CONTENT, applied: true });
  throw notFound(`t2i template not found: ${name}`);
}
async function createT2iTemplate(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const body = bodyOf(ctx);
  const name = validateT2iName(body['name']);
  if (name === 'base') throw conflict('base template already exists; update it instead');
  if (typeof body['content'] !== 'string' || body['content'].length > 1_000_000) throw bad('content is required (max 1MB)');
  if (await loadT2i(storage, name)) throw conflict(`t2i template already exists: ${name}`);
  const record: T2iRecord = { name, content: body['content'], updated_at: new Date().toISOString() };
  await storage.save(kvKey('t2i', name), record);
  return ok({ name, content: record.content, applied: true }, 201);
}
async function updateT2iTemplate(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const name = validateT2iName(paramsOf(ctx)['name']);
  const content = bodyOf(ctx)['content'];
  if (typeof content !== 'string' || content.length > 1_000_000) throw bad('content is required (max 1MB)');
  if (name !== 'base' && !(await loadT2i(storage, name))) throw notFound(`t2i template not found: ${name}`);
  const record: T2iRecord = { name, content, updated_at: new Date().toISOString() };
  await storage.save(kvKey('t2i', name), record);
  return ok({ name, content, applied: true });
}
async function deleteT2iTemplate(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const name = validateT2iName(paramsOf(ctx)['name']);
  if (name === 'base') throw conflict('base template cannot be deleted; reset it instead');
  if (!(await loadT2i(storage, name))) throw notFound(`t2i template not found: ${name}`);
  await storage.delete(kvKey('t2i', name));
  const active = await kvGet<{ name: string }>(storage, `${KV}t2i-active`);
  if (active?.name === name) await storage.save(`${KV}t2i-active`, { name: 'base' });
  return ok({ name, deleted: true, applied: true });
}
async function getActiveT2iTemplate(ctx: V1Context): Promise<Result> {
  const storage = storageOf(depsOf(ctx));
  const active = storage ? await kvGet<{ name: string }>(storage, `${KV}t2i-active`) : undefined;
  return ok({ active_template: active?.name ?? 'base', applied: true });
}
async function setActiveT2iTemplate(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  const name = validateT2iName(bodyOf(ctx)['name']);
  if (name !== 'base' && !(await loadT2i(storage, name))) throw notFound(`t2i template not found: ${name}`);
  await storage.save(`${KV}t2i-active`, { name });
  return ok({ active_template: name, applied: true });
}
async function resetDefaultT2iTemplate(ctx: V1Context): Promise<Result> {
  const storage = requireStorage(depsOf(ctx));
  await storage.delete(kvKey('t2i', 'base'));
  return ok({ name: 'base', content: T2I_BASE_CONTENT, applied: true });
}

/**
 * POST /api/v1/t2i/render — the consumer that makes templates real:
 * renders text with the active template (or a named one, or inline
 * `template_content` for unsaved editor previews) into SVG. The
 * dashboard editor consumes this for its render preview + PNG export
 * (browser canvas rasterizes the SVG); the chat pipeline consumes
 * the same renderer + active template for long replies (ai.t2i).
 * format=png is refused with a structured 422 carrying
 * T2I_CAPABILITIES: no rasterizer/font in the dependency tree, and a
 * fake PNG would be a lie. format=html returns sanitized,
 * variable-substituted template HTML for browser preview.
 */
async function renderT2i(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const storage = storageOf(deps);
  const body = bodyOf(ctx);
  const text = typeof body['text'] === 'string' ? body['text']
    : typeof body['content'] === 'string' ? body['content'] : '';
  if (!text.trim() || text.length > 20_000) throw bad('text is required (max 20000 chars)');
  const format = typeof body['format'] === 'string' ? body['format'].toLowerCase() : 'svg';
  if (format === 'png') {
    throw new MiscError(422,
      't2i PNG rendering is not available server-side (SVG-only): '
      + 'MohoBot has no rasterizer/font dependency '
      + '(sharp/canvas/resvg/headless browser); use format=svg, or export '
      + 'PNG from the dashboard editor (browser canvas rasterization)',
      { capabilities: T2I_CAPABILITIES });
  }
  if (format !== 'svg' && format !== 'html') throw bad(`unsupported t2i format: ${format}`);
  let width: number | undefined;
  if (body['width'] !== undefined) {
    if (typeof body['width'] !== 'number' || !Number.isFinite(body['width'])) {
      throw bad('width must be a number');
    }
    width = body['width'];
  }
  let name: string;
  let content: string;
  if (body['template_content'] !== undefined) {
    // Inline template (dashboard editor preview of unsaved edits).
    // Same sanitization path as stored templates; never persisted.
    if (typeof body['template_content'] !== 'string'
      || body['template_content'].length > 200_000) {
      throw bad('template_content must be a string (max 200000 chars)');
    }
    name = 'inline';
    content = body['template_content'];
  } else if (body['template'] !== undefined) {
    name = validateT2iName(body['template']);
    const record = await loadT2i(storage, name);
    if (record) content = record.content;
    else if (name === 'base') content = T2I_BASE_CONTENT;
    else throw notFound(`t2i template not found: ${name}`);
  } else {
    const active = storage ? await kvGet<{ name: string }>(storage, `${KV}t2i-active`) : undefined;
    name = active?.name ?? 'base';
    const record = await loadT2i(storage, name);
    if (record) content = record.content;
    else { name = 'base'; content = T2I_BASE_CONTENT; }
  }
  if (format === 'html') {
    return ok({
      format: 'html',
      content_type: 'text/html; charset=utf-8',
      template: name,
      capabilities: T2I_CAPABILITIES,
      sanitized: true,
      html: substituteTemplate(content, { text, version: miscVersion(rootDirOf(deps)) }),
    });
  }
  const rendered = renderT2iSvg({ template: content, text, width });
  return ok({
    format: 'svg',
    content_type: 'image/svg+xml',
    template: name,
    capabilities: T2I_CAPABILITIES,
    renderer: 'mohobot-svg-text',
    sanitized: true,
    width: rendered.width,
    height: rendered.height,
    style: {
      background: rendered.style.background,
      color: rendered.style.color,
      font_size: rendered.style.fontSize,
    },
    svg: rendered.svg,
  });
}

/* ------------------------------------------------------- page bridge SDK */

async function pluginPageBridgeSdk(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const candidates = [
    path.join(rootDirOf(deps), 'dashboard', 'public', 'plugin_page_bridge.js'),
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..', '..', '..', '..', 'dashboard', 'public', 'plugin_page_bridge.js',
    ),
  ];
  for (const candidate of candidates) {
    try {
      const data = fs.readFileSync(candidate);
      return {
        status: 200,
        body: data,
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': String(data.length),
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=3600',
        },
      };
    } catch { /* try next */ }
  }
  throw notFound('plugin page bridge SDK not found (dashboard/public/plugin_page_bridge.js)');
}

/* ----------------------------------------------------------------- routes */

type RouteMeta = {
  permission: AdminPermission;
  risk: 'read' | 'reversible' | 'impact' | 'dangerous';
  confirmation: boolean;
  status: 'real' | 'degraded';
  transport?: 'json' | 'binary' | 'multipart';
};
function route(
  method: V1Method, pathName: string, action: string, meta: RouteMeta,
  handler: (ctx: V1Context) => Promise<Result> | Result,
): V1Route {
  return defineRoute({
    // 类型标注级断言（运行时不变）：本域若干 permission 字面量
    // （updates.* / trace.* / commands.write /
    // sessions.write / tools.write）尚不在 AdminPermission 联合内，
    // 补进 rbac 联合与角色 grants 属域主人的逻辑决策，待收口后
    // 把 RouteMeta.permission / method 收紧为真类型并删掉断言。
    method: method as V1Method, path: pathName, action,
    permission: meta.permission as AdminPermission,
    risk: meta.risk,
    confirmation: meta.confirmation,
    auth: 'session',
    status: meta.status,
    transport: meta.transport ?? 'json',
    handler: guard(handler),
  });
}
const read = (permission: AdminPermission, status: 'real' | 'degraded' = 'real'): RouteMeta =>
  ({ permission, risk: 'read', confirmation: false, status });
const write = (permission: AdminPermission, status: 'real' | 'degraded' = 'real'): RouteMeta =>
  ({ permission, risk: 'impact', confirmation: true, status });
const danger = (permission: AdminPermission, status: 'real' | 'degraded' = 'real'): RouteMeta =>
  ({ permission, risk: 'dangerous', confirmation: true, status });

export const routes: V1Route[] = [
  // config-routes（持久化 + session-policy 运行时消费）
  route('GET', '/api/v1/config-routes', 'v1.config-routes.list', read('config.read'), listConfigRoutes),
  route('PUT', '/api/v1/config-routes', 'v1.config-routes.replace', write('config.write'), replaceConfigRoutes),
  route('PUT', '/api/v1/config-routes/{umo}', 'v1.config-routes.upsert', write('config.write'), upsertConfigRoute),
  route('DELETE', '/api/v1/config-routes/{umo}', 'v1.config-routes.delete', write('config.write'), deleteConfigRoute),
  // sessions 规则 / overrides / active / senders
  route('GET', '/api/v1/sessions/active-umos', 'v1.sessions.active-umos', read('sessions.read'), listActiveUmos),
  route('GET', '/api/v1/sessions/senders', 'v1.sessions.senders', read('sessions.read'), listSessionSenders),
  route('GET', '/api/v1/sessions/overrides', 'v1.sessions.overrides', read('sessions.read'), async (ctx) => {
    const umo = str(queryOf(ctx)['umo']);
    if (!umo) throw bad('umo is required');
    const profileId = queryOf(ctx)['profile_id'];
    return ok(await sessionOverridesDetail(ctx, umo, typeof profileId === 'string' ? profileId : undefined));
  }),
  route('GET', '/api/v1/sessions/rules', 'v1.sessions.rules.list', read('sessions.read'), listSessionRules),
  route('POST', '/api/v1/sessions/rules', 'v1.sessions.rules.upsert', write('sessions.write'), upsertSessionRule),
  route('POST', '/api/v1/sessions/rules/delete', 'v1.sessions.rules.delete', write('sessions.write'), deleteSessionRules),
  // session-groups
  route('GET', '/api/v1/session-groups', 'v1.session-groups.list', read('sessions.read'), listSessionGroups),
  route('POST', '/api/v1/session-groups', 'v1.session-groups.create', write('sessions.write'), createSessionGroup),
  route('PUT', '/api/v1/session-groups/{group_id}', 'v1.session-groups.update', write('sessions.write'), updateSessionGroup),
  route('DELETE', '/api/v1/session-groups/{group_id}', 'v1.session-groups.delete', write('sessions.write'), deleteSessionGroup),
  // cron / jobs（interval + future tasks + KV job 定义）
  route('GET', '/api/v1/cron/jobs', 'v1.cron.jobs.list', read('cron.read'), listCronJobs),
  route('POST', '/api/v1/cron/jobs', 'v1.cron.jobs.create', write('cron.write'), createCronJob),
  route('PATCH', '/api/v1/cron/jobs/{job_id}', 'v1.cron.jobs.update', write('cron.write'), updateCronJob),
  route('DELETE', '/api/v1/cron/jobs/{job_id}', 'v1.cron.jobs.delete', danger('cron.write'), deleteCronJob),
  route('POST', '/api/v1/cron/jobs/{job_id}/run', 'v1.cron.jobs.run', write('cron.write'), runCronJob),
  // backups（字面量段 upload/tasks 先于 {filename}）
  route('GET', '/api/v1/backups', 'v1.backups.list', read('backups.read'), listBackups),
  route('POST', '/api/v1/backups', 'v1.backups.create', write('backups.write'), createBackup),
  route('POST', '/api/v1/backups/upload', 'v1.backups.upload', { ...write('backups.write'), transport: 'multipart' }, uploadBackup),
  route('POST', '/api/v1/backups/upload/init', 'v1.backups.upload.init', write('backups.write'), initBackupUpload),
  route('POST', '/api/v1/backups/upload/chunk', 'v1.backups.upload.chunk', { ...write('backups.write'), transport: 'multipart' }, uploadBackupChunk),
  route('POST', '/api/v1/backups/upload/complete', 'v1.backups.upload.complete', write('backups.write'), completeBackupUpload),
  route('POST', '/api/v1/backups/upload/abort', 'v1.backups.upload.abort', write('backups.write'), abortBackupUpload),
  route('POST', '/api/v1/backups/upload/status', 'v1.backups.upload.status', read('backups.read'), statusBackupUpload),
  route('GET', '/api/v1/backups/tasks/{task_id}', 'v1.backups.tasks.progress', read('backups.read'), backupProgress),
  route('GET', '/api/v1/backups/{filename}', 'v1.backups.download', { ...read('backups.read'), transport: 'binary' }, downloadBackup),
  route('PATCH', '/api/v1/backups/{filename}', 'v1.backups.rename', write('backups.write'), renameBackup),
  route('DELETE', '/api/v1/backups/{filename}', 'v1.backups.delete', danger('backups.write'), deleteBackup),
  route('POST', '/api/v1/backups/{filename}/check', 'v1.backups.check', read('backups.read'), checkBackup),
  route('POST', '/api/v1/backups/{filename}/import', 'v1.backups.import', danger('backups.write'), importBackup),
  // commands / tools（列表真，写持久化 + 运行时消费）
  route('GET', '/api/v1/commands', 'v1.commands.list', read('commands.read'), listCommands),
  route('GET', '/api/v1/commands/conflicts', 'v1.commands.conflicts', read('commands.read'), listCommandConflicts),
  route('PATCH', '/api/v1/commands/{command_id}', 'v1.commands.update', write('commands.write'), updateCommand),
  route('GET', '/api/v1/tools', 'v1.tools.list', read('tools.read'), listTools),
  route('PATCH', '/api/v1/tools/{tool_id}/enabled', 'v1.tools.enabled', write('tools.write'), setToolEnabled),
  route('PATCH', '/api/v1/tools/{tool_id}/permission', 'v1.tools.permission', write('tools.write'), setToolPermission),
  // updates / changelogs（读做真；apply opt-in 受控执行 real，pip 无消费者保持 degraded）
  route('GET', '/api/v1/updates/check', 'v1.updates.check', read('updates.read'), checkUpdate),
  route('GET', '/api/v1/updates/releases', 'v1.updates.releases', read('updates.read'), listReleases),
  route('POST', '/api/v1/updates/core', 'v1.updates.core', danger('updates.write'), updateCore),
  route('POST', '/api/v1/updates/dashboard', 'v1.updates.dashboard', danger('updates.write'), updateDashboard),
  route('GET', '/api/v1/updates/progress/{task_id}', 'v1.updates.progress', read('updates.read'), updateProgress),
  route('POST', '/api/v1/pip/install', 'v1.pip.install', danger('updates.write', 'degraded'), pipInstallDegraded),
  route('GET', '/api/v1/changelogs', 'v1.changelogs.list', read('updates.read'), listChangelogs),
  route('GET', '/api/v1/changelogs/{version}', 'v1.changelogs.get', read('updates.read'), getChangelog),
  // trace（real：trace-store；settings 字面量先于 {trace_id}）
  route('GET', '/api/v1/trace/history', 'v1.trace.history', read('trace.read'), listTraces),
  route('GET', '/api/v1/trace/settings', 'v1.trace.settings.get', read('trace.read'), getTraceSettings),
  route('PUT', '/api/v1/trace/settings', 'v1.trace.settings.update', write('trace.write'), updateTraceSettings),
  route('GET', '/api/v1/trace/{trace_id}', 'v1.trace.detail', read('trace.read'), getTraceDetail),
  // t2i（模板持久化 + render 真消费 active 模板 -> real；编辑器渲染
  // 预览/PNG 导出与聊天管线 ai.t2i 均消费；active/default 字面量先于 {name}）
  route('GET', '/api/v1/t2i/templates', 'v1.t2i.templates.list', read('t2i.read'), listT2iTemplates),
  route('POST', '/api/v1/t2i/templates', 'v1.t2i.templates.create', write('t2i.write'), createT2iTemplate),
  route('GET', '/api/v1/t2i/templates/active', 'v1.t2i.templates.active.get', read('t2i.read'), getActiveT2iTemplate),
  route('PUT', '/api/v1/t2i/templates/active', 'v1.t2i.templates.active.set', write('t2i.write'), setActiveT2iTemplate),
  route('POST', '/api/v1/t2i/templates/default/reset', 'v1.t2i.templates.default.reset', write('t2i.write'), resetDefaultT2iTemplate),
  route('GET', '/api/v1/t2i/templates/{name}', 'v1.t2i.templates.get', read('t2i.read'), getT2iTemplate),
  route('PUT', '/api/v1/t2i/templates/{name}', 'v1.t2i.templates.update', write('t2i.write'), updateT2iTemplate),
  route('DELETE', '/api/v1/t2i/templates/{name}', 'v1.t2i.templates.delete', danger('t2i.write'), deleteT2iTemplate),
  route('POST', '/api/v1/t2i/render', 'v1.t2i.render', read('t2i.read'), renderT2i),
  // page-bridge-sdk.js 由 plugin-install 域注册（public，插件页 iframe 需免登录加载）
];
