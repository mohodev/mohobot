import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import type { BotSnapshot } from '../bot/runtime.js';
import { CharacterCatalog } from '../characters/catalog.js';
import { importCharacters, type CharacterImportItem } from '../characters/import.js';
import { CrossChatError, type CrossChatInput, type CrossChatResult } from '../characters/cross-chat.js';
import { defaultPolicy as mcpDefaultPolicy } from '../mcp/permissions.js';
import { McpError } from '../mcp/types.js';
import type { McpLiveCapability, McpManager } from '../mcp/manager.js';
import type { ToolCommandPolicy } from '../pipeline/tool-command-policy.js';
import type { Logger, LogLevel } from '../core/logger.js';
import type { LogBuffer } from '../core/log-buffer.js';
import type { DiscordChatLogBuffer, DiscordChatDirection } from '../core/discord-chat-log.js';
import { runtimeMetrics } from '../core/runtime-metrics.js';
import{MemoryAdminService}from'../memory/admin-service.js';
import{JargonMemory}from'../memory/jargon-memory.js';
import{ExpressionMemoryGovernance}from'../memory/expression-memory-governance.js';
import{SemanticMemoryGovernance}from'../memory/semantic-memory-governance.js';
import type{ExpressionStatus}from'../memory/expression-memory.js';
import{KnowledgeBaseStore}from'../knowledge/store.js';
import type { Storage } from '../storage/types.js';
import { chatLogChannels, chatLogQuery } from '../storage/chatlog.js';
import { ModelCatalogStore, recommend } from '../ai/model-catalog.js';
import { ModelOperationsDashboard } from '../ai/model-operations.js';
import { ADMIN_ACTIONS, healthSnapshot, type AuditEntry } from './actions.js';
import { AffinityStore } from './affinity.js';
import { AdminAuthError, AdminAuthService, type AuthenticatedAdmin } from './auth-service.js';
import { SetupControl, SetupError } from './setup-control.js';
import { ConfirmationStore } from './confirmation.js';
import { RuleDayPlanner } from './day-planner.js';
import { DeviceStore } from './device.js';
import { can, permissionsFor, type AdminPrincipal, type AdminRole } from './rbac.js';
import { BotControlError, type BotControlFacade } from './bot-control.js';
import type { ImSendCapability } from './im-send.js';
import { routePolicy, type RoutePolicy } from './route-policy.js';
import { OpsControlError, type OpsControlFacade } from './ops-control.js';
import { listOperatorToolDescriptors } from '../operator/tools.js';
import {TaskControlError,type TaskControlFacade}from'./task-control.js';
import { ProviderControlError,type ProviderControl } from './provider-control.js';
import type { ExtensionsControl } from './extensions-control.js';
import{DebugChatError,type DebugChatFacade}from'./debug-chat.js';
import { WorldStore } from './world.js';
import{behaviorDryRun,parseBehaviorDryRun}from'./behavior-dry-run.js';
import{parseAffinityAdjust,parseDevicePatch}from'./input-validation.js';
import type{GuildPlanner}from'./guild-plan.js';
import{listAudits as listDisclosureAudits}from'../social/disclosure.js';
import { FutureTaskStore } from '../tasks/future-task.js';
import { listPersistentDomains, queryPersistentTraces } from './world-isolation.js';
import { DiscordDeliveryOutbox } from '../discord/outbox.js';
import { AdminApiRouter } from './api-router.js';
import { parse as parseYaml } from 'yaml';
import type { ApiResult } from './api-types.js';
import { HttpError } from './api-errors.js';
import { v1Registry } from './v1/domains/index.js';
import { normalizeV1Result, type V1Context, type V1Deps, type V1Method } from './v1/registry.js';
import { isV1Path, v1ErrorBody } from './v1/envelope.js';
import { createV1RequestSignal, parseV1Body, writeV1Result, wsBearerToken } from './v1/transport.js';
import { v1AuthHookFor, type V1AuthHooks } from './v1/auth.js';
import { createDefaultFacades, type V1Facades } from './v1/facades.js';
import { verifyApiKey } from './v1/domains/account.js';
import { verifyLoginSecondFactor } from './v1/domains/totp-store.js';
import { ApiKeysStore, API_KEY_PREFIX, apiKeyAccessAllows, type ApiKeyAccess } from './v1/domains/apikeys-store.js';
import { FilesStore } from './v1/domains/files-store.js';
import { resolveDataDir, resolveWebuiDir } from '../core/data-dir.js';
import type { ChatRunner } from './v1/domains/chat-runs.js';
import {
  MaritimeChatService, MaritimeError, MaritimeRateLimiter, authorizeMaritime, isMockProviderName,
  maritimeChatTimeoutFromEnv, maritimeRateLimitFromEnv, maritimeTokenFromEnv,
  parseMaritimeChatBody, projectSchedules, schedulerModeFromEnv,
  type MaritimeOptions,
} from './maritime.js';
import { resolveConfigStore, type ConfigDomainStore } from './v1/domains/config-store.js';
import { recordTraceSafe } from './v1/domains/trace-store.js';

export interface ConfigPublicationAdapter {
  get(): Promise<unknown>;
  publish(input: Record<string, unknown>, principal: AdminPrincipal): Promise<unknown>;
  acknowledge?(input: any,principal:AdminPrincipal):Promise<unknown>;
  rollback?(input:any,principal:AdminPrincipal):Promise<unknown>;
  recordActivation?(input: Record<string, unknown>, principal: AdminPrincipal): Promise<unknown>;
  activationReceipts?(scope: string | undefined): Promise<unknown>;
}

export interface AdminServerOptions {
  rootDir: string;
  host: string;
  port: number;
  token: string;
  logger: Logger;
  storage: Storage;
  snapshots: () => BotSnapshot[];
  configPublication?: ConfigPublicationAdapter;
  modelHealth?: () => Promise<unknown>;
  botControl?: BotControlFacade;
  ops?: OpsControlFacade;
  logs?: LogBuffer;
  discordChatLog?: DiscordChatLogBuffer;
  providers?: ProviderControl;
  extensions?: ExtensionsControl;
  debugChat?: DebugChatFacade;
  taskControl?: TaskControlFacade;
  /** Cross-character chat runner (resolved provider injected by the host). */
  crossChat?: (input: CrossChatInput & { botId?: string }) => Promise<CrossChatResult>;
  /** Shared MCP client manager (always wired by the host; may be empty). */
  mcp?: McpManager;
  /**
   * Live MCP apply across the shared manager + every bot's tool registry
   * (v1 mcp domain CRUD/enable/disable). Absent = honest restart_required.
   */
  applyMcpServers?: McpLiveCapability;
  /**
   * Live commands/tools policy fan-out to every bot's chat-tool registry
   * (v1 misc tools enabled/permission). Absent = saved + restart_required.
   */
  applyToolCommandPolicy?: (
    policy: ToolCommandPolicy,
  ) => Promise<{ applied: boolean; bots: Array<{ botId: string; refreshed: boolean; error?: string }> }>;
  /**
   * Live IM send through a bot gateway (v1 im/messages). Absent =
   * the route reports IM_SEND_UNAVAILABLE instead of faking delivery.
   */
  sendImMessage?: ImSendCapability;
  /** Guild planner; absent when no gateway supports guild administration. */
  guildPlanner?: GuildPlanner;
  /** Auth-domain hooks for public v1 routes (login/setup/...); see v1/auth.ts. */
  v1Auth?: V1AuthHooks;
  /** Optional facade overrides; no domain consumes facades today (see v1/facades.ts). */
  v1Facades?: Partial<V1Facades>;
  /** Files-domain store exposed as `ctx.deps.filesStore`. */
  v1FilesStore?: unknown;
  /**
   * Mutable data directory exposed as `ctx.deps.dataDir`. Explicit value
   * wins, then `MOHO_DATA_DIR`, then `<rootDir>/data` (core/data-dir.ts).
   */
  v1DataDir?: string;
  /**
   * Built dashboard bundle directory. Code, not state: defaults to
   * `<rootDir>/webui` (or `MOHO_WEBUI_DIR`) and never follows DATA_DIR.
   */
  webuiDir?: string;
  /** API-keys store exposed as ctx.deps.apiKeysStore (default: lazy store under dataDir). */
  v1ApiKeysStore?: unknown;
  /** Webchat streaming-runs executor (formal pipeline); absent = explicit error events. */
  chatRunner?: ChatRunner;
  /** Inbound platform-webhook pipeline entry (v1 webhooks domain); absent = explicit 503. */
  webhookRunner?: import('./v1/domains/webhooks.js').WebhookRunner;
  /** Maritime BYO contract (/health, /chat, /schedules); see maritime.ts. */
  maritime?: MaritimeOptions;
  /**
   * Drop live SessionManager caches for one persisted session key after
   * the v1 conversations domain deletes/replaces the stored record.
   * Host fans out to every bot; absent in legacy/test wiring.
   */
  invalidateSession?: (sessionKey: string) => void | Promise<void>;
  /** Live plugin commands across bots (v1 misc commands domain). */
  pluginCommands?: () => Array<{ pluginId: string; name: string; description?: string }>;
  /** Live plugin (re)load across bots (v1 plugins domain). */
  reloadPlugin?: (pluginId: string) => Promise<boolean>;
  /** Live plugin enable/disable across bots (v1 plugins domain). */
  setPluginEnabled?: (pluginId: string, enabled: boolean) => Promise<boolean>;
  /** Live plugin unload across bots (v1 plugins uninstall). */
  unloadPlugin?: (pluginId: string) => Promise<boolean>;
  /**
   * Plugin HTTP extension dispatch across bots
   * (v1 plugins/extensions/{plugin_path}). Absent = the domain reports
   * the capability as not wired instead of faking a plugin response.
   */
  dispatchPluginHttp?: (
    pluginId: string,
    request: Omit<import('../plugins/types.js').PluginHttpRequest, 'pluginId' | 'params'>,
  ) => Promise<import('../plugins/types.js').PluginHttpDispatchResult>;
}

interface AuditRecord extends AuditEntry { method: string; path: string; status: number }

const BOOTSTRAP_USERNAME = 'bootstrap';
const AUDIT_PREFIX = 'admin-audit:';
const ROLES = new Set<AdminRole>(['viewer', 'operator', 'admin', 'developer']);
/** Extensions that name a real static file: a miss stays a 404, never SPA HTML. */
const STATIC_ASSET_EXTS = new Set([
  '.html', '.htm', '.js', '.mjs', '.cjs', '.css', '.map', '.json', '.txt', '.xml',
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.webp', '.avif',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp3', '.mp4', '.webm',
  '.wasm', '.pdf', '.zip', '.gz',
]);

/**
 * SPA history fallback predicate for a static miss: a browser navigation
 * (GET, Accept includes text/html) or any extensionless GET is a client
 * route the dashboard's catch-all must render, not a bare JSON 404. Real
 * asset extensions and non-GET requests keep the 404. /api/ paths never
 * reach #static, so unknown API routes keep their JSON 404.
 */
function isSpaFallback(method: string, pathname: string, accept: string | undefined): boolean {
  if (method !== 'GET') return false;
  const last = pathname.split('/').filter(Boolean).pop() ?? '';
  const ext = path.extname(last).toLowerCase();
  if (STATIC_ASSET_EXTS.has(ext)) return false;
  return ext === '' || (accept ?? '').toLowerCase().includes('text/html');
}

/** Static bundle MIME types (dashboard assets); unknown = octet-stream. */
const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.wasm': 'application/wasm',
};

function securityHeaders(): Record<string, string> {
  return {
    'cache-control': 'no-store',
    // moa dashboard is self-developed (no Vuetify, no webfonts): styles
    // ship as files, so style-src-elem stays 'self'; only style
    // *attributes* (dynamic widths, slider fill vars) need
    // 'unsafe-inline' via style-src-attr. img/media allow data:/blob:
    // for the TOTP QR, upload previews and chat audio/video blobs.
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src-elem 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; worker-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
    'cross-origin-opener-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  };
}

function json(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  const data = JSON.stringify(value);
  res.writeHead(status, { ...securityHeaders(), ...headers, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1_000_000) throw new HttpError(400, 'request body too large');
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'invalid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'JSON object required');
  return parsed as Record<string, unknown>;
}

function bearer(req: IncomingMessage): string {
  return req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? '';
}

function intParam(url:URL,name:string):number|undefined{const raw=url.searchParams.get(name);if(raw===null)return undefined;if(!/^\d+$/.test(raw))throw new HttpError(400,`invalid ${name}`);return Number(raw);}
function stringParam(url:URL,name:string):string|undefined{return url.searchParams.get(name)??undefined;}
function requireOps(ops:OpsControlFacade|undefined):OpsControlFacade{if(!ops)throw new HttpError(409,'operations control unavailable');return ops;}

function loopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  return value === 'localhost' || value === '::1' || value === '::ffff:127.0.0.1' || /^127(?:\.\d{1,3}){3}$/.test(value);
}

function timingSafeStringEqual(left: string, right: string): boolean {
  const a = crypto.createHash('sha256').update(left).digest();
  const b = crypto.createHash('sha256').update(right).digest();
  return crypto.timingSafeEqual(a, b) && left.length === right.length;
}

/**
 * Minimal API-key scope mapping for session v1 routes. Returns the
 * scopes that may call the route, or undefined when API keys must not
 * call it at all (account/api-key management, system control, and any
 * segment without a mapping). Config writes need the AstrBot
 * config:edit_admin scope; config reads accept config or edit_admin.
 */
function apiKeyScopesFor(route: { path: string; permission?: string }): string[] | undefined {
  const segment = route.path.split('/')[3] ?? '';
  switch (segment) {
    case 'bots': case 'bot-types': return ['bot'];
    case 'providers': case 'provider-sources': return ['provider'];
    case 'personas': case 'persona-folders': return ['persona'];
    case 'config-profiles': case 'system-config': case 'config-routes': case 'agent-configs':
      return route.permission === 'config.write' ? ['config:edit_admin'] : ['config', 'config:edit_admin'];
    case 'files': case 'file': return ['file'];
    case 'chat': case 'live-chat': case 'unified-chat': return ['chat', 'chat:admin'];
    case 'im': return ['im'];
    case 'plugins': case 'plugin-sources': return ['plugin'];
    case 'mcp': return ['mcp'];
    case 'skills': return ['skill'];
    case 'stats': case 'logs': case 'trace': case 'backups': case 'conversations':
    case 'sessions': case 'session-groups': case 'knowledge-bases': case 'cron':
    case 'commands': case 'tools': case 't2i': case 'updates': case 'changelogs':
    case 'agent-runtimes': return ['data'];
    default: return undefined;
  }
}

/**
 * Full API-key authorization for one v1 route: the key's scopes must
 * cover the route segment (apiKeyScopesFor) AND its read/write access
 * must allow the route -- a 'read' key is refused write routes even
 * when its scopes cover them. Legacy pre-split keys arrive here with
 * access 'write' (see apikeys-store.ts) and keep their old behaviour.
 */
function apiKeyMayCall(
  route: { path: string; method: string; risk?: string; permission?: string },
  scopes: string[],
  access: ApiKeyAccess,
): boolean {
  const allowed = apiKeyScopesFor(route);
  if (!allowed || !allowed.some((scope) => scopes.includes(scope))) return false;
  return apiKeyAccessAllows(access, route);
}

export class AdminServer {
  readonly #opts: AdminServerOptions;
  readonly #auth: AdminAuthService;
  readonly #confirmations = new ConfirmationStore();
  readonly #characters: CharacterCatalog;
  readonly #world: WorldStore;
  readonly #affinity: AffinityStore;
  readonly #device: DeviceStore;
  readonly #catalog: ModelCatalogStore;
  readonly #memories:MemoryAdminService;
  readonly #expressionGov:ExpressionMemoryGovernance;
  readonly #semanticGov:SemanticMemoryGovernance;
  readonly #jargon:JargonMemory;
  readonly #knowledge:KnowledgeBaseStore;
  readonly #modelDashboard:ModelOperationsDashboard;
  readonly #futureTasks:FutureTaskStore;
  readonly #setup: SetupControl;
  readonly #apiRouter: AdminApiRouter;
  readonly #dataDir: string;
  readonly #webuiDir: string;
  readonly #v1Facades: V1Facades;
  readonly #maritimeChat: MaritimeChatService;
  readonly #maritimeRate: MaritimeRateLimiter;
  #v1FilesStore?: FilesStore;
  #v1ApiKeysStore?: ApiKeysStore;
  #server?: http.Server;
  /** Deployment master token; swapped in-place when setup initializes the deployment. */
  #token: string;
  /**
   * Maritime platform deployment (entrypoint asserts MOHO_PLATFORM=
   * maritime when it detects HOME=/data). The agent URL is Private by
   * default -- only platform-authenticated/share-link visitors reach
   * it -- so first-run setup may run on the non-loopback bind exactly
   * like loopback locally, as long as the operator keeps it Private
   * until setup is done and only then switches to Public. Setting
   * MOHO_PLATFORM=maritime by hand asserts that same private front
   * door; never set it on a directly public binding.
   */
  readonly #maritimePlatform: boolean;

  /** Select a bot-owned state store. Legacy no-bot deployments retain their old path. */
  #stateBotId(raw: unknown): string | undefined {
    const ids = this.#opts.snapshots().map((snapshot) => snapshot.id);
    if (typeof raw === 'string' && raw.trim()) {
      if (ids.length > 0 && !ids.includes(raw)) throw new HttpError(404, 'bot not found');
      return raw;
    }
    if (ids.length === 1) return ids[0];
    if (ids.length === 0) return undefined;
    throw new HttpError(400, 'botId required when multiple bots are configured');
  }
  #worldFor(botId: string | undefined): WorldStore { return new WorldStore(this.#opts.rootDir, botId, { dataDir: this.#dataDir, storage: this.#opts.storage }); }
  #deviceFor(botId: string | undefined): DeviceStore { return new DeviceStore(this.#opts.rootDir, botId, { dataDir: this.#dataDir, storage: this.#opts.storage }); }

  constructor(opts: AdminServerOptions) {
    this.#opts = opts;
    // Resolve once: a mid-process env change must not split state.
    this.#dataDir = resolveDataDir({ dataDir: opts.v1DataDir, rootDir: opts.rootDir });
    this.#webuiDir = resolveWebuiDir({ webuiDir: opts.webuiDir, rootDir: opts.rootDir });
    this.#auth = new AdminAuthService({ storage: opts.storage });
    this.#characters = new CharacterCatalog(opts.rootDir, { dataDir: this.#dataDir });
    this.#world = new WorldStore(opts.rootDir, undefined, { dataDir: this.#dataDir, storage: opts.storage });
    this.#affinity = new AffinityStore(opts.rootDir, opts.storage, { dataDir: this.#dataDir });
    this.#device = new DeviceStore(opts.rootDir, undefined, { dataDir: this.#dataDir, storage: opts.storage });
    this.#catalog = new ModelCatalogStore(opts.rootDir, { dataDir: this.#dataDir });
    this.#memories=new MemoryAdminService(opts.storage);
    this.#expressionGov=new ExpressionMemoryGovernance({storage:opts.storage,logger:opts.logger});
    this.#semanticGov=new SemanticMemoryGovernance(opts.storage,opts.logger);
    this.#jargon=new JargonMemory({storage:opts.storage,logger:opts.logger});
    this.#knowledge=new KnowledgeBaseStore(opts.storage);
    this.#modelDashboard=new ModelOperationsDashboard({snapshots:opts.snapshots,usage:{totals:(botId,days)=>opts.snapshots().find((snapshot)=>snapshot.id===botId)?.usage?.totals(botId,days)??Promise.resolve([])}});
    this.#futureTasks=new FutureTaskStore(opts.storage);
    this.#token = opts.token;
    this.#maritimePlatform = process.env.MOHO_PLATFORM === 'maritime';
    this.#setup = new SetupControl({
      rootDir: opts.rootDir, dataDir: this.#dataDir, auth: this.#auth, token: () => this.#token,
      // Unauthenticated first-run setup trust model: loopback locally,
      // or a Maritime deployment whose URL is Private (platform
      // authenticated) until the operator flips it Public after
      // setup. Any other non-loopback binding must preset
      // MOHO_ADMIN_TOKEN; setup/init is refused (setup_disabled)
      // instead of letting the first remote caller claim the deployment.
      allowUnauthenticatedSetup: loopbackHost(opts.host) || this.#maritimePlatform,
    });
    this.#apiRouter = new AdminApiRouter({
      opts: this.#opts,
      dataDir: this.#dataDir,
      auth: this.#auth,
      issueConfirmation: (auth, input) => this.#issueConfirmation(auth, input),
    });
    this.#v1Facades = createDefaultFacades(opts.v1Facades);
    this.#maritimeChat = new MaritimeChatService(opts.maritime?.chat, {
      timeoutMs: opts.maritime?.chatTimeoutMs ?? maritimeChatTimeoutFromEnv(),
      now: opts.maritime?.now,
      onError: (error) => this.#opts.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'maritime chat pipeline turn failed',
      ),
      // Finished maritime turns land in the same trace store the
      // /api/v1/trace routes read (shared per-dataDir instance).
      onTrace: opts.maritime?.onTrace ?? ((event) => {
        recordTraceSafe({ dataDir: this.#dataDir }, {
          source: 'maritime',
          status: event.status,
          outcome: event.status === 'error' ? 'failed' : 'completed',
          startedAt: event.startedAt,
          finishedAt: event.finishedAt,
          durationMs: event.durationMs,
          sessionId: event.conversationId,
          actorId: event.source,
          inputChars: event.inputChars,
          inputHash: event.inputHash,
          outputChars: event.outputChars,
          outputHash: event.outputHash,
          errorCode: event.status === 'error' ? 'maritime_chat_failed' : null,
          errorSummary: event.errorSummary,
        });
      }),
    });
    this.#maritimeRate = new MaritimeRateLimiter(
      opts.maritime?.rateLimitPerMinute ?? maritimeRateLimitFromEnv(),
      opts.maritime?.now,
    );
  }

  /** Resolved DATA_DIR handed to v1 domains as `ctx.deps.dataDir`. */
  get dataDir(): string {
    return this.#dataDir;
  }

  /** Resolved static bundle directory (APP_ROOT, never DATA_DIR). */
  get webuiDir(): string {
    return this.#webuiDir;
  }

  get port(): number | undefined {
    const address = this.#server?.address();
    return address && typeof address === 'object' ? address.port : undefined;
  }

  async start(): Promise<void> {
    if (this.#server) return;
    // Non-loopback binding stays refused by default; container/Maritime
    // deployments that must listen on 0.0.0.0/PORT opt in explicitly via
    // MOHO_ADMIN_ALLOW_NON_LOOPBACK=1 (see docs/DEPLOY.md).
    if (!loopbackHost(this.#opts.host) && process.env.MOHO_ADMIN_ALLOW_NON_LOOPBACK !== '1') throw new Error('admin server must bind to a loopback host; use an HTTPS reverse proxy for remote access, or set MOHO_ADMIN_ALLOW_NON_LOOPBACK=1 for container deployments');
    if (!loopbackHost(this.#opts.host)) this.#opts.logger.warn({ host: this.#opts.host, port: this.#opts.port }, 'admin WebUI binding non-loopback host (MOHO_ADMIN_ALLOW_NON_LOOPBACK=1); keep the deployment private or behind an HTTPS reverse proxy');
    if (this.#maritimePlatform && !loopbackHost(this.#opts.host) && !this.#token.trim()) {
      this.#opts.logger.warn({ host: this.#opts.host, port: this.#opts.port }, 'Maritime platform deployment (MOHO_PLATFORM=maritime): first-run setup is open while uninitialized because the agent URL is Private by default; create the admin account in the dashboard, then switch the URL to Public');
    } else if (!loopbackHost(this.#opts.host) && !this.#token.trim()) {
      this.#opts.logger.warn({ host: this.#opts.host, port: this.#opts.port }, 'non-loopback binding without a preset MOHO_ADMIN_TOKEN: unauthenticated setup is disabled; preset the token in the environment or bind to loopback to initialize');
    }
    this.#server = http.createServer((req, res) => void this.#handle(req, res));
    this.#server.on('upgrade', (req, socket, head) => void this.#handleV1Upgrade(req, socket as Socket, head));
    await new Promise<void>((resolve, reject) => {
      this.#server!.once('error', reject);
      this.#server!.listen(this.#opts.port, this.#opts.host, resolve);
    });
    this.#opts.logger.info({ host: this.#opts.host, port: this.port }, 'admin WebUI ready');
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Shutdown must not stall on idle keep-alive sockets or live
      // SSE streams (Node counts an aborted stream's socket as active
      // until keepAliveTimeout). Streams are resumable by design
      // (chat run resume, logs Last-Event-ID), so close everything.
      server.closeAllConnections();
    });
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    let pathname = '/';
    let auditAuth: AuthenticatedAdmin | undefined;
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      pathname = url.pathname;
      if (pathname === '/health' || pathname === '/readyz' || pathname === '/chat' || pathname === '/schedules') {
        return await this.#handleMaritime(req, res, method, pathname);
      }
      if (!pathname.startsWith('/api/')) return await this.#static(req, res, pathname, method);
      if (isV1Path(pathname)) return await this.#handleV1(req, res, method, url);
      // Retained legacy /api surface is deprecated (docs/OLD_API_RETIREMENT.md):
      // stamp every legacy response so external callers can discover the
      // migration path. Removed operations fall through to the policy
      // check below and fail closed with 403.
      res.setHeader('deprecation', 'true');
      res.setHeader('link', '</api/openapi.json>; rel="deprecation"; type="application/json"');
      const input = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? await readBody(req) : {};

      if (method === 'POST' && (pathname === '/api/auth/bootstrap/session' || pathname === '/api/auth/session')) {
        return await this.#bootstrap(req, res, method, pathname);
      }
      if (method === 'POST' && pathname === '/api/auth/login') return await this.#login(res, input, method, pathname);
      if (method === 'GET' && pathname === '/api/setup/status') return await this.#setupStatus(res);
      if (method === 'POST' && pathname === '/api/setup/init') return await this.#setupInit(res, input, method, pathname);

      // API keys never satisfy legacy routes, with one controlled
      // exception: confirmation issuance for v1 write routes they are
      // scope-authorized for (see #issueApiKeyConfirmation).
      if (method === 'POST' && pathname === '/api/confirmations' && bearer(req).startsWith(API_KEY_PREFIX)) {
        return await this.#issueApiKeyConfirmation(req, res, input);
      }

      const token = bearer(req);
      const authenticated = await this.#auth.authenticate(token);
      auditAuth = authenticated;
      if (!authenticated) {
        await this.#audit(undefined, method, pathname, 401, 'denied', 'authentication required');
        return json(res, 401, { ok: false, error: 'unauthorized' });
      }

      const policy = routePolicy(method, pathname);
      if (method === 'GET' && pathname === '/api/openapi.json') {
        return await this.#openApi(res, authenticated);
      }
      if (!policy) {
        await this.#audit(authenticated, method, pathname, 403, 'denied', 'route policy missing');
        return json(res, 403, { ok: false, error: 'forbidden' });
      }
      if (policy.permission && !can(authenticated.principal, policy.permission)) {
        await this.#audit(authenticated, method, pathname, 403, 'denied', `permission denied: ${policy.permission}`);
        return json(res, 403, { ok: false, error: 'forbidden' });
      }
      if (policy.confirmation) {
        const nonce = typeof req.headers['x-admin-confirmation'] === 'string' ? req.headers['x-admin-confirmation'] : '';
        const valid = nonce && policy.permission && this.#confirmations.consume(nonce, {
          principal: authenticated.principal,
          permission: policy.permission,
          action: `${policy.action}:${method}:${pathname}`,
          payload: input,
        });
        if (!valid) {
          await this.#audit(authenticated, method, pathname, 409, 'denied', `confirmation required: ${policy.action}`);
          return json(res, 409, { ok: false, error: 'confirmation required' });
        }
      }

      const result = await this.#apiRouter.handle(req, url, input, authenticated, policy, token);
      await this.#auditSafely(authenticated, method, pathname, result.status, 'allowed', policy.action);
      json(res, result.status, result.body);
    } catch (error) {
      const mapped = this.#mapError(error);
      this.#opts.logger.warn({ method, path: pathname, error: mapped.message }, 'admin request failed');
      await this.#audit(auditAuth, method, pathname, mapped.status, 'denied', mapped.message).catch(() => {});
      json(res, mapped.status, { ok: false, error: mapped.message });
    }
  }


  /**
   * Maritime BYO contract. /health is public, minimal and side-effect free
   * (no audit write, no wake hook). /chat, /schedules and /readyz share the
   * token/loopback gate in maritime.ts; audit records carry only the route
   * outcome, never message or context content.
   */
  async #handleMaritime(req: IncomingMessage, res: ServerResponse, method: string, pathname: string): Promise<void> {
    try {
      if (pathname === '/health') {
        if (method !== 'GET') return json(res, 405, { error: 'method not allowed' });
        return json(res, 200, { status: 'ok' });
      }
      const expectedMethod = pathname === '/chat' ? 'POST' : 'GET';
      if (method !== expectedMethod) return json(res, 405, { error: 'method not allowed' });
      const provided = (typeof req.headers['x-maritime-token'] === 'string' ? req.headers['x-maritime-token'] : '') || bearer(req);
      const auth = authorizeMaritime({
        configuredToken: this.#opts.maritime?.token ?? maritimeTokenFromEnv(),
        providedToken: provided,
        remoteAddress: req.socket.remoteAddress,
      });
      if (!auth.ok) {
        await this.#audit(undefined, method, pathname, auth.status, 'denied', 'maritime unauthorized').catch(() => {});
        return json(res, auth.status, { error: auth.error });
      }
      if (pathname === '/readyz') {
        // Graded readiness, never inflated: `ready` requires a running
        // bot with BOTH a real gateway connection and a real (non-mock)
        // provider. A running bot that can chat but whose gateway is a
        // console fallback / disconnected is `degraded`; anything else
        // (stopped, mock provider, no bot) is `not_ready`. Only `ready`
        // answers 200.
        const bots = this.#opts.snapshots().map((bot) => {
          const gatewayConnected = bot.gateway.connected === true;
          const providerAvailable = !isMockProviderName(bot.provider);
          return {
            id: bot.id, running: bot.running, provider: bot.provider, model: bot.model,
            provider_available: providerAvailable,
            gateway_connected: gatewayConnected,
            gateway_state: bot.gateway.state
              ?? (gatewayConnected ? 'connected' : 'disconnected'),
            gateway_configured: bot.gateway.configured ?? gatewayConnected,
            gateway_fallback: bot.gateway.fallback ?? false,
            ...(bot.gateway.fallbackReason
              ? { gateway_fallback_reason: bot.gateway.fallbackReason }
              : {}),
            ready: Boolean(bot.running) && gatewayConnected && providerAvailable,
            chat_ready: Boolean(bot.running) && providerAvailable,
          };
        });
        const status = bots.some((bot) => bot.ready)
          ? 'ready'
          : bots.some((bot) => bot.chat_ready)
            ? 'degraded'
            : 'not_ready';
        const httpStatus = status === 'ready' ? 200 : 503;
        await this.#auditSafely(undefined, method, pathname, httpStatus, 'allowed', 'maritime readiness');
        return json(res, httpStatus, {
          status,
          ready: status === 'ready',
          chat_ready: bots.some((bot) => bot.chat_ready),
          gateway_ready: bots.some((bot) => bot.running && bot.gateway_connected),
          bots,
          maritime: {
            chat_configured: this.#maritimeChat.configured,
            token_configured: Boolean((this.#opts.maritime?.token ?? maritimeTokenFromEnv()).trim()),
            scheduler_mode: this.#opts.maritime?.schedulerMode ?? schedulerModeFromEnv(),
          },
        });
      }
      if (pathname === '/schedules') {
        this.#wake();
        const future = await this.#futureTasks.list({ status: 'pending', limit: 200 });
        const interval = (this.#opts.taskControl?.list() ?? []).map((task) => ({
          id: task.id, name: task.controlName, paused: task.paused, state: task.state,
        }));
        await this.#auditSafely(undefined, method, pathname, 200, 'allowed', 'maritime schedules');
        return json(res, 200, {
          schedules: projectSchedules(future, interval),
          mode: this.#opts.maritime?.schedulerMode ?? schedulerModeFromEnv(),
          generated_at: new Date().toISOString(),
        });
      }
      // POST /chat
      const rate = this.#maritimeRate.take(req.socket.remoteAddress ?? 'unknown');
      if (!rate.ok) {
        await this.#audit(undefined, method, pathname, 429, 'denied', 'maritime rate limited').catch(() => {});
        return json(res, 429, { error: 'rate limited' }, { 'retry-after': String(rate.retryAfterSec) });
      }
      const input = parseMaritimeChatBody(await readBody(req));
      this.#wake();
      const result = await this.#maritimeChat.submit(input);
      await this.#auditSafely(undefined, method, pathname, 200, 'allowed', result.pending ? 'maritime chat pending' : 'maritime chat');
      return json(res, 200, { response: result.response, conversation_id: input.conversationId, pending: result.pending });
    } catch (error) {
      if (error instanceof MaritimeError) {
        await this.#audit(undefined, method, pathname, error.status, 'denied', 'maritime request rejected').catch(() => {});
        return json(res, error.status, {
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
        });
      }
      const mapped = this.#mapError(error);
      this.#opts.logger.warn({ method, path: pathname, error: mapped.message }, 'maritime contract request failed');
      return json(res, mapped.status, { error: mapped.message });
    }
  }

  /**
   * Maritime wake path (authenticated /chat + /schedules): fire the
   * host wake hook (FutureTaskRunner.pollOnce in maritime scheduler
   * mode) and explicitly run files-domain cleanupIfDue, so a process
   * that only wakes for maritime traffic still reaps expired upload
   * sessions / orphan objects without waiting for a file write.
   * Cleanup is throttled inside the store and fully isolated: a
   * failure (or a throwing wake hook) never blocks the other half or
   * the request. The store is only materialised when one is already
   * wired or `<dataDir>/files` exists, so wakes on a deployment that
   * never used files create nothing.
   */
  #wake(): void {
    try {
      this.#opts.maritime?.onWake?.();
    } catch (error) {
      this.#opts.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'maritime wake hook failed',
      );
    }
    try {
      if (this.#opts.v1FilesStore || this.#v1FilesStore
        || existsSync(path.join(this.#dataDir, 'files'))) {
        this.#filesStore()?.cleanupIfDue();
      }
    } catch (error) {
      this.#opts.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'files cleanup on maritime wake failed',
      );
    }
  }

  #v1DataDir(): string {
    return this.#dataDir;
  }

  /** Shared files store (host override wins); lazy so plain legacy use creates nothing. */
  #filesStore(): FilesStore | undefined {
    if (this.#opts.v1FilesStore) return this.#opts.v1FilesStore as FilesStore;
    if (!this.#v1FilesStore) {
      try { this.#v1FilesStore = new FilesStore({ dataDir: this.#v1DataDir() }); }
      catch (error) { this.#opts.logger.warn({ error: String(error) }, 'v1 files store unavailable'); return undefined; }
    }
    return this.#v1FilesStore;
  }

  /** Shared API-keys store: account routes and Bearer moho_sk_ auth use one instance. */
  #apiKeysStore(): ApiKeysStore | undefined {
    if (this.#opts.v1ApiKeysStore) return this.#opts.v1ApiKeysStore as ApiKeysStore;
    if (!this.#v1ApiKeysStore) {
      try { this.#v1ApiKeysStore = new ApiKeysStore({ dataDir: this.#v1DataDir() }); }
      catch (error) { this.#opts.logger.warn({ error: String(error) }, 'v1 api-keys store unavailable'); return undefined; }
    }
    return this.#v1ApiKeysStore;
  }

  /** Shared config-domain store; undefined when storage is not a KV. */
  #configStore(): ConfigDomainStore | undefined {
    try {
      return resolveConfigStore({
        storage: this.#opts.storage,
        rootDir: this.#opts.rootDir,
        // Same resolved DATA_DIR the v1 deps carry, so config
        // global.yaml and the trace store it writes through to live
        // under one directory even with an explicit v1DataDir.
        dataDir: this.#dataDir,
        configPublication: this.#opts.configPublication,
      });
    } catch {
      return undefined;
    }
  }

  #v1Deps(): V1Deps {
    const dataDir = this.#v1DataDir();
    const configStore = this.#configStore();
    return {
      facades: this.#v1Facades,
      rootDir: this.#opts.rootDir,
      dataDir: this.dataDir,
      filesStore: this.#filesStore(),
      apiKeysStore: this.#apiKeysStore(),
      snapshots: () => this.#opts.snapshots(),
      characters: this.#characters,
      knowledge: this.#knowledge,
      storage: this.#opts.storage,
      logger: this.#opts.logger,
      providers: this.#opts.providers,
      providerControl: this.#opts.providers,
      botControl: this.#opts.botControl,
      reloadPlugin: this.#opts.reloadPlugin,
      setPluginEnabled: this.#opts.setPluginEnabled,
      unloadPlugin: this.#opts.unloadPlugin,
      logs: this.#opts.logs,
      configPublication: this.#opts.configPublication,
      extensions: this.#opts.extensions,
      mcp: this.#opts.mcp,
      applyMcpServers: this.#opts.applyMcpServers,
      applyToolCommandPolicy: this.#opts.applyToolCommandPolicy,
      sendImMessage: this.#opts.sendImMessage,
      taskControl: this.#opts.taskControl,
      // Moho 专属域（models）：与旧 /api/models* 同一批实例。
      catalog: this.#catalog,
      modelDashboard: this.#modelDashboard,
      ops: this.#opts.ops,
      debugChat: this.#opts.debugChat,
      // Moho 专属域（memory 治理）：与旧 /api/memory/* 同一批实例。
      expressionGov: this.#expressionGov,
      semanticGov: this.#semanticGov,
      discordChatLog: this.#opts.discordChatLog,
      guildPlanner: this.#opts.guildPlanner,
      futureTasks: this.#futureTasks,
      configStore,
      chatLogQuery,
      chatLogChannels,
      chatConfigs: configStore
        ? async () => (await configStore.listProfiles()).map((profile) => ({
            id: profile.id,
            conf_id: profile.id,
            name: profile.name,
          }))
        : undefined,
      invalidateSession: this.#opts.invalidateSession,
      pluginCommands: this.#opts.pluginCommands,
      dispatchPluginHttp: this.#opts.dispatchPluginHttp,
      config: {
        storage: this.#opts.storage,
        rootDir: this.#opts.rootDir,
        dataDir: this.#dataDir,
        configPublication: this.#opts.configPublication,
      },
      providersDomain: {
        rootDir: this.#opts.rootDir,
        dataDir: this.#dataDir,
        providerControl: this.#opts.providers,
        configPublication: this.#opts.configPublication,
        logger: this.#opts.logger,
      },
      auth: this.#auth,
      authService: this.#auth,
      setup: this.#setup,
      onSetupInitialized: (masterToken: string) => { this.#token = masterToken; },
      chatRunner: this.#opts.chatRunner,
      webhookRunner: this.#opts.webhookRunner,
      opts: {
        ...this.#opts,
        dataDir: this.#dataDir,
        storage: this.#opts.storage,
        auth: this.#auth,
        setup: this.#setup,
        futureTasks: this.#futureTasks,
        configStore,
        chatLogQuery,
        chatLogChannels,
      } as unknown as Record<string, unknown>,
    };
  }

  /**
   * Authenticate a v1 Bearer token: session token, or API key when it
   * carries the moho_sk_ prefix. API keys become an apikey:{id}
   * principal (viewer role; authorization is by scope, see
   * apiKeyScopesFor) and never satisfy legacy /api/* routes.
   */
  async #authenticateV1(token: string): Promise<{ auth: AuthenticatedAdmin; apiKeyScopes?: string[]; apiKeyAccess?: ApiKeyAccess } | undefined> {
    if (!token) return undefined;
    if (token.startsWith(API_KEY_PREFIX)) {
      const verified = verifyApiKey(
        { apiKeysStore: this.#apiKeysStore(), dataDir: this.#v1DataDir() },
        token,
      );
      if (!verified) return undefined;
      const principal = {
        id: 'apikey:' + verified.keyId,
        role: 'viewer' as AdminRole,
        enabled: true,
        scopes: verified.scopes,
      };
      const auth = {
        principal,
        user: {
          id: principal.id,
          username: 'api-key:' + verified.name,
          normalizedUsername: principal.id,
          role: 'viewer',
          enabled: true,
        },
        session: { id: principal.id },
      } as unknown as AuthenticatedAdmin;
      return { auth, apiKeyScopes: [...verified.scopes], apiKeyAccess: verified.access };
    }
    const auth = await this.#auth.authenticate(token);
    return auth ? { auth } : undefined;
  }

  async #v1Fail(res: ServerResponse, auth: AuthenticatedAdmin | undefined, method: string, pathname: string, status: number, message: string): Promise<void> {
    await this.#audit(auth, method, pathname, status, 'denied', message).catch(() => {});
    if (res.destroyed || res.writableEnded) return;
    json(res, status, v1ErrorBody(message));
  }

  /**
   * `/api/v1/*` dispatch through the route registry. Public routes are
   * dispatched pre-auth (auth-domain hooks first); session routes go
   * through the same authenticate -> permission -> confirmation nonce
   * -> audit chain as the legacy API. Unregistered v1 paths return an
   * envelope 404. All v1 errors use the AstrBot error envelope.
   */
  async #handleV1(req: IncomingMessage, res: ServerResponse, method: string, url: URL): Promise<void> {
    const pathname = url.pathname;
    let auditAuth: AuthenticatedAdmin | undefined;
    const requestSignal = createV1RequestSignal(req, res);
    try {
      const match = v1Registry.match(method, pathname);
      if (!match) return await this.#v1Fail(res, undefined, method, pathname, 404, 'route not found');
      const { route, params } = match;
      const parsed = await parseV1Body(req, method);
      const token = bearer(req);
      const authResult = await this.#authenticateV1(token);
      const authenticated = authResult?.auth;
      auditAuth = authenticated;

      if (route.auth === 'session') {
        if (!authenticated) return await this.#v1Fail(res, undefined, method, pathname, 401, 'unauthorized');
        if (authResult?.apiKeyScopes) {
          // API keys authorize by scope + read/write access, not role;
          // management routes (no scope mapping) reject them outright,
          // and read keys are refused write routes.
          if (!apiKeyMayCall(route, authResult.apiKeyScopes, authResult.apiKeyAccess ?? 'read')) {
            return await this.#v1Fail(res, authenticated, method, pathname, 403, 'forbidden: api key scope');
          }
        } else if (route.permission && !can(authenticated.principal, route.permission)) {
          return await this.#v1Fail(res, authenticated, method, pathname, 403, 'forbidden');
        }
        if (route.confirmation) {
          const nonce = typeof req.headers['x-admin-confirmation'] === 'string' ? req.headers['x-admin-confirmation'] : '';
          const valid = nonce && route.permission && this.#confirmations.consume(nonce, {
            principal: authenticated.principal,
            permission: route.permission,
            action: `${route.action}:${method}:${pathname}`,
            payload: parsed.confirmationPayload,
            // API-key principals were scope-checked against this exact
            // route above; their viewer role can never pass can().
            scopeAuthorized: Boolean(authResult?.apiKeyScopes),
          });
          if (!valid) return await this.#v1Fail(res, authenticated, method, pathname, 409, 'confirmation required');
        }
      }

      const ctx: V1Context = {
        deps: this.#v1Deps(),
        params,
        query: url.searchParams,
        body: parsed.body,
        rawBody: parsed.rawBody,
        principal: authenticated?.principal,
        auth: authenticated,
        headers: req.headers,
        method: method as V1Method,
        pathname,
        url,
        token: token || undefined,
        signal: requestSignal.signal,
      };
      const hook = v1AuthHookFor(route, this.#opts.v1Auth);
      const value = hook ? await hook(ctx) : await route.handler(ctx);
      const result = normalizeV1Result(route, value);
      await this.#auditSafely(authenticated, method, pathname, result.status, 'allowed', route.action);
      await writeV1Result(res, route, result, securityHeaders(), requestSignal.signal);
    } catch (error) {
      // Client disconnected mid-request (incl. body read): nothing to
      // report to, and writing an error envelope would hit a dead socket.
      if (requestSignal.signal.aborted || res.destroyed) return;
      const mapped = this.#mapError(error);
      this.#opts.logger.warn({ method, path: pathname, error: mapped.message }, 'admin v1 request failed');
      if (!res.headersSent) await this.#v1Fail(res, auditAuth, method, pathname, mapped.status, mapped.message);
      else res.destroy();
    } finally {
      requestSignal.dispose();
    }
  }

  /**
   * WebSocket upgrade for `transport: 'ws'` v1 routes. The session token
   * comes from the Authorization header or the `mohobot.bearer.<token>`
   * subprotocol, never the query string. Routes without a `wsHandler`
   * refuse the upgrade with an error envelope.
   */
  async #handleV1Upgrade(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    const refuse = (status: number, message: string): void => {
      const body = JSON.stringify(v1ErrorBody(message));
      socket.write(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? 'Error'}\r\ncontent-type: application/json; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
      socket.destroy();
    };
    let pathname = '/';
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      pathname = url.pathname;
      const match = isV1Path(pathname) ? v1Registry.match('GET', pathname) : undefined;
      if (!match || match.route.transport !== 'ws') return refuse(404, 'route not found');
      const { route, params } = match;
      const token = wsBearerToken(req);
      const authResult = await this.#authenticateV1(token);
      const authenticated = authResult?.auth;
      if (route.auth === 'session' && !authenticated) {
        await this.#audit(undefined, 'GET', pathname, 401, 'denied', 'unauthorized').catch(() => {});
        return refuse(401, 'unauthorized');
      }
      if (authResult?.apiKeyScopes) {
        if (!apiKeyMayCall(route, authResult.apiKeyScopes, authResult.apiKeyAccess ?? 'read')) {
          await this.#audit(authenticated, 'GET', pathname, 403, 'denied', 'forbidden: api key scope').catch(() => {});
          return refuse(403, 'forbidden');
        }
      } else if (route.permission && (!authenticated || !can(authenticated.principal, route.permission))) {
        await this.#audit(authenticated, 'GET', pathname, 403, 'denied', 'forbidden').catch(() => {});
        return refuse(403, 'forbidden');
      }
      if (!route.wsHandler) {
        await this.#auditSafely(authenticated, 'GET', pathname, 501, 'denied', `${route.action} websocket not implemented`);
        return refuse(501, `${route.action} websocket is not supported by moa yet`);
      }
      const wsController = new AbortController();
      socket.once('close', () => wsController.abort());
      const ctx: V1Context = {
        deps: this.#v1Deps(),
        params,
        query: url.searchParams,
        body: {},
        principal: authenticated?.principal,
        auth: authenticated,
        headers: req.headers,
        method: 'GET',
        pathname,
        url,
        token: token || undefined,
        signal: wsController.signal,
      };
      await this.#auditSafely(authenticated, 'GET', pathname, 101, 'allowed', route.action);
      await route.wsHandler(ctx, req, socket, head);
    } catch (error) {
      this.#opts.logger.warn({ path: pathname, error: error instanceof Error ? error.message : String(error) }, 'admin v1 upgrade failed');
      if (!socket.destroyed) refuse(500, 'websocket upgrade failed');
    }
  }

  async #bootstrap(req: IncomingMessage, res: ServerResponse, method: string, pathname: string): Promise<void> {
    const supplied = bearer(req) || (typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'] : '');
    if (!this.#token || !supplied || !timingSafeStringEqual(supplied, this.#token)) {
      await this.#audit(undefined, method, pathname, 401, 'denied', 'invalid master token');
      return json(res, 401, { ok: false, error: 'unauthorized' });
    }
    const initialPassword = crypto.createHash('sha256').update(`bootstrap:${this.#token}`).digest('base64url');
    const result = await this.#auth.bootstrapSession({ username: BOOTSTRAP_USERNAME, initialPassword });
    await this.#audit(result.auth, method, pathname, 201, 'allowed', 'bootstrap session exchanged');
    json(res, 201, { ok: true, token: result.token, auth: result.auth });
  }

  async #login(res: ServerResponse, input: Record<string, unknown>, method: string, pathname: string): Promise<void> {
    try {
      const result = await this.#auth.login(String(input.username ?? ''), String(input.password ?? ''));
      // Same TOTP second-factor gate as v1 login; the legacy path must
      // not be a bypass for users who enabled two-factor auth.
      const factor = verifyLoginSecondFactor(
        { dataDir: this.#dataDir, rootDir: this.#opts.rootDir },
        result.auth.user.id,
        input.code ?? input.totp_code ?? input.recovery_code,
      );
      if (factor.required && !factor.ok) {
        await this.#auth.revokeSession(result.token);
        await this.#audit(result.auth, method, pathname, factor.reason === 'locked' ? 409 : 401, 'denied', `totp ${factor.reason}`);
        json(res, factor.reason === 'locked' ? 409 : 401, {
          ok: false,
          error: factor.reason === 'locked'
            ? 'account locked'
            : factor.reason === 'missing' ? 'totp_required' : 'invalid totp code',
          totp_required: true,
          two_factor_required: true,
        });
        return;
      }
      await this.#audit(result.auth, method, pathname, 201, 'allowed', factor.required ? `password+${factor.method} login` : 'password login');
      json(res, 201, { ok: true, token: result.token, auth: result.auth });
    } catch (error) {
      const status = error instanceof AdminAuthError && error.code === 'locked' ? 409 : 401;
      await this.#audit(undefined, method, pathname, status, 'denied', error instanceof AdminAuthError ? error.code : 'login failed');
      json(res, status, { ok: false, error: status === 409 ? 'account locked' : 'invalid credentials' });
    }
  }

  async #setupStatus(res: ServerResponse): Promise<void> {
    const status = await this.#setup.status();
    json(res, 200, { ok: true, ...status });
  }

  /**
   * Serve the OpenAPI document (docs/openapi.yaml, parsed to JSON).
   * Authenticated only, any role; intentionally not in ROUTE_POLICIES and
   * not listed as an operation in the spec itself (see docs/OPENAPI.md §3).
   */
  async #openApi(res: ServerResponse, auth: AuthenticatedAdmin): Promise<void> {
    try {
      const raw = await fs.readFile(path.join(this.#opts.rootDir, 'docs', 'openapi.yaml'), 'utf8');
      const document = parseYaml(raw);
      await this.#auditSafely(auth, 'GET', '/api/openapi.json', 200, 'allowed', 'openapi.read');
      json(res, 200, document);
    } catch {
      await this.#auditSafely(auth, 'GET', '/api/openapi.json', 500, 'denied', 'openapi unavailable');
      json(res, 500, { ok: false, error: 'openapi unavailable' });
    }
  }

  async #setupInit(res: ServerResponse, input: Record<string, unknown>, method: string, pathname: string): Promise<void> {
    try {
      const result = await this.#setup.init(input);
      // Hot-swap the deployment master token so the bootstrap exchange keeps
      // working for this process without a restart; on disk it lives in
      // data/.env.local and is picked up fresh on the next boot.
      this.#token = result.masterToken;
      await this.#audit(result.auth, method, pathname, 201, 'allowed', 'deployment initialized through setup');
      json(res, 201, { ok: true, token: result.token, auth: result.auth, masterToken: result.masterToken });
    } catch (error) {
      if (error instanceof SetupError) {
        const status = error.code === 'already_initialized' ? 409 : error.code === 'invalid_input' ? 400 : error.code === 'setup_disabled' ? 403 : 500;
        await this.#audit(undefined, method, pathname, status, 'denied', `setup init refused: ${error.code}`);
        json(res, status, { ok: false, error: error.message });
        return;
      }
      throw error;
    }
  }

  /**
   * POST /api/confirmations with a Bearer <redacted> key: the only legacy
   * path an API key may reach. Issuance is scope-gated in
   * #issueConfirmation; every attempt is audited under the apikey id.
   */
  async #issueApiKeyConfirmation(req: IncomingMessage, res: ServerResponse, input: Record<string, unknown>): Promise<void> {
    const authResult = await this.#authenticateV1(bearer(req));
    if (!authResult?.apiKeyScopes) {
      await this.#audit(undefined, 'POST', '/api/confirmations', 401, 'denied', 'confirmation.issue invalid api key').catch(() => {});
      return json(res, 401, { ok: false, error: 'unauthorized' });
    }
    const apiKeyId = authResult.auth.principal.id;
    try {
      const result = this.#issueConfirmation(authResult.auth, input, authResult.apiKeyScopes, authResult.apiKeyAccess);
      const target = (result.body as { target?: { action?: string } }).target;
      await this.#auditSafely(
        authResult.auth, 'POST', '/api/confirmations', result.status, 'allowed',
        `confirmation.issue ${apiKeyId} target=${target?.action ?? 'unknown'}`,
      );
      json(res, result.status, result.body);
    } catch (error) {
      const mapped = this.#mapError(error);
      await this.#auditSafely(
        authResult.auth, 'POST', '/api/confirmations', mapped.status, 'denied',
        `confirmation.issue ${apiKeyId} ${mapped.message}`,
      );
      json(res, mapped.status, { ok: false, error: mapped.message });
    }
  }

  #issueConfirmation(auth: AuthenticatedAdmin, input: Record<string, unknown>, apiKeyScopes?: string[], apiKeyAccess?: ApiKeyAccess): ApiResult {
    const method = String(input.method ?? '').toUpperCase();
    const rawPath = String(input.path ?? '');
    const pathname = rawPath.startsWith('/api/') ? rawPath : `/api${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}`;
    const payload = input.body === undefined ? {} : input.body;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'confirmation body must be an object');
    // v1 targets resolve through the registry so catch-all params
    // ({file_path} etc.) confirm correctly; legacy targets use policies.
    const v1Target = isV1Path(pathname) ? v1Registry.match(method, pathname)?.route : undefined;
    const target = v1Target ?? routePolicy(method, pathname);
    if (!target || !target.confirmation || !target.permission) throw new HttpError(403, 'target is not confirmable');
    if (apiKeyScopes) {
      // Controlled API-key channel: v1 targets only, and the key's
      // scopes must cover the target route exactly as the write
      // itself would require. Legacy targets stay session-only.
      if (!v1Target) throw new HttpError(403, 'api keys may only confirm v1 routes');
      // Same scope + read/write check as the write itself: a read key
      // must not obtain a confirmation nonce for a write route.
      if (!apiKeyMayCall(v1Target, apiKeyScopes, apiKeyAccess ?? 'read')) {
        throw new HttpError(403, 'forbidden: api key scope');
      }
    } else if (!can(auth.principal, target.permission)) throw new HttpError(403, 'forbidden');
    const challenge = this.#confirmations.issue(
      {
        principal: auth.principal,
        permission: target.permission,
        action: `${target.action}:${method}:${pathname}`,
        payload,
        scopeAuthorized: Boolean(apiKeyScopes),
      },
      // API-key nonces are single-use like session ones, but shorter-lived.
      apiKeyScopes ? 60_000 : undefined,
    );
    return { status: 201, body: { ok: true, confirmation: challenge, target: { method, path: pathname, action: target.action } } };
  }

  async #auditSafely(auth: AuthenticatedAdmin | undefined, method: string, pathname: string, status: number, outcome: 'allowed'|'denied', detail: string): Promise<void> {
    try { await this.#audit(auth, method, pathname, status, outcome, detail); }
    catch (error) { this.#opts.logger.error({ method, path: pathname, err: error instanceof Error ? error.message : String(error) }, 'admin audit persistence failed'); }
  }

  async #audit(auth: AuthenticatedAdmin | undefined, method: string, pathname: string, status: number, outcome: 'allowed'|'denied', detail: string): Promise<void> {
    const now = Date.now();
    const record: AuditRecord = {
      id: crypto.randomUUID(), at: new Date(now).toISOString(), actor: auth?.user.normalizedUsername ?? 'anonymous',
      action: routePolicy(method, pathname)?.action ?? `${method} ${pathname}`, outcome, detail, method, path: pathname, status,
    };
    await this.#opts.storage.save(`${AUDIT_PREFIX}${String(now).padStart(16, '0')}:${record.id}`, record);
  }

  #providers():ProviderControl{if(!this.#opts.providers)throw new HttpError(409,'provider control unavailable');return this.#opts.providers;}

  #control(): BotControlFacade {
    if (!this.#opts.botControl) throw new HttpError(409, 'bot control unavailable');
    return this.#opts.botControl;
  }

  #guildPlanner():GuildPlanner{if(!this.#opts.guildPlanner)throw new HttpError(409,'guild planner unavailable');return this.#opts.guildPlanner;}
  #defaultBotId():string{const ids=this.#opts.snapshots().map(s=>s.id);if(ids.length===1)return ids[0]!;if(ids.length===0)throw new HttpError(409,'no bots available');throw new HttpError(400,'botId required when multiple bots are configured');}

  #mapError(error: unknown): HttpError {
    if (error instanceof HttpError) return error;
    if (error instanceof BotControlError) {
      if (error.code === 'bot_not_found' || error.code === 'plugin_not_found') return new HttpError(404, error.code);
      if (error.code === 'busy') return new HttpError(409, error.code);
      return new HttpError(409, error.code);
    }
    if(error instanceof ProviderControlError)return new HttpError(404,error.code);
    if(error instanceof DebugChatError){if(error.code==='bot_not_found')return new HttpError(404,error.code);if(error.code==='provider_unavailable')return new HttpError(409,error.code);if(error.code==='rate_limited')return new HttpError(429,error.code);if(error.code==='input_invalid')return new HttpError(400,error.code);return new HttpError(502,error.code);}
    if(error instanceof TaskControlError)return new HttpError(error.code==='not_found'?404:409,error.code);
    if(error instanceof OpsControlError){if(error.code==='not_found')return new HttpError(404,error.message);if(error.code==='invalid_state')return new HttpError(409,error.message);return new HttpError(400,error.message);}
    if (error instanceof AdminAuthError) {
      if (error.code === 'username_taken' || error.code === 'last_admin' || error.code === 'locked') return new HttpError(409, error.code);
      if (error.code === 'not_found') return new HttpError(404, error.code);
      if (error.code === 'disabled') return new HttpError(403, error.code);
      return new HttpError(400, error.code);
    }
    if(error instanceof CrossChatError){if(error.code==='character_not_found')return new HttpError(404,error.code);return new HttpError(400,error.code);}
    if(error instanceof Error&&error.message==='provider_unavailable')return new HttpError(409,error.message);
    if(error instanceof McpError){if(error.code==='denied')return new HttpError(403,error.message);if(error.code==='tool')return new HttpError(404,error.message);return new HttpError(502,error.message);}
    if(error instanceof Error&&error.message==='character revision conflict')return new HttpError(409,error.message);
    if(error instanceof Error&&error.message==='character not found')return new HttpError(404,error.message);
    return new HttpError(400, error instanceof Error ? error.message : 'bad request');
  }

  #assignableRole(principal: AdminPrincipal, value: unknown): AdminRole {
    const role = this.#role(value);
    const ranks: Record<AdminRole, number> = { viewer: 0, operator: 1, admin: 2, developer: 3 };
    if (ranks[role] > ranks[principal.role]) throw new HttpError(403, 'cannot assign higher role');
    return role;
  }

  #role(value: unknown): AdminRole {
    const role = String(value ?? '');
    if (!ROLES.has(role as AdminRole)) throw new HttpError(400, 'invalid role');
    return role as AdminRole;
  }

  #ok(value: Record<string, unknown>): ApiResult { return { status: 200, body: { ok: true, ...value } }; }

  async #static(req: IncomingMessage, res: ServerResponse, pathname: string, method: string): Promise<void> {
    // The React control center is the primary console, built into the webui
    // root. `/dashboard/` remains an alias so older bookmarks keep resolving.
    const relative = pathname === '/' || pathname === '/dashboard' || pathname === '/dashboard/'
      ? 'index.html'
      : pathname.replace(/^\/+/, '');
    // Static bundle is APP_ROOT code; DATA_DIR must not move it (a fresh
    // volume has no webui/ and the console would 404). See docs/DATA_DIR.md.
    const root = this.webuiDir;
    const file = path.resolve(root, relative);
    if (!file.startsWith(`${root}${path.sep}`) && file !== path.join(root, 'index.html')) return json(res, 403, { error: 'forbidden' });
    const serve = (data: Buffer, servedFile: string): void => {
      const type = STATIC_MIME_TYPES[path.extname(servedFile).toLowerCase()]
        ?? 'application/octet-stream';
      const charset = /^(text\/|application\/(javascript|json))/.test(type)
        ? '; charset=utf-8'
        : '';
      res.writeHead(200, { ...securityHeaders(), 'cache-control': 'no-cache', 'content-type': `${type}${charset}`, 'content-length': data.length });
      res.end(data);
    };
    try {
      serve(await fs.readFile(file), file);
    } catch {
      // Direct visit / refresh on a client route (unknown path,
      // /plugin-view/a/b, ...): hand the dashboard its index.html so its
      // own catch-all 404 page renders instead of bare JSON.
      if (isSpaFallback(method, pathname, req.headers.accept)) {
        const index = path.join(root, 'index.html');
        try {
          serve(await fs.readFile(index), index);
          return;
        } catch { /* no bundle built: fall through to the JSON 404 */ }
      }
      json(res, 404, { error: 'not found' });
    }
  }
}
