/**
 * MohoBot 专属 `/api/v1/moho/*` 域（旧 /api 退场第一批，见
 * docs/OLD_API_RETIREMENT.md）。
 *
 * AstrBot 没有世界/设备/好感度/记忆/黑话这些概念，所以专属页不硬套
 * AstrBot 形状，而是进 `/api/v1/moho/*` 专属域（ASTRBOT_PARITY.md
 * 退场标准第 2 条允许的路径）。本域是旧路由的等价迁移：
 * - 业务直接复用旧 handler 背后的同一批 store（WorldStore /
 *   DeviceStore / AffinityStore / MemoryAdminService / JargonMemory），
 *   不复制业务逻辑；旧 `/api/*` 对应路由已在退役批删除（见退场文档）。
 * - permission / risk / confirmation 与旧 route-policy 逐条对齐，
 *   不降级（见每条 defineRoute 上方的旧路由标注）。
 * - 响应走 v1 envelope `{ status:'ok', data:{...} }`，data 内部字段
 *   与旧 `{ ok:true, ... }` 的 payload 一致，前端 api 层做形状适配。
 *
 * deps：只用 V1Deps 已有字段（rootDir / storage / logger / snapshots），
 * store 按旧 api-router 的方式 per-request 构造（World/Device 本就
 * per-bot 新建实例；Affinity/Jargon/Memory 用共享 storage）。
 *
 * 第三批（C 类补域，见 docs/OLD_API_RETIREMENT.md）：models / metrics /
 * users / auth sessions / temporary-tokens / audit 类 / discord-chat-log /
 * guild / per-bot gateway+plugins / tasks pause+resume+reconcile。
 * 同样只复用旧 handler 背后的同一批 facade（AdminAuthService /
 * ModelCatalogStore / ModelOperationsDashboard / OpsControlFacade /
 * BotControlFacade / GuildPlanner / TaskControlFacade / FutureTaskStore），
 * permission / risk / confirmation 与旧 policy 逐条对齐，含旧 handler
 * 内部的细粒度校验（users.role.assign / users.disable / tokens.create
 * 角色上限 / future task owner 隔离）。catalog / modelDashboard 由
 * AdminServer.#v1Deps 注入与旧路由同一实例；缺省时按 server 的构造方式
 * 现场组装（同一批类与 snapshots），不复制业务。
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { HttpError } from '../../api-errors.js';
import { AffinityStore, type AffinityDeltaReason } from '../../affinity.js';
import { DeviceStore } from '../../device.js';
import { WorldStore } from '../../world.js';
import { RuleDayPlanner } from '../../day-planner.js';
import { listPersistentDomains, queryPersistentTraces } from '../../world-isolation.js';
import { parseDevicePatch } from '../../input-validation.js';
import { MemoryAdminService } from '../../../memory/admin-service.js';
import { JargonMemory } from '../../../memory/jargon-memory.js';
import type { Storage } from '../../../storage/types.js';
import type { Logger } from '../../../core/logger.js';
import { can, type AdminPrincipal, type AdminRole } from '../../rbac.js';
import type { AdminAuthService } from '../../auth-service.js';
import { ModelCatalogStore, recommend } from '../../../ai/model-catalog.js';
import { ModelOperationsDashboard } from '../../../ai/model-operations.js';
import type { BotSnapshot } from '../../../bot/runtime.js';
import { runtimeMetrics } from '../../../core/runtime-metrics.js';
import { ADMIN_ACTIONS } from '../../actions.js';
import { listOperatorToolDescriptors } from '../../../operator/tools.js';
import { listAudits as listDisclosureAudits } from '../../../social/disclosure.js';
import { DiscordDeliveryOutbox } from '../../../discord/outbox.js';
import type { BotControlFacade } from '../../bot-control.js';
import type { GuildPlanner } from '../../guild-plan.js';
import type { OpsControlFacade } from '../../ops-control.js';
import type { TaskControlFacade } from '../../task-control.js';
import type { FutureTaskStore } from '../../../tasks/future-task.js';
import type { DiscordChatDirection, DiscordChatLogBuffer } from '../../../core/discord-chat-log.js';
import { ExpressionMemoryGovernance } from '../../../memory/expression-memory-governance.js';
import type { ExpressionStatus } from '../../../memory/expression-memory.js';
import { SemanticMemoryGovernance } from '../../../memory/semantic-memory-governance.js';
import { behaviorDryRun, parseBehaviorDryRun } from '../../behavior-dry-run.js';
import { CharacterCatalog } from '../../../characters/catalog.js';
import { importCharacters, type CharacterImportItem } from '../../../characters/import.js';
import type { CrossChatInput, CrossChatResult } from '../../../characters/cross-chat.js';
import { defaultPolicy as mcpDefaultPolicy } from '../../../mcp/permissions.js';
import type { McpManager } from '../../../mcp/manager.js';
import type { ExtensionsControl } from '../../extensions-control.js';
import type { DebugChatFacade } from '../../debug-chat.js';
import { BotsConfigStore } from './bots-store.js';
import { BotConfigSchema } from '../../../config/schema.js';
import { deepMerge } from '../../../config/loader.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

type Rec = Record<string, unknown>;
type Result = { status: number; body: unknown };

function ok(data: unknown, status = 200): Result {
  return { status, body: { status: 'ok', data } };
}
function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
function bodyOf(ctx: V1Context): Rec {
  return rec(ctx.body);
}
function queryOf(ctx: V1Context): URLSearchParams {
  const q = (ctx as { query?: unknown }).query;
  if (q instanceof URLSearchParams) return q;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(rec(q))) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  return params;
}
function stringParam(ctx: V1Context, name: string): string | undefined {
  return queryOf(ctx).get(name) ?? undefined;
}
function intParam(ctx: V1Context, name: string): number | undefined {
  const raw = queryOf(ctx).get(name);
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, `invalid ${name}`);
  return Number(raw);
}

function rootDirOf(ctx: V1Context): string {
  const deps = rec(ctx.deps);
  const rootDir = deps.rootDir ?? rec(deps.opts).rootDir;
  if (typeof rootDir !== 'string' || !rootDir) throw new HttpError(409, 'rootDir unavailable');
  return rootDir;
}
function storageOf(ctx: V1Context): Storage {
  const deps = rec(ctx.deps);
  const storage = (deps.storage ?? rec(deps.opts).storage) as Storage | undefined;
  if (!storage) throw new HttpError(409, 'storage unavailable');
  return storage;
}
function loggerOf(ctx: V1Context): Logger {
  const deps = rec(ctx.deps);
  const logger = (deps.logger ?? rec(deps.opts).logger) as Logger | undefined;
  if (!logger) throw new HttpError(409, 'logger unavailable');
  return logger;
}

/** 与旧 AdminApiRouter.#stateBotId 完全一致的 bot 解析语义。 */
function stateBotId(ctx: V1Context, raw: unknown): string | undefined {
  const deps = rec(ctx.deps);
  const snapshots = (deps.snapshots ?? rec(deps.opts).snapshots) as
    | (() => Array<{ id: string }>)
    | undefined;
  const ids = (snapshots?.() ?? []).map((snapshot) => snapshot.id);
  if (typeof raw === 'string' && raw.trim()) {
    if (ids.length > 0 && !ids.includes(raw)) throw new HttpError(404, 'bot not found');
    return raw;
  }
  if (ids.length === 1) return ids[0];
  if (ids.length === 0) return undefined;
  throw new HttpError(400, 'botId required when multiple bots are configured');
}

function principalId(ctx: V1Context): string {
  return ctx.principal?.id ?? ctx.auth?.principal.id ?? 'admin';
}

/** 旧校验抛普通 Error（最终 500）；v1 统一映射为 400，不改变校验本身。 */
function badRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, error instanceof Error ? error.message : String(error));
  }
}
async function badRequestAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, error instanceof Error ? error.message : String(error));
  }
}

// ---- 第三批（C 类）deps 访问：与旧 AdminApiRouterDeps 同一批实例 ----

function depValue(ctx: V1Context, name: string): unknown {
  const deps = rec(ctx.deps);
  return deps[name] ?? rec(deps.opts)[name];
}
function requireDep<T>(ctx: V1Context, name: string, message: string): T {
  const value = depValue(ctx, name);
  if (!value) throw new HttpError(409, message);
  return value as T;
}
function authOf(ctx: V1Context): AdminAuthService {
  const auth = depValue(ctx, 'auth') ?? depValue(ctx, 'authService');
  if (!auth) throw new HttpError(409, 'auth service unavailable');
  return auth as AdminAuthService;
}
function snapshotsOf(ctx: V1Context): BotSnapshot[] {
  const deps = rec(ctx.deps);
  const snapshots = (deps.snapshots ?? rec(deps.opts).snapshots) as
    | (() => BotSnapshot[])
    | undefined;
  return snapshots?.() ?? [];
}
function catalogOf(ctx: V1Context): ModelCatalogStore {
  const catalog = depValue(ctx, 'catalog');
  if (catalog) return catalog as ModelCatalogStore;
  const deps = rec(ctx.deps);
  const dataDir = deps.dataDir ?? rec(deps.opts).dataDir;
  return new ModelCatalogStore(rootDirOf(ctx), {
    dataDir: typeof dataDir === 'string' ? dataDir : undefined,
  });
}
function modelDashboardOf(ctx: V1Context): ModelOperationsDashboard {
  const dashboard = depValue(ctx, 'modelDashboard');
  if (dashboard) return dashboard as ModelOperationsDashboard;
  // 与 AdminServer 构造旧 modelDashboard 的方式一致（同一 snapshots 源）。
  return new ModelOperationsDashboard({
    snapshots: () => snapshotsOf(ctx),
    usage: {
      totals: (botId, days) =>
        snapshotsOf(ctx).find((snapshot) => snapshot.id === botId)?.usage?.totals(botId, days)
        ?? Promise.resolve([]),
    },
  });
}
function principalOf(ctx: V1Context): AdminPrincipal {
  const principal = ctx.principal ?? ctx.auth?.principal;
  if (!principal) throw new HttpError(401, 'unauthorized');
  return principal;
}
const ROLES = new Set<AdminRole>(['viewer', 'operator', 'admin', 'developer']);
const ROLE_RANKS: Record<AdminRole, number> = { viewer: 0, operator: 1, admin: 2, developer: 3 };
/** 与旧 AdminApiRouter.#role / #assignableRole 完全一致。 */
function roleOf(value: unknown): AdminRole {
  const role = String(value ?? '');
  if (!ROLES.has(role as AdminRole)) throw new HttpError(400, 'invalid role');
  return role as AdminRole;
}
function assignableRole(ctx: V1Context, value: unknown): AdminRole {
  const role = roleOf(value);
  if (ROLE_RANKS[role] > ROLE_RANKS[principalOf(ctx).role]) {
    throw new HttpError(403, 'cannot assign higher role');
  }
  return role;
}
/** 与旧 AdminApiRouter.#defaultBotId 完全一致（guild 路由用）。 */
function defaultBotId(ctx: V1Context): string {
  const ids = snapshotsOf(ctx).map((snapshot) => snapshot.id);
  if (ids.length === 1) return ids[0]!;
  if (ids.length === 0) throw new HttpError(409, 'no bots available');
  throw new HttpError(400, 'botId required when multiple bots are configured');
}


// ---- 第四批（剩余 C 类）deps 访问 ----

/** 与旧 AdminApiRouterDeps.expressionGov 同一实例（server 注入）；缺省按 server 构造方式组装。 */
function expressionGovOf(ctx: V1Context): ExpressionMemoryGovernance {
  const gov = depValue(ctx, 'expressionGov');
  if (gov) return gov as ExpressionMemoryGovernance;
  return new ExpressionMemoryGovernance({ storage: storageOf(ctx), logger: loggerOf(ctx) });
}
/** 与旧 AdminApiRouterDeps.semanticGov 同一实例（server 注入）；缺省按 server 构造方式组装。 */
function semanticGovOf(ctx: V1Context): SemanticMemoryGovernance {
  const gov = depValue(ctx, 'semanticGov');
  if (gov) return gov as SemanticMemoryGovernance;
  return new SemanticMemoryGovernance(storageOf(ctx), loggerOf(ctx));
}
/** deps.characters 本就是旧路由同一 CharacterCatalog；缺省按 server 构造方式组装。 */
function charactersOf(ctx: V1Context): CharacterCatalog {
  const characters = depValue(ctx, 'characters');
  if (characters) return characters as CharacterCatalog;
  const deps = rec(ctx.deps);
  const dataDir = deps.dataDir ?? rec(deps.opts).dataDir;
  return new CharacterCatalog(rootDirOf(ctx), {
    dataDir: typeof dataDir === 'string' ? dataDir : undefined,
  });
}
/** 结构化镜像 server.ts 的 ConfigPublicationAdapter（避免 domain 反向 import server）。 */
interface ConfigPublicationLike {
  get(): Promise<unknown>;
  publish(input: Rec, principal: AdminPrincipal): Promise<unknown>;
  acknowledge?(input: Rec, principal: AdminPrincipal): Promise<unknown>;
  rollback?(input: Rec, principal: AdminPrincipal): Promise<unknown>;
  recordActivation?(input: Rec, principal: AdminPrincipal): Promise<unknown>;
  activationReceipts?(scope: string | undefined): Promise<unknown>;
}
function configPublicationOf(ctx: V1Context): ConfigPublicationLike | undefined {
  return depValue(ctx, 'configPublication') as ConfigPublicationLike | undefined;
}

/**
 * MohoBot 独有功能开关投影（WebUI 功能总览用，docs/MOHO_WEBUI.md）。
 * 只暴露布尔/计数/非敏感标量，绝不回吐原始配置（admin.userIds 只给计数，
 * webhook uuid 只给是否已配置）。开关真值来自 bot 配置文件（含
 * `<id>.local.yaml` 深合并，与 loader 一致）经 BotConfigSchema 补默认值；
 * 运行状态来自 snapshots。无配置文件的 runtime-only bot 标 source，
 * features 为 null（后端未暴露其配置，不假装默认值就是真值）。
 */
async function botFeatures(ctx: V1Context): Promise<Rec> {
  const deps = rec(ctx.deps);
  const dataDir = deps.dataDir ?? rec(deps.opts).dataDir;
  const store = new BotsConfigStore({
    ...(typeof dataDir === 'string' && dataDir ? { dataDir } : { rootDir: rootDirOf(ctx) }),
  });
  const snapshots = snapshotsOf(ctx);
  const byId = new Map<string, Rec>();
  for (const record of await store.list()) {
    let config: Rec = rec(record.config);
    if (record.localOverride) {
      for (const suffix of ['.local.yaml', '.local.yml']) {
        try {
          const local = parseYaml(await fs.readFile(path.join(store.botsDir, `${record.stem}${suffix}`), 'utf8'));
          if (local && typeof local === 'object' && !Array.isArray(local)) {
            config = deepMerge(config, local) as Rec;
          }
          break;
        } catch { /* 本地覆盖不可读时以主文件为准，下方 invalid 仍如实标注 */ }
      }
    }
    const snap = snapshots.find((b) => b.id === record.id);
    let features: Rec | null = null;
    let invalid = record.invalid;
    if (!invalid) {
      const parsed = BotConfigSchema.safeParse({ ...config, id: record.id });
      if (parsed.success) {
        const c = parsed.data;
        features = {
          emotion: c.emotion.enabled,
          songs: c.songs.enabled,
          messagePlanner: c.messagePlanner.enabled,
          useDecisionProvider: c.messagePlanner.useDecisionProvider,
          decisionThreshold: c.messagePlanner.decisionThreshold,
          proactiveParticipation: c.social.proactiveParticipation,
          proactiveChance: c.social.proactiveChance,
          talkGovernor: c.social.talkGovernor.enabled,
          talkGovernorHourlyBudget: c.social.talkGovernor.hourlyBudget,
          talkGovernorCooldownMs: c.social.talkGovernor.cooldownMs,
          jargonMemory: c.jargonMemory.enabled,
          personaAb: c.personaAb.enabled,
          presence: c.presence.enabled,
          adminPersona: c.admin.enabled,
          adminUserCount: c.admin.userIds.length,
          adminGuildCount: c.admin.guildIds.length,
          memoryEnabled: c.memory.enabled ?? true,
          memoryAdapter: c.memory.adapter ?? 'null',
          media: c.media.enabled ?? false,
          mediaVision: c.media.vision?.enabled ?? false,
          mediaOcr: c.media.ocr?.enabled ?? false,
          knowledge: c.knowledge.enabled,
          skills: c.skills.enabled,
          aiTools: c.ai.tools?.enabled ?? false,
          repeatGuard: c.repeatGuard.enabled,
          rateLimit: c.rateLimit.enabled,
          webhookEnabled: c.webhook.enabled,
          webhookConfigured: Boolean(c.webhook.uuid),
          discordRespondToMentionsOnly: c.discord.respondToMentionsOnly,
          discordRespondToDM: c.discord.respondToDM,
          discordIgnoreBots: c.discord.ignoreBots,
          discordLogChannelConfigured: Boolean(c.discord.logChannelId),
          sessionPersist: c.session.persist ?? true,
          contextSummary: c.session.contextSummary?.enabled ?? true,
        };
      } else {
        invalid = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      }
    }
    byId.set(record.id, {
      id: record.id, name: record.name, adapter: record.adapter,
      enabled: record.enabled, running: Boolean(snap?.running),
      gatewayConnected: Boolean(snap?.gateway?.connected),
      source: 'config-file', configFile: `data/config/bots/${record.file}`,
      localOverride: record.localOverride,
      ...(invalid ? { invalid } : {}),
      features,
    });
  }
  for (const snap of snapshots) {
    if (byId.has(snap.id)) continue;
    byId.set(snap.id, {
      id: snap.id, name: snap.name, adapter: snap.adapter,
      enabled: true, running: Boolean(snap.running),
      gatewayConnected: Boolean(snap.gateway?.connected),
      source: 'runtime-only', configFile: null, localOverride: false,
      features: null,
    });
  }
  return { bots: [...byId.values()], scope: 'bot-config-file' };
}

const AFFINITY_REASONS = new Set<AffinityDeltaReason>([
  'helpful', 'kind', 'shared-interest', 'conflict', 'ignored', 'manual',
]);

/**
 * 好感度调整入参。旧 parseAffinityAdjust 不接受 reason 字段（页面一直在
 * 发，旧路由实际会 400 unknown field）且 botId 必填；v1 接受合法 reason
 * 并允许单 bot 时省略 botId，其余边界（delta ±10、note ≤500、id ≤128、
 * 未知字段拒绝）与旧校验一致。
 */
function parseAffinityAdjustV1(ctx: V1Context): {
  botId: string; userId: string; delta: number; reason: AffinityDeltaReason; note?: string;
} {
  const input = bodyOf(ctx);
  const allowed = ['botId', 'userId', 'delta', 'reason', 'note'];
  const bad = Object.keys(input).filter((key) => !allowed.includes(key));
  if (bad.length) throw new HttpError(400, `unknown field: ${bad[0]}`);
  const delta = input.delta;
  if (typeof delta !== 'number' || !Number.isFinite(delta)) {
    throw new HttpError(400, 'delta must be finite');
  }
  if (delta < -10 || delta > 10) throw new HttpError(400, 'delta out of range');
  const note = input.note === undefined ? undefined : String(input.note).trim();
  if (note && note.length > 500) throw new HttpError(400, 'note too long');
  const reasonRaw = input.reason === undefined ? 'manual' : String(input.reason);
  if (!AFFINITY_REASONS.has(reasonRaw as AffinityDeltaReason)) {
    throw new HttpError(400, 'invalid reason');
  }
  const userId = String(input.userId ?? '').trim();
  if (!userId || userId.length > 128) throw new HttpError(400, 'invalid userId');
  const botId = stateBotId(ctx, input.botId);
  if (!botId) throw new HttpError(400, 'invalid botId');
  return {
    botId,
    userId,
    delta,
    reason: reasonRaw as AffinityDeltaReason,
    ...(note ? { note } : {}),
  };
}

export const routes: V1Route[] = [
  // 旧 GET /api/world（world.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/world', action: 'v1.moho.world.read',
    permission: 'world.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const botId = stateBotId(ctx, stringParam(ctx, 'botId'));
      return ok({ world: await new WorldStore(rootDirOf(ctx), botId).get() });
    },
  }),
  // 旧 GET /api/world/day-plan（world.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/world/day-plan', action: 'v1.moho.world.day-plan',
    permission: 'world.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const botId = stateBotId(ctx, stringParam(ctx, 'botId'));
      const world = await new WorldStore(rootDirOf(ctx), botId).get();
      const plan = await new RuleDayPlanner().plan({
        date: new Date().toISOString().slice(0, 10),
        character: 'MohoBot',
        world,
      });
      return ok({ plan });
    },
  }),
  // 旧 GET /api/world/schedule（world.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/world/schedule', action: 'v1.moho.world.schedule.read',
    permission: 'world.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const botId = stateBotId(ctx, stringParam(ctx, 'botId'));
      const world = await new WorldStore(rootDirOf(ctx), botId).get();
      return ok({ schedule: world.schedule, domains: await listPersistentDomains() });
    },
  }),
  // 旧 POST /api/world/tick（world.write / reversible / 无 confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/world/tick', action: 'v1.moho.world.tick',
    permission: 'world.write', risk: 'reversible', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const botId = stateBotId(ctx, bodyOf(ctx).botId);
      return ok({ world: await new WorldStore(rootDirOf(ctx), botId).tick() });
    },
  }),
  // 旧 POST /api/world/events（world.write / reversible / 无 confirmation，201）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/world/events', action: 'v1.moho.world.events',
    permission: 'world.write', risk: 'reversible', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const botId = stateBotId(ctx, input.botId);
      const world = await new WorldStore(rootDirOf(ctx), botId)
        .event(String(input.type ?? 'social'), String(input.text ?? '').trim());
      return ok({ world }, 201);
    },
  }),
  // 旧 POST /api/world/schedule/{id}/trust（world.confirm / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/world/schedule/{schedule_id}/trust',
    action: 'v1.moho.world.schedule.confirm',
    permission: 'world.confirm', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const trust = String(input.trust ?? 'candidate');
      if (!['candidate', 'confirmed', 'rejected'].includes(trust)) {
        throw new HttpError(400, 'invalid trust');
      }
      const botId = stateBotId(ctx, input.botId);
      const world = await new WorldStore(rootDirOf(ctx), botId)
        .confirmScheduled(ctx.params.schedule_id!, trust as 'candidate' | 'confirmed' | 'rejected');
      return ok({ world });
    },
  }),
  // 旧 GET /api/device（device.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/device', action: 'v1.moho.device.read',
    permission: 'device.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const botId = stateBotId(ctx, stringParam(ctx, 'botId'));
      return ok({ device: await new DeviceStore(rootDirOf(ctx), botId).get() });
    },
  }),
  // 旧 POST /api/device/transition（device.write / reversible / 无 confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/device/transition', action: 'v1.moho.device.write',
    permission: 'device.write', risk: 'reversible', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const { botId: rawBotId, ...patch } = bodyOf(ctx);
      const botId = stateBotId(ctx, rawBotId);
      const device = await new DeviceStore(rootDirOf(ctx), botId)
        .transition(badRequest(() => parseDevicePatch(patch)));
      return ok({ device });
    },
  }),
  // 旧 GET /api/affinity（memory.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/affinity', action: 'v1.moho.affinity.read',
    permission: 'memory.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const store = new AffinityStore(rootDirOf(ctx), storageOf(ctx));
      return ok({ affinity: await store.list(stringParam(ctx, 'botId') ?? undefined) });
    },
  }),
  // 旧 POST /api/affinity/adjust（memory.write / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/affinity/adjust', action: 'v1.moho.affinity.adjust',
    permission: 'memory.write', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const parsed = parseAffinityAdjustV1(ctx);
      const store = new AffinityStore(rootDirOf(ctx), storageOf(ctx));
      const row = await store.adjust(parsed.botId, parsed.userId, parsed.delta, parsed.reason, parsed.note);
      return ok({ affinity: row });
    },
  }),
  // 旧 GET /api/memory（memory.metadata.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/memory', action: 'v1.moho.memory.list',
    permission: 'memory.metadata.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const scope = stringParam(ctx, 'scope');
      if (scope && !['private', 'relationship', 'shared'].includes(scope)) {
        throw new HttpError(400, 'invalid scope');
      }
      const rawLimit = stringParam(ctx, 'limit');
      const limit = rawLimit === undefined ? undefined : Number(rawLimit);
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
        throw new HttpError(400, 'invalid limit');
      }
      const memories = await new MemoryAdminService(storageOf(ctx)).list({
        botId: stringParam(ctx, 'botId') || undefined,
        channelId: stringParam(ctx, 'channelId') || undefined,
        userId: stringParam(ctx, 'userId') || undefined,
        scope: scope as 'private' | 'relationship' | 'shared' | undefined,
        limit,
      });
      return ok({ memories });
    },
  }),
  // 旧 GET /api/memory/jargon（memory.read / read）；静态段优先于 {memory_key}
  defineRoute({
    method: 'GET', path: '/api/v1/moho/memory/jargon', action: 'v1.moho.jargon.list',
    permission: 'memory.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const status = stringParam(ctx, 'status');
      if (status && !['candidate', 'approved', 'rejected'].includes(status)) {
        throw new HttpError(400, 'invalid status');
      }
      const jargon = new JargonMemory({ storage: storageOf(ctx), logger: loggerOf(ctx) });
      const entries = await jargon.list({
        channelId: stringParam(ctx, 'channelId'),
        guildId: stringParam(ctx, 'guildId'),
        status: status as 'candidate' | 'approved' | 'rejected' | undefined,
        limit: intParam(ctx, 'limit'),
        offset: intParam(ctx, 'offset'),
      });
      return ok({ entries });
    },
  }),
  // 旧 POST /api/memory/jargon/approve（memory.write / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/memory/jargon/approve', action: 'v1.moho.jargon.approve',
    permission: 'memory.write', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const id = typeof bodyOf(ctx).id === 'string' ? (bodyOf(ctx).id as string) : '';
      if (!id) throw new HttpError(400, 'id required');
      const jargon = new JargonMemory({ storage: storageOf(ctx), logger: loggerOf(ctx) });
      return ok({ outcome: await jargon.approve(id, principalId(ctx)) });
    },
  }),
  // 旧 POST /api/memory/jargon/reject（memory.write / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/memory/jargon/reject', action: 'v1.moho.jargon.reject',
    permission: 'memory.write', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const id = typeof bodyOf(ctx).id === 'string' ? (bodyOf(ctx).id as string) : '';
      if (!id) throw new HttpError(400, 'id required');
      const jargon = new JargonMemory({ storage: storageOf(ctx), logger: loggerOf(ctx) });
      return ok({ outcome: await jargon.reject(id, principalId(ctx)) });
    },
  }),
  // 旧 GET /api/memory/{key}（memory.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/memory/{memory_key}', action: 'v1.moho.memory.get',
    permission: 'memory.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const memory = await badRequestAsync(() =>
        new MemoryAdminService(storageOf(ctx)).get(ctx.params.memory_key!));
      if (!memory) throw new HttpError(404, 'memory not found');
      return ok({ memory });
    },
  }),
  // 旧 DELETE /api/memory/{key}（memory.delete / dangerous / confirmation）
  defineRoute({
    method: 'DELETE', path: '/api/v1/moho/memory/{memory_key}', action: 'v1.moho.memory.delete',
    permission: 'memory.delete', risk: 'dangerous', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const deleted = await badRequestAsync(() =>
        new MemoryAdminService(storageOf(ctx)).delete(ctx.params.memory_key!));
      if (!deleted) throw new HttpError(404, 'memory not found');
      return ok({ deleted: true });
    },
  }),
  // ---- 第三批 C 类补域（旧路由标注见每条上方） ----
  // 旧 GET /api/models（models.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/models', action: 'v1.moho.models.read',
    permission: 'models.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const catalog = await catalogOf(ctx).get();
      const task = stringParam(ctx, 'task');
      return ok({ catalog, recommendations: task ? recommend(catalog, task) : undefined });
    },
  }),
  // 旧 GET /api/models/health（models.read / read）；静态段优先于 {provider_id}
  defineRoute({
    method: 'GET', path: '/api/v1/moho/models/health', action: 'v1.moho.models.health',
    permission: 'models.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const modelHealth = depValue(ctx, 'modelHealth') as (() => Promise<unknown>) | undefined;
      const botControl = depValue(ctx, 'botControl') as BotControlFacade | undefined;
      const health = (await modelHealth?.()) ?? botControl?.modelHealth() ?? { configured: false };
      return ok({ health });
    },
  }),
  // 旧 GET /api/models/dashboard（models.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/models/dashboard', action: 'v1.moho.models.dashboard',
    permission: 'models.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => ok({ dashboard: modelDashboardOf(ctx).overview() }),
  }),
  // 旧 GET /api/models/usage/{botId}（models.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/models/usage/{bot_id}', action: 'v1.moho.models.usage',
    permission: 'models.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const detail = await modelDashboardOf(ctx).botUsage(ctx.params.bot_id!);
      if (!detail) throw new HttpError(404, 'bot not found');
      return ok({ usage: detail });
    },
  }),
  // 旧 GET /api/models/health/{providerId}（models.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/models/health/{provider_id}',
    action: 'v1.moho.models.provider-health',
    permission: 'models.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const detail = modelDashboardOf(ctx).providerHealth(ctx.params.provider_id!);
      if (!detail) throw new HttpError(404, 'provider not found');
      return ok({ health: detail });
    },
  }),
  // 旧 GET /api/metrics（metrics.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/metrics', action: 'v1.moho.metrics.read',
    permission: 'metrics.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async () => ok({ metrics: runtimeMetrics.snapshot() }),
  }),
  // 旧 GET /api/admin/users（users.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/users', action: 'v1.moho.users.list',
    permission: 'users.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => ok({ users: await authOf(ctx).listUsers() }),
  }),
  // 旧 POST /api/admin/users（users.create / impact / confirmation，201）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/users', action: 'v1.moho.users.create',
    permission: 'users.create', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const role = assignableRole(ctx, input.role);
      if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
        throw new HttpError(400, 'enabled must be boolean');
      }
      const user = await authOf(ctx).createUser({
        username: String(input.username ?? ''),
        password: String(input.password ?? ''),
        role,
        enabled: input.enabled === undefined ? true : input.enabled,
      });
      return ok({ user }, 201);
    },
  }),
  // 旧 PATCH /api/admin/users/{id}（users.update / impact / confirmation；
  // role/enabled 另有 users.role.assign / users.disable 细粒度校验，原样保留）
  defineRoute({
    method: 'PATCH', path: '/api/v1/moho/users/{user_id}', action: 'v1.moho.users.update',
    permission: 'users.update', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const auth = authOf(ctx);
      const target = await auth.resolveUserIdentifier(ctx.params.user_id!);
      if (!target) throw new HttpError(404, 'user not found');
      const patch: { username?: string; role?: AdminRole; enabled?: boolean } = {};
      if (input.username !== undefined) patch.username = String(input.username);
      if (input.role !== undefined) {
        if (!can(principalOf(ctx), 'users.role.assign')) throw new HttpError(403, 'forbidden');
        patch.role = assignableRole(ctx, input.role);
      }
      if (input.enabled !== undefined) {
        if (!can(principalOf(ctx), 'users.disable')) throw new HttpError(403, 'forbidden');
        if (typeof input.enabled !== 'boolean') throw new HttpError(400, 'enabled must be boolean');
        patch.enabled = input.enabled;
      }
      return ok({ user: await auth.updateUser(target.normalizedUsername, patch) });
    },
  }),
  // 旧 POST /api/admin/users/{id}/password（users.credentials.rotate / dangerous / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/users/{user_id}/password',
    action: 'v1.moho.users.password.rotate',
    permission: 'users.credentials.rotate', risk: 'dangerous', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const auth = authOf(ctx);
      const target = await auth.resolveUserIdentifier(ctx.params.user_id!);
      if (!target) throw new HttpError(404, 'user not found');
      await auth.changePassword(target.normalizedUsername, String(bodyOf(ctx).password ?? ''));
      return ok({ changed: true });
    },
  }),
  // 旧 GET /api/auth/sessions（sessions.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/auth/sessions', action: 'v1.moho.sessions.list',
    permission: 'sessions.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => ok({ sessions: await authOf(ctx).listSessions() }),
  }),
  // 旧 DELETE /api/auth/sessions/{id}（sessions.revoke / reversible / 无 confirmation，
  // 与旧 policy 原样对齐；前端人工 prompt 保留但不再发 nonce，见 UsersPage）
  defineRoute({
    method: 'DELETE', path: '/api/v1/moho/auth/sessions/{session_id}',
    action: 'v1.moho.sessions.revoke',
    permission: 'sessions.revoke', risk: 'reversible', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const revoked = await authOf(ctx).revokeSessionById(ctx.params.session_id!);
      if (!revoked) throw new HttpError(404, 'session not found');
      return ok({ revoked: true });
    },
  }),
  // 旧 GET /api/auth/temporary-tokens（tokens.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/auth/temporary-tokens', action: 'v1.moho.tokens.list',
    permission: 'tokens.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => ok({ tokens: await authOf(ctx).listTemporaryTokens() }),
  }),
  // 旧 POST /api/auth/temporary-tokens（tokens.create / dangerous / confirmation，201；
  // 含旧 handler 的角色上限校验：不得创建高于自身角色的 token）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/auth/temporary-tokens', action: 'v1.moho.tokens.create',
    permission: 'tokens.create', risk: 'dangerous', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const principal = principalOf(ctx);
      const role = roleOf(input.role);
      if (!can(principal, 'tokens.create')) throw new HttpError(403, 'forbidden');
      if (ROLE_RANKS[role] > ROLE_RANKS[principal.role]) {
        throw new HttpError(403, 'cannot create higher-role token');
      }
      const ttlMinutes = Number(input.ttlMinutes);
      if (!Number.isSafeInteger(ttlMinutes)) throw new HttpError(400, 'ttlMinutes required');
      const created = await authOf(ctx).createTemporaryToken({
        label: String(input.label ?? ''),
        role,
        createdBy: principal.id,
        ttlMs: ttlMinutes * 60_000,
      });
      return ok({ ...created }, 201);
    },
  }),
  // 旧 DELETE /api/auth/temporary-tokens/{id}（tokens.revoke / impact / confirmation）
  defineRoute({
    method: 'DELETE', path: '/api/v1/moho/auth/temporary-tokens/{token_id}',
    action: 'v1.moho.tokens.revoke',
    permission: 'tokens.revoke', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      if (!await authOf(ctx).revokeTemporaryToken(ctx.params.token_id!)) {
        throw new HttpError(404, 'temporary token not found');
      }
      return ok({ revoked: true });
    },
  }),
  // 旧 GET /api/admin/actions（admin.actions.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/admin/actions', action: 'v1.moho.admin.actions.read',
    permission: 'admin.actions.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async () => ok({ actions: ADMIN_ACTIONS }),
  }),
  // 旧 GET /api/admin/audit（audit.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/admin/audit', action: 'v1.moho.audit.read',
    permission: 'audit.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const ops = requireDep<OpsControlFacade>(ctx, 'ops', 'operations control unavailable');
      const audit = await ops.listAudit({
        limit: intParam(ctx, 'limit'),
        offset: intParam(ctx, 'offset'),
        actor: stringParam(ctx, 'actor'),
        action: stringParam(ctx, 'action'),
        outcome: stringParam(ctx, 'outcome') as 'allowed' | 'denied' | undefined,
        method: stringParam(ctx, 'method'),
        status: intParam(ctx, 'status'),
        from: intParam(ctx, 'from'),
        to: intParam(ctx, 'to'),
      });
      return ok({ audit });
    },
  }),
  // 旧 GET /api/ops/operator-audit（audit.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/ops/operator-audit',
    action: 'v1.moho.ops.operator-audit.read',
    permission: 'audit.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const limit = intParam(ctx, 'limit') ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        throw new HttpError(400, 'invalid limit');
      }
      const records = await storageOf(ctx).query<Rec>({ prefix: 'plugin:', limit: 500 });
      const entries = records
        .filter((r) => typeof r.key === 'string'
          && (r.key.endsWith(':operator:audit') || r.key.endsWith('operator:audit')))
        .flatMap((r) => (Array.isArray(r.value) ? r.value : []))
        .sort((a: Rec, b: Rec) => Number(b?.ts ?? 0) - Number(a?.ts ?? 0))
        .slice(0, limit);
      return ok({ entries });
    },
  }),
  // 旧 GET /api/ops/operator-tools（audit.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/ops/operator-tools',
    action: 'v1.moho.ops.operator-tools.read',
    permission: 'audit.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async () => ok({ tools: listOperatorToolDescriptors() }),
  }),
  // 旧 GET /api/social/disclosure-audit（audit.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/social/disclosure-audit',
    action: 'v1.moho.social.disclosure-audit.read',
    permission: 'audit.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const limit = intParam(ctx, 'limit') ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        throw new HttpError(400, 'invalid limit');
      }
      const botId = stringParam(ctx, 'botId');
      return ok({ entries: await listDisclosureAudits(storageOf(ctx), botId || undefined, limit) });
    },
  }),
  // 旧 GET /api/ops/discord-chat-log（chats.log.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/ops/discord-chat-log',
    action: 'v1.moho.ops.discord-chat-log.read',
    permission: 'chats.log.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const chatLog = depValue(ctx, 'discordChatLog') as DiscordChatLogBuffer | undefined;
      if (!chatLog) throw new HttpError(409, 'discord chat log unavailable');
      const direction = stringParam(ctx, 'direction');
      if (direction && direction !== 'in' && direction !== 'out') {
        throw new HttpError(400, 'invalid direction');
      }
      const limit = intParam(ctx, 'limit');
      if (limit !== undefined && (limit < 1 || limit > 200)) {
        throw new HttpError(400, 'invalid limit');
      }
      return ok({
        messages: chatLog.query({
          limit,
          direction: direction as DiscordChatDirection | undefined,
          channelId: stringParam(ctx, 'channelId'),
          botId: stringParam(ctx, 'botId'),
        }),
      });
    },
  }),
  // 旧 GET /api/bots/{id}/gateway（gateway.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/bots/{bot_id}/gateway', action: 'v1.moho.gateway.read',
    permission: 'gateway.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const control = requireDep<BotControlFacade>(ctx, 'botControl', 'bot control unavailable');
      return ok({ gateway: control.gateway(ctx.params.bot_id!) });
    },
  }),
  // 旧 GET /api/bots/{id}/plugins（plugin.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/bots/{bot_id}/plugins', action: 'v1.moho.plugins.list',
    permission: 'plugin.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const control = requireDep<BotControlFacade>(ctx, 'botControl', 'bot control unavailable');
      return ok({ plugins: control.plugins(ctx.params.bot_id!) });
    },
  }),
  // 旧 GET /api/guild/inventory（guild.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/guild/inventory', action: 'v1.moho.guild.inventory',
    permission: 'guild.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const planner = requireDep<GuildPlanner>(ctx, 'guildPlanner', 'guild planner unavailable');
      const botId = stringParam(ctx, 'botId') ?? '';
      const guildId = stringParam(ctx, 'guildId');
      if (!guildId) throw new HttpError(400, 'guildId required');
      return ok(await planner.inventory(botId || defaultBotId(ctx), guildId));
    },
  }),
  // 旧 POST /api/guild/plan（guild.read / read，无 confirmation，与旧 policy 一致）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/guild/plan', action: 'v1.moho.guild.plan',
    permission: 'guild.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const planner = requireDep<GuildPlanner>(ctx, 'guildPlanner', 'guild planner unavailable');
      const input = bodyOf(ctx);
      const botId = typeof input.botId === 'string' ? input.botId : '';
      const guildId = typeof input.guildId === 'string' ? input.guildId : '';
      if (!guildId) throw new HttpError(400, 'guildId required');
      return ok(await planner.plan(botId || defaultBotId(ctx), guildId));
    },
  }),
  // 旧 POST /api/guild/apply（guild.manage / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/guild/apply', action: 'v1.moho.guild.apply',
    permission: 'guild.manage', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const planner = requireDep<GuildPlanner>(ctx, 'guildPlanner', 'guild planner unavailable');
      const input = bodyOf(ctx);
      const botId = typeof input.botId === 'string' ? input.botId : '';
      const plan = input.plan;
      if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
        throw new HttpError(400, 'plan object required');
      }
      const expectedDigest = typeof input.expectedDigest === 'string' ? input.expectedDigest : '';
      const idempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey : '';
      if (!expectedDigest) throw new HttpError(400, 'expectedDigest required');
      if (!idempotencyKey) throw new HttpError(400, 'idempotencyKey required');
      return ok(await planner.apply(
        botId || defaultBotId(ctx),
        plan as Parameters<GuildPlanner['apply']>[1],
        expectedDigest,
        idempotencyKey,
      ));
    },
  }),
  // 旧 POST /api/tasks/{id}/pause（tasks.control / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/tasks/{task_id}/pause', action: 'v1.moho.tasks.pause',
    permission: 'tasks.control', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const control = requireDep<TaskControlFacade>(ctx, 'taskControl', 'task control unavailable');
      return ok({ task: control.pause(ctx.params.task_id!) });
    },
  }),
  // 旧 POST /api/tasks/{id}/resume（tasks.control / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/tasks/{task_id}/resume', action: 'v1.moho.tasks.resume',
    permission: 'tasks.control', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const control = requireDep<TaskControlFacade>(ctx, 'taskControl', 'task control unavailable');
      return ok({ task: control.resume(ctx.params.task_id!) });
    },
  }),
  // 旧 POST /api/tasks/future/{id}/reconcile（tasks.control / impact / confirmation；
  // owner 隔离与 uncertain/discord.deliver 前置条件与旧 handler 原样一致）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/tasks/future/{task_id}/reconcile',
    action: 'v1.moho.future-tasks.reconcile',
    permission: 'tasks.control', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const futureTasks = requireDep<FutureTaskStore>(ctx, 'futureTasks', 'future tasks unavailable');
      const principal = principalOf(ctx);
      const task = await futureTasks.get(ctx.params.task_id!);
      if (!task) throw new HttpError(404, 'task not found');
      if (task.owner !== principal.id && !['admin', 'developer'].includes(principal.role)) {
        throw new HttpError(404, 'task not found');
      }
      if (task.status !== 'uncertain') throw new HttpError(409, 'task is not uncertain');
      if (task.type !== 'discord.deliver') throw new HttpError(409, 'task type is not reconcilable');
      const key = task.payload.dedupeKey;
      if (typeof key !== 'string') throw new HttpError(400, 'invalid dedupeKey');
      const record = await new DiscordDeliveryOutbox(storageOf(ctx)).get(key);
      const outcome = record?.status === 'delivered'
        ? 'delivered'
        : record?.status === 'rejected' ? 'rejected' : 'unknown';
      const updated = await futureTasks.reconcile(
        task.id, outcome, record?.error ?? 'outbox record does not establish delivery');
      return ok({ task: updated, record });
    },
  }),

  // ---- 第四批剩余 C 类补面（无前端页面，旧路由标注见每条上方） ----
  // 旧 POST /api/world/schedule（world.write / reversible / 无 confirmation，201；
  // trust 强制 candidate，与旧 handler 一致，确认走 trust 路由）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/world/schedule', action: 'v1.moho.world.schedule',
    permission: 'world.write', risk: 'reversible', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const botId = stateBotId(ctx, input.botId);
      const world = await badRequestAsync(() =>
        new WorldStore(rootDirOf(ctx), botId).schedule({ ...input, trust: 'candidate' } as never));
      return ok({ world }, 201);
    },
  }),
  // 旧 POST /api/world/schedule/dry-run（world.read / read；只演算不落盘）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/world/schedule/dry-run',
    action: 'v1.moho.world.schedule.dry-run',
    permission: 'world.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const botId = stateBotId(ctx, input.botId);
      const world = await badRequestAsync(() =>
        new WorldStore(rootDirOf(ctx), botId)
          .dryRun(input as never, typeof input.at === 'number' ? input.at : Date.now()));
      return ok({ world });
    },
  }),
  // 旧 GET /api/world/trace（world.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/world/trace', action: 'v1.moho.world.trace.read',
    permission: 'world.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => ok({
      traces: await queryPersistentTraces({
        botId: stringParam(ctx, 'botId'),
        domainId: stringParam(ctx, 'domainId'),
        limit: intParam(ctx, 'limit'),
      }),
    }),
  }),
  // 旧 GET /api/memory/expressions（memory.read / read）；静态段优先于 {memory_key}
  defineRoute({
    method: 'GET', path: '/api/v1/moho/memory/expressions', action: 'v1.moho.expressions.list',
    permission: 'memory.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const botId = stringParam(ctx, 'botId');
      if (!botId) throw new HttpError(400, 'botId required');
      const status = stringParam(ctx, 'status');
      if (status && !['pending', 'approved', 'rejected', 'superseded'].includes(status)) {
        throw new HttpError(400, 'invalid status');
      }
      const records = await expressionGovOf(ctx)
        .list(botId, stringParam(ctx, 'userId'), status as ExpressionStatus | undefined);
      return ok({ records });
    },
  }),
  // 旧 POST /api/memory/expressions/approve（memory.write / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/memory/expressions/approve',
    action: 'v1.moho.expressions.approve',
    permission: 'memory.write', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const botId = String(input.botId ?? '');
      const userId = String(input.userId ?? '');
      const id = String(input.id ?? '');
      if (!botId || !userId || !id) throw new HttpError(400, 'botId, userId, and id required');
      return ok({ outcome: await expressionGovOf(ctx).approve(botId, userId, id, principalId(ctx)) });
    },
  }),
  // 旧 POST /api/memory/expressions/reject（memory.write / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/memory/expressions/reject',
    action: 'v1.moho.expressions.reject',
    permission: 'memory.write', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const botId = String(input.botId ?? '');
      const userId = String(input.userId ?? '');
      const id = String(input.id ?? '');
      if (!botId || !userId || !id) throw new HttpError(400, 'botId, userId, and id required');
      return ok({ outcome: await expressionGovOf(ctx).reject(botId, userId, id, principalId(ctx)) });
    },
  }),
  // 旧 POST /api/memory/expressions/bulk-delete（memory.delete / dangerous / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/memory/expressions/bulk-delete',
    action: 'v1.moho.expressions.bulk-delete',
    permission: 'memory.delete', risk: 'dangerous', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const botId = String(input.botId ?? '');
      if (!botId) throw new HttpError(400, 'botId required');
      const count = await expressionGovOf(ctx).bulkDelete({
        botId,
        userId: typeof input.userId === 'string' ? input.userId : undefined,
        channelId: typeof input.channelId === 'string' ? input.channelId : undefined,
        before: typeof input.before === 'number' && Number.isFinite(input.before)
          ? input.before : undefined,
      }, principalId(ctx), typeof input.reason === 'string' ? input.reason : undefined);
      return ok({ deleted: count });
    },
  }),
  // 旧 GET /api/memory/expressions/recycle-bin（memory.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/memory/expressions/recycle-bin',
    action: 'v1.moho.expressions.recycle-bin',
    permission: 'memory.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const botId = stringParam(ctx, 'botId');
      if (!botId) throw new HttpError(400, 'botId required');
      const limit = intParam(ctx, 'limit');
      if (limit !== undefined && (limit < 1 || limit > 1000)) {
        throw new HttpError(400, 'invalid limit');
      }
      return ok({ records: await expressionGovOf(ctx).recycleBin(botId, limit) });
    },
  }),
  // 旧 POST /api/memory/expressions/restore（memory.write / impact / confirmation；
  // 过期记录 outcome=invalid 映射 409，与旧 handler 一致）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/memory/expressions/restore',
    action: 'v1.moho.expressions.restore',
    permission: 'memory.write', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const botId = String(input.botId ?? '');
      const userId = String(input.userId ?? '');
      const id = String(input.id ?? '');
      if (!botId || !userId || !id) throw new HttpError(400, 'botId, userId, and id required');
      const outcome = await expressionGovOf(ctx).restore(botId, userId, id, principalId(ctx));
      if (outcome === 'invalid') {
        throw new HttpError(409, 'record has expired and cannot be restored');
      }
      return ok({ outcome });
    },
  }),
  // 旧 GET /api/memory/expressions/export（memory.read / read；脱敏 JSONL）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/memory/expressions/export',
    action: 'v1.moho.expressions.export',
    permission: 'memory.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const botId = stringParam(ctx, 'botId');
      if (!botId) throw new HttpError(400, 'botId required');
      const status = stringParam(ctx, 'status');
      if (status && !['pending', 'approved', 'rejected', 'superseded'].includes(status)) {
        throw new HttpError(400, 'invalid status');
      }
      const limit = intParam(ctx, 'limit');
      if (limit !== undefined && (limit < 1 || limit > 5000)) {
        throw new HttpError(400, 'invalid limit');
      }
      const data = await expressionGovOf(ctx)
        .exportSanitized(botId, { status: status as ExpressionStatus | undefined, limit });
      return ok({ data });
    },
  }),
  // 旧 POST /api/memory/semantic/bulk-delete（memory.delete / dangerous / confirmation；
  // 至少一个删除过滤条件，与旧 handler 一致）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/memory/semantic/bulk-delete',
    action: 'v1.moho.semantic-memory.bulk-delete',
    permission: 'memory.delete', risk: 'dangerous', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const botId = String(input.botId ?? '');
      if (!botId) throw new HttpError(400, 'botId required');
      const fields = ['userId', 'channelId', 'sourceMessageId'] as const;
      for (const field of fields) {
        if (input[field] !== undefined
          && (typeof input[field] !== 'string' || !input[field])) {
          throw new HttpError(400, `${field} must be a non-empty string`);
        }
      }
      if (!fields.some((field) => typeof input[field] === 'string')) {
        throw new HttpError(400, 'at least one deletion filter required');
      }
      const count = await semanticGovOf(ctx).bulkDelete({
        botId,
        userId: input.userId as string | undefined,
        channelId: input.channelId as string | undefined,
        sourceMessageId: input.sourceMessageId as string | undefined,
      }, principalId(ctx), typeof input.reason === 'string' ? input.reason : undefined);
      return ok({ deleted: count });
    },
  }),
  // 旧 GET /api/memory/semantic/recycle-bin（memory.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/memory/semantic/recycle-bin',
    action: 'v1.moho.semantic-memory.recycle-bin',
    permission: 'memory.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const botId = stringParam(ctx, 'botId');
      if (!botId) throw new HttpError(400, 'botId required');
      return ok({ records: await semanticGovOf(ctx).recycleBin(botId, intParam(ctx, 'limit')) });
    },
  }),
  // 旧 POST /api/memory/semantic/restore（memory.write / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/memory/semantic/restore',
    action: 'v1.moho.semantic-memory.restore',
    permission: 'memory.write', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      const botId = String(input.botId ?? '');
      const userId = String(input.userId ?? '');
      const id = String(input.id ?? '');
      if (!botId || !userId || !id) throw new HttpError(400, 'botId, userId, and id required');
      return ok({ outcome: await semanticGovOf(ctx).restore(botId, userId, id, principalId(ctx)) });
    },
  }),
  // 旧 GET /api/memory/semantic/export（memory.read / read；脱敏 JSONL）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/memory/semantic/export',
    action: 'v1.moho.semantic-memory.export',
    permission: 'memory.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const botId = stringParam(ctx, 'botId');
      if (!botId) throw new HttpError(400, 'botId required');
      return ok({ data: await semanticGovOf(ctx).exportSanitized(botId) });
    },
  }),
  // 旧 POST /api/memory/semantic/import-dry-run（memory.read / read；只校验不落盘）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/memory/semantic/import-dry-run',
    action: 'v1.moho.semantic-memory.import-dry-run',
    permission: 'memory.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      if (typeof input.data !== 'string') throw new HttpError(400, 'data must be a JSONL string');
      return ok({ result: semanticGovOf(ctx).dryRunImport(input.data) });
    },
  }),
  // 旧 POST /api/behavior/dry-run（behavior.dry-run / read；行为干跑，不发消息）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/behavior/dry-run', action: 'v1.moho.behavior.dry-run',
    permission: 'behavior.dry-run', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const dry = badRequest(() => parseBehaviorDryRun(bodyOf(ctx)));
      const botId = stateBotId(ctx, dry.botId);
      const [world, device, affinity] = await Promise.all([
        new WorldStore(rootDirOf(ctx), botId).get(),
        new DeviceStore(rootDirOf(ctx), botId).get(),
        new AffinityStore(rootDirOf(ctx), storageOf(ctx)).get(dry.botId, dry.userId),
      ]);
      return ok({ result: behaviorDryRun(dry, { world, device, affinity }) });
    },
  }),
  // 旧 POST /api/characters/import（characters.import / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/characters/import', action: 'v1.moho.characters.import',
    permission: 'characters.import', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const input = bodyOf(ctx);
      if (!Array.isArray(input.items)) throw new HttpError(400, 'items must be an array');
      const items: CharacterImportItem[] = input.items.map((it: unknown) => {
        const o = rec(it);
        return {
          id: typeof o.id === 'string' ? o.id : undefined,
          name: String(o.name ?? '').trim(),
          prompt: String(o.prompt ?? ''),
          source: typeof o.source === 'string' ? o.source : undefined,
          expectedRevision: typeof o.expectedRevision === 'string' ? o.expectedRevision : undefined,
        };
      });
      const report = await importCharacters(charactersOf(ctx), items, {
        dryRun: input.dryRun === true,
        onConflict: input.onConflict === 'overwrite' ? 'overwrite' : 'skip',
      });
      return ok({ report });
    },
  }),
  // 旧 POST /api/characters/cross-chat（characters.crosschat / reversible / 无 confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/characters/cross-chat',
    action: 'v1.moho.characters.crosschat',
    permission: 'characters.crosschat', risk: 'reversible', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const crossChat = depValue(ctx, 'crossChat') as
        | ((input: CrossChatInput & { botId?: string }) => Promise<CrossChatResult>)
        | undefined;
      if (!crossChat) throw new HttpError(409, 'cross-chat unavailable');
      const input = bodyOf(ctx);
      if (!Array.isArray(input.characterIds) || input.characterIds.length < 2) {
        throw new HttpError(400, 'characterIds requires >= 2 entries');
      }
      const topic = String(input.topic ?? '').trim();
      if (!topic) throw new HttpError(400, 'topic required');
      const result = await crossChat({
        characterIds: input.characterIds.map((x: unknown) => String(x)),
        topic,
        startWith: typeof input.startWith === 'string' ? input.startWith : undefined,
        botId: typeof input.botId === 'string' ? input.botId : undefined,
      });
      return ok({ result });
    },
  }),
  // 旧 GET /api/mcp/policy（mcp.read / read；默认策略规则，与旧 handler 一致）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/mcp/policy', action: 'v1.moho.mcp.policy.read',
    permission: 'mcp.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async () => ok({ rules: mcpDefaultPolicy.rules }),
  }),
  // 旧 GET /api/mcp/audit（mcp.read / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/mcp/audit', action: 'v1.moho.mcp.audit.read',
    permission: 'mcp.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const mcp = depValue(ctx, 'mcp') as McpManager | undefined;
      if (!mcp) throw new HttpError(409, 'mcp unavailable');
      return ok({ entries: mcp.audit() });
    },
  }),
  // 旧 POST /api/mcp/call（mcp.call / impact / confirmation；caller 身份透传
  // McpManager 做工具级策略校验，与旧 handler 一致）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/mcp/call', action: 'v1.moho.mcp.call',
    permission: 'mcp.call', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const mcp = depValue(ctx, 'mcp') as McpManager | undefined;
      if (!mcp) throw new HttpError(409, 'mcp unavailable');
      const input = bodyOf(ctx);
      const server = typeof input.server === 'string' ? input.server : '';
      const tool = typeof input.tool === 'string' ? input.tool.trim() : '';
      if (!server || !tool) throw new HttpError(400, 'server and tool required');
      const rawArgs = input.arguments;
      if (rawArgs !== undefined
        && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
        throw new HttpError(400, 'arguments must be an object');
      }
      const principal = principalOf(ctx);
      const result = await mcp.callTool(
        server, tool, rawArgs as Record<string, unknown> | undefined,
        { id: principal.id, role: principal.role });
      return ok({ result });
    },
  }),
  // 旧 GET /api/config/publication（config.publish / read；未配置时 publication=null，
  // 与旧 handler 一致，不 409）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/config/publication', action: 'v1.moho.config.read',
    permission: 'config.publish', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => ok({ publication: await configPublicationOf(ctx)?.get() ?? null }),
  }),
  // 旧 POST /api/config/publish（config.publish / dangerous / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/config/publish', action: 'v1.moho.config.publish',
    permission: 'config.publish', risk: 'dangerous', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const publication = configPublicationOf(ctx);
      if (!publication) throw new HttpError(409, 'config publication unavailable');
      return ok({ publication: await publication.publish(bodyOf(ctx), principalOf(ctx)) });
    },
  }),
  // 旧 POST /api/config/ack（config.publish / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/config/ack', action: 'v1.moho.config.ack',
    permission: 'config.publish', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const publication = configPublicationOf(ctx);
      if (!publication?.acknowledge) {
        throw new HttpError(409, 'config acknowledgement unavailable');
      }
      return ok({ publication: await publication.acknowledge(bodyOf(ctx), principalOf(ctx)) });
    },
  }),
  // 旧 POST /api/config/rollback（config.publish / dangerous / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/config/rollback', action: 'v1.moho.config.rollback',
    permission: 'config.publish', risk: 'dangerous', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const publication = configPublicationOf(ctx);
      if (!publication?.rollback) throw new HttpError(409, 'config rollback unavailable');
      return ok({ publication: await publication.rollback(bodyOf(ctx), principalOf(ctx)) });
    },
  }),
  // 旧 GET /api/config/activation-receipts（config.publish / read）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/config/activation-receipts',
    action: 'v1.moho.config.activation.receipts',
    permission: 'config.publish', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const publication = configPublicationOf(ctx);
      if (!publication?.activationReceipts) {
        throw new HttpError(409, 'config activation receipts unavailable');
      }
      const scope = stringParam(ctx, 'scope');
      return ok({
        receipts: await publication.activationReceipts(
          scope === undefined || scope.trim() === '' ? undefined : scope),
      });
    },
  }),
  // 旧 POST /api/config/activation-receipt（config.publish / impact / confirmation）
  defineRoute({
    method: 'POST', path: '/api/v1/moho/config/activation-receipt',
    action: 'v1.moho.config.activation.receipt.record',
    permission: 'config.publish', risk: 'impact', confirmation: true,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const publication = configPublicationOf(ctx);
      if (!publication?.recordActivation) {
        throw new HttpError(409, 'config activation receipt unavailable');
      }
      return ok({ receipt: await publication.recordActivation(bodyOf(ctx), principalOf(ctx)) });
    },
  }),
  // 旧 GET /api/extensions（extensions.read / read；未配置时四类空清单，与旧 handler 一致）
  defineRoute({
    method: 'GET', path: '/api/v1/moho/extensions', action: 'v1.moho.extensions.list',
    permission: 'extensions.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const extensions = depValue(ctx, 'extensions') as ExtensionsControl | undefined;
      return ok({
        extensions: extensions?.list()
          ?? { providers: [], gateways: [], storages: [], memories: [] },
      });
    },
  }),
  // 旧 GET /api/debug/chat/capabilities（debug.chat / read）。
  // debug 语义：仅只读能力清单（可用 bot/限额），不执行聊天、不绕正式
  // pipeline；正式聊天走 v1 chat 域。权限门与旧路由原样，不扩大暴露面。
  defineRoute({
    method: 'GET', path: '/api/v1/moho/debug/chat/capabilities',
    action: 'v1.moho.debug.chat.capabilities',
    permission: 'debug.chat', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => {
      const debugChat = depValue(ctx, 'debugChat') as DebugChatFacade | undefined;
      if (!debugChat) throw new HttpError(409, 'debug chat unavailable');
      return ok({ capabilities: debugChat.capabilities() });
    },
  }),

  // MohoBot 独有功能开关状态（WebUI 功能总览；无旧路由对应物，
  // 薄适配：只读投影 bot 配置文件 + snapshots，见 botFeatures）。
  defineRoute({
    method: 'GET', path: '/api/v1/moho/features', action: 'v1.moho.features.read',
    permission: 'config.read', risk: 'read', confirmation: false,
    auth: 'session', status: 'real', transport: 'json',
    handler: async (ctx) => ok(await botFeatures(ctx)),
  }),
];
