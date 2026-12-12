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
 * - ModelScope sync is real: with the caller's ModelScope access token it
 *   GETs the account-private operational (hosted/deployed) server list from
 *   `https://www.modelscope.cn/openapi/v1/mcp/servers/operational`
 *   (Bearer auth; the same endpoint AstrBot uses), SSRF-guarded like the
 *   other outbound fetches (https-only fixed endpoint, every DNS answer
 *   public via knowledge-import's `isPublicIp`, connection pinned to the
 *   validated addresses, same-origin redirects only so the token never
 *   leaves the ModelScope origin, timeout + size caps). New servers are
 *   imported DISABLED — connecting is a separate explicit enable (its own
 *   confirmation); an existing ModelScope-hosted entry is refreshed in
 *   place (URL rotation, enabled state preserved), while a same-name
 *   manually configured server is never overwritten (reported skipped).
 *   The access token is transient: sent only to ModelScope, never
 *   persisted, logged, or echoed (upstream errors are token-scrubbed).
 *   Upstream failure is an honest 502 with no partial import.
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
import { promises as dns } from 'node:dns';
import https from 'node:https';
import { isIP } from 'node:net';
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { isPublicIp, type ImportUrlResponse, type ResolvedAddress } from '../../../knowledge/import.js';
import { McpClient } from '../../../mcp/client.js';
import { HttpTransport, StdioTransport } from '../../../mcp/transport.js';
import type { McpLiveApplyResult, McpLiveCapability, McpManager, McpServerConfig } from '../../../mcp/manager.js';
import type { McpTransport } from '../../../mcp/types.js';
import {
  resolveConfigStore,
  type ConfigDomainStore,
} from './config-store.js';

/**
 * ModelScope sync fetch seams (tests / wiring). Production defaults are the
 * real DNS lookup and the pinned https request; there is deliberately no
 * switch to disable the SSRF checks. `endpoint` exists so tests can point
 * at a fixture host — it is host wiring, never request input, and is still
 * validated https-only/default-port/no-credentials.
 */
export interface ModelScopeSyncDeps {
  lookup?: (hostname: string) => Promise<ResolvedAddress[]>;
  request?: (
    url: URL,
    addresses: ResolvedAddress[],
    signal: AbortSignal,
    headers: Record<string, string>,
  ) => Promise<ImportUrlResponse>;
  endpoint?: string;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface McpDeps {
  opts?: {
    rootDir?: string;
    storage?: unknown;
    mcp?: McpManager;
    applyMcpServers?: McpLiveCapability;
    configPublication?: unknown;
    logger?: unknown;
    modelscopeSync?: ModelScopeSyncDeps;
  };
  modelscopeSync?: ModelScopeSyncDeps;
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

// ---------------------------------------------------------------------------
// ModelScope sync (see header comment)
// ---------------------------------------------------------------------------

const MODELSCOPE_OPERATIONAL_URL = 'https://www.modelscope.cn/openapi/v1/mcp/servers/operational';
const MODELSCOPE_SYNC_TIMEOUT_MS = 15_000;
const MODELSCOPE_SYNC_MAX_BYTES = 1024 * 1024;
const MODELSCOPE_SYNC_MAX_REDIRECTS = 3;
const MODELSCOPE_SYNC_MAX_SERVERS = 500;

class ModelScopeSyncError extends Error {
  readonly status: number;
  readonly code: string;
  readonly upstreamStatus?: number;
  constructor(status: number, code: string, message: string, upstreamStatus?: number) {
    super(message);
    this.name = 'ModelScopeSyncError';
    this.status = status;
    this.code = code;
    this.upstreamStatus = upstreamStatus;
  }
}

/** Scrub the access token out of any upstream-derived text before surfacing. */
function scrubToken(text: string, token: string): string {
  return token ? text.split(token).join('[redacted]') : text;
}

function parseModelScopeEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ModelScopeSyncError(502, 'INVALID_ENDPOINT', 'ModelScope endpoint is not a valid URL');
  }
  if (url.protocol !== 'https:') {
    throw new ModelScopeSyncError(502, 'SSRF_BLOCKED', `ModelScope endpoint must be https (got ${url.protocol}); refusing`);
  }
  if (url.username || url.password) {
    throw new ModelScopeSyncError(502, 'SSRF_BLOCKED', 'ModelScope endpoint must not contain credentials; refusing');
  }
  if (!url.hostname) {
    throw new ModelScopeSyncError(502, 'INVALID_ENDPOINT', 'ModelScope endpoint has no host');
  }
  if (url.port && url.port !== '443') {
    throw new ModelScopeSyncError(502, 'SSRF_BLOCKED', `ModelScope endpoint port is not allowed: ${url.port} (default 443 only)`);
  }
  return url;
}

async function validatedModelScopeAddresses(
  url: URL,
  lookup: (hostname: string) => Promise<ResolvedAddress[]>,
): Promise<ResolvedAddress[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: ResolvedAddress[];
  if (isIP(hostname)) {
    addresses = [{ address: hostname, family: isIP(hostname) }];
  } else {
    try {
      addresses = await lookup(hostname);
    } catch (error) {
      throw new ModelScopeSyncError(502, 'DNS_FAILED', `cannot resolve ModelScope host ${hostname}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (addresses.length === 0) {
    throw new ModelScopeSyncError(502, 'DNS_FAILED', `cannot resolve ModelScope host ${hostname}: no addresses`);
  }
  for (const { address } of addresses) {
    if (!isPublicIp(address)) {
      throw new ModelScopeSyncError(
        502,
        'SSRF_BLOCKED',
        `ModelScope host ${hostname} resolves to a non-public address (${address}); refusing to fetch`,
      );
    }
  }
  return addresses;
}

/** Default fetcher: https GET pinned to the pre-validated addresses. */
function pinnedModelScopeRequest(
  url: URL,
  addresses: ResolvedAddress[],
  signal: AbortSignal,
  headers: Record<string, string>,
): Promise<ImportUrlResponse> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'GET',
        signal,
        headers,
        lookup: (_hostname, options, callback) => {
          const wanted = typeof options === 'object' && options !== null ? options.family : undefined;
          const usable = wanted ? addresses.filter((a) => a.family === wanted) : addresses;
          const chosen = usable.length > 0 ? usable : addresses;
          if (typeof options === 'object' && options !== null && options.all) {
            callback(null, chosen.map((a) => ({ address: a.address, family: a.family })));
          } else {
            callback(null, chosen[0]!.address, chosen[0]!.family);
          }
        },
      },
      (res) => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res as AsyncIterable<Uint8Array> });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function discardModelScopeBody(body: AsyncIterable<Uint8Array>): Promise<void> {
  try {
    let total = 0;
    for await (const chunk of body) {
      total += chunk.byteLength;
      if (total > 64 * 1024) break;
    }
  } catch { /* ignore */ }
}

/**
 * Fetch the account's operational MCP server list from ModelScope.
 * Throws ModelScopeSyncError with an honest status/message on any failure;
 * the token is scrubbed from every message.
 */
async function fetchModelScopeOperational(token: string, seams: ModelScopeSyncDeps): Promise<unknown[]> {
  const lookup = seams.lookup ?? (async (hostname: string) => {
    const rows = await dns.lookup(hostname, { all: true, verbatim: true });
    return rows.map((row) => ({ address: row.address, family: row.family }));
  });
  const request = seams.request ?? pinnedModelScopeRequest;
  const timeoutMs = Math.min(
    typeof seams.timeoutMs === 'number' && seams.timeoutMs > 0 ? seams.timeoutMs : MODELSCOPE_SYNC_TIMEOUT_MS,
    MODELSCOPE_SYNC_TIMEOUT_MS,
  );
  const maxBytes = Math.min(
    typeof seams.maxBytes === 'number' && seams.maxBytes > 0 ? seams.maxBytes : MODELSCOPE_SYNC_MAX_BYTES,
    MODELSCOPE_SYNC_MAX_BYTES,
  );
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/json',
    'accept-encoding': 'identity',
    'user-agent': 'MohoBot ModelScope MCP sync',
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  try {
    let url = parseModelScopeEndpoint(seams.endpoint ?? MODELSCOPE_OPERATIONAL_URL);
    for (let hop = 0; ; hop += 1) {
      const addresses = await validatedModelScopeAddresses(url, lookup);
      let response: ImportUrlResponse;
      try {
        response = await request(url, addresses, controller.signal, headers);
      } catch (error) {
        if (controller.signal.aborted) {
          throw new ModelScopeSyncError(504, 'TIMEOUT', `ModelScope sync timed out after ${timeoutMs}ms`);
        }
        throw new ModelScopeSyncError(502, 'FETCH_FAILED', scrubToken(
          `ModelScope sync fetch failed: ${error instanceof Error ? error.message : String(error)}`, token,
        ));
      }
      if (response.status >= 300 && response.status < 400) {
        await discardModelScopeBody(response.body);
        const location = response.headers['location'];
        const target = Array.isArray(location) ? location[0] : location;
        if (!target) {
          throw new ModelScopeSyncError(502, 'HTTP_ERROR', `ModelScope API returned ${response.status} without a Location header`, response.status);
        }
        if (hop >= MODELSCOPE_SYNC_MAX_REDIRECTS) {
          throw new ModelScopeSyncError(502, 'REDIRECT_LIMIT', `ModelScope sync exceeded ${MODELSCOPE_SYNC_MAX_REDIRECTS} redirects`);
        }
        const next = parseModelScopeEndpoint(new URL(target, url).href);
        // The Bearer token must never leave the origin it was issued for.
        if (next.origin !== url.origin) {
          throw new ModelScopeSyncError(502, 'SSRF_BLOCKED', 'ModelScope API redirected to a different origin; refusing to forward the access token');
        }
        url = next;
        continue;
      }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await discardModelScopeBody(response.body);
        throw new ModelScopeSyncError(502, 'TOO_LARGE', `ModelScope response declares ${declared} bytes (max ${maxBytes})`);
      }
      const encoding = String(response.headers['content-encoding'] ?? '').trim().toLowerCase();
      if (encoding && encoding !== 'identity') {
        await discardModelScopeBody(response.body);
        throw new ModelScopeSyncError(502, 'HTTP_ERROR', `ModelScope response uses unsupported content-encoding: ${encoding}`);
      }
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for await (const chunk of response.body) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buffer.byteLength;
          if (total > maxBytes) {
            controller.abort(new Error('response too large'));
            throw new ModelScopeSyncError(502, 'TOO_LARGE', `ModelScope response exceeds ${maxBytes} bytes`);
          }
          chunks.push(buffer);
        }
      } catch (error) {
        if (error instanceof ModelScopeSyncError) throw error;
        if (controller.signal.aborted) {
          throw new ModelScopeSyncError(504, 'TIMEOUT', `ModelScope sync timed out after ${timeoutMs}ms`);
        }
        throw new ModelScopeSyncError(502, 'FETCH_FAILED', scrubToken(
          `ModelScope sync fetch failed: ${error instanceof Error ? error.message : String(error)}`, token,
        ));
      }
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw new ModelScopeSyncError(502, 'BAD_RESPONSE', `ModelScope API returned non-JSON (HTTP ${response.status})`, response.status);
      }
      const root = rec(payload);
      const upstreamMessage = scrubToken(str(root['message']), token);
      if (response.status !== 200 || root['success'] === false) {
        const detail = upstreamMessage ? `: ${upstreamMessage}` : '';
        const hint = response.status === 401 || response.status === 403
          ? ' (check the ModelScope access token)'
          : '';
        throw new ModelScopeSyncError(
          502,
          'UPSTREAM_ERROR',
          `ModelScope API request failed: HTTP ${response.status}${detail}${hint}`,
          response.status,
        );
      }
      const data = rec(root['data']);
      const list = data['mcp_server_list'] ?? data['items'] ?? data['servers'];
      if (!Array.isArray(list)) {
        throw new ModelScopeSyncError(502, 'BAD_RESPONSE', 'ModelScope API response has no data.mcp_server_list array; refusing to invent entries', response.status);
      }
      return list;
    }
  } finally {
    clearTimeout(timer);
  }
}

function isModelScopeHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return ['modelscope.cn', 'modelscope.net', 'modelscope.ai']
    .some((domain) => host === domain || host.endsWith(`.${domain}`));
}

interface ModelScopeCandidate {
  name: string;
  upstreamId?: string;
  url: string;
  /** 'streamable_http' | 'sse' | 'unknown' as advertised by the URL/entry. */
  transportHint: string;
}

/**
 * One upstream entry -> importable candidate, or a skip reason. Only
 * https operational URLs on ModelScope hosts are importable: the list is
 * account-private data, but a compromised/odd entry must not plant an
 * internal endpoint that a later enable would connect to.
 */
function parseModelScopeCandidate(entry: unknown): ModelScopeCandidate | { skip: string; name: string } {
  const row = rec(entry);
  const upstreamId = str(row['id']) || undefined;
  const name = str(row['name']) || upstreamId || '';
  if (!name) return { skip: 'missing name', name: '' };
  if (name.length > 128 || /[\0-\x1f\x7f]/.test(name)) {
    return { skip: 'invalid name', name: name.slice(0, 128) };
  }
  const rawUrls = Array.isArray(row['operational_urls']) ? row['operational_urls'] : [];
  interface UrlChoice { url: string; hint: string; score: number }
  const choices: UrlChoice[] = [];
  for (const raw of rawUrls) {
    const item = typeof raw === 'string' ? { url: raw } : rec(raw);
    if (item['accessible'] === false) continue;
    const url = str(item['url']);
    if (!url) continue;
    const declared = (str(item['transport_type']) || str(item['transport']) || str(item['type'])).toLowerCase();
    let hint = declared.includes('sse') ? 'sse'
      : declared.includes('streamable') || declared === 'http' ? 'streamable_http'
      : 'unknown';
    try {
      const parsed = new URL(url);
      if (hint === 'unknown') {
        if (/\/sse\/?$/.test(parsed.pathname)) hint = 'sse';
        else if (/\/mcp\/?$/.test(parsed.pathname)) hint = 'streamable_http';
      }
    } catch { /* validated below */ }
    // MohoBot's HTTP transport is plain JSON-RPC POST: prefer the
    // streamable_http endpoint, keep SSE as a flagged fallback.
    const score = hint === 'streamable_http' ? 0 : hint === 'unknown' ? 1 : 2;
    choices.push({ url, hint, score });
  }
  choices.sort((a, b) => a.score - b.score);
  const chosen = choices[0];
  if (!chosen) return { skip: 'no accessible operational url', name };
  let parsed: URL;
  try {
    parsed = new URL(chosen.url);
  } catch {
    return { skip: 'operational url is not a valid URL', name };
  }
  if (parsed.protocol !== 'https:') return { skip: `operational url is not https (${parsed.protocol})`, name };
  if (parsed.username || parsed.password) return { skip: 'operational url contains credentials', name };
  if (!isModelScopeHost(parsed.hostname)) {
    return { skip: `operational url host is not a ModelScope host (${parsed.hostname})`, name };
  }
  return { name, ...(upstreamId ? { upstreamId } : {}), url: chosen.url, transportHint: chosen.hint };
}

async function syncModelScope(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const body = bodyOf(ctx);
  const token = str(body['access_token']) || str(body['accessToken']);
  if (!token) {
    return err(400, 'access_token required: enter a ModelScope personal access token to sync hosted MCP servers', {
      provider: 'modelscope',
    });
  }
  if (token.length > 4096 || /\s/.test(token)) {
    return err(400, 'access_token is malformed', { provider: 'modelscope' });
  }
  const stored = await storedMcp(deps);
  if (!stored.available) {
    return err(409, 'mcp server config unavailable: config store (storage) is not wired', { provider: 'modelscope' });
  }
  const seams = deps.modelscopeSync ?? deps.opts?.modelscopeSync ?? {};
  let upstream: unknown[];
  try {
    upstream = await fetchModelScopeOperational(token, seams);
  } catch (error) {
    if (error instanceof ModelScopeSyncError) {
      return err(error.status, error.message, {
        provider: 'modelscope',
        error_code: error.code,
        ...(error.upstreamStatus !== undefined ? { upstream_status: error.upstreamStatus } : {}),
        imported: [],
        updated: [],
        skipped: [],
      });
    }
    return err(502, scrubToken(
      `ModelScope sync failed: ${error instanceof Error ? error.message : String(error)}`, token,
    ), { provider: 'modelscope', imported: [], updated: [], skipped: [] });
  }

  const servers = [...stored.servers];
  const imported: string[] = [];
  const updated: string[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  const candidates: Rec[] = [];
  const seen = new Set<string>();
  for (const entry of upstream.slice(0, MODELSCOPE_SYNC_MAX_SERVERS)) {
    const parsed = parseModelScopeCandidate(entry);
    if ('skip' in parsed) {
      skipped.push({ name: parsed.name, reason: parsed.skip });
      candidates.push({ name: parsed.name, action: 'skipped', reason: parsed.skip });
      continue;
    }
    if (seen.has(parsed.name)) {
      skipped.push({ name: parsed.name, reason: 'duplicate name in ModelScope response' });
      candidates.push({ name: parsed.name, action: 'skipped', reason: 'duplicate name in ModelScope response', transport_hint: parsed.transportHint });
      continue;
    }
    seen.add(parsed.name);
    const base: Rec = {
      name: parsed.name,
      ...(parsed.upstreamId ? { upstream_id: parsed.upstreamId } : {}),
      transport_hint: parsed.transportHint,
    };
    const index = servers.findIndex((s) => s.id === parsed.name);
    if (index < 0) {
      // Imported disabled: connecting requires a separate explicit enable.
      servers.push({ id: parsed.name, enabled: false, transport: 'http', url: parsed.url });
      imported.push(parsed.name);
      candidates.push({ ...base, action: 'imported', enabled: false });
      continue;
    }
    const existing = servers[index]!;
    let existingHost = '';
    try { existingHost = existing.url ? new URL(existing.url).hostname : ''; } catch { /* not a URL */ }
    if (existing.transport !== 'http' || !isModelScopeHost(existingHost)) {
      skipped.push({ name: parsed.name, reason: 'a manually configured server with this name already exists; not overwritten' });
      candidates.push({ ...base, action: 'skipped', reason: 'name conflict with manually configured server', enabled: existing.enabled !== false });
      continue;
    }
    if (existing.url === parsed.url) {
      candidates.push({ ...base, action: 'unchanged', enabled: existing.enabled !== false });
      continue;
    }
    // Refresh the (possibly rotated/expired) operational URL in place,
    // preserving enabled state, headers and policy.
    servers[index] = { ...existing, url: parsed.url };
    updated.push(parsed.name);
    candidates.push({ ...base, action: 'updated', enabled: existing.enabled !== false });
  }
  if (upstream.length > MODELSCOPE_SYNC_MAX_SERVERS) {
    skipped.push({
      name: '',
      reason: `upstream returned ${upstream.length} servers; only the first ${MODELSCOPE_SYNC_MAX_SERVERS} were considered`,
    });
  }

  const changed = imported.length > 0 || updated.length > 0;
  let outcomeFields: Rec = {
    saved: false, persisted: false, applied: false, restart_required: false,
  };
  let note = 'no changes to save';
  if (changed) {
    const persisted = await persistServers(ctx, deps, servers);
    if (isResult(persisted)) return persisted;
    const outcome = await applyMutation(deps, servers, persisted.applied);
    outcomeFields = outcome.fields;
    note = outcome.note;
  }
  const sseNote = candidates.some((c) => c['transport_hint'] === 'sse' && c['action'] !== 'skipped')
    ? '; note: SSE-only endpoints may not work with MohoBot HTTP transport (plain JSON-RPC POST)'
    : '';
  return ok(
    {
      provider: 'modelscope',
      upstream_total: upstream.length,
      imported,
      updated,
      skipped,
      candidates,
      ...outcomeFields,
    },
    `ModelScope MCP sync complete: ${imported.length} imported (disabled; enable explicitly to connect), `
      + `${updated.length} updated, ${skipped.length} skipped; ${note}${sseNote}`,
  );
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
    method: 'POST', path: '/api/v1/mcp/providers/modelscope/sync', action: 'v1.mcp.modelscope.sync', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => syncModelScope(ctx),
  }),
];
