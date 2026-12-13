/**
 * `/api/v1` route registry: the single source of truth for the AstrBot
 * adaptation layer. Route policy, OpenAPI generation and the contract
 * tests all derive from the routes registered here (via the generated
 * barrel in `domains/index.ts`); nothing is discovered by scanning the
 * filesystem at runtime.
 *
 * Frozen contract for domain packages:
 * - A domain file `domains/<name>.ts` exports `export const routes: V1Route[]`.
 * - Paths use OpenAPI template style: `/api/v1/bots/{bot_id}`. A parameter
 *   whose name ends in `_path` (or is `plugin_path`/`asset_path`/`file_path`)
 *   matches the rest of the path including slashes; every other parameter
 *   matches exactly one segment.
 * - `handler(ctx)` returns either `{ status, body, headers? }` or a bare
 *   body value; the framework wraps bare values (and non-envelope bodies)
 *   in the success envelope with `successStatus` (default 200). A body
 *   that is already an envelope is passed through unchanged. For
 *   `transport: 'binary'` the body may be a `Uint8Array`, string or
 *   async iterable of chunks; for `transport: 'sse'` the body is an
 *   async iterable of chunks/objects (see transport.ts).
 * - `risk: 'impact' | 'dangerous'` write routes must set
 *   `confirmation: true`; the existing confirmation-nonce chain is never
 *   bypassed for v1 routes.
 * - `auth: 'public'` routes are dispatched before authentication and must
 *   not declare a permission. `auth: 'session'` routes go through the
 *   existing authenticate -> permission -> confirmation -> audit chain.
 * - Route metadata must stay literal in the `defineRoute({...})` call so
 *   `scripts/gen-openapi.mjs` and the ratchet tooling can read the
 *   registry without executing domain handlers.
 */
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { ActionRisk } from '../actions.js';
import type { AuthenticatedAdmin } from '../auth-service.js';
import type { AdminPermission, AdminPrincipal } from '../rbac.js';
import { isV1Envelope, v1OkBody } from './envelope.js';
import type { V1Facades } from './facades.js';

export type V1Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type V1Risk = ActionRisk;
export type V1Auth = 'public' | 'session';
/**
 * Route status semantics (honesty contract, 2026-12-13 re-audit):
 * - `real`: the route does its job in the default deployment — a
 *   runtime consumer exists and no opt-in/host wiring beyond the
 *   standard host is required for the success path.
 * - `degraded`: the route is registered and answers honestly, but
 *   does not do the full job by default: an always-empty catalogue
 *   (no compatible market/index), persisted state with no runtime
 *   consumer (agent-configs without a subagent executor), or an
 *   execution path that is opt-in-off by default (in-dashboard
 *   update/restart). Degraded reads return a shape-correct empty
 *   state with the reason; degraded writes either refuse explicitly
 *   (409/501) or declare `degraded:true` / `applied:false` in a 2xx
 *   payload. Labelling any of these `real` inflates the registry.
 * - `unsupported`: no implementation at all (explicit 501).
 */
export type V1Status = 'real' | 'degraded' | 'unsupported';
export type V1Transport = 'json' | 'sse' | 'ws' | 'multipart' | 'binary';

/**
 * Dependencies handed to every v1 handler. The coordinator (AdminServer)
 * builds this once per request; domain packages must not construct their
 * own auth/storage/audit instances. `facades` is the frozen domain
 * surface (facades.ts); the remaining fields expose the existing backend
 * services that legacy routes already use.
 */
export interface V1Deps {
  /** Frozen facade surface; currently unconsumed by domains, defaults throw 409 (facades.ts). */
  facades: V1Facades;
  /** Repository/runtime root directory. */
  rootDir: string;
  /** Bot snapshots (platform list/stats). */
  snapshots: () => unknown[];
  /** CharacterCatalog instance (personas domain). */
  characters: unknown;
  /** KnowledgeBaseStore instance. */
  knowledge: unknown;
  /** Storage instance (SQLite-backed). */
  storage: unknown;
  /** Logger instance. */
  logger: unknown;
  /** ProviderControl facade when configured. */
  providers?: unknown;
  /** AdminAuthService instance (auth domain wiring). */
  authService?: unknown;
  /** Full AdminServerOptions, for domains that need host-injected controls. */
  opts: Record<string, unknown>;
  /** Mutable data directory (`<rootDir>/data` unless the host overrides it). */
  dataDir: string;
  /** Files-domain store when the host wires one; otherwise use dataDir. */
  filesStore?: unknown;
  /** Shared ApiKeysStore (account domain + Bearer moho_sk_ auth). */
  apiKeysStore?: unknown;
  /** AdminAuthService instance (auth/account domains). */
  auth?: unknown;
  /** SetupControl instance shared with the legacy /api/setup routes. */
  setup?: unknown;
  /** Hot-swap the deployment master token after v1 setup succeeds. */
  onSetupInitialized?: (masterToken: string) => void;
  /** LogBuffer when configured (logs domain). */
  logs?: unknown;
  /** BotControlFacade when configured (bots domain). */
  botControl?: unknown;
  /** ConfigPublicationAdapter when configured (config/providers). */
  configPublication?: unknown;
  /** ExtensionsControl facade when configured (plugins domain). */
  extensions?: unknown;
  /** Shared McpManager (mcp/misc domains). */
  mcp?: unknown;
  /** Live MCP apply capability (mcp domain); absent = restart_required. */
  applyMcpServers?: unknown;
  /** TaskControlFacade when configured (misc cron interval jobs). */
  taskControl?: unknown;
  /** OpsControlFacade when configured (conversations fallback). */
  ops?: unknown;
  /** ModelCatalogStore shared with legacy /api/models (moho domain). */
  catalog?: unknown;
  /** ModelOperationsDashboard shared with legacy /api/models/* (moho domain). */
  modelDashboard?: unknown;
  /** GuildPlanner when configured (moho guild routes). */
  guildPlanner?: unknown;
  /** DiscordChatLogBuffer when configured (moho discord-chat-log). */
  discordChatLog?: unknown;
  /** ExpressionMemoryGovernance shared with legacy /api/memory/expressions (moho domain). */
  expressionGov?: unknown;
  /** SemanticMemoryGovernance shared with legacy /api/memory/semantic/* (moho domain). */
  semanticGov?: unknown;
  /** FutureTaskStore owned by AdminServer (misc cron run_once jobs). */
  futureTasks?: unknown;
  /** Shared ConfigDomainStore (config/plugins/mcp/misc domains). */
  configStore?: unknown;
  /** chatLogQuery from storage/chatlog.ts (conversations domain). */
  chatLogQuery?: unknown;
  /** chatLogChannels from storage/chatlog.ts (conversations domain). */
  chatLogChannels?: unknown;
  /** Chat-selectable config profiles (chat domain /chat/configs). */
  chatConfigs?: () => unknown | Promise<unknown>;
  /** Inbound platform-webhook pipeline entry (webhooks domain). */
  webhookRunner?: unknown;
  /** Drop SessionManager caches after an external session delete/replace. */
  invalidateSession?: (sessionKey: string) => void | Promise<void>;
  /** Live plugin commands across bots (misc commands domain). */
  pluginCommands?: unknown;
  /** Live commands/tools policy fan-out (misc tools domain). */
  applyToolCommandPolicy?: unknown;
  /** Live IM send capability (im domain); absent = IM_SEND_UNAVAILABLE. */
  sendImMessage?: unknown;
  /** Live plugin (re)load across bots (plugins domain). */
  reloadPlugin?: (pluginId: string) => Promise<boolean>;
  /** Live plugin enable/disable across bots (plugins domain). */
  setPluginEnabled?: (pluginId: string, enabled: boolean) => Promise<boolean>;
  /** Plugin HTTP extension dispatch across bots (plugins/extensions domain). */
  dispatchPluginHttp?: unknown;
  /** ViewActionService override (chat-views domain); default shared. */
  viewActions?: unknown;
  [key: string]: unknown;
}

export interface V1Context {
  deps: V1Deps;
  /** Path template parameters, decoded. */
  params: Record<string, string>;
  query: URLSearchParams;
  /** Parsed request body: JSON value, multipart `{fields, files}`, Buffer, or `{}`. */
  body: unknown;
  /** Exact JSON request-body bytes when available (raw-body signature checks). */
  rawBody?: Buffer;
  /** Authenticated principal; absent on public routes without a session. */
  principal?: AdminPrincipal;
  /** Full authenticated admin record when a session was presented. */
  auth?: AuthenticatedAdmin;
  headers: IncomingMessage['headers'];
  method: V1Method;
  /** Concrete request pathname (no query string). */
  pathname: string;
  url: URL;
  /** Bearer session token presented by the client, if any. */
  token?: string;
  /**
   * Request cancellation signal: aborted when the client disconnects
   * (see createV1RequestSignal in transport.ts). Handlers and stream
   * generators should stop work / unsubscribe on abort; it never
   * cancels domain-level background work by itself (e.g. chat runs
   * keep running and stay resumable after an SSE disconnect).
   */
  signal: AbortSignal;
}

export interface V1HandlerResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export type V1Handler = (ctx: V1Context) => Promise<unknown> | unknown;

/**
 * WebSocket upgrade handler for `transport: 'ws'` routes. The framework
 * authenticates (Authorization header or `mohobot.bearer.<token>`
 * subprotocol; never a query-string token) and checks the route
 * permission before invoking this. Without a `wsHandler` the upgrade is
 * refused with an error envelope.
 */
export type V1WsHandler = (
  ctx: V1Context,
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
) => Promise<void> | void;

export interface V1Route {
  method: V1Method;
  /** OpenAPI-style path template, e.g. `/api/v1/bots/{bot_id}`. */
  path: string;
  /** Audit + confirmation binding key, e.g. `v1.bots.list`. */
  action: string;
  permission?: AdminPermission;
  risk: V1Risk;
  confirmation: boolean;
  auth: V1Auth;
  status: V1Status;
  transport: V1Transport;
  successStatus?: number;
  handler: V1Handler;
  wsHandler?: V1WsHandler;
}

const METHODS = new Set<string>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** Validate and freeze one route definition. Throws on contract violations. */
export function defineRoute(route: V1Route): V1Route {
  if (!METHODS.has(route.method)) throw new Error(`v1 route ${route.action}: invalid method ${route.method}`);
  if (!route.path.startsWith('/api/v1/') && route.path !== '/api/v1') {
    throw new Error(`v1 route ${route.action}: path must start with /api/v1/, got ${route.path}`);
  }
  if (!route.action.trim()) throw new Error(`v1 route ${route.method} ${route.path}: action is required`);
  if ((route.risk === 'impact' || route.risk === 'dangerous') && !route.confirmation) {
    throw new Error(`v1 route ${route.action}: ${route.risk} routes require confirmation: true`);
  }
  if (route.confirmation && !route.permission) {
    throw new Error(`v1 route ${route.action}: confirmation requires a permission to bind the nonce`);
  }
  if (route.auth === 'public' && route.permission) {
    throw new Error(`v1 route ${route.action}: public routes must not declare a permission`);
  }
  if (route.transport === 'ws' && route.method !== 'GET') {
    throw new Error(`v1 route ${route.action}: ws routes use GET (upgrade)`);
  }
  return Object.freeze({ ...route });
}

export function v1RouteKey(route: Pick<V1Route, 'method' | 'path'>): string {
  return `${route.method} ${route.path}`;
}

function isCatchAllParam(name: string): boolean {
  return name.endsWith('_path') || name === 'plugin_path' || name === 'asset_path' || name === 'file_path';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Compile a path template to a matcher; returns decoded params or undefined. */
export function compileV1Path(template: string): (pathname: string) => Record<string, string> | undefined {
  const names: string[] = [];
  const pattern = template
    .split('/')
    .map((segment) => {
      const match = segment.match(/^\{([^}]+)\}$/);
      if (!match) return escapeRegExp(segment);
      const name = match[1]!;
      names.push(name);
      return isCatchAllParam(name) ? '(.+)' : '([^/]+)';
    })
    .join('/');
  const regex = new RegExp(`^${pattern}$`);
  return (pathname) => {
    const match = regex.exec(pathname);
    if (!match) return undefined;
    const params: Record<string, string> = {};
    names.forEach((name, index) => {
      const raw = match[index + 1]!;
      try {
        params[name] = decodeURIComponent(raw);
      } catch {
        params[name] = raw;
      }
    });
    return params;
  };
}

/** Specificity: more static segments (and fewer params) match first. */
function specificity(route: V1Route): number {
  const segments = route.path.split('/').filter(Boolean);
  const params = segments.filter((segment) => segment.startsWith('{')).length;
  return (segments.length - params) * 100 - params;
}

export interface V1RouteMatch {
  route: V1Route;
  params: Record<string, string>;
}

export interface V1Registry {
  routes: readonly V1Route[];
  match(method: string, pathname: string): V1RouteMatch | undefined;
  get(method: string, path: string): V1Route | undefined;
}

/**
 * Build a registry from domain route lists. Duplicate method+path pairs
 * and duplicate actions are hard errors: a domain package taking over a
 * degraded route must remove/regenerate the degraded entry instead of
 * shadowing it.
 */
export function createV1Registry(routes: readonly V1Route[]): V1Registry {
  const byKey = new Map<string, V1Route>();
  const actions = new Set<string>();
  for (const route of routes) {
    const key = v1RouteKey(route);
    if (byKey.has(key)) throw new Error(`duplicate v1 route registration: ${key}`);
    if (actions.has(route.action)) throw new Error(`duplicate v1 route action: ${route.action}`);
    byKey.set(key, route);
    actions.add(route.action);
  }
  const ordered = [...routes].sort((a, b) => specificity(b) - specificity(a) || v1RouteKey(a).localeCompare(v1RouteKey(b)));
  const compiled = ordered.map((route) => ({ route, matchPath: compileV1Path(route.path) }));
  return {
    routes: ordered,
    match(method, pathname) {
      for (const { route, matchPath } of compiled) {
        if (route.method !== method) continue;
        const params = matchPath(pathname);
        if (params) return { route, params };
      }
      return undefined;
    },
    get(method, path) {
      return byKey.get(`${method} ${path}`);
    },
  };
}

function isHandlerResult(value: unknown): value is V1HandlerResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.status === 'number' && 'body' in record;
}

/**
 * Normalize a handler return value into `{ status, body, headers? }`.
 * Bare values and non-envelope bodies are wrapped in the success
 * envelope; already-enveloped bodies (legacy handlers) pass through.
 * Binary/SSE bodies are never enveloped.
 */
export function normalizeV1Result(route: V1Route, value: unknown): V1HandlerResult {
  if (isHandlerResult(value)) {
    if (route.transport === 'binary' || route.transport === 'sse' || route.transport === 'ws') return value;
    if (value.body instanceof Uint8Array) return value;
    return { ...value, body: isV1Envelope(value.body) ? value.body : v1OkBody(value.body) };
  }
  const status = route.successStatus ?? 200;
  if (route.transport === 'binary' || route.transport === 'sse' || route.transport === 'ws') {
    return { status, body: value };
  }
  return { status, body: isV1Envelope(value) ? value : v1OkBody(value) };
}

