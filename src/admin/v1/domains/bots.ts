/**
 * AstrBot `/api/v1/bots*` + `/api/v1/bot-types*` 域（第一波包 6/7）。
 *
 * 读路径接真实 snapshot / BotControlFacade；写路径中只有「重启 / 启用
 * （=启动已停止的 bot）/ 测试连接（读真实 gateway 状态）」有真实后端。
 * 创建 / 更新 / 删除 / 停用单个 bot / 平台注册流在 MohoBot 里是配置文件
 * 驱动、facade 没有对应能力：一律返回明确错误 envelope（409/404/400），
 * 禁止假成功，相关路由标 `status: 'degraded'`。
 *
 * deps 形状：与现有 AdminApiRouterDeps 对齐（`deps.opts.snapshots` /
 * `deps.opts.botControl`），同时容忍扁平形状（`deps.snapshots` 等），
 * 框架包接线时二选一即可。停用单个 bot 需要的额外能力见
 * {@link BotsDeps.setBotEnabled}（可选，缺失时停用返回 409）。
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { BotControlError, type BotControlFacade } from '../../bot-control.js';
import type { BotSnapshot } from '../../../bot/runtime.js';

export interface BotsDeps {
  opts?: {
    snapshots?: () => BotSnapshot[];
    botControl?: BotControlFacade;
  };
  snapshots?: () => BotSnapshot[];
  botControl?: BotControlFacade;
  control?: () => BotControlFacade;
  /**
   * 可选能力：真正停用/启用单个 bot（supervisor stop/start 的窄封装）。
   * 现有 BotControlFacade 只有 restart，没有 stop；框架/接线层若补上
   * 这个回调，PATCH enabled=false 才会真停用，否则明确 409。
   */
  setBotEnabled?: (botId: string, enabled: boolean) => Promise<boolean>;
}

type Result = { status: number; body: unknown };
type Rec = Record<string, unknown>;

function ok(data: unknown, status = 200): Result {
  return { status, body: { status: 'ok', data } };
}
function err(status: number, message: string): Result {
  return { status, body: { status: 'error', message, data: {} } };
}
function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
function queryOf(ctx: V1Context): Rec {
  const q = (ctx as { query?: unknown }).query;
  if (q instanceof URLSearchParams) return Object.fromEntries(q.entries());
  return rec(q);
}
function paramsOf(ctx: V1Context): Rec {
  return rec((ctx as { params?: unknown }).params);
}
function bodyOf(ctx: V1Context): Rec {
  return rec((ctx as { body?: unknown }).body);
}
function depsOf(ctx: V1Context): BotsDeps {
  return rec((ctx as { deps?: unknown }).deps) as BotsDeps;
}
function snapshotsOf(deps: BotsDeps): BotSnapshot[] {
  const fn = deps.opts?.snapshots ?? deps.snapshots;
  return fn ? fn() : [];
}
function controlOf(deps: BotsDeps): BotControlFacade | undefined {
  return deps.opts?.botControl ?? deps.botControl ?? deps.control?.();
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 把内部 BotSnapshot 翻成 AstrBot 平台页形状（沿用 astrbot-v1 的映射）。 */
function botToAstrBot(bot: BotSnapshot): Rec {
  const gateway = bot.gateway ?? ({} as BotSnapshot['gateway']);
  return {
    id: bot.id,
    name: bot.name ?? bot.id,
    adapter: bot.adapter ?? 'discord',
    type: bot.adapter ?? 'discord',
    provider: bot.provider ?? null,
    model: bot.model ?? null,
    running: Boolean(bot.running),
    enabled: Boolean(bot.running),
    enable: Boolean(bot.running),
    sessions: bot.sessions ?? 0,
    gateway: {
      connected: Boolean(gateway.connected),
      ping: typeof gateway.ping === 'number' ? gateway.ping : undefined,
      username: typeof gateway.username === 'string' ? gateway.username : undefined,
      guilds: typeof gateway.guilds === 'number' ? gateway.guilds : undefined,
      reconnects: typeof gateway.reconnects === 'number' ? gateway.reconnects : 0,
    },
    plugins: Array.isArray(bot.plugins) ? bot.plugins : [],
    ...(bot.modelHealth === undefined ? {} : { modelHealth: bot.modelHealth }),
  };
}

function findBot(deps: BotsDeps, botId: string): BotSnapshot | undefined {
  return snapshotsOf(deps).find((b) => b.id === botId);
}

function controlError(error: unknown): Result {
  if (error instanceof BotControlError) {
    if (error.code === 'bot_not_found') return err(404, 'bot not found');
    if (error.code === 'busy') return err(409, 'bot operation already in progress');
    return err(502, `bot restart failed (${error.code})`);
  }
  return err(502, 'bot control operation failed');
}

const CONFIG_MANAGED =
  'bot configuration is managed via config files (data/config); this operation is not supported by the MohoBot backend';

async function listBots(ctx: V1Context): Promise<Result> {
  const query = queryOf(ctx);
  let bots = snapshotsOf(depsOf(ctx)).map(botToAstrBot);
  const type = str(query.type);
  if (type) bots = bots.filter((b) => b.type === type);
  if (query.enabled !== undefined && query.enabled !== '') {
    const want = query.enabled === true || query.enabled === 'true' || query.enabled === '1';
    bots = bots.filter((b) => b.enabled === want);
  }
  return ok({ bots, total: bots.length });
}

async function botStats(ctx: V1Context): Promise<Result> {
  const bots = snapshotsOf(depsOf(ctx)).map(botToAstrBot);
  const platforms = bots.map((b) => ({
    id: b.id,
    name: b.name,
    type: b.type,
    running: b.running,
    enabled: b.enabled,
    connected: (b.gateway as Rec).connected ?? false,
    sessions: b.sessions,
  }));
  return ok({ platforms, total: platforms.length });
}

async function getBot(ctx: V1Context, botId: string): Promise<Result> {
  if (!botId) return err(400, 'bot_id required');
  const bot = findBot(depsOf(ctx), botId);
  if (!bot) return err(404, 'bot not found');
  return ok({ bot: botToAstrBot(bot) });
}

/** 测试连接：读真实 gateway 状态，不新开连接、不假装成功。 */
async function testBot(ctx: V1Context, botId: string): Promise<Result> {
  if (!botId) return err(400, 'bot_id required');
  const bot = findBot(depsOf(ctx), botId);
  if (!bot) return err(404, 'bot not found');
  const gateway = bot.gateway ?? ({} as BotSnapshot['gateway']);
  const connected = Boolean(gateway.connected);
  return ok({
    bot_id: bot.id,
    success: connected,
    status: connected ? 'ok' : 'error',
    running: Boolean(bot.running),
    connected,
    ping: typeof gateway.ping === 'number' ? gateway.ping : null,
    username: typeof gateway.username === 'string' ? gateway.username : null,
    guilds: typeof gateway.guilds === 'number' ? gateway.guilds : null,
    reconnects: typeof gateway.reconnects === 'number' ? gateway.reconnects : 0,
    error: connected ? null : 'gateway is not connected',
    tested_at: new Date().toISOString(),
  });
}

async function restartBot(ctx: V1Context, botId: string): Promise<Result> {
  if (!botId) return err(400, 'bot_id required');
  const deps = depsOf(ctx);
  if (!findBot(deps, botId)) return err(404, 'bot not found');
  const control = controlOf(deps);
  if (!control) return err(409, 'bot control unavailable');
  try {
    const view = await control.restart(botId);
    const fresh = findBot(deps, botId);
    return ok({ bot: fresh ? botToAstrBot(fresh) : view, restarted: true });
  } catch (error) {
    return controlError(error);
  }
}

async function setEnabled(ctx: V1Context, botId: string, enabled: unknown): Promise<Result> {
  if (!botId) return err(400, 'bot_id required');
  if (typeof enabled !== 'boolean') return err(400, 'enabled (boolean) required');
  const deps = depsOf(ctx);
  const bot = findBot(deps, botId);
  if (!bot) return err(404, 'bot not found');

  if (deps.setBotEnabled) {
    let done: boolean;
    try {
      done = await deps.setBotEnabled(botId, enabled);
    } catch {
      return err(502, 'bot enable/disable failed');
    }
    if (!done) return err(502, 'bot enable/disable failed');
    const fresh = findBot(deps, botId);
    return ok({ bot: fresh ? botToAstrBot(fresh) : botToAstrBot(bot), enabled, changed: true });
  }

  if (enabled) {
    if (bot.running) return ok({ bot: botToAstrBot(bot), enabled: true, changed: false });
    // 启用一个已停止的 bot = 通过 supervisor 真启动（restart 语义 stop+start）。
    const control = controlOf(deps);
    if (!control) return err(409, 'bot control unavailable');
    try {
      await control.restart(botId);
    } catch (error) {
      return controlError(error);
    }
    const fresh = findBot(deps, botId);
    return ok({ bot: fresh ? botToAstrBot(fresh) : botToAstrBot(bot), enabled: true, changed: true });
  }

  if (!bot.running) return ok({ bot: botToAstrBot(bot), enabled: false, changed: false });
  return err(
    409,
    'stopping an individual bot is not supported by the MohoBot backend yet (no stop capability in bot-control facade); disable it in config and restart the process',
  );
}

function writeUnsupported(ctx: V1Context, botId?: string): Result {
  if (botId !== undefined) {
    if (!botId) return err(400, 'bot_id required');
    if (!findBot(depsOf(ctx), botId)) return err(404, 'bot not found');
  }
  return err(409, CONFIG_MANAGED);
}

const read = { permission: 'gateway.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json' } as const;
// 写操作 confirmation+risk 按现有 policy 模式：impact/dangerous 需确认，
// test 与 providers.test 一致 reversible 不确认。权限暂用现有
// runtime.restart（admin）兜底，待框架预登记 bots.write 后替换。
const writeImpact = { permission: 'runtime.restart', risk: 'impact', confirmation: true, auth: 'session', transport: 'json' } as const;
const writeDangerous = { permission: 'runtime.restart', risk: 'dangerous', confirmation: true, auth: 'session', transport: 'json' } as const;

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/bots', action: 'v1.bots.list', ...read,
    handler: (ctx: V1Context) => listBots(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/bots', action: 'v1.bots.create', ...writeImpact, status: 'degraded',
    handler: async (ctx: V1Context) => {
      const body = bodyOf(ctx);
      const type = str(body.type) || str(rec(body.config).type);
      if (type && type !== 'discord') return err(400, `unsupported bot type: ${type} (MohoBot only supports discord)`);
      return writeUnsupported(ctx);
    },
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/bots/stats', action: 'v1.bots.stats', ...read,
    handler: (ctx: V1Context) => botStats(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/bots/by-id', action: 'v1.bots.get', ...read,
    handler: (ctx: V1Context) => getBot(ctx, str(queryOf(ctx).bot_id)),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/bots/by-id', action: 'v1.bots.update', ...writeImpact, status: 'degraded',
    handler: async (ctx: V1Context) => writeUnsupported(ctx, str(bodyOf(ctx).bot_id)),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/bots/by-id', action: 'v1.bots.delete', ...writeDangerous, status: 'degraded',
    handler: async (ctx: V1Context) => writeUnsupported(ctx, str(queryOf(ctx).bot_id)),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/bots/enabled', action: 'v1.bots.set-enabled', ...writeImpact, status: 'degraded',
    handler: (ctx: V1Context) => setEnabled(ctx, str(bodyOf(ctx).bot_id), bodyOf(ctx).enabled),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/bots/test', action: 'v1.bots.test',
    permission: 'gateway.read', risk: 'reversible', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => testBot(ctx, str(bodyOf(ctx).bot_id)),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/bots/{bot_id}', action: 'v1.bots.get-by-path', ...read,
    handler: (ctx: V1Context) => getBot(ctx, str(paramsOf(ctx).bot_id)),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/bots/{bot_id}', action: 'v1.bots.update-by-path', ...writeImpact, status: 'degraded',
    handler: async (ctx: V1Context) => writeUnsupported(ctx, str(paramsOf(ctx).bot_id)),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/bots/{bot_id}', action: 'v1.bots.delete-by-path', ...writeDangerous, status: 'degraded',
    handler: async (ctx: V1Context) => writeUnsupported(ctx, str(paramsOf(ctx).bot_id)),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/bots/{bot_id}/enabled', action: 'v1.bots.set-enabled-by-path', ...writeImpact, status: 'degraded',
    handler: (ctx: V1Context) => setEnabled(ctx, str(paramsOf(ctx).bot_id), bodyOf(ctx).enabled),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/bots/{bot_id}/test', action: 'v1.bots.test-by-path',
    permission: 'gateway.read', risk: 'reversible', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => testBot(ctx, str(paramsOf(ctx).bot_id)),
  }),
  // 生成 client 里没有此路径（旧 /api/bots/:id/restart 的 v1 对应物）；
  // 任务要求重启接 facade，故登记，协调者做差集时请白名单。
  defineRoute({
    method: 'POST', path: '/api/v1/bots/{bot_id}/restart', action: 'v1.bots.restart', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => restartBot(ctx, str(paramsOf(ctx).bot_id)),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/bot-types', action: 'v1.bot-types', ...read,
    handler: async () => ok({
      bot_types: [
        {
          id: 'discord',
          type: 'discord',
          name: 'Discord',
          adapter: 'discord',
          description: 'Discord gateway (only platform supported by MohoBot)',
        },
      ],
    }),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/bot-types/{bot_type}/registration', action: 'v1.bot-types.registration',
    ...writeImpact, status: 'degraded',
    handler: async (ctx: V1Context) => {
      const botType = str(paramsOf(ctx).bot_type);
      if (botType !== 'discord') return err(404, `unknown bot type: ${botType || '(empty)'}`);
      return err(409, 'discord has no registration flow in MohoBot; configure the bot token via config files / environment');
    },
  }),
];
