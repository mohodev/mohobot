/**
 * PluginManager - loads, isolates, and hot-swaps plugins.
 *
 * Two scan directories: the bundled `dir` (mohobot.plugins.dir, or
 * dist/plugins in the compiled runtime) and, when configured,
 * `installedDir` (<dataDir>/plugins-installed, where the admin upload
 * install lands plugins without executing them). Bundled plugins are
 * scanned first and win id conflicts: an installed copy with a bundled
 * id is ignored with a warning, even if the bundled one is denied or
 * disabled, so an upload can never shadow a bundled plugin. The
 * allow/deny lists and manifest `enabled: false` apply to both.
 *
 * Isolation contract:
 *  - every hook call is wrapped in try/catch AND a timeout
 *  - a plugin that exceeds `maxErrors` consecutive failures is disabled, not fatal
 *  - a load failure leaves the previously loaded version untouched
 *  - unloading always runs onUnload defensively and always frees the record
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EventBus } from '../core/event.js';
import type { Logger } from '../core/logger.js';
import type { Registries } from '../core/registries.js';
import type { Registry, RegisterOptions } from '../core/registry.js';
import type { EmbedCard, MohoMessage, OutboundMessage } from '../core/types.js';
import type { SessionManagerLike } from '../session/types.js';
import type { ChatTool } from '../ai/tools.js';
import type { ResolvedBotConfig } from '../config/schema.js';
import type { ScopedStorage } from '../storage/types.js';
import type {
  CommandContext,
  MessageHookResult,
  Plugin,
  PluginCommand,
  PluginContext,
  PluginHttpDispatchResult,
  PluginHttpHandler,
  PluginHttpMethod,
  PluginHttpRequest,
  PluginHttpRouteOptions,
  PluginManifest,
  PluginRecord,
  PluginSource,
} from './types.js';
import {
  sharedViewActions,
  viewPartOf,
  type ViewActionService,
} from './view-actions.js';

export interface PluginManagerOptions {
  /** Bundled plugins directory; wins id conflicts over `installedDir`. */
  dir: string;
  /**
   * Uploaded-plugins directory (`<dataDir>/plugins-installed`), scanned
   * after `dir`. Dot-prefixed entries are skipped (install staging dirs
   * live here briefly). Absent = bundled only.
   */
  installedDir?: string;
  /**
   * Compiled runtime (`node app.js`, MOHO_COMPILED=1): a `.ts`/`.mts`
   * entry is resolved to its compiled `.js`/`.mjs` sibling and fails
   * with an explicit error when none exists, instead of importing
   * TypeScript. Defaults to `process.env.MOHO_COMPILED === '1'`.
   */
  compiled?: boolean;
  logger: Logger;
  events: EventBus;
  hookTimeoutMs: number;
  maxErrors: number;
  allow: string[];
  deny: string[];
  /** Namespaced storage factory; undefined disables plugin storage. */
  storageFor?: (pluginId: string) => ScopedStorage;
  /** Outbound sender injected by the bot runtime. */
  send: (out: OutboundMessage) => Promise<void>;
  /** Resolved bot config exposed to plugins as `ctx.botConfig`. */
  botConfig: ResolvedBotConfig;
  /** Extension registries plugins may add to; entries are reaped on unload. */
  registries: Registries;
  /**
   * Optional re-feed into the live pipeline. When supplied, plugins can push a
   * synthetic message through the real pipeline (persona + session + commands).
   * Devtools `!act` uses this to inject messages as if from a real user.
   * `traces` (when present) exposes recent chat traces for diagnostics.
   */
  pipelineHandle?:
    | ((message: MohoMessage) => Promise<void>)
    | { handle(message: MohoMessage): Promise<void>; traces?(): import('../pipeline/chat-trace.js').ChatTrace[] };
  /** Optional session store, exposed read-only so plugins can inspect context (e.g. !记忆). */
  sessions?: SessionManagerLike;
  /** Lazy provider accessor. */
  getProvider?: () => import('../ai/types.js').AIProvider | undefined;
  /**
   * Cap on one HTTP extension handler producing its response (an SSE
   * handler only has to return its iterable within the cap; iteration
   * itself is bounded by the client connection). Default 30s — far above
   * the message-hook timeout, because uploads/downloads legitimately run
   * longer, and a timeout here must not abort the plugin lifecycle.
   */
  httpRouteTimeoutMs?: number;
  /**
   * View-action service plugins register handlers into. Defaults to the
   * process-wide shared service the v1 chat-view routes execute against;
   * tests inject a fresh instance for isolation.
   */
  viewActions?: ViewActionService;
  /**
   * Called after a plugin load/unload/disable changes the set of
   * plugin-registered chat tools, so the runtime can re-sync them into the
   * live ChatToolRegistry. Not called during loadAll before the runtime has
   * a registry - it syncs once itself after creating it.
   */
  onChatToolsChanged?: () => void;
}

interface LoadedHttpRoute {
  /** Normalized pattern, e.g. `/items/{id}` or `/files/*`. */
  pattern: string;
  segments: string[];
  methods: Set<PluginHttpMethod>;
  handler: PluginHttpHandler;
  description?: string;
}

const HTTP_METHODS = new Set<string>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_HTTP_ROUTES_PER_PLUGIN = 128;

/** Normalize + validate a plugin HTTP route pattern; throws on invalid. */
function normalizeHttpRoute(route: unknown): { pattern: string; segments: string[] } {
  if (typeof route !== 'string' || !route.trim()) {
    throw new Error('registerHttpRoute: route must be a non-empty string');
  }
  const trimmed = route.trim();
  if (trimmed.includes('\\') || trimmed.includes('?') || trimmed.includes('#') || /[\0-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`registerHttpRoute: invalid route ${JSON.stringify(route)}`);
  }
  const segments = trimmed.split('/').filter((segment) => segment.length > 0);
  segments.forEach((segment, index) => {
    if (segment === '.' || segment === '..') {
      throw new Error(`registerHttpRoute: invalid route segment in ${JSON.stringify(route)}`);
    }
    if (segment === '*' && index !== segments.length - 1) {
      throw new Error(`registerHttpRoute: wildcard must be the last segment in ${JSON.stringify(route)}`);
    }
    if ((segment.includes('{') || segment.includes('}')) && !/^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(segment)) {
      throw new Error(`registerHttpRoute: invalid parameter segment ${JSON.stringify(segment)}`);
    }
  });
  return { pattern: `/${segments.join('/')}`, segments };
}

/** Match request segments against a route pattern; params or undefined. */
function matchHttpRoute(
  patternSegments: string[],
  requestSegments: string[],
): Record<string, string> | undefined {
  const params: Record<string, string> = {};
  for (let i = 0; i < patternSegments.length; i += 1) {
    const segment = patternSegments[i]!;
    if (segment === '*') {
      params['*'] = requestSegments.slice(i).join('/');
      return params;
    }
    const actual = requestSegments[i];
    if (actual === undefined) return undefined;
    if (segment.startsWith('{') && segment.endsWith('}')) {
      params[segment.slice(1, -1)] = actual;
    } else if (segment !== actual) {
      return undefined;
    }
  }
  return requestSegments.length === patternSegments.length ? params : undefined;
}

interface LoadedPlugin {
  record: PluginRecord;
  plugin: Plugin;
  context: PluginContext;
  commands: Map<string, PluginCommand>;
  httpRoutes: LoadedHttpRoute[];
  chatTools: ChatTool[];
  lifecycle: { controller: AbortController; token: symbol; active: boolean };
}

const noopStorage: ScopedStorage = {
  async save() {},
  async get() {
    return undefined;
  },
  async delete() {},
  async query() {
    return [];
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class PluginManager {
  readonly #plugins = new Map<string, LoadedPlugin>();
  readonly #opts: PluginManagerOptions;
  readonly #logger: Logger;
  /** Mutable copy of the configured deny list (live enable/disable). */
  readonly #deny: Set<string>;
  readonly #compiled: boolean;
  readonly #viewActions: ViewActionService;

  constructor(options: PluginManagerOptions) {
    this.#opts = options;
    this.#logger = options.logger.child({ component: 'plugins' });
    this.#deny = new Set(options.deny);
    this.#compiled = options.compiled ?? process.env.MOHO_COMPILED === '1';
    this.#viewActions = options.viewActions ?? sharedViewActions;
  }

  /**
   * Live deny-list update behind the admin enable/disable endpoint.
   * Denying does not unload by itself; the caller unloads (disable) or
   * loads (enable) so ordering with config persistence stays explicit.
   */
  setDenied(id: string, denied: boolean): void {
    if (denied) this.#deny.add(id);
    else this.#deny.delete(id);
    this.#logger.info({ plugin: id, denied }, 'plugin deny list updated');
  }

  isDenied(id: string): boolean {
    return this.#deny.has(id);
  }

  /** View-action service this manager registers plugin handlers into. */
  get viewActions(): ViewActionService {
    return this.#viewActions;
  }

  /**
   * Load every plugin directory found under the bundled `dir`, then
   * under `installedDir` (bundled ids shadow installed copies).
   * Never throws; a missing directory is skipped, not fatal.
   */
  async loadAll(): Promise<void> {
    const bundled = await this.#scan(this.#opts.dir, false, false);
    const bundledIds = new Set(bundled);
    const installedDir = this.#opts.installedDir;
    const installed = installedDir && path.resolve(installedDir) !== path.resolve(this.#opts.dir)
      ? await this.#scan(installedDir, true, true)
      : [];

    for (const id of bundled) {
      if (this.#gate(id)) await this.#load(id, path.join(this.#opts.dir, id), 'bundled');
    }
    let shadowed = 0;
    for (const id of installed) {
      if (bundledIds.has(id)) {
        shadowed += 1;
        this.#logger.warn(
          { plugin: id, bundledDir: this.#opts.dir, installedDir },
          'installed plugin shadowed by bundled plugin with the same id; bundled wins, installed copy ignored',
        );
        continue;
      }
      if (this.#gate(id)) await this.#load(id, path.join(installedDir!, id), 'installed');
    }

    const loaded = [...this.#plugins.values()].filter((p) => p.record.state === 'loaded');
    this.#logger.info(
      {
        count: loaded.length,
        total: bundled.length + installed.length - shadowed,
        bundled: bundled.length,
        installed: installed.length - shadowed,
        shadowed,
      },
      'plugins loaded',
    );
  }

  /** Directory names under a scan root; [] when missing/unreadable. */
  async #scan(dir: string, skipDot: boolean, quietMissing: boolean): Promise<string[]> {
    try {
      const dirents = await fs.readdir(dir, { withFileTypes: true });
      return dirents
        .filter((d) => d.isDirectory() && !(skipDot && d.name.startsWith('.')))
        .map((d) => d.name)
        .sort();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // No installed directory just means nothing was ever uploaded.
        if (quietMissing) this.#logger.debug({ dir }, 'no installed plugins directory; skipping');
        else this.#logger.info({ dir }, 'no plugins directory; skipping');
      } else {
        this.#logger.error({ dir, err: String(error) }, 'failed to scan plugins directory');
      }
      return [];
    }
  }

  /** Allow/deny/id gate shared by loadAll and single load. */
  #gate(id: string): boolean {
    if (this.#deny.has(id)) {
      this.#logger.info({ plugin: id }, 'plugin denied by config');
      return false;
    }
    if (this.#opts.allow.length > 0 && !this.#opts.allow.includes(id)) {
      this.#logger.debug({ plugin: id }, 'plugin not in allow list');
      return false;
    }
    if (!id || id !== path.basename(id) || id === '.' || id === '..') {
      this.#logger.warn({ plugin: id }, 'invalid plugin id');
      return false;
    }
    return true;
  }

  /**
   * Which directory a single load/reload resolves to. Bundled wins when
   * both exist (with a warning); installed is used only when there is
   * no bundled directory with that id.
   */
  async #resolveDir(id: string): Promise<{ dir: string; source: PluginSource }> {
    const bundledDir = path.join(this.#opts.dir, id);
    const installedRoot = this.#opts.installedDir;
    if (!installedRoot || path.resolve(installedRoot) === path.resolve(this.#opts.dir)) {
      return { dir: bundledDir, source: 'bundled' };
    }
    const installedDir = path.join(installedRoot, id);
    const isDirectory = async (target: string): Promise<boolean> => {
      try {
        return (await fs.stat(target)).isDirectory();
      } catch {
        return false;
      }
    };
    const [hasBundled, hasInstalled] = await Promise.all([isDirectory(bundledDir), isDirectory(installedDir)]);
    if (hasBundled && hasInstalled) {
      this.#logger.warn(
        { plugin: id, bundledDir: this.#opts.dir, installedDir: installedRoot },
        'installed plugin shadowed by bundled plugin with the same id; bundled wins, installed copy ignored',
      );
    }
    return hasInstalled && !hasBundled
      ? { dir: installedDir, source: 'installed' }
      : { dir: bundledDir, source: 'bundled' };
  }

  /**
   * Load (or reload) a single plugin by directory name.
   * On failure the previously loaded instance stays active.
   */
  async load(id: string): Promise<boolean> {
    if (!this.#gate(id)) return false;
    const resolved = await this.#resolveDir(id);
    return this.#load(id, resolved.dir, resolved.source);
  }

  /** Load from a resolved directory; caller has passed #gate. */
  async #load(id: string, dir: string, source: PluginSource): Promise<boolean> {
    const previous = this.#plugins.get(id);

    let manifest: PluginManifest;
    try {
      manifest = await this.#readManifest(dir, id);
    } catch (error) {
      this.#fail(id, dir, error, 'manifest');
      return false;
    }

    if (manifest.enabled === false) {
      this.#logger.info({ plugin: id }, 'plugin disabled by manifest');
      if (previous) await this.unload(id);
      return false;
    }

    let entryFile = path.resolve(dir, manifest.main ?? 'index.ts');
    const relativeEntry = path.relative(dir, entryFile);
    if (relativeEntry.startsWith('..') || path.isAbsolute(relativeEntry)) {
      this.#fail(id, dir, new Error(`entry file escapes plugin directory: ${manifest.main}`), 'entry');
      return false;
    }
    // Manifests describe the source entry for development. The compiled
    // runtime (node app.js, no tsx) cannot import TypeScript, so a
    // .ts/.mts entry resolves to its compiled .js/.mjs sibling in the
    // same plugin directory — for bundled plugins that is the build
    // output under dist/plugins; an uploaded plugin must ship the
    // compiled sibling in the zip, because install never builds or
    // executes anything. With no sibling the load fails here with the
    // reason, instead of an opaque import error. The dev (tsx) runtime
    // loads the .ts source directly and only falls back to the sibling
    // when the source is absent.
    const tsExt = entryFile.endsWith('.mts')
      ? '.mts'
      : entryFile.endsWith('.ts') && !entryFile.endsWith('.d.ts')
        ? '.ts'
        : undefined;
    if (tsExt) {
      const compiledEntry = `${entryFile.slice(0, -tsExt.length)}${tsExt === '.mts' ? '.mjs' : '.js'}`;
      if (this.#compiled) {
        try {
          await fs.access(compiledEntry);
          entryFile = compiledEntry;
        } catch {
          this.#fail(
            id,
            dir,
            new Error(
              `entry ${manifest.main} is TypeScript but no compiled sibling ${path.basename(compiledEntry)} exists; ` +
                'the compiled runtime cannot load .ts entries — ship the compiled .js/.mjs next to the source ' +
                '(uploaded plugins are not built on install)',
            ),
            'entry',
          );
          return false;
        }
      } else {
        try {
          await fs.access(entryFile);
        } catch {
          entryFile = compiledEntry;
        }
      }
    }
    try {
      const [realDir, realEntry] = await Promise.all([fs.realpath(dir), fs.realpath(entryFile)]);
      const realRelative = path.relative(realDir, realEntry);
      if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
        this.#fail(id, dir, new Error(`entry file escapes plugin directory: ${manifest.main}`), 'entry');
        return false;
      }
      entryFile = realEntry;
    } catch {
      this.#fail(id, dir, new Error(`entry file not found: ${entryFile}`), 'entry');
      return false;
    }

    // Stage the new instance BEFORE tearing down the old one.
    let staged: Plugin;
    try {
      // Cache-busting query so hot reload actually re-evaluates the module.
      const url = `${pathToFileURL(entryFile).href}?v=${Date.now()}`;
      const mod = (await import(url)) as Record<string, unknown>;
      staged = await this.#instantiate(mod, id);
    } catch (error) {
      this.#fail(id, dir, error, 'import');
      this.#logger.warn({ plugin: id }, previous ? 'keeping previously loaded version' : 'plugin not loaded');
      return false;
    }

    const commands = new Map<string, PluginCommand>();
    const httpRoutes: LoadedHttpRoute[] = [];
    const chatTools: ChatTool[] = [];
    const stagedEntry: LoadedPlugin = {
      record: {
        id,
        manifest,
        state: 'loaded',
        dir,
        source,
        errors: 0,
        loadedAt: Date.now(),
      },
      plugin: staged,
      context: undefined as never,
      commands,
      httpRoutes,
      chatTools,
      lifecycle: { controller: new AbortController(), token: Symbol(id), active: true },
    };
    stagedEntry.context = this.#makeContext(id, commands, httpRoutes, chatTools, manifest, stagedEntry.lifecycle);

    try {
      await this.#withTimeout(
        Promise.resolve(staged.onLoad?.(stagedEntry.context)),
        this.#opts.hookTimeoutMs,
        `${id}.onLoad`,
        () => stagedEntry.lifecycle.controller.abort(),
      );
    } catch (error) {
      // onLoad may already have registered commands or global extensions.
      // Always reap those staged side effects before keeping the old version.
      await this.#teardown(stagedEntry);
      this.#fail(id, dir, error, 'onLoad');
      this.#logger.warn({ plugin: id }, previous ? 'keeping previously loaded version' : 'plugin not loaded');
      return false;
    }

    // New instance is healthy: retire the old one now.
    if (previous) await this.#teardown(previous);

    this.#plugins.set(id, stagedEntry);

    this.#logger.info(
      { plugin: id, version: manifest.version, commands: commands.size, httpRoutes: httpRoutes.length, source },
      'plugin loaded',
    );
    this.#opts.events.emit('plugin:loaded', { pluginId: id });
    this.#opts.onChatToolsChanged?.();
    return true;
  }

  async unload(id: string): Promise<void> {
    const entry = this.#plugins.get(id);
    if (!entry) return;
    await this.#teardown(entry);
    this.#plugins.delete(id);
    this.#logger.info({ plugin: id }, 'plugin unloaded');
    this.#opts.events.emit('plugin:unloaded', { pluginId: id });
    this.#opts.onChatToolsChanged?.();
  }

  async unloadAll(): Promise<void> {
    for (const id of [...this.#plugins.keys()]) {
      await this.unload(id);
    }
  }

  /** Disable a misbehaving plugin without removing it from the registry. */
  disable(id: string, reason: string): void {
    const entry = this.#plugins.get(id);
    if (!entry) return;
    entry.record.state = 'disabled';
    entry.record.lastError = reason;
    this.#viewActions.unregisterOwner(entry.lifecycle.token);
    this.#logger.error({ plugin: id, reason }, 'plugin disabled');
    this.#opts.events.emit('plugin:error', { pluginId: id, error: reason, phase: 'disabled' });
    this.#opts.onChatToolsChanged?.();
  }

  list(): PluginRecord[] {
    return [...this.#plugins.values()].map((p) => ({ ...p.record }));
  }

  /** All commands registered by active plugins, keyed by command name. */
  commands(): Map<string, { pluginId: string; command: PluginCommand }> {
    const out = new Map<string, { pluginId: string; command: PluginCommand }>();
    for (const entry of this.#active()) {
      for (const [name, command] of entry.commands) {
        if (!out.has(name)) out.set(name, { pluginId: entry.record.id, command });
      }
    }
    return out;
  }

  /** Chat tools registered by active plugins, for runtime registry sync. */
  chatTools(): Array<{ pluginId: string; tool: ChatTool }> {
    const out: Array<{ pluginId: string; tool: ChatTool }> = [];
    for (const entry of this.#active()) {
      for (const tool of entry.chatTools) out.push({ pluginId: entry.record.id, tool });
    }
    return out;
  }

  /** HTTP extension routes of loaded plugins (admin listing/diagnostics). */
  httpRoutes(): Array<{ pluginId: string; pattern: string; methods: PluginHttpMethod[]; description?: string }> {
    const out: Array<{ pluginId: string; pattern: string; methods: PluginHttpMethod[]; description?: string }> = [];
    for (const entry of this.#active()) {
      for (const route of entry.httpRoutes) {
        out.push({
          pluginId: entry.record.id,
          pattern: route.pattern,
          methods: [...route.methods],
          ...(route.description ? { description: route.description } : {}),
        });
      }
    }
    return out;
  }

  /**
   * Dispatch one `/api/v1/plugins/extensions/{pluginId}{path}` request to
   * the route the plugin registered via `ctx.registerHttpRoute`.
   *
   * Isolation mirrors the hook contract with HTTP-specific tuning: the
   * handler gets its own timeout (default 30s, `httpRouteTimeoutMs`) that
   * aborts only this request's signal — never the plugin lifecycle — and
   * failures count toward the same consecutive-error disable threshold as
   * hooks. Exact patterns win over `{param}` patterns, which win over a
   * trailing `*` wildcard.
   */
  async dispatchHttpRoute(
    pluginId: string,
    request: Omit<PluginHttpRequest, 'pluginId' | 'params'>,
  ): Promise<PluginHttpDispatchResult> {
    const entry = this.#plugins.get(pluginId);
    if (!entry || entry.record.state !== 'loaded' || !entry.lifecycle.active) {
      return { kind: 'plugin-not-loaded', pluginId };
    }
    const requestSegments = request.path.split('/').filter((segment) => segment.length > 0);
    const specificity = (route: LoadedHttpRoute): number => route.segments.reduce(
      (score, segment) => score + (segment === '*' ? 0 : segment.startsWith('{') ? 1 : 2),
      0,
    );
    const matches = entry.httpRoutes
      .map((route) => ({ route, params: matchHttpRoute(route.segments, requestSegments) }))
      .filter((match): match is { route: LoadedHttpRoute; params: Record<string, string> } => match.params !== undefined)
      .sort((a, b) => specificity(b.route) - specificity(a.route));
    if (matches.length === 0) {
      return {
        kind: 'route-not-found',
        pluginId,
        available: entry.httpRoutes.flatMap((route) => [...route.methods].map((m) => `${m} ${route.pattern}`)),
      };
    }
    const match = matches.find((candidate) => candidate.route.methods.has(request.method));
    if (!match) {
      const allowed = [...new Set(matches.flatMap((candidate) => [...candidate.route.methods]))];
      return { kind: 'method-not-allowed', pluginId, allowed };
    }

    const timeoutMs = this.#opts.httpRouteTimeoutMs ?? 30_000;
    const controller = new AbortController();
    const onClientAbort = (): void => controller.abort();
    if (request.signal.aborted) controller.abort();
    else request.signal.addEventListener('abort', onClientAbort, { once: true });
    let timedOut = false;
    try {
      const response = await this.#withTimeout(
        Promise.resolve(match.route.handler({
          ...request,
          pluginId,
          params: match.params,
          signal: controller.signal,
        })),
        timeoutMs,
        `${pluginId}.http ${request.method} ${match.route.pattern}`,
        () => {
          timedOut = true;
          controller.abort();
        },
      );
      if (timedOut) {
        // A cooperative handler may resolve from its abort listener;
        // the timeout outcome still wins over that late response.
        throw new Error(`${pluginId}.http ${request.method} ${match.route.pattern} timed out after ${timeoutMs}ms`);
      }
      if (!entry.lifecycle.active) {
        return { kind: 'plugin-not-loaded', pluginId };
      }
      entry.record.errors = 0;
      return { kind: 'handled', response };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      entry.record.errors += 1;
      entry.record.lastError = message;
      this.#logger.error(
        { plugin: pluginId, method: request.method, route: match.route.pattern, err: message, errors: entry.record.errors },
        'plugin HTTP route failed (isolated)',
      );
      this.#opts.events.emit('plugin:error', { pluginId, error: message, phase: 'http' });
      if (entry.record.errors >= this.#opts.maxErrors) {
        this.disable(pluginId, `exceeded ${this.#opts.maxErrors} consecutive errors`);
      }
      return { kind: 'handler-error', pluginId, message, ...(timedOut ? { timedOut: true } : {}) };
    } finally {
      request.signal.removeEventListener('abort', onClientAbort);
    }
  }

  /**
   * Run onMessage across active plugins in priority order.
   * Returns the accumulated result; a plugin returning `stop` short-circuits.
   */
  async runMessageHooks(message: MohoMessage, skip: string[] = []): Promise<MessageHookResult> {    const acc: MessageHookResult = {};
    let current = message;
    for (const entry of this.#active(skip)) {
      if (!entry.plugin.onMessage) continue;
      const result = await this.#callHook(entry, 'onMessage', () =>
        Promise.resolve(entry.plugin.onMessage!(current, entry.context)),
      );
      if (!result) continue;
      if (result.content !== undefined) {
        current = { ...current, content: result.content };
        acc.content = result.content;
      }
      if (result.reply !== undefined) acc.reply = result.reply;
      if (result.views && result.views.length > 0) {
        acc.views = [...(acc.views ?? []), ...result.views];
      }
      if (result.stop) {
        acc.stop = true;
        break;
      }
    }
    return acc;
  }

  /**
   * True when a loaded plugin declares it handles this content. Used by the
   * repeat-guard noise gate: trigger content is deliberate, never spam.
   */
  isTriggerContent(text: string, skip: string[] = []): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    for (const entry of this.#active(skip)) {
      const triggers = entry.plugin.triggers;
      if (!triggers) continue;
      for (const pattern of triggers) {
        if (typeof pattern === 'string' ? lower === pattern.toLowerCase() : pattern.test(trimmed)) return true;
      }
    }
    return false;
  }

  async runBeforeAI(
    message: MohoMessage,
    messages: { role: string; content: string }[],
    skip: string[] = [],
  ): Promise<void> {
    for (const entry of this.#active(skip)) {
      if (!entry.plugin.onBeforeAI) continue;
      await this.#callHook(entry, 'onBeforeAI', () =>
        Promise.resolve(entry.plugin.onBeforeAI!({ message, messages }, entry.context)),
      );
    }
  }

  async runAfterAI(message: MohoMessage, reply: string, skip: string[] = []): Promise<string> {
    let current = reply;
    for (const entry of this.#active(skip)) {
      if (!entry.plugin.onAfterAI) continue;
      const result = await this.#callHook(entry, 'onAfterAI', () =>
        Promise.resolve(entry.plugin.onAfterAI!({ message, reply: current }, entry.context)),
      );
      if (typeof result === 'string' && result.length > 0) current = result;
    }
    return current;
  }

  async executeCommand(name: string, ctx: CommandContext, skip: string[] = []): Promise<string | EmbedCard | void> {
    for (const entry of this.#active(skip)) {
      const command = entry.commands.get(name);
      if (!command) continue;
      return this.#callHook(entry, `command:${name}`, () => Promise.resolve(command.execute(ctx)));
    }
    return undefined;
  }

  #active(skip: string[] = []): LoadedPlugin[] {
    return [...this.#plugins.values()]
      .filter((p) => p.record.state === 'loaded' && !skip.includes(p.record.id))
      .sort((a, b) => (a.record.manifest.priority ?? 100) - (b.record.manifest.priority ?? 100));
  }

  /** The single choke point where plugin failures are contained. */
  async #callHook<T>(entry: LoadedPlugin, phase: string, fn: () => Promise<T>): Promise<T | undefined> {
    try {
      const result = await this.#withTimeout(
        fn(),
        this.#opts.hookTimeoutMs,
        `${entry.record.id}.${phase}`,
        () => entry.lifecycle.controller.abort(),
      );
      if (!entry.lifecycle.active || entry.lifecycle.controller.signal.aborted) return undefined;
      entry.record.errors = 0; // consecutive-error counter
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      entry.record.errors += 1;
      entry.record.lastError = msg;
      this.#logger.error(
        { plugin: entry.record.id, phase, err: msg, errors: entry.record.errors },
        'plugin hook failed (isolated)',
      );
      this.#opts.events.emit('plugin:error', { pluginId: entry.record.id, error: msg, phase });
      if (entry.record.errors >= this.#opts.maxErrors) {
        this.disable(entry.record.id, `exceeded ${this.#opts.maxErrors} consecutive errors`);
      }
      return undefined;
    }
  }

  async #teardown(entry: LoadedPlugin): Promise<void> {
    entry.lifecycle.active = false;
    entry.lifecycle.controller.abort();
    try {
      await this.#withTimeout(
        Promise.resolve(entry.plugin.onUnload?.(entry.context)),
        this.#opts.hookTimeoutMs,
        `${entry.record.id}.onUnload`,
        () => entry.lifecycle.controller.abort(),
      );
    } catch (error) {
      this.#logger.warn(
        { plugin: entry.record.id, err: error instanceof Error ? error.message : String(error) },
        'onUnload failed (ignored)',
      );
    }
    entry.commands.clear();
    entry.httpRoutes.length = 0;
    entry.chatTools.length = 0;
    this.#viewActions.unregisterOwner(entry.lifecycle.token);

    // Reap anything this plugin registered, otherwise a hot reload would hit
    // "already registered" on the next load and leak dead factories.
    const source = `plugin:${this.#opts.botConfig.id}:${entry.record.id}`;
    const reaped: string[] = [];
    for (const registry of Object.values(this.#opts.registries)) {
      reaped.push(...registry.unregisterSource(source));
    }
    if (reaped.length > 0) {
      this.#logger.debug({ plugin: entry.record.id, reaped }, 'unregistered plugin extensions');
    }

    entry.record.state = 'unloaded';
  }

  #makeContext(
    id: string,
    commands: Map<string, PluginCommand>,
    httpRoutes: LoadedHttpRoute[],
    chatTools: ChatTool[],
    manifest: PluginManifest,
    lifecycle: LoadedPlugin['lifecycle'],
  ): PluginContext {
    const isActive = () => lifecycle.active && !lifecycle.controller.signal.aborted;
    return {
      pluginId: id,
      lifecycle: Object.freeze({ signal: lifecycle.controller.signal, token: lifecycle.token, isActive }),
      logger: this.#logger.child({ plugin: id }),
      events: this.#opts.events,
      storage: this.#opts.storageFor?.(id) ?? noopStorage,
      send: async (out) => {
        if (!isActive()) return;
        await this.#opts.send(out);
      },
      registerCommand: (command) => {
        if (!isActive()) return;
        if (!command?.name) return;
        commands.set(command.name.toLowerCase(), command);
      },
      registerChatTool: (tool) => {
        if (!isActive()) return;
        const name = tool?.definition?.function?.name;
        if (typeof name !== 'string' || !/^[a-zA-Z0-9_]+$/.test(name)) {
          throw new Error(`registerChatTool: invalid tool name ${JSON.stringify(name)} for plugin ${id}`);
        }
        if (typeof tool.handler !== 'function') {
          throw new Error(`registerChatTool: handler must be a function (${name})`);
        }
        if (chatTools.some((existing) => existing.definition.function.name === name)) {
          throw new Error(`registerChatTool: duplicate tool ${name} for plugin ${id}`);
        }
        chatTools.push(tool);
      },
      registerHttpRoute: (route, handler, options) => {
        if (!isActive()) return;
        if (typeof handler !== 'function') {
          throw new Error('registerHttpRoute: handler must be a function');
        }
        const { pattern, segments } = normalizeHttpRoute(route);
        const methods = new Set<PluginHttpMethod>();
        for (const method of options?.methods ?? ['GET']) {
          const upper = String(method).toUpperCase();
          if (!HTTP_METHODS.has(upper)) {
            throw new Error(`registerHttpRoute: invalid method ${JSON.stringify(method)}`);
          }
          methods.add(upper as PluginHttpMethod);
        }
        if (methods.size === 0) throw new Error('registerHttpRoute: at least one method is required');
        if (httpRoutes.length >= MAX_HTTP_ROUTES_PER_PLUGIN) {
          throw new Error(`registerHttpRoute: plugin ${id} exceeds ${MAX_HTTP_ROUTES_PER_PLUGIN} HTTP routes`);
        }
        const duplicate = httpRoutes.some(
          (existing) => existing.pattern === pattern
            && [...methods].some((method) => existing.methods.has(method)),
        );
        if (duplicate) {
          throw new Error(`registerHttpRoute: duplicate route ${[...methods].join(',')} ${pattern} for plugin ${id}`);
        }
        httpRoutes.push({
          pattern,
          segments,
          methods,
          handler,
          ...(options?.description ? { description: options.description } : {}),
        });
      },
      views: {
        register: (handler) => {
          if (!isActive()) return;
          // Throws on manifest misalignment; onLoad failure isolation in
          // #load turns that into a failed (not fatal) plugin load.
          this.#viewActions.register(id, handler, {
            owner: lifecycle.token,
            botId: this.#opts.botConfig.id,
            manifestPages: (manifest.pages ?? []).map((page) => page.name),
            timeoutMs: this.#opts.hookTimeoutMs,
          });
        },
        create: async (viewName, opts) => {
          if (!isActive()) throw new Error(`plugin "${id}" is not active`);
          const declared = (manifest.pages ?? []).some((page) => page.name === viewName);
          if (!declared && !this.#viewActions.hasHandler(id, viewName, this.#opts.botConfig.id)) {
            throw new Error(
              `plugin "${id}" cannot create view "${viewName}": `
              + 'no manifest page declares it and no view handler is registered for it',
            );
          }
          const instance = await this.#viewActions.createInstance({
            pluginId: id,
            viewName,
            data: opts?.data,
            creator: opts?.creator,
            sessionId: opts?.sessionId,
            botId: this.#opts.botConfig.id,
          });
          const pageTitle = (manifest.pages ?? []).find((page) => page.name === viewName)?.title;
          return viewPartOf(instance, opts?.title ?? pageTitle);
        },
      },
      // Real settings from plugin.json "config", frozen so a plugin cannot
      // mutate what the next reload will read.
      config: Object.freeze({ ...(manifest.config ?? {}) }),
      botConfig: this.#opts.botConfig,
      // Registry proxy that stamps every entry with this plugin's id as the
      // source, so #teardown can reap them precisely on unload/reload.
      registry: this.#scopedRegistries(id, isActive),
      pipeline: this.#opts.pipelineHandle
        ? (typeof this.#opts.pipelineHandle === 'function'
            ? { handle: async (message: MohoMessage) => { if (isActive()) await (this.#opts.pipelineHandle as (m: MohoMessage) => Promise<void>)(message); } }
            : { handle: (this.#opts.pipelineHandle as { handle(m: MohoMessage): Promise<void> }).handle.bind(this.#opts.pipelineHandle),
                traces: () => isActive() ? ((this.#opts.pipelineHandle as { traces?(): import('../pipeline/chat-trace.js').ChatTrace[] }).traces?.() ?? []) : [] })
        : undefined,
      sessions: isActive() ? this.#opts.sessions : undefined,
      getProvider: () => isActive() ? this.#opts.getProvider?.() : undefined,
    };
  }

  /** Registries whose `register` calls are auto-tagged with the plugin id. */
  #scopedRegistries(id: string, isActive: () => boolean): Registries {
    const source = `plugin:${this.#opts.botConfig.id}:${id}`;
    const wrap = <T>(registry: Registry<T>): Registry<T> =>
      new Proxy(registry, {
        get(target, prop, receiver) {
          if (prop === 'register') {
            return (name: string, factory: T, options: RegisterOptions = {}) => {
              if (isActive()) target.register(name, factory, { ...options, source });
              return target;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

    return {
      providers: wrap(this.#opts.registries.providers),
      gateways: wrap(this.#opts.registries.gateways),
      storages: wrap(this.#opts.registries.storages),
      memories: wrap(this.#opts.registries.memories),
    };
  }

  async #readManifest(dir: string, id: string): Promise<PluginManifest> {
    const manifestPath = path.join(dir, 'plugin.json');
    let raw: string;
    try {
      raw = await fs.readFile(manifestPath, 'utf8');
    } catch {
      // Manifest is optional; synthesize a minimal one.
      return { name: id, version: '0.0.0', main: 'index.ts' };
    }
    const parsed = JSON.parse(raw) as Partial<PluginManifest> & Record<string, unknown>;
    if (parsed.name && parsed.name !== id) {
      this.#logger.warn({ plugin: id, declared: parsed.name }, 'manifest name differs from directory; using directory');
    }
    return {
      name: id,
      version: typeof parsed.version === 'string' ? parsed.version : '0.0.0',
      description: typeof parsed.description === 'string' ? parsed.description : undefined,
      author: typeof parsed.author === 'string' ? parsed.author : undefined,
      main: typeof parsed.main === 'string' ? parsed.main : 'index.ts',
      enabled: parsed.enabled !== false,
      priority: typeof parsed.priority === 'number' ? parsed.priority : 100,
      config: isRecord(parsed.config) ? { ...parsed.config } : {},
      pages: Array.isArray(parsed.pages)
        ? parsed.pages.flatMap((page) => {
            if (typeof page === 'string' && page) return [{ name: page }];
            if (isRecord(page) && typeof page.name === 'string' && page.name) {
              return [{ name: page.name, ...(typeof page.title === 'string' ? { title: page.title } : {}) }];
            }
            return [];
          })
        : undefined,
    };
  }

  async #instantiate(mod: Record<string, unknown>, id: string): Promise<Plugin> {
    const candidate = (mod.default ?? mod.plugin) as unknown;
    if (typeof candidate === 'function') {
      const built = await (candidate as () => Plugin | Promise<Plugin>)();
      if (!built || typeof built !== 'object') throw new Error(`plugin "${id}" factory returned no object`);
      return built;
    }
    if (candidate && typeof candidate === 'object') return candidate as Plugin;
    throw new Error(`plugin "${id}" has no default export (expected Plugin or factory)`);
  }

  #fail(id: string, dir: string, error: unknown, phase: string): void {
    const msg = error instanceof Error ? error.message : String(error);
    const existing = this.#plugins.get(id);
    if (existing) {
      existing.record.lastError = msg;
      existing.record.errors += 1;
    }
    this.#logger.error({ plugin: id, dir, phase, err: msg }, 'plugin load failed');
    this.#opts.events.emit('plugin:error', { pluginId: id, error: msg, phase });
  }

  async #withTimeout<T>(promise: Promise<T>, ms: number, label: string, onTimeout?: () => void): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            onTimeout?.();
            reject(new Error(`${label} timed out after ${ms}ms`));
          }, ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
