/**
 * Plugin contract.
 *
 * Plugins are loaded from the bundled plugins directory
 * (./plugins/<id>/index.ts, or dist/plugins in the compiled runtime) and
 * from the uploaded-plugins directory (<dataDir>/plugins-installed/<id>/).
 * Bundled ids win on conflict. A plugin may NEVER take the runtime down:
 * every hook call is timeout-guarded and error-isolated by the
 * PluginManager, which disables a repeatedly failing plugin.
 */

import type { EventBus } from '../core/event.js';
import type { Logger } from '../core/logger.js';
import type { Registries } from '../core/registries.js';
import type { ChatViewPart, EmbedCard, MohoMessage, OutboundMessage } from '../core/types.js';
import type { PluginViewHandler, ViewData } from './view-actions.js';

export type {
  PluginViewHandler,
  ViewActionContext,
  ViewActionPrincipal,
  ViewActionResult,
  ViewData,
} from './view-actions.js';
import type { SessionManagerLike } from '../session/types.js';
import type { AIProvider } from '../ai/types.js';
import type { ChatTool } from '../ai/tools.js';
import type { ResolvedBotConfig } from '../config/schema.js';
import type { ScopedStorage } from '../storage/types.js';

export interface PluginManifest {
  /** Unique id; must match the directory name. */
  name: string;
  version: string;
  description?: string;
  author?: string;
  /** Entry file relative to the plugin dir. Default: index.ts */
  main?: string;
  enabled?: boolean;
  /** Lower runs first. Default 100. */
  priority?: number;
  /** Arbitrary plugin settings, surfaced as `ctx.config`. */
  config?: Record<string, unknown>;
  /**
   * Static dashboard pages shipped as `pages/<name>/index.html` (or
   * `views/<name>/index.html`) inside the plugin directory. Declaring a
   * page here only supplies its title; discovery is by directory scan.
   */
  pages?: Array<{ name: string; title?: string }>;
}

export interface PluginCommand {
  name: string;
  description?: string;
  /** Return a string to reply, or void to stay silent. */
  execute(ctx: CommandContext): Promise<string | EmbedCard | void> | string | EmbedCard | void;
}

export interface CommandContext {
  message: MohoMessage;
  args: string[];
  raw: string;
  reply(content: string | EmbedCard): Promise<void>;
}

/** HTTP methods a plugin extension route may serve (AstrBot web-API parity). */
export type PluginHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * One HTTP request dispatched to a plugin-registered extension route
 * (`/api/v1/plugins/extensions/{plugin_id}/{route}`).
 *
 * Credential headers (authorization, cookie, confirmation nonce, api keys)
 * are stripped before dispatch: a plugin never receives the admin session.
 * `body` is the framework-parsed body: a JSON value, a multipart
 * `{ fields, files }` object, a raw `Buffer`, or `{}` when absent.
 */
export interface PluginHttpRequest {
  pluginId: string;
  method: PluginHttpMethod;
  /** Sub-path after the plugin id, leading slash, e.g. `/items/42`. */
  path: string;
  /** `{name}` captures plus `*` for a trailing wildcard capture. */
  params: Record<string, string>;
  query: URLSearchParams;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  /** Authenticated dashboard principal (id + role only, never a token). */
  principal?: { id: string; role: string };
  /** Aborts on client disconnect or dispatch timeout. */
  signal: AbortSignal;
}

/**
 * Explicit HTTP response a plugin handler may return. A bare return value
 * (object/array/string/number/boolean/null) is wrapped in the standard
 * `{ status: 'ok', data }` envelope instead; a returned envelope
 * (`{ status: 'ok' | 'error', ... }`) passes through unchanged; a
 * `Uint8Array` body is served raw (download); an async iterable is served
 * as server-sent events.
 */
export interface PluginHttpResponse {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Convenience for `headers['content-type']`. */
  contentType?: string;
}

export type PluginHttpHandler = (
  request: PluginHttpRequest,
) => unknown | PluginHttpResponse | Promise<unknown | PluginHttpResponse>;

export interface PluginHttpRouteOptions {
  /** Methods served; default `['GET']`. */
  methods?: PluginHttpMethod[];
  description?: string;
}

/** Outcome of dispatching one extension request to a plugin manager. */
export type PluginHttpDispatchResult =
  | { kind: 'handled'; response: unknown }
  | { kind: 'plugin-not-loaded'; pluginId: string }
  | { kind: 'route-not-found'; pluginId: string; available: string[] }
  | { kind: 'method-not-allowed'; pluginId: string; allowed: PluginHttpMethod[] }
  | { kind: 'handler-error'; pluginId: string; message: string; timedOut?: boolean };

/** Everything a plugin is allowed to touch. No raw discord.js, no raw DB. */
export interface PluginContext {
  readonly pluginId: string;
  readonly lifecycle: PluginLifecycle;
  readonly logger: Logger;
  readonly events: EventBus;
  /** Storage namespaced to this plugin. */
  readonly storage: ScopedStorage;
  /** Send a message through the owning bot's gateway. */
  send(out: OutboundMessage): Promise<void>;
  /** Register a text command (prefix handled by the pipeline). */
  registerCommand(command: PluginCommand): void;
  /**
   * Register an LLM chat tool (function calling) offered to tool-capable
   * providers in the reply path when ai.tools is enabled. Reaped on
   * unload/reload/disable exactly like commands; duplicate or invalid tool
   * names throw, failing the load explicitly. The runtime stamps a
   * `plugin:<id>:<name>` policyKey when the tool does not carry one, so the
   * commands/tools governance policy can disable it like any builtin.
   */
  registerChatTool(tool: ChatTool): void;
  /**
   * Register an HTTP extension route served under
   * `/api/v1/plugins/extensions/{pluginId}{route}` (AstrBot
   * `register_web_api` parity; plugin dashboard pages reach it through
   * the page bridge `apiGet`/`apiPost`/`upload`/`download`/`subscribeSse`).
   *
   * `route` is a sub-path such as `/items`, `/items/{id}` (single-segment
   * capture) or `/files/*` (trailing wildcard capture as `params['*']`).
   * Registration is only effective while the plugin is loaded: routes are
   * reaped on unload/reload/disable exactly like commands. Invalid or
   * duplicate routes throw, failing the load explicitly.
   */
  registerHttpRoute(route: string, handler: PluginHttpHandler, options?: PluginHttpRouteOptions): void;
  /**
   * Plugin view cards (AstrBot chat views). `register` installs the
   * action handler for a view this plugin ships as
   * `pages/<name>/index.html` (manifest `pages` declarations are
   * alignment-checked); handlers are reaped on unload/disable.
   * `create` mints a stateful instance and returns the chat part to
   * return from `onMessage` (`{ views: [part] }`) or send directly.
   */
  readonly views: {
    register(handler: PluginViewHandler): void;
    create(
      viewName: string,
      opts?: { data?: ViewData; creator?: string; sessionId?: string; title?: string },
    ): Promise<ChatViewPart>;
  };
  /** Read-only view of plugin config from plugin.json "config" key. */
  readonly config: Record<string, unknown>;
  /** Resolved config of the bot this plugin is running under (secrets stripped). */
  readonly botConfig: ResolvedBotConfig;
  /**
   * The runtime extension points.
   *
   * This is how a plugin adds a new AI provider, chat gateway, storage driver
   * or memory adapter WITHOUT any change to src/. Entries registered here are
   * automatically unregistered when the plugin unloads.
   *
   *   ctx.registry.providers.register('anthropic', factory);
   *   ctx.registry.gateways.register('telegram', factory);
   *   ctx.registry.memories.register('vector', factory);
   */
  /** Registry proxy that stamps every entry with this plugin's id as the
   * source, so #teardown can reap them precisely on unload/reload. */
  readonly registry: Registries;

  /**
   * Optional handle into the live message pipeline. When present a plugin can
   * re-feed a synthetic message through the REAL pipeline (persona prompt,
   * session memory, command routing) - used by devtools `!act` to let a
   * developer inject messages as if they came from a real user.
   */
  pipeline?: {
    handle(message: MohoMessage): Promise<void>;
    /** Recent chat traces (newest first), when the runtime exposes them. */
    traces?(): import('../pipeline/chat-trace.js').ChatTrace[];
  };
  /**
   * Optional read-only handle to the live session store. When present a plugin
   * can inspect the current session (e.g. devtools `!记忆`) and reuse the
   * pipeline's own clear path. Plugins must not bypass session semantics.
   */
  readonly sessions?: SessionManagerLike;
  /** Lazy access to the live AI provider (available after boot). */
  readonly getProvider?: () => AIProvider | undefined;
}

export interface PluginLifecycle {
  readonly signal: AbortSignal;
  readonly token: symbol;
  isActive(): boolean;
}

/**
 * Result of onMessage. Returning nothing means "no opinion".
 *  - stop: true      -> pipeline halts, AI is not called
 *  - content         -> replaces the message content for downstream stages
 *  - reply           -> send this text back immediately
 */
export interface MessageHookResult {
  stop?: boolean;
  content?: string;
  reply?: string;
  /** View cards to emit into the chat after `reply` (webchat renders them). */
  views?: ChatViewPart[];
}

export interface Plugin {
  readonly name: string;
  /**
   * Content this plugin will handle, exempt from the repeat-guard noise gate.
   * Exact strings match case-insensitively after trimming; regexes test raw.
   * Declare what onMessage actually answers (e.g. divination keywords, meme
   * triggers, link patterns) so deliberate repeats keep working - the guard
   * exists for runaway clients and bot echo loops, not for users pressing a
   * working button three times.
   */
  readonly triggers?: ReadonlyArray<string | RegExp>;
  onLoad?(ctx: PluginContext): void | Promise<void>;
  onUnload?(ctx?: PluginContext): void | Promise<void>;
  onMessage?(message: MohoMessage, ctx: PluginContext): MessageHookResult | void | Promise<MessageHookResult | void>;
  /** Called just before the AI request; may mutate the prompt array in place. */
  onBeforeAI?(input: { message: MohoMessage; messages: { role: string; content: string }[] }, ctx: PluginContext):
    | void
    | Promise<void>;
  /** Called with the AI reply; return a string to rewrite it. */
  onAfterAI?(input: { message: MohoMessage; reply: string }, ctx: PluginContext):
    | string
    | void
    | Promise<string | void>;
}

export type PluginState = 'loaded' | 'disabled' | 'failed' | 'unloaded';

/** Where a plugin was loaded from: the repo tree, or an uploaded install. */
export type PluginSource = 'bundled' | 'installed';

export interface PluginRecord {
  id: string;
  manifest: PluginManifest;
  state: PluginState;
  dir: string;
  source: PluginSource;
  errors: number;
  lastError?: string;
  loadedAt?: number;
}

/** A plugin module must default-export a Plugin or a factory returning one. */
export type PluginModule =
  | { default: Plugin }
  | { default: () => Plugin | Promise<Plugin> }
  | { plugin: Plugin };
