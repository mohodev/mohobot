/**
 * AstrBot `/api/v1` 兼容层：只做路径与响应形状适配，不复制业务逻辑。
 *
 * AstrBot 前端的 generated client 期望 envelope 为
 * `{ status: 'ok' | 'error', message?, data }`，而 MohoBot 内部 API 是
 * `{ ok: true, ...payload }`。本模块把已有的内部服务结果翻译成
 * AstrBot 形状；真正的领域逻辑仍在 api-router.ts / api-routes/* 里。
 *
 * 路由与权限登记在 route-policy.ts（`v1.*` 动作），处理逻辑按域拆在
 * 本文件的分域 handler 中，由 AdminApiRouter 在 v1 路径上调用。
 */
import type { AdminApiRouteContext, AdminApiRouteRequest } from './api-router.js';
import { HttpError } from './api-errors.js';
import { permissionsFor } from './rbac.js';
import { runtimeMetrics } from '../core/runtime-metrics.js';

/** MohoBot 版本（与 package.json 保持一致；内部用）。 */
export const MOHOBOT_VERSION = '1.0.0';

export type V1Result = { status: number; body: unknown };

/** AstrBot 成功 envelope: { status:'ok', data }。 */
export function v1Ok(data: unknown, status = 200): V1Result {
  return { status, body: { status: 'ok', data } };
}

/** AstrBot 错误 envelope: { status:'error', message, data:{} }。 */
export function v1Err(status: number, message: string): V1Result {
  return { status, body: { status: 'error', message, data: {} } };
}

type Ctx = AdminApiRouteContext;
type Req = AdminApiRouteRequest;

/** 列表型空集合（无后端数据时返回形状正确的空结果，避免前端报错）。 */
export function v1EmptyList(key: string): V1Result {
  return v1Ok({ [key]: [], total: 0 });
}

/** 把内部 BotSnapshot 翻成 AstrBot 平台页期望的形状（best-effort 字段映射）。 */
function botToAstrBot(bot: Record<string, unknown>): Record<string, unknown> {
  const gateway = (bot.gateway ?? {}) as Record<string, unknown>;
  return {
    id: bot.id,
    name: bot.name ?? bot.id,
    adapter: bot.adapter ?? 'discord',
    type: bot.adapter ?? 'discord',
    provider: bot.provider ?? null,
    model: bot.model ?? null,
    running: Boolean(bot.running),
    enabled: Boolean(bot.running),
    sessions: bot.sessions ?? 0,
    gateway: {
      connected: Boolean(gateway.connected),
      ping: typeof gateway.ping === 'number' ? gateway.ping : undefined,
      username: typeof gateway.username === 'string' ? gateway.username : undefined,
      guilds: typeof gateway.guilds === 'number' ? gateway.guilds : undefined,
      reconnects: typeof gateway.reconnects === 'number' ? gateway.reconnects : 0,
    },
    plugins: Array.isArray(bot.plugins) ? bot.plugins : [],
    modelHealth: bot.modelHealth ?? undefined,
  };
}

/**
 * AstrBot auth 域：前端 authApi 已在 login/logout/setup 上做了
 * withLegacyFallback（失败时回退旧路径），所以这里只需保证形状；
 * setup-status 前端也支持回退。本层提供 v1 直连形状即可。
 */
export async function handleV1Auth(req: Req, ctx: Ctx): Promise<V1Result | undefined> {
  const { method, pathname, input, auth } = req;
  if (method === 'GET' && pathname === '/api/v1/auth/setup-status') {
    // The registry route (domains/auth setupStatusHandler) is the real
    // handler and AdminServer dispatches /api/v1/* there first; this
    // fallback only runs for direct AdminApiRouter callers. It must
    // report the same real state — never a hardcoded initialized shape
    // (a fresh deployment would look set up and the frontend would skip
    // first-run setup). Without a wired SetupControl, decline so the
    // caller fails closed instead of trusting an invented status.
    const setup = ctx.deps.setup;
    if (!setup) return undefined;
    const status = await setup.status();
    return v1Ok({
      initialized: status.initialized,
      setup_required: !status.initialized,
      users: status.users,
    });
  }
  if (method === 'GET' && pathname === '/api/v1/auth/me') {
    return v1Ok({
      username: (auth as { user?: { username?: string } }).user?.username ?? auth.principal.id,
      role: auth.principal.role,
      permissions: permissionsFor(auth.principal.role),
    });
  }
  if (method === 'POST' && pathname === '/api/v1/auth/logout') {
    // 会话撤销沿用既有 logout 逻辑（api-router 里已处理 /api/auth/logout），
    // 这里的 v1 入口仅作形状兼容：前端 logout() 失败会回退旧路径再调一次，
    // 因此不要在此重复撤销（会让回退路径拿到已撤销的 token）。
    return v1Ok({});
  }
  if (method === 'POST' && pathname === '/api/v1/auth/login') {
    // login 在 server.ts 作为 pre-auth 处理，走到这里说明是带 token 的重登，
    // 直接返回当前 principal 形状；无 token 的登录走旧路径并经 fallback 兼容。
    return v1Ok({ username: auth.principal.id, role: auth.principal.role });
  }
  void input;
  return undefined;
}

/** AstrBot bots/platforms 域：Discord-only 平台列表与统计。 */
export async function handleV1Bots(req: Req, ctx: Ctx): Promise<V1Result | undefined> {
  const { method, pathname } = req;
  if (method === 'GET' && pathname === '/api/v1/bots') {
    const bots = ctx.deps.opts.snapshots().map((b) => botToAstrBot(b as unknown as Record<string, unknown>));
    return v1Ok({ bots, total: bots.length });
  }
  if (method === 'GET' && pathname === '/api/v1/bots/stats') {
    const bots = ctx.deps.opts.snapshots().map((b) => botToAstrBot(b as unknown as Record<string, unknown>));
    const platforms = bots.map((b) => ({
      id: b.id,
      name: b.name,
      type: b.type,
      running: b.running,
      enabled: b.enabled,
      connected: (b.gateway as Record<string, unknown>).connected ?? false,
    }));
    return v1Ok({ platforms, total: platforms.length });
  }
  if (method === 'GET' && pathname === '/api/v1/bot-types') {
    // Discord-only：只注册 discord 一种平台类型。
    return v1Ok({
      bot_types: [
        {
          id: 'discord',
          type: 'discord',
          name: 'Discord',
          adapter: 'discord',
          description: 'Discord gateway (only platform supported by MohoBot)',
        },
      ],
    });
  }
  return undefined;
}

/** AstrBot stats 域：版本、启动时间、总览指标。形状对齐 generated 类型。 */
export async function handleV1Stats(req: Req, ctx: Ctx): Promise<V1Result | undefined> {
  const { method, pathname } = req;
  if (method === 'GET' && pathname === '/api/v1/stats/version') {
    return v1Ok({
      version: MOHOBOT_VERSION,
      dashboard_version: MOHOBOT_VERSION,
      change_pwd_hint: false,
      md5_pwd_hint: false,
      password_upgrade_required: false,
      runtime: { name: 'mohobot', version: MOHOBOT_VERSION },
    });
  }
  if (method === 'GET' && pathname === '/api/v1/stats/versions') {
    // 公开版本查询：只返回当前版本，不联网核查（避免外呼）。
    return v1Ok({ webui_version: MOHOBOT_VERSION, astrbot_version: MOHOBOT_VERSION, astrbot_code_version: MOHOBOT_VERSION });
  }
  if (method === 'GET' && pathname === '/api/v1/stats/start-time') {
    return v1Ok({ start_time: 0 });
  }
  if (method === 'GET' && pathname === '/api/v1/stats') {
    const snapshot = runtimeMetrics.snapshot();
    const bots = ctx.deps.opts.snapshots();
    return v1Ok({
      bots: bots.length,
      online_bots: bots.filter((b) => b.running).length,
      total_sessions: bots.reduce((n, b) => n + (b.sessions ?? 0), 0),
      metrics: snapshot,
      now: new Date().toISOString(),
    });
  }
  if (method === 'GET' && pathname === '/api/v1/stats/provider-tokens') {
    return v1Ok({ items: [], total_tokens: 0 });
  }
  if (method === 'GET' && pathname === '/api/v1/stats/storage') {
    return v1Ok({ total_bytes: 0, files: 0 });
  }
  if (method === 'POST' && pathname === '/api/v1/stats/storage/cleanup') {
    return v1Ok({ cleaned: true });
  }
  if (method === 'POST' && pathname === '/api/v1/system/restart') {
    // 重启沿用既有 runtime.restart 语义由前端回退处理；这里不盲目触发重启，
    // 返回明确的未支持错误，页面会提示失败而不是假装成功。
    throw new HttpError(409, 'runtime restart is managed by the host process');
  }
  return undefined;
}

/**
 * AstrBot logs 域：TraceDisplayer / ConsoleDisplayer 走 /api/v1/logs/*。
 * 历史复用内部 chatLog 查询的同一形状（见 api-router 的 /api/logs）：
 * 这里先返回空集合 + 明确形状，实时流走 liveUrl() 拼的 token 查询参数路径，
 * 由 server 单独处理（见 server.ts 的 /api/v1/logs/live 说明）。
 */
export async function handleV1Logs(req: Req, ctx: Ctx): Promise<V1Result | undefined> {
  const { method, pathname, url } = req;
  if (method === 'GET' && pathname === '/api/v1/logs/history') {
    void url;
    void ctx;
    return v1Ok({ logs: [], items: [], total: 0 });
  }
  if (method === 'GET' && pathname === '/api/v1/logs/export') {
    return v1Ok({ url: null });
  }
  return undefined;
}

/** 分域调度：按路径前缀依次尝试，命中即返回。 */
/** AstrBot personas 域：Discord-only，映射 CharacterCatalog 到 AstrBot envelope 形状。 */
export async function handleV1Persona(req: Req, ctx: Ctx): Promise<V1Result | undefined> {
  const { method, pathname, url, input } = req;
  const characters = ctx.deps.characters;

  if (method === 'GET' && pathname === '/api/v1/personas') {
    const folderId = url.searchParams.get('folder_id');
    const rows = await characters.list();
    const filtered = folderId ? rows.filter((r) => (r as { folderId?: string }).folderId === folderId) : rows;
    return v1Ok({ personas: filtered.map((r) => ({ ...r, promptLength: r.prompt.length })) });
  }
  if (method === 'GET' && pathname === '/api/v1/personas/tree') {
    const rows = await characters.list();
    return v1Ok({ tree: rows.map((r) => ({ id: r.id, name: r.name, promptLength: r.prompt.length, updatedAt: r.updatedAt, revision: r.revision })) });
  }
  if (method === 'GET' && pathname === '/api/v1/personas/by-id') {
    const id = url.searchParams.get('persona_id');
    if (!id) throw new HttpError(400, 'persona_id required');
    const row = await characters.get(id);
    if (!row) throw new HttpError(404, 'persona not found');
    return v1Ok({ persona: { ...row, promptLength: row.prompt.length } });
  }
  if (method === 'GET' && pathname === '/api/v1/persona-folders') {
    // MohoBot has no folder hierarchy; return empty collection (AstrBot shape).
    return v1Ok({ folders: [] });
  }
  if (method === 'POST' && pathname === '/api/v1/personas') {
    const saved = await characters.save({
      id: typeof input.id === 'string' ? input.id : undefined,
      name: String(input.name ?? '').trim(),
      prompt: String(input.prompt ?? ''),
      source: typeof input.source === 'string' ? input.source : undefined,
    });
    return { status: 201, body: { status: 'ok', data: { persona: { ...saved, promptLength: saved.prompt.length } } } };
  }
  if (method === 'POST' && pathname === '/api/v1/personas/move') {
    // MohoBot has no folder hierarchy; accept as no-op.
    return v1Ok({});
  }
  if (method === 'POST' && pathname === '/api/v1/personas/reorder') {
    return v1Ok({});
  }
  if (method === 'POST' && pathname === '/api/v1/persona-folders') {
    return { status: 201, body: { status: 'ok', data: { folder: { id: 'default', name: String(input.name ?? '') } } } };
  }
  const personaMatch = pathname.match(/^\/api\/v1\/personas\/by-id$/);
  if (method === 'PUT' && personaMatch) {
    const id = String(input.persona_id ?? '');
    if (!id) throw new HttpError(400, 'persona_id required');
    const expectedRevision = typeof input.expectedRevision === 'string' ? input.expectedRevision : undefined;
    const saved = await characters.save({
      id,
      name: String(input.name ?? '').trim(),
      prompt: String(input.prompt ?? ''),
      source: typeof input.source === 'string' ? input.source : undefined,
      expectedRevision,
    });
    return v1Ok({ persona: { ...saved, promptLength: saved.prompt.length } });
  }
  const folderMatch = pathname.match(/^\/api\/v1\/persona-folders\/([^/]+)$/);
  if (method === 'PUT' && folderMatch) {
    return v1Ok({ folder: { id: decodeURIComponent(folderMatch[1]!), name: String(input.name ?? '') } });
  }
  if (method === 'DELETE' && pathname === '/api/v1/personas/by-id') {
    // MohoBot CharacterCatalog has no delete; return 409 to signal unsupported.
    throw new HttpError(409, 'persona deletion is not supported by MohoBot backend');
  }
  if (method === 'DELETE' && pathname.match(/^\/api\/v1\/persona-folders\/[^/]+$/)) {
    return v1Ok({ deleted: true });
  }
  return undefined;
}

/** AstrBot providers 域：Discord-only，映射 ProviderControl 到 AstrBot envelope 形状。 */
export async function handleV1Provider(req: Req, ctx: Ctx): Promise<V1Result | undefined> {
  const { method, pathname, url } = req;
  const providers = ctx.providers();

  if (method === 'GET' && pathname === '/api/v1/providers') {
    const list = providers.list();
    return v1Ok({ providers: list, model_metadata: {} });
  }
  if (method === 'GET' && pathname === '/api/v1/providers/schema') {
    return v1Ok({ config_schema: {}, providers: [], provider_sources: [], model_metadata: {} });
  }
  if (method === 'GET' && pathname === '/api/v1/provider-sources') {
    return v1Ok({ provider_sources: [] });
  }
  if (method === 'GET' && pathname === '/api/v1/providers/by-id') {
    const id = url.searchParams.get('provider_id');
    if (!id) throw new HttpError(400, 'provider_id required');
    const found = providers.list().find((p) => p.botId === id);
    if (!found) throw new HttpError(404, 'provider not found');
    return v1Ok({ provider: found });
  }
  if (method === 'GET' && pathname === '/api/v1/provider-sources/models') {
    const sourceId = url.searchParams.get('source_id');
    return v1Ok({ models: [], model_metadata: {} });
  }
  if (method === 'GET' && pathname === '/api/v1/providers/embedding-dimension') {
    return v1Ok({ embedding_dimensions: 0 });
  }
  if (method === 'GET' && pathname === '/api/v1/provider-sources/by-id') {
    return v1Ok({ source: null });
  }
  if (method === 'POST' && pathname === '/api/v1/providers/test') {
    const id = (req.input as Record<string, unknown>).provider_id ?? (req.input as Record<string, unknown>).id;
    const probe = await providers.probe(String(id ?? ''));
    return v1Ok({ id: probe.botId, model: null, type: null, name: probe.botId, status: probe.ok ? 'ok' : 'error', error: probe.detail ?? null });
  }
  // Write operations not supported by MohoBot (config-file based, read-only)
  if (method === 'POST' && pathname === '/api/v1/providers') {
    throw new HttpError(409, 'provider creation is managed via config files');
  }
  if (method === 'PUT' && pathname === '/api/v1/providers/by-id') {
    throw new HttpError(409, 'provider update is managed via config files');
  }
  if (method === 'DELETE' && pathname === '/api/v1/providers/by-id') {
    throw new HttpError(409, 'provider deletion is managed via config files');
  }
  if (method === 'POST' && pathname === '/api/v1/providers/enabled') {
    throw new HttpError(409, 'provider enable/disable is managed via config files');
  }
  if (method === 'POST' && pathname === '/api/v1/provider-sources') {
    throw new HttpError(409, 'provider source management is not supported');
  }
  if (method === 'DELETE' && pathname === '/api/v1/provider-sources/by-id') {
    return v1Ok({ deleted: true });
  }
  if (method === 'PUT' && pathname === '/api/v1/provider-sources/by-id') {
    throw new HttpError(409, 'provider source management is not supported');
  }
  if (method === 'POST' && pathname === '/api/v1/provider-sources/providers') {
    throw new HttpError(409, 'provider creation in source is not supported');
  }
  if (method === 'GET' && pathname === '/api/v1/provider-sources/providers') {
    return v1Ok({ providers: [] });
  }
  return undefined;
}

export async function handleV1(req: Req, ctx: Ctx): Promise<V1Result | undefined> {
  const handlers = [handleV1Auth, handleV1Bots, handleV1Stats, handleV1Logs, handleV1Persona, handleV1Provider];
  for (const h of handlers) {
    const r = await h(req, ctx);
    if (r) return r;
  }
  return undefined;
}
