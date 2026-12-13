/**
 * AstrBot `/api/v1/bots*` + `/api/v1/bot-types*` 域（第一波包 6/7，写路径做真）。
 *
 * 读路径接真实 snapshot，并合并 `data/config/bots/*.yaml` 里已配置但未
 * 加载的 bot（停用/未启动），使停用后仍可见、可重新启用。
 *
 * 写路径：
 * - 启用/停用：先经 BotControlFacade 的 supervisor stop/start 封装即时
 *   停/起已加载 bot（或注入的 `setBotEnabled` 回调），并把 `enabled`
 *   持久化进 bot 配置文件；未加载的 bot 只写配置，靠 config 热重载
 *   （默认开）注册启动，热重载关时需重启进程——响应 `applied_via` /
 *   `note` 明示，不假装即时生效。
 * - 创建/更新/删除：写 `data/config/bots/<id>.yaml`（bots-store：原子
 *   写、BotConfigSchema 校验、密钥只收 env 占位且不落盘）。热重载会
 *   注册启动新 bot、停用注销被删/被停 bot、重启配置变更的 bot；
 *   热重载关时重启进程生效。删运行中 bot 先经 supervisor 停掉，
 *   无停机能力时明确 409 拒绝，不先删文件。
 * - 平台注册流在 MohoBot 无对应物，保持 degraded 明确 409。
 *
 * deps 形状：与现有 AdminApiRouterDeps 对齐（`deps.opts.snapshots` /
 * `deps.opts.botControl` / `deps.rootDir`），同时容忍扁平形状
 * （`deps.snapshots` 等）。无 rootDir/dataDir 时配置 store 不可用，
 * 写路径明确 409，禁止假成功。
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { BotControlError, type BotControlFacade } from '../../bot-control.js';
import type { BotSnapshot } from '../../../bot/runtime.js';
import {
  BotsConfigError,
  resolveBotsConfigStore,
  type BotConfigRecord,
  type BotsConfigStore,
} from './bots-store.js';

export interface BotsDeps {
  opts?: {
    snapshots?: () => BotSnapshot[];
    botControl?: BotControlFacade;
    rootDir?: string;
    dataDir?: string;
    botsStore?: unknown;
    botsConfigDir?: string;
    setBotEnabled?: (botId: string, enabled: boolean) => Promise<boolean>;
  };
  snapshots?: () => BotSnapshot[];
  botControl?: BotControlFacade;
  control?: () => BotControlFacade;
  rootDir?: string;
  dataDir?: string;
  botsStore?: unknown;
  botsConfigStore?: unknown;
  botsConfigDir?: string;
  /**
   * 可选能力覆盖：真正停用/启用单个已加载 bot（supervisor stop/start
   * 的窄封装）。缺失时走 BotControlFacade.setEnabled（宿主在 index.ts
   * 接 supervisor.stopComponent/startComponent）。
   */
  setBotEnabled?: (botId: string, enabled: boolean) => Promise<boolean>;
}

type Result = { status: number; body: unknown };
type Rec = Record<string, unknown>;

function ok(data: unknown, status = 200): Result {
  return { status, body: { status: 'ok', data } };
}
function err(status: number, message: string, data: Rec = {}): Result {
  return { status, body: { status: 'error', message, data } };
}
function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
function queryOf(ctx: V1Context): Rec {
  const q = (ctx as { query?: unknown }).query;
  if (q instanceof URLSearchParams) {
    const out: Rec = {};
    for (const key of new Set(q.keys())) {
      const values = q.getAll(key);
      out[key] = values.length > 1 ? values : values[0];
    }
    return out;
  }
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
function storeOf(deps: BotsDeps): BotsConfigStore | undefined {
  return resolveBotsConfigStore(deps);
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
    // Lifecycle state + scrubbed start error: a crashed bot must be
    // distinguishable from a deliberately stopped one, with the reason
    // visible so the operator can fix config and hit restart.
    state: bot.state ?? (bot.running ? 'running' : 'stopped'),
    last_error: bot.lastError ?? null,
    restarts: typeof bot.restarts === 'number' ? bot.restarts : 0,
    enabled: Boolean(bot.running),
    enable: Boolean(bot.running),
    sessions: bot.sessions ?? 0,
    gateway: {
      // `connected` is a real platform connection only; console
      // fallback reports connected:false plus explicit state/fallback.
      connected: Boolean(gateway.connected),
      state: typeof gateway.state === 'string'
        ? gateway.state
        : gateway.connected ? 'connected' : 'disconnected',
      configured: typeof gateway.configured === 'boolean' ? gateway.configured : Boolean(gateway.connected),
      fallback: gateway.fallback === true,
      ...(typeof gateway.fallbackReason === 'string'
        ? { fallbackReason: gateway.fallbackReason }
        : {}),
      ...(typeof gateway.platform === 'string' ? { platform: gateway.platform } : {}),
      ping: typeof gateway.ping === 'number' ? gateway.ping : undefined,
      username: typeof gateway.username === 'string' ? gateway.username : undefined,
      guilds: typeof gateway.guilds === 'number' ? gateway.guilds : undefined,
      reconnects: typeof gateway.reconnects === 'number' ? gateway.reconnects : 0,
    },
    plugins: Array.isArray(bot.plugins) ? bot.plugins : [],
    ...(bot.modelHealth === undefined ? {} : { modelHealth: bot.modelHealth }),
  };
}

/** 已配置但未加载（停用/待热重载）的 bot 的 AstrBot 形状。 */
function configBotShape(record: BotConfigRecord): Rec {
  const ai = rec(record.config?.['ai']);
  return {
    id: record.id,
    name: record.name,
    adapter: record.adapter,
    type: record.adapter,
    provider: typeof ai['provider'] === 'string' ? ai['provider'] : null,
    model: typeof ai['model'] === 'string' ? ai['model'] : null,
    running: false,
    state: 'stopped',
    last_error: null,
    restarts: 0,
    enabled: record.enabled,
    enable: record.enabled,
    sessions: 0,
    gateway: { connected: false, state: 'disconnected', configured: true, fallback: false, reconnects: 0 },
    plugins: [],
    configured: true,
    config_file: `data/config/bots/${record.file}`,
  };
}

function findBot(deps: BotsDeps, botId: string): BotSnapshot | undefined {
  return snapshotsOf(deps).find((b) => b.id === botId);
}

/**
 * Snapshot bots merged with config-file bots. Config `enabled` wins over
 * the running-derived flag; config-only bots appear as not running so a
 * disabled bot stays visible and can be re-enabled. Without a config
 * store (bare unit deps) this is exactly the snapshot list.
 */
async function mergedBots(deps: BotsDeps): Promise<Rec[]> {
  const byId = new Map<string, Rec>();
  for (const bot of snapshotsOf(deps)) byId.set(bot.id, botToAstrBot(bot));
  const store = storeOf(deps);
  if (store) {
    try {
      for (const record of await store.list()) {
        if (record.invalid) continue;
        const existing = byId.get(record.id);
        if (existing) {
          existing['enabled'] = record.enabled;
          existing['enable'] = record.enabled;
          existing['configured'] = true;
          existing['config_file'] = `data/config/bots/${record.file}`;
        } else {
          byId.set(record.id, configBotShape(record));
        }
      }
    } catch {
      // Config dir unreadable: snapshot list stays truthful on its own.
    }
  }
  return [...byId.values()];
}

function controlError(error: unknown): Result {
  if (error instanceof BotControlError) {
    if (error.code === 'bot_not_found') return err(404, 'bot not found');
    if (error.code === 'busy') return err(409, 'bot operation already in progress');
    if (error.code === 'set_enabled_failed') return err(502, 'bot enable/disable failed');
    return err(502, `bot restart failed (${error.code})`);
  }
  return err(502, 'bot control operation failed');
}

function storeError(error: unknown): Result {
  if (error instanceof BotsConfigError) return err(error.status, error.message);
  return err(500, 'bot config file operation failed');
}

const STORE_UNAVAILABLE =
  'bot config store unavailable (rootDir not wired into v1 deps); bot configuration is managed via data/config/bots files';
const HOT_RELOAD_NOTE =
  'config file written; the config hot-reloader (enabled by default, watches data/config) applies it in-process - if hotReload is disabled, restart the process';

function secretEnvHint(botId: string): string {
  const prefix = `MOHO_BOT_${botId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_`;
  return `secrets are never stored in bot YAML; set ${prefix}DISCORD_TOKEN or DISCORD_TOKEN (and AI_API_KEY for the model) in data/.env.local or the process environment`;
}

async function listBots(ctx: V1Context): Promise<Result> {
  const query = queryOf(ctx);
  let bots = await mergedBots(depsOf(ctx));
  const type = str(query.type);
  if (type) bots = bots.filter((b) => b.type === type);
  if (query.enabled !== undefined && query.enabled !== '') {
    const want = query.enabled === true || query.enabled === 'true' || query.enabled === '1';
    bots = bots.filter((b) => b.enabled === want);
  }
  return ok({ bots, total: bots.length });
}

async function botStats(ctx: V1Context): Promise<Result> {
  const bots = await mergedBots(depsOf(ctx));
  const platforms = bots.map((b) => ({
    id: b.id,
    name: b.name,
    type: b.type,
    running: b.running,
    enabled: b.enabled,
    connected: (b.gateway as Rec).connected ?? false,
    gateway_state: (b.gateway as Rec).state ?? 'disconnected',
    gateway_fallback: (b.gateway as Rec).fallback === true,
    sessions: b.sessions,
  }));
  return ok({ platforms, total: platforms.length });
}

async function getBot(ctx: V1Context, botId: string): Promise<Result> {
  if (!botId) return err(400, 'bot_id required');
  const bot = (await mergedBots(depsOf(ctx))).find((b) => b.id === botId);
  if (!bot) return err(404, 'bot not found');
  return ok({ bot });
}

/** 测试连接：读真实 gateway 状态，不新开连接、不假装成功。 */
async function testBot(ctx: V1Context, botId: string): Promise<Result> {
  if (!botId) return err(400, 'bot_id required');
  const deps = depsOf(ctx);
  const bot = findBot(deps, botId);
  if (!bot) {
    const store = storeOf(deps);
    const record = store ? await store.get(botId).catch(() => undefined) : undefined;
    if (!record) return err(404, 'bot not found');
    return ok({
      bot_id: botId,
      success: false,
      status: 'error',
      running: false,
      connected: false,
      ping: null,
      username: null,
      guilds: null,
      reconnects: 0,
      error: record.enabled
        ? 'bot is configured but not loaded/running (waiting for hot-reload or process restart)'
        : 'bot is disabled in config and not running',
      tested_at: new Date().toISOString(),
    });
  }
  const gateway = bot.gateway ?? ({} as BotSnapshot['gateway']);
  const connected = Boolean(gateway.connected);
  const state = typeof gateway.state === 'string'
    ? gateway.state
    : connected ? 'connected' : 'disconnected';
  return ok({
    bot_id: bot.id,
    success: connected,
    status: connected ? 'ok' : 'error',
    running: Boolean(bot.running),
    connected,
    state,
    configured: typeof gateway.configured === 'boolean' ? gateway.configured : connected,
    fallback: gateway.fallback === true,
    ...(typeof gateway.fallbackReason === 'string'
      ? { fallbackReason: gateway.fallbackReason }
      : {}),
    ping: typeof gateway.ping === 'number' ? gateway.ping : null,
    username: typeof gateway.username === 'string' ? gateway.username : null,
    guilds: typeof gateway.guilds === 'number' ? gateway.guilds : null,
    reconnects: typeof gateway.reconnects === 'number' ? gateway.reconnects : 0,
    state: bot.state ?? (bot.running ? 'running' : 'stopped'),
    last_error: bot.lastError ?? null,
    error: connected
      ? null
      : bot.lastError
        ? `bot failed to start: ${bot.lastError}`
        : state === 'console-fallback'
          ? `gateway is in console fallback (${gateway.fallbackReason ?? 'platform unavailable'}); no real platform connection`
          : state === 'console'
            ? 'gateway is the explicitly configured console adapter; no platform connection'
            : state === 'unconfigured'
              ? 'gateway is not configured (missing credential)'
              : 'gateway is not connected',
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

/**
 * 即时停/起一个已加载 bot。注入回调优先，其次 facade 的 supervisor
 * 封装；启用时无 setEnabled 能力则退回 restart（stop+start）。
 * 返回 runtime 状态字符串；失败抛错由调用方映射。
 */
async function applyRuntimeEnabled(deps: BotsDeps, botId: string, enabled: boolean): Promise<string> {
  const injected = deps.setBotEnabled ?? deps.opts?.setBotEnabled;
  if (injected) {
    if (!await injected(botId, enabled)) throw new BotControlError('set_enabled_failed');
    return enabled ? 'started' : 'stopped';
  }
  const control = controlOf(deps);
  if (control?.canSetEnabled) {
    await control.setEnabled(botId, enabled);
    return enabled ? 'started' : 'stopped';
  }
  if (enabled && control) {
    await control.restart(botId);
    return 'started';
  }
  throw new BotControlError('set_enabled_failed');
}

function canApplyRuntime(deps: BotsDeps, enabled: boolean): boolean {
  if (deps.setBotEnabled ?? deps.opts?.setBotEnabled) return true;
  const control = controlOf(deps);
  if (control?.canSetEnabled) return true;
  return enabled && Boolean(control);
}

async function setEnabled(ctx: V1Context, botId: string, enabled: unknown): Promise<Result> {
  if (!botId) return err(400, 'bot_id required');
  if (typeof enabled !== 'boolean') return err(400, 'enabled (boolean) required');
  const deps = depsOf(ctx);
  const bot = findBot(deps, botId);
  const store = storeOf(deps);
  let record: BotConfigRecord | undefined;
  if (store) {
    try {
      record = await store.get(botId);
    } catch (error) {
      return storeError(error);
    }
  }
  if (!bot && !record) return err(404, 'bot not found');

  const wasEnabled = record ? record.enabled : Boolean(bot?.running);
  let persisted = false;
  let stripped: string[] = [];
  let runtime = 'unavailable';
  let runtimeChanged = false;

  const persist = async (): Promise<Result | undefined> => {
    if (!store || !record) return undefined;
    try {
      const result = await store.setEnabled(botId, enabled);
      if (result) {
        persisted = true;
        stripped = result.strippedSecretFields;
        record = result.record;
      }
      return undefined;
    } catch (error) {
      return storeError(error);
    }
  };

  if (!enabled) {
    // 停用：先即时停机（可验证），再持久化；无停机能力但有配置文件时
    // 靠热重载停机并明示；两者皆无才明确拒绝。
    if (bot?.running) {
      if (canApplyRuntime(deps, false)) {
        try {
          runtime = await applyRuntimeEnabled(deps, botId, false);
          runtimeChanged = true;
        } catch (error) {
          return controlError(error);
        }
      } else if (record) {
        runtime = 'pending-hot-reload';
      } else {
        return err(
          409,
          'stopping an individual bot is not supported by the MohoBot backend yet (no stop capability in bot-control facade); disable it in config and restart the process',
        );
      }
    } else {
      runtime = bot ? 'already-stopped' : 'not-loaded';
    }
    const failure = await persist();
    if (failure) {
      if (runtimeChanged) {
        return err(500, `bot stopped, but persisting enabled=false to data/config/bots/${record?.file} failed; it will start again on config reload or process restart`);
      }
      return failure;
    }
  } else {
    // 启用：先持久化（热重载据此注册未加载的 bot），再即时启动已加载的。
    if (!record && bot && !bot.running && !canApplyRuntime(deps, true)) {
      return err(409, 'bot control unavailable');
    }
    const failure = await persist();
    if (failure) return failure;
    if (bot?.running) {
      runtime = 'already-running';
    } else if (bot) {
      try {
        runtime = await applyRuntimeEnabled(deps, botId, true);
        runtimeChanged = true;
      } catch (error) {
        const mapped = controlError(error);
        if (persisted) {
          return err(mapped.status, `enabled=true persisted to data/config/bots/${record?.file}, but starting the bot failed; hot-reload or a process restart will retry`);
        }
        return mapped;
      }
    } else {
      runtime = 'not-loaded';
    }
  }

  const fresh = (await mergedBots(deps)).find((b) => b.id === botId);
  const fallback = record ? configBotShape(record) : bot ? botToAstrBot(bot) : { id: botId };
  return ok({
    bot: fresh ?? { ...fallback, enabled, enable: enabled },
    enabled,
    changed: wasEnabled !== enabled || runtimeChanged,
    persisted,
    runtime,
    applied_via: persisted && runtimeChanged
      ? 'runtime+config-file'
      : persisted
        ? 'config-file-hot-reload-or-restart'
        : 'runtime-only',
    note: persisted
      ? runtimeChanged
        ? `bot ${enabled ? 'started' : 'stopped'} now and enabled=${enabled} persisted to data/config/bots/${record?.file}`
        : `${HOT_RELOAD_NOTE} (enabled=${enabled} in data/config/bots/${record?.file})`
      : `bot ${enabled ? 'started' : 'stopped'} now; no config file to persist enabled=${enabled} (runtime-only bot)`,
    ...(stripped.length > 0 ? { stripped_secret_fields: stripped } : {}),
  });
}

async function createBot(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const body = bodyOf(ctx);
  const type = str(body.type) || str(rec(body.config).type);
  if (type && type !== 'discord') return err(400, `unsupported bot type: ${type} (MohoBot only supports discord)`);
  const store = storeOf(deps);
  if (!store) return err(409, STORE_UNAVAILABLE);
  const requestedId = str(body.id) || str(rec(body.config).id);
  const alreadyRunning = requestedId ? Boolean(findBot(deps, requestedId)) : false;
  let result;
  try {
    result = await store.create(body);
  } catch (error) {
    return storeError(error);
  }
  const { record, strippedSecretFields } = result;
  return ok({
    bot: configBotShape(record),
    created: true,
    persisted: true,
    config_file: `data/config/bots/${record.file}`,
    applied_via: 'config-file-hot-reload-or-restart',
    note: alreadyRunning
      ? `bot was already running without a config file; ${HOT_RELOAD_NOTE}, restarting it with the new config`
      : record.enabled
        ? `${HOT_RELOAD_NOTE}; the new bot registers and starts then`
        : 'bot created disabled (enabled=false); enable it via PATCH /api/v1/bots/enabled',
    secret_env_hint: secretEnvHint(record.id),
    ...(record.localOverride
      ? { local_override_present: true, local_override_note: `data/config/bots/${record.stem}.local.yaml deep-merges over the new file at load and may override fields` }
      : {}),
    ...(strippedSecretFields.length > 0 ? { stripped_secret_fields: strippedSecretFields } : {}),
  }, 201);
}

function patchEnabledValue(raw: Rec): boolean | undefined {
  const inner = rec(raw.config);
  for (const value of [raw.enabled, raw.enable, inner.enabled, inner.enable]) {
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

async function updateBot(ctx: V1Context, botId: string, raw: Rec): Promise<Result> {
  if (!botId) return err(400, 'bot_id required');
  const deps = depsOf(ctx);
  const store = storeOf(deps);
  if (!store) return findBot(deps, botId) ? err(409, STORE_UNAVAILABLE) : err(404, 'bot not found');
  let record: BotConfigRecord | undefined;
  try {
    record = await store.get(botId);
  } catch (error) {
    return storeError(error);
  }
  if (!record) {
    return findBot(deps, botId)
      ? err(409, 'bot is running without a config file to update; create one first via POST /api/v1/bots')
      : err(404, 'bot not found');
  }
  const beforeEnabled = record.enabled;
  let result;
  try {
    result = await store.update(botId, raw);
  } catch (error) {
    return storeError(error);
  }
  record = result.record;

  // enabled 翻转时尽量即时停/起；其余配置变更由热重载重启 bot 生效
  // （内存里还是旧配置，此时 restart 只会用旧配置重启，故不假装）。
  let runtime = 'pending-hot-reload';
  let runtimeError: string | undefined;
  const nextEnabled = patchEnabledValue(raw);
  const bot = findBot(deps, botId);
  if (nextEnabled !== undefined && nextEnabled !== beforeEnabled && bot) {
    if ((nextEnabled && !bot.running) || (!nextEnabled && bot.running)) {
      if (canApplyRuntime(deps, nextEnabled)) {
        try {
          runtime = await applyRuntimeEnabled(deps, botId, nextEnabled);
        } catch (error) {
          runtime = 'failed';
          runtimeError = error instanceof BotControlError ? error.code : 'bot control operation failed';
        }
      }
    } else {
      runtime = nextEnabled ? 'already-running' : 'already-stopped';
    }
  } else if (!bot) {
    runtime = 'not-loaded';
  }

  const fresh = (await mergedBots(deps)).find((b) => b.id === botId);
  return ok({
    bot: fresh ?? configBotShape(record),
    updated: true,
    persisted: true,
    config_file: `data/config/bots/${record.file}`,
    runtime,
    ...(runtimeError ? { runtime_error: runtimeError } : {}),
    applied_via: 'config-file-hot-reload-or-restart',
    note: HOT_RELOAD_NOTE,
    secret_env_hint: secretEnvHint(botId),
    ...(record.localOverride
      ? { local_override_present: true, local_override_note: `data/config/bots/${record.stem}.local.yaml deep-merges over this file at load and may override patched fields` }
      : {}),
    ...(result.strippedSecretFields.length > 0 ? { stripped_secret_fields: result.strippedSecretFields } : {}),
  });
}

function cleanupTargets(ctx: V1Context): string[] {
  const raw = queryOf(ctx).cleanup ?? bodyOf(ctx).cleanup;
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  return values.map((value) => str(value)).filter(Boolean);
}

async function deleteBot(ctx: V1Context, botId: string): Promise<Result> {
  if (!botId) return err(400, 'bot_id required');
  const deps = depsOf(ctx);
  const store = storeOf(deps);
  if (!store) return findBot(deps, botId) ? err(409, STORE_UNAVAILABLE) : err(404, 'bot not found');
  let record: BotConfigRecord | undefined;
  try {
    record = await store.get(botId);
  } catch (error) {
    return storeError(error);
  }
  const bot = findBot(deps, botId);
  if (!record && !bot) return err(404, 'bot not found');
  if (!record) {
    return err(409, 'bot has no config file to delete (runtime-only bot); it disappears on process restart');
  }

  // 删运行中 bot：先停机，停不掉就不删文件。
  let stoppedRuntime = false;
  if (bot?.running) {
    if (!canApplyRuntime(deps, false)) {
      return err(
        409,
        'bot is running and no stop capability is wired; disable it first (PATCH /api/v1/bots/enabled persists enabled=false and hot-reload stops it) or stop the process, then delete',
      );
    }
    try {
      await applyRuntimeEnabled(deps, botId, false);
      stoppedRuntime = true;
    } catch (error) {
      return controlError(error);
    }
  }

  let removed;
  try {
    removed = await store.remove(botId);
  } catch (error) {
    return storeError(error);
  }
  const cleanup = cleanupTargets(ctx);
  return ok({
    deleted: true,
    bot_id: botId,
    config_file: `data/config/bots/${removed.file}`,
    removed_local_override: removed.removedLocalOverride,
    stopped_runtime: stoppedRuntime,
    applied_via: 'config-file-hot-reload-or-restart',
    note: stoppedRuntime
      ? `bot stopped and config file removed; ${HOT_RELOAD_NOTE} (unregisters it; with hotReload off it stays listed as stopped until process restart)`
      : `config file removed; ${HOT_RELOAD_NOTE}`,
    ...(cleanup.length > 0
      ? {
          cleanup: {
            requested: cleanup,
            performed: false,
            note: 'only the bot config file was removed; session/data cleanup is not supported by the MohoBot backend',
          },
        }
      : {}),
  });
}

/**
 * AstrBot platform registration is a QR/device-code flow
 * (`action: 'start' | 'poll'`, registration_code/device_code/qrcode)
 * for platforms that pair by scanning. Discord has no such flow: a bot
 * is created in the Discord Developer Portal and MohoBot only ever
 * reads its token from the environment, so there is no registration
 * session to start or poll and this route stays degraded. What it can
 * do truthfully: refuse plaintext tokens outright (never echoed or
 * stored), reject unknown actions, and return the concrete manual
 * steps plus the real creation endpoint in the error data.
 */
const REGISTRATION_GUIDANCE: Rec = {
  registration_supported: false,
  bot_type: 'discord',
  reason: 'Discord bots are created in the Discord Developer Portal; there is no QR/device-code registration flow to start or poll',
  steps: [
    'Create an application + bot in the Discord Developer Portal and copy its token',
    'Enable the gateway intents the bot needs and invite it to the server with an OAuth2 URL',
    'Set DISCORD_TOKEN (or MOHO_BOT_<BOT_ID>_DISCORD_TOKEN) in data/.env.local or the process environment; never send the plaintext token to this API',
    'Create the bot config via POST /api/v1/bots with { id, type: "discord" } (no token field); it starts on config hot-reload or process restart',
  ],
  create_endpoint: 'POST /api/v1/bots',
  token_env: ['DISCORD_TOKEN', 'MOHO_BOT_<BOT_ID>_DISCORD_TOKEN'],
};

const REGISTRATION_SECRET_KEY_RE = /(token|apikey|password|secret|privatekey|authorization)$/;
const REGISTRATION_ENV_PLACEHOLDER_RE = /^\$\{[A-Z_][A-Z0-9_]*\}$|^env:[A-Z_][A-Z0-9_]*$/;

/** Field paths holding a plaintext secret (values are never read out). */
function plaintextSecretFields(value: unknown, at: string, out: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => plaintextSecretFields(item, `${at}[${index}]`, out));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Rec)) {
    const here = at ? `${at}.${key}` : key;
    const normalized = key.toLowerCase().replace(/[_-]/g, '');
    if (
      REGISTRATION_SECRET_KEY_RE.test(normalized)
      && typeof child === 'string'
      && child.trim() !== ''
      && !REGISTRATION_ENV_PLACEHOLDER_RE.test(child.trim())
    ) {
      out.push(here);
    }
    plaintextSecretFields(child, here, out);
  }
}

async function registration(ctx: V1Context): Promise<Result> {
  const botType = str(paramsOf(ctx).bot_type);
  if (botType !== 'discord') return err(404, `unknown bot type: ${botType || '(empty)'}`);
  const body = bodyOf(ctx);
  const secrets: string[] = [];
  plaintextSecretFields(body, '', secrets);
  if (secrets.length > 0) {
    return err(
      400,
      `plaintext secret field(s) refused and not stored: ${secrets.join(', ')}; `
        + 'set the Discord token via DISCORD_TOKEN in data/.env.local or the process environment instead',
      { ...REGISTRATION_GUIDANCE, refused_secret_fields: secrets },
    );
  }
  const action = str(body.action) || 'start';
  if (action !== 'start' && action !== 'poll') {
    return err(400, `unknown registration action: ${action} (expected "start" or "poll")`, REGISTRATION_GUIDANCE);
  }
  if (action === 'poll') {
    return err(
      409,
      'no Discord registration session exists to poll: Discord has no QR/device-code registration flow in MohoBot; '
        + 'create the bot in the Discord Developer Portal, set DISCORD_TOKEN in the environment, '
        + 'then create the config via POST /api/v1/bots',
      REGISTRATION_GUIDANCE,
    );
  }
  return err(
    409,
    'discord has no registration flow in MohoBot; create the bot in the Discord Developer Portal, '
      + 'set DISCORD_TOKEN in the environment, then create the config via POST /api/v1/bots',
    REGISTRATION_GUIDANCE,
  );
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
    method: 'POST', path: '/api/v1/bots', action: 'v1.bots.create', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => createBot(ctx),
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
    method: 'PUT', path: '/api/v1/bots/by-id', action: 'v1.bots.update', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => updateBot(ctx, str(bodyOf(ctx).bot_id), bodyOf(ctx)),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/bots/by-id', action: 'v1.bots.delete', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => deleteBot(ctx, str(queryOf(ctx).bot_id)),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/bots/enabled', action: 'v1.bots.set-enabled', ...writeImpact, status: 'real',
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
    method: 'PUT', path: '/api/v1/bots/{bot_id}', action: 'v1.bots.update-by-path', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => updateBot(ctx, str(paramsOf(ctx).bot_id), bodyOf(ctx)),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/bots/{bot_id}', action: 'v1.bots.delete-by-path', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => deleteBot(ctx, str(paramsOf(ctx).bot_id)),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/bots/{bot_id}/enabled', action: 'v1.bots.set-enabled-by-path', ...writeImpact, status: 'real',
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
    handler: async (ctx: V1Context) => registration(ctx),
  }),
];
