/**
 * MohoBot 专属 `/api/v1/moho/*` 域（旧 /api 退场第一批，见
 * docs/OLD_API_RETIREMENT.md）。
 *
 * AstrBot 没有世界/设备/好感度/记忆/黑话这些概念，所以专属页不硬套
 * AstrBot 形状，而是进 `/api/v1/moho/*` 专属域（ASTRBOT_PARITY.md
 * 退场标准第 2 条允许的路径）。本域是旧路由的等价迁移：
 * - 业务直接复用旧 handler 背后的同一批 store（WorldStore /
 *   DeviceStore / AffinityStore / MemoryAdminService / JargonMemory），
 *   不复制业务逻辑；旧 `/api/*` 路由保留不动，删除门槛见退场文档。
 * - permission / risk / confirmation 与旧 route-policy 逐条对齐，
 *   不降级（见每条 defineRoute 上方的旧路由标注）。
 * - 响应走 v1 envelope `{ status:'ok', data:{...} }`，data 内部字段
 *   与旧 `{ ok:true, ... }` 的 payload 一致，前端 api 层做形状适配。
 *
 * deps：只用 V1Deps 已有字段（rootDir / storage / logger / snapshots），
 * store 按旧 api-router 的方式 per-request 构造（World/Device 本就
 * per-bot 新建实例；Affinity/Jargon/Memory 用共享 storage）。
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { HttpError } from '../../api-errors.js';
import { AffinityStore, type AffinityDeltaReason } from '../../affinity.js';
import { DeviceStore } from '../../device.js';
import { WorldStore } from '../../world.js';
import { RuleDayPlanner } from '../../day-planner.js';
import { listPersistentDomains } from '../../world-isolation.js';
import { parseDevicePatch } from '../../input-validation.js';
import { MemoryAdminService } from '../../../memory/admin-service.js';
import { JargonMemory } from '../../../memory/jargon-memory.js';
import type { Storage } from '../../../storage/types.js';
import type { Logger } from '../../../core/logger.js';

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
];
