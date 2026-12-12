/**
 * AstrBot `/api/v1/mcp/servers*` domain (second wave, package 23).
 *
 * MohoBot MCP is config-driven and default-off: `mohobot.mcp.{enabled,servers}`
 * in the global config, one `McpManager` built at boot when enabled
 * (`deps.opts.mcp`, absent when `mcp.enabled` is false). This domain is the
 * admin surface over exactly that:
 *
 * - List merges the persisted config (via the config domain,
 *   `ConfigDomainStore.getSystemConfig().mohobot.mcp`) with live manager
 *   state (`status()` / `tools()`): `connected`, `tools` (names),
 *   `errlogs`. With MCP off and nothing configured the list is a
 *   shape-correct empty array. A live-only server (configured at boot,
 *   since removed from file) still shows, marked `mohobot.live_only`.
 * - Create/update/delete/enable persist the server list through the config
 *   domain (SQLite overlay + `data/config/global.local.yaml` + publication,
 *   validated against the real `GlobalConfigSchema` MCP section), then
 *   live-apply it through the host-injected `applyMcpServers` capability:
 *   the shared `McpManager` reconciles (added/changed servers reconnect and
 *   re-probe, removed/disabled transports close so stdio children die) and
 *   every bot refreshes its chat-tool registry. Responses distinguish
 *   `saved` (persisted) from `applied` (live): a connect/probe failure is
 *   `applied: false` with the per-server error in `live.servers`, never a
 *   fake success, and the list keeps showing true live `connected` state.
 *   Without the capability (legacy/test wiring) the honest fallback is
 *   `applied: false, restart_required: true`. `mohobot.mcp.enabled` is
 *   kept in sync: true while at least one server is enabled.
 * - Test is a real probe: it builds the same stdio/http transport +
 *   `McpClient` the manager uses, runs `initialize` + `tools/list` with a
 *   capped timeout, and always closes the transport. It accepts either a
 *   draft config from the request body (dashboard dialog) or a stored
 *   server name. Failure is an explicit error envelope with the transport
 *   message, never a fake ok. Because a draft stdio config spawns an
 *   arbitrary command, test/create/update are dangerous+confirmation.
 * - ModelScope sync has no MohoBot counterpart: 409 degraded.
 *
 * AstrBot <-> MohoBot config mapping:
 * - `name` <-> `id`, `active`/`enabled` <-> `enabled`.
 * - `transport: 'streamable_http' | 'sse'` -> MohoBot `http` (url+headers).
 *   MohoBot's HTTP transport is plain JSON-RPC POST; SSE-only servers may
 *   fail the probe/startup, which surfaces as a real error.
 * - No transport + `command` -> `stdio`. `timeout` (seconds, AstrBot) is
 *   honoured for the probe only; the boot manager uses its own default and
 *   the strict config schema has no timeout field, so it is not persisted.
 * - Unknown AstrBot fields are dropped on save (strict schema); `env`,
 *   `cwd`, `args`, `headers`, `policy` round-trip. Header/env values are
 *   returned to `mcp.read` admins verbatim (AstrBot behaviour; the edit
 *   dialog round-trips them) and are never logged here.
 *
 * Handler contract (frozen): return `{ status, body }`, body already
 * carries the AstrBot envelope. List data is a bare array (the dashboard
 * assigns `res.data.data` directly); test data is the tool count (the
 * dashboard renders `tools: ${res.data.data}`), with tool names alongside
 * in `data` companions via message + `tools` when object form is needed —
 * see `testServer` for the exact compromise.
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { McpClient } from '../../../mcp/client.js';
import { HttpTransport, StdioTransport } from '../../../mcp/transport.js';
import type { McpLiveApplyResult, McpLiveCapability, McpManager, McpServerConfig } from '../../../mcp/manager.js';
import type { McpTransport } from '../../../mcp/types.js';
import {
  resolveConfigStore,
  type ConfigDomainStore,
} from './config-store.js';

export interface McpDeps {
  opts?: {
    rootDir?: string;
    storage?: unknown;
    mcp?: McpManager;
    applyMcpServers?: McpLiveCapability;
    configPublication?: unknown;
    logger?: unknown;
  };
  rootDir?: string;
  storage?: unknown;
  mcp?: McpManager;
  /** Live-apply capability (manager reconcile + per-bot tool refresh). */
  applyMcpServers?: McpLiveCapability;
  configStore?: ConfigDomainStore;
  logger?: unknown;
  /**
   * Optional probe transport factory (tests / wiring). Defaults to the real
   * Stdio/Http transports, same as McpManager's own factory.
   */
  mcpTransportFactory?: (config: McpServerConfig, timeoutMs: number) => McpTransport;
}

type Result = { status: number; body: unknown };
type Rec = Record<string, unknown>;

function ok(data: unknown, message?: string, status = 200): Result {
  return { status, body: { status: 'ok', ...(message ? { message } : {}), data } };
}
function err(status: number, message: string, data: unknown = {}): Result {
  return { status, body: { status: 'error', message, data } };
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
function depsOf(ctx: V1Context): McpDeps {
  return rec((ctx as { deps?: unknown }).deps) as McpDeps;
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
function managerOf(deps: McpDeps): McpManager | undefined {
  return deps.opts?.mcp ?? deps.mcp;
}
function configStoreOf(deps: McpDeps): ConfigDomainStore | undefined {
  try {
    return resolveConfigStore(deps);
  } catch {
    return undefined;
  }
}

interface StoredMcp {
  enabled: boolean;
  servers: McpServerConfig[];
  /** True when the config domain was readable at all. */
  available: boolean;
}

async function storedMcp(deps: McpDeps): Promise<StoredMcp> {
  const store = configStoreOf(deps);
  if (!store) return { enabled: false, servers: [], available: false };
  try {
    const system = await store.getSystemConfig();
    const mcp = rec(rec(system['mohobot'])['mcp']);
    const servers = Array.isArray(mcp['servers'])
      ? (mcp['servers'] as unknown[]).filter(
          (s): s is McpServerConfig => Boolean(s) && typeof s === 'object' && typeof (s as Rec)['id'] === 'string',
        )
      : [];
    return { enabled: mcp['enabled'] === true, servers, available: true };
  } catch {
    return { enabled: false, servers: [], available: false };
  }
}

/** MohoBot stored config -> AstrBot dashboard server object (flat). */
function serverView(
  config: McpServerConfig,
  live: { connected: boolean; tools: string[]; error?: string; liveOnly?: boolean } | undefined,
): Rec {
  const active = config.enabled !== false;
  return {
    name: config.id,
    active,
    enabled: active,
    transport: config.transport === 'http' ? 'streamable_http' : 'stdio',
    ...(config.command ? { command: config.command } : {}),
    ...(config.args && config.args.length > 0 ? { args: [...config.args] } : {}),
    ...(config.env && Object.keys(config.env).length > 0 ? { env: { ...config.env } } : {}),
    ...(config.cwd ? { cwd: config.cwd } : {}),
    ...(config.url ? { url: config.url } : {}),
    ...(config.headers && Object.keys(config.headers).length > 0 ? { headers: { ...config.headers } } : {}),
    connected: live?.connected ?? false,
    tools: live?.tools ?? [],
    errlogs: live?.error ? [live.error] : [],
    mohobot: {
      transport: config.transport,
      live_only: live?.liveOnly ?? false,
      ...(config.policy && config.policy.length > 0 ? { policy: config.policy } : {}),
    },
  };
}

async function serverViews(deps: McpDeps): Promise<Rec[]> {
  const stored = await storedMcp(deps);
  const manager = managerOf(deps);
  const statusById = new Map((manager?.status() ?? []).map((s) => [s.id, s]));
  const toolsByServer = new Map<string, string[]>();
  for (const tool of manager?.tools() ?? []) {
    const rows = toolsByServer.get(tool.server) ?? [];
    rows.push(tool.name);
    toolsByServer.set(tool.server, rows);
  }
  const views: Rec[] = [];
  const seen = new Set<string>();
  for (const config of stored.servers) {
    seen.add(config.id);
    const status = statusById.get(config.id);
    views.push(serverView(config, {
      connected: status?.initialized ?? false,
      tools: toolsByServer.get(config.id) ?? [],
      error: status?.error,
    }));
  }
  // Live-only: running from boot config but no longer in the stored config.
  for (const status of statusById.values()) {
    if (seen.has(status.id)) continue;
    views.push(serverView(
      { id: status.id, transport: status.transport === 'http' ? 'http' : 'stdio', enabled: true },
      {
        connected: status.initialized,
        tools: toolsByServer.get(status.id) ?? [],
        error: status.error,
        liveOnly: true,
      },
    ));
  }
  return views;
}

function stringRecord(value: unknown, field: string): Record<string, string> | Result {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return err(400, `${field} must be an object of string values`);
  }
  const out: Record<string, string> = {};
  for (const [key, child] of Object.entries(value as Rec)) {
    if (typeof child !== 'string') return err(400, `${field}.${key} must be a string`);
    out[key] = child;
  }
  return out;
}

function isResult(value: unknown): value is Result {
  return Boolean(value) && typeof value === 'object' && 'status' in (value as Rec) && 'body' in (value as Rec);
}

/**
 * AstrBot flat config -> MohoBot McpServerConfig. Returns a Result on
 * validation failure. `nameOverride` is the path/body server name for
 * updates (rename via `oldName` in the flat body is handled by callers).
 */
function parseServerConfig(input: Rec, nameOverride?: string): McpServerConfig | Result {
  const name = nameOverride || str(input['name']) || str(input['id']) || str(input['server_name']);
  if (!name) return err(400, 'server name required');
  if (name.includes('\0') || name.length > 128) return err(400, `invalid server name: ${name}`);

  const rawTransport = str(input['transport']).toLowerCase();
  const command = str(input['command']);
  const url = str(input['url']);
  let transport: 'stdio' | 'http';
  if (rawTransport === 'stdio') transport = 'stdio';
  else if (rawTransport === 'http' || rawTransport === 'streamable_http' || rawTransport === 'sse') transport = 'http';
  else if (rawTransport) return err(400, `unsupported transport: ${rawTransport} (MohoBot supports stdio and http/streamable_http)`);
  else if (command) transport = 'stdio';
  else if (url) transport = 'http';
  else return err(400, 'server config requires a command (stdio) or a url (http)');

  const args = input['args'];
  if (args !== undefined && (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))) {
    return err(400, 'args must be an array of strings');
  }
  const env = stringRecord(input['env'], 'env');
  if (isResult(env)) return env;
  const headers = stringRecord(input['headers'], 'headers');
  if (isResult(headers)) return headers;

  const enabledValue = input['active'] ?? input['enabled'];
  if (enabledValue !== undefined && typeof enabledValue !== 'boolean') {
    return err(400, 'active/enabled must be a boolean');
  }

  const config: McpServerConfig = {
    id: name,
    enabled: enabledValue !== false,
    transport,
  };
  if (transport === 'stdio') {
    if (!command) return err(400, 'stdio server requires a command');
    config.command = command;
    config.args = Array.isArray(args) ? [...(args as string[])] : [];
    if (Object.keys(env).length > 0) config.env = env;
    if (str(input['cwd'])) config.cwd = str(input['cwd']);
  } else {
    if (!url) return err(400, 'http server requires a url');
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return err(400, `invalid url: ${url}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return err(400, `url must be http or https, got '${parsed.protocol}'`);
    }
    config.url = url;
    if (Object.keys(headers).length > 0) config.headers = headers;
  }
  const policy = input['policy'];
  if (policy !== undefined) {
    if (!Array.isArray(policy)) return err(400, 'policy must be an array');
    const rules: NonNullable<McpServerConfig['policy']> = [];
    for (const rule of policy) {
      const row = rec(rule);
      const pattern = str(row['pattern']);
      const minRole = str(row['minRole']);
      if (!pattern || !['viewer', 'operator', 'admin', 'developer'].includes(minRole)) {
        return err(400, 'policy rules require pattern and minRole (viewer|operator|admin|developer)');
      }
      rules.push({ pattern, minRole: minRole as NonNullable<McpServerConfig['policy']>[number]['minRole'] });
    }
    if (rules.length > 0) config.policy = rules;
  }
  return config;
}

async function persistServers(
  ctx: V1Context,
  deps: McpDeps,
  servers: McpServerConfig[],
): Promise<{ applied: unknown } | Result> {
  const store = configStoreOf(deps);
  if (!store) {
    return err(409, 'mcp server config unavailable: config store (storage) is not wired');
  }
  const enabled = servers.some((s) => s.enabled !== false);
  try {
    const result = await store.updateSystemConfig(
      { mohobot: { mcp: { enabled, servers } } },
      (ctx as { principal?: unknown }).principal,
    );
    return { applied: result.applied };
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error
      ? Number((error as { status: unknown }).status) || 502
      : 502;
    return err(status, `failed to persist mcp servers: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const RESTART_NOTE = 'restart the process to apply (no live MCP capability is wired)';

interface MutationOutcome {
  /** Response fields distinguishing persisted (`saved`) from live (`applied`). */
  fields: Rec;
  note: string;
}

/**
 * After a successful persist, live-apply the full server list when the host
 * wired the capability. A capability throw is an honest `applied: false`,
 * not a failed save: the config is already persisted at this point.
 */
async function applyMutation(
  deps: McpDeps,
  servers: McpServerConfig[],
  persistedApplied: unknown,
): Promise<MutationOutcome> {
  const capability = deps.opts?.applyMcpServers ?? deps.applyMcpServers;
  if (!capability) {
    return {
      fields: {
        saved: true, persisted: true, applied: false, restart_required: true,
        config_applied: persistedApplied,
      },
      note: RESTART_NOTE,
    };
  }
  let live: McpLiveApplyResult;
  try {
    live = await capability(servers);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      fields: {
        saved: true, persisted: true, applied: false, restart_required: false,
        config_applied: persistedApplied, live_error: message,
      },
      note: `saved, but live apply failed: ${message}`,
    };
  }
  const failed = live.servers.filter((server) => !server.applied);
  const botErrors = (live.bots ?? []).filter((bot) => bot.error);
  return {
    fields: {
      saved: true, persisted: true, applied: live.applied, restart_required: false,
      config_applied: persistedApplied,
      live: { servers: live.servers, bots: live.bots ?? [] },
    },
    note: live.applied
      ? 'applied live (no restart needed)'
      : `saved, but live apply failed for ${[
          ...failed.map((server) => `'${server.id}'${server.error ? `: ${server.error}` : ''}`),
          ...botErrors.map((bot) => `bot '${bot.botId}': ${bot.error}`),
        ].join('; ')}`,
  };
}

async function listServers(ctx: V1Context): Promise<Result> {
  return ok(await serverViews(depsOf(ctx)));
}

async function createServer(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const body = bodyOf(ctx);
  const input = rec(body['config'] ?? body);
  const parsed = parseServerConfig(input);
  if (isResult(parsed)) return parsed;
  const stored = await storedMcp(deps);
  if (!stored.available) return err(409, 'mcp server config unavailable: config store (storage) is not wired');
  if (stored.servers.some((s) => s.id === parsed.id)) {
    return err(409, `mcp server '${parsed.id}' already exists`);
  }
  const servers = [...stored.servers, parsed];
  const persisted = await persistServers(ctx, deps, servers);
  if (isResult(persisted)) return persisted;
  const outcome = await applyMutation(deps, servers, persisted.applied);
  const view = (await serverViews(deps)).find((s) => s['name'] === parsed.id);
  return ok(
    { ...(view ?? serverView(parsed, undefined)), ...outcome.fields },
    `mcp server '${parsed.id}' saved; ${outcome.note}`,
    201,
  );
}

async function updateServer(ctx: V1Context, name: string): Promise<Result> {
  const deps = depsOf(ctx);
  const body = bodyOf(ctx);
  // Dashboard by-name form: { server_name, config: { name, active, ... } }
  // with rename signalled by config.oldName. Path form: flat config body.
  const input = rec(body['config'] ?? body);
  const oldName = str(input['oldName']) || name || str(body['server_name']);
  if (!oldName) return err(400, 'server_name required');
  const enabledOnly = body['config'] === undefined
    && typeof body['enabled'] === 'boolean'
    && Object.keys(body).every((k) => ['server_name', 'enabled'].includes(k));
  const stored = await storedMcp(deps);
  if (!stored.available) return err(409, 'mcp server config unavailable: config store (storage) is not wired');
  const index = stored.servers.findIndex((s) => s.id === oldName);
  if (index < 0) return err(404, 'mcp server not found');

  let next: McpServerConfig;
  if (enabledOnly) {
    next = { ...stored.servers[index]!, enabled: body['enabled'] as boolean };
  } else {
    const parsed = parseServerConfig(input, str(input['name']) || oldName);
    if (isResult(parsed)) return parsed;
    next = parsed;
    if (next.id !== oldName && stored.servers.some((s) => s.id === next.id)) {
      return err(409, `mcp server '${next.id}' already exists`);
    }
  }
  const servers = stored.servers.map((s, i) => (i === index ? next : s));
  const persisted = await persistServers(ctx, deps, servers);
  if (isResult(persisted)) return persisted;
  const outcome = await applyMutation(deps, servers, persisted.applied);
  const view = (await serverViews(deps)).find((s) => s['name'] === next.id);
  return ok(
    { ...(view ?? serverView(next, undefined)), ...outcome.fields },
    `mcp server '${next.id}' saved; ${outcome.note}`,
  );
}

async function deleteServer(ctx: V1Context, name: string): Promise<Result> {
  const deps = depsOf(ctx);
  if (!name) return err(400, 'server_name required');
  const stored = await storedMcp(deps);
  if (!stored.available) return err(409, 'mcp server config unavailable: config store (storage) is not wired');
  if (!stored.servers.some((s) => s.id === name)) return err(404, 'mcp server not found');
  const servers = stored.servers.filter((s) => s.id !== name);
  const persisted = await persistServers(ctx, deps, servers);
  if (isResult(persisted)) return persisted;
  const outcome = await applyMutation(deps, servers, persisted.applied);
  return ok(
    { name, deleted: true, ...outcome.fields },
    `mcp server '${name}' deleted; ${outcome.note}`,
  );
}

async function setServerEnabled(ctx: V1Context, name: string, enabledValue: unknown): Promise<Result> {
  const deps = depsOf(ctx);
  if (!name) return err(400, 'server_name required');
  if (typeof enabledValue !== 'boolean') return err(400, 'enabled (boolean) required');
  const stored = await storedMcp(deps);
  if (!stored.available) return err(409, 'mcp server config unavailable: config store (storage) is not wired');
  const current = stored.servers.find((s) => s.id === name);
  if (!current) return err(404, 'mcp server not found');
  const servers = stored.servers.map((s) => (s.id === name ? { ...s, enabled: enabledValue } : s));
  const persisted = await persistServers(ctx, deps, servers);
  if (isResult(persisted)) return persisted;
  const outcome = await applyMutation(deps, servers, persisted.applied);
  const view = (await serverViews(deps)).find((s) => s['name'] === name);
  return ok(
    { ...(view ?? {}), ...outcome.fields },
    `mcp server '${name}' ${enabledValue ? 'enabled' : 'disabled'}; ${outcome.note}`,
  );
}

const MAX_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

function probeTimeoutMs(input: Rec): number {
  const seconds = input['timeout'];
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
    return Math.min(Math.max(Math.floor(seconds * 1000), 500), MAX_PROBE_TIMEOUT_MS);
  }
  return DEFAULT_PROBE_TIMEOUT_MS;
}

function buildProbeTransport(deps: McpDeps, config: McpServerConfig, timeoutMs: number): McpTransport {
  if (deps.mcpTransportFactory) return deps.mcpTransportFactory(config, timeoutMs);
  if (config.transport === 'http') {
    return new HttpTransport({ url: config.url ?? '', headers: config.headers, timeoutMs });
  }
  return new StdioTransport({
    command: config.command ?? '',
    args: config.args,
    env: config.env,
    cwd: config.cwd,
    timeoutMs,
  });
}

async function testServer(ctx: V1Context, name: string): Promise<Result> {
  const deps = depsOf(ctx);
  const body = bodyOf(ctx);
  const draft = body['mcp_server_config'] ?? body['config'];
  const serverName = name || str(body['server_name']) || str(rec(draft)['name']);

  let config: McpServerConfig;
  let timeoutMs = DEFAULT_PROBE_TIMEOUT_MS;
  if (draft && typeof draft === 'object' && !Array.isArray(draft) && Object.keys(draft as Rec).length > 0) {
    const input = draft as Rec;
    timeoutMs = probeTimeoutMs(input);
    const parsed = parseServerConfig(input, serverName || 'draft');
    if (isResult(parsed)) return parsed;
    config = parsed;
  } else {
    if (!serverName) return err(400, 'server_name required');
    const stored = await storedMcp(deps);
    const found = stored.servers.find((s) => s.id === serverName);
    if (!found) return err(404, 'mcp server not found');
    config = found;
  }

  let transport: McpTransport | undefined;
  try {
    transport = buildProbeTransport(deps, config, timeoutMs);
    const client = new McpClient(transport, undefined, {
      clientInfo: { name: 'mohobot-admin-probe', version: '1.0.0' },
    });
    const started = Date.now();
    await client.initialize();
    const tools = await client.listTools();
    const elapsed = Date.now() - started;
    // The dashboard renders `tools: ${res.data.data}`, so data is the tool
    // count; names/server info ride along in the message companions below
    // via a second field the envelope tolerates.
    return {
      status: 200,
      body: {
        status: 'ok',
        message: `mcp server '${config.id}' reachable (${tools.length} tool(s), ${elapsed}ms)`,
        data: tools.length,
        tools: tools.map((t) => t.name),
        server_info: client.serverInfo ?? null,
        elapsed_ms: elapsed,
      },
    };
  } catch (error) {
    return err(
      502,
      `mcp server '${config.id}' test failed: ${error instanceof Error ? error.message : String(error)}`,
      { name: config.id, success: false },
    );
  } finally {
    const close = (transport as { close?: () => void | Promise<void> } | undefined)?.close;
    if (typeof close === 'function') {
      try {
        await close.call(transport);
      } catch {
        /* probe teardown is best-effort */
      }
    }
  }
}

const read = { permission: 'mcp.read', risk: 'read', confirmation: false, auth: 'session', transport: 'json' } as const;
const writeImpact = { permission: 'mcp.write', risk: 'impact', confirmation: true, auth: 'session', transport: 'json' } as const;
// Create/update/test can spawn an arbitrary stdio command (test probes it,
// create/update live-connect it): dangerous + confirmation.
const writeDangerous = { permission: 'mcp.write', risk: 'dangerous', confirmation: true, auth: 'session', transport: 'json' } as const;

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/mcp/servers', action: 'v1.mcp.servers.list', ...read, status: 'real',
    handler: (ctx: V1Context) => listServers(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/mcp/servers', action: 'v1.mcp.servers.create', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => createServer(ctx),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/mcp/servers/by-name', action: 'v1.mcp.servers.update', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => updateServer(ctx, str(bodyOf(ctx)['server_name'])),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/mcp/servers/by-name', action: 'v1.mcp.servers.delete', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => deleteServer(ctx, str(queryOf(ctx)['server_name'])),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/mcp/servers/enabled', action: 'v1.mcp.servers.set-enabled', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => setServerEnabled(ctx, str(bodyOf(ctx)['server_name']), bodyOf(ctx)['enabled']),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/mcp/servers/test', action: 'v1.mcp.servers.test', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => testServer(ctx, str(bodyOf(ctx)['server_name'])),
  }),
  // Literal segments above must win over {server_name} in the framework router.
  defineRoute({
    method: 'PUT', path: '/api/v1/mcp/servers/{server_name}', action: 'v1.mcp.servers.update-by-path', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => updateServer(ctx, str(paramsOf(ctx)['server_name'])),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/mcp/servers/{server_name}', action: 'v1.mcp.servers.delete-by-path', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => deleteServer(ctx, str(paramsOf(ctx)['server_name'])),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/mcp/servers/{server_name}/enabled', action: 'v1.mcp.servers.set-enabled-by-path', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => setServerEnabled(ctx, str(paramsOf(ctx)['server_name']), bodyOf(ctx)['enabled']),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/mcp/servers/{server_name}/test', action: 'v1.mcp.servers.test-by-path', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => testServer(ctx, str(paramsOf(ctx)['server_name'])),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/mcp/providers/modelscope/sync', action: 'v1.mcp.modelscope.sync', ...writeImpact, status: 'degraded',
    handler: async () => err(409, 'ModelScope MCP sync is not supported by MohoBot; add servers explicitly'),
  }),
];
