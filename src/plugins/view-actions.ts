/**
 * Plugin view-action subsystem: handler registry + view-instance store +
 * action receipts.
 *
 * This is the execution backend behind the AstrBot chat-view routes
 * (`POST /api/v1/chat/views/{view_id}/actions` and its outcome read).
 * A plugin registers a handler for a view it ships (`ctx.views.register`),
 * mints stateful card instances (`ctx.views.create`, surfaced to the chat
 * pipeline as `type: 'view'` parts), and the dashboard bridge SDK posts
 * actions against an instance id with `expected_revision` for optimistic
 * concurrency. Every executed action advances the instance revision and
 * leaves a receipt keyed by `interaction_id`, so a lost response can be
 * read back instead of re-executed (replays return the stored receipt).
 *
 * Isolation: handler calls are timeout-guarded and exception-isolated;
 * a throwing/timing-out handler produces an error receipt and leaves the
 * instance revision untouched. The handler receives only the acting
 * principal's id/role — never an admin token, permission set, or any
 * other control-plane context; the permission/confirmation gate stays in
 * the v1 route layer.
 *
 * Persistence: instances and receipts are written through to the shared
 * SQLite-backed KV storage when one is attached (`attachStorage`, wired
 * by BotRuntime/AdminServer deps); without storage the service is
 * process-local memory only. Actions on one instance are serialized by
 * an in-process mutex; MohoBot is a single-process app, so no
 * cross-process locking is attempted.
 */

import crypto from 'node:crypto';
import type { ChatViewPart } from '../core/types.js';

/** View names share the static-page name discipline (plugin-install). */
export const VIEW_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Cap on the JSON `data` payload a bridge action may carry. */
export const MAX_VIEW_ACTION_DATA_BYTES = 64 * 1024;
/** Cap on the JSON state a handler may return / an instance may hold. */
export const MAX_VIEW_STATE_BYTES = 256 * 1024;
/** Receipts stay readable for outcome lookups this long. */
export const VIEW_RECEIPT_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_VIEW_ACTION_TIMEOUT_MS = 10_000;

export type ViewData = Record<string, unknown>;

/** Acting user as seen by a view handler. Id/role only, by design. */
export interface ViewActionPrincipal {
  id: string;
  role?: string;
}

export interface ViewActionContext {
  pluginId: string;
  viewName: string;
  viewId: string;
  actionId: string;
  interactionId: string;
  /** Payload sent by the bridge SDK (`data` in the POST body). */
  data: ViewData;
  /** Current instance state (a copy; mutating it has no effect). */
  state: ViewData;
  /** Revision the action was accepted against. */
  revision: number;
  principal?: ViewActionPrincipal;
  /** Aborted when the action times out. */
  signal: AbortSignal;
}

/** Return `{ data }` to replace instance state; return void to keep it. */
export interface ViewActionResult {
  data?: ViewData;
}

export interface PluginViewHandler {
  /** View name; must match a `pages/<name>` (or `views/<name>`) page. */
  name: string;
  title?: string;
  onAction(
    ctx: ViewActionContext,
  ): Promise<ViewActionResult | void> | ViewActionResult | void;
}

export interface ViewInstance {
  id: string;
  pluginId: string;
  viewName: string;
  data: ViewData;
  revision: number;
  /** Who/what minted the card (chat user id, principal id, ...). */
  creator?: string;
  /** Chat session the card belongs to, when known. */
  sessionId?: string;
  botId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ViewReceipt {
  viewId: string;
  interactionId: string;
  actionId: string;
  status: 'ok' | 'error';
  snapshot: { data: ViewData; revision: number };
  error: { code: string; message: string } | null;
  principalId?: string;
  createdAt: number;
}

export type ViewActionOutcome =
  | { kind: 'ok'; receipt: ViewReceipt; replayed: boolean }
  | { kind: 'handler_error'; receipt: ViewReceipt; replayed: boolean }
  | { kind: 'conflict'; snapshot: { data: ViewData; revision: number } }
  | { kind: 'not_found' }
  | { kind: 'no_handler'; instance: ViewInstance };

/** Minimal KV surface (the shared SQLite Storage satisfies it). */
export interface ViewKvStorage {
  get<T>(key: string): Promise<T | undefined>;
  save<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

interface RegisteredHandler {
  pluginId: string;
  botId?: string;
  owner: symbol;
  handler: PluginViewHandler;
  timeoutMs: number;
}

export class ViewDataError extends Error {
  readonly code = 'VIEW_DATA_INVALID';
}

/**
 * Validate + deep-clone a JSON state/payload object. Rejects non-objects,
 * arrays, circular graphs, non-JSON values, and oversize payloads so a
 * handler (or a bridge client) cannot park unbounded/non-serializable
 * state in the instance store.
 */
export function cloneViewData(value: unknown, maxBytes: number, label: string): ViewData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ViewDataError(`${label} must be a JSON object`);
  }
  const seen = new Set<object>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > 32) throw new ViewDataError(`${label} is nested too deeply`);
    if (node === null) return;
    const kind = typeof node;
    if (kind === 'string' || kind === 'boolean') return;
    if (kind === 'number') {
      if (!Number.isFinite(node as number)) throw new ViewDataError(`${label} contains a non-finite number`);
      return;
    }
    if (kind !== 'object') throw new ViewDataError(`${label} contains a non-JSON value (${kind})`);
    if (seen.has(node as object)) throw new ViewDataError(`${label} is circular`);
    seen.add(node as object);
    const children = Array.isArray(node) ? node : Object.values(node as ViewData);
    for (const child of children) walk(child, depth + 1);
    seen.delete(node as object);
  };
  walk(value, 0);
  const json = JSON.stringify(value);
  if (json.length > maxBytes) {
    throw new ViewDataError(`${label} exceeds ${maxBytes} bytes (${json.length})`);
  }
  return JSON.parse(json) as ViewData;
}

function instanceKey(id: string): string {
  return `view-instance:${id}`;
}
function receiptKey(viewId: string, interactionId: string): string {
  return `view-receipt:${viewId}:${interactionId}`;
}

export class ViewActionService {
  readonly #handlers = new Map<string, RegisteredHandler>();
  readonly #instances = new Map<string, ViewInstance>();
  readonly #receipts = new Map<string, ViewReceipt>();
  readonly #locks = new Map<string, Promise<unknown>>();
  #storage: ViewKvStorage | undefined;

  /**
   * Attach durable KV storage (idempotent; first attach wins so a second
   * bot/admin wiring cannot silently swap the store under live cards).
   * In-memory instances/receipts minted before attach are flushed.
   */
  attachStorage(storage: ViewKvStorage | undefined): void {
    if (!storage || this.#storage) return;
    if (typeof storage.get !== 'function' || typeof storage.save !== 'function') return;
    this.#storage = storage;
    for (const instance of this.#instances.values()) {
      void storage.save(instanceKey(instance.id), instance).catch(() => {});
    }
    for (const receipt of this.#receipts.values()) {
      void storage
        .save(receiptKey(receipt.viewId, receipt.interactionId), receipt, VIEW_RECEIPT_TTL_SECONDS)
        .catch(() => {});
    }
  }

  get hasStorage(): boolean {
    return this.#storage !== undefined;
  }

  /**
   * Register a plugin's view handler. When the manifest declares pages,
   * the handler name must align with one of them — a handler for an
   * undeclared view could never render (no static page), so it is
   * rejected loudly at load time instead of failing per action.
   */
  register(
    pluginId: string,
    handler: PluginViewHandler,
    opts: {
      owner: symbol;
      botId?: string;
      manifestPages?: string[];
      timeoutMs?: number;
    },
  ): void {
    if (!handler || typeof handler.onAction !== 'function') {
      throw new Error(`plugin "${pluginId}" view handler must provide onAction()`);
    }
    if (!VIEW_NAME_RE.test(handler.name ?? '')) {
      throw new Error(`plugin "${pluginId}" view handler has invalid view name: ${handler.name}`);
    }
    const pages = opts.manifestPages ?? [];
    if (pages.length > 0 && !pages.includes(handler.name)) {
      throw new Error(
        `plugin "${pluginId}" registered a handler for view "${handler.name}" `
        + `but its manifest pages declare only: ${pages.join(', ')}`,
      );
    }
    this.#handlers.set(this.#handlerKey(opts.botId, pluginId, handler.name), {
      pluginId,
      botId: opts.botId,
      owner: opts.owner,
      handler,
      timeoutMs: opts.timeoutMs ?? DEFAULT_VIEW_ACTION_TIMEOUT_MS,
    });
  }

  /** Reap every handler owned by one plugin lifecycle (unload/disable). */
  unregisterOwner(owner: symbol): number {
    let removed = 0;
    for (const [key, entry] of this.#handlers) {
      if (entry.owner === owner) {
        this.#handlers.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  hasHandler(pluginId: string, viewName: string, botId?: string): boolean {
    return this.#findHandler(pluginId, viewName, botId) !== undefined;
  }

  #handlerKey(botId: string | undefined, pluginId: string, viewName: string): string {
    return `${botId ?? ''}:${pluginId}:${viewName}`;
  }

  #findHandler(
    pluginId: string,
    viewName: string,
    botId?: string,
  ): RegisteredHandler | undefined {
    const exact = this.#handlers.get(this.#handlerKey(botId, pluginId, viewName));
    if (exact) return exact;
    // Same plugin may run under several bots; any live registration can
    // serve the action (instances record their bot, preferred above).
    for (const entry of this.#handlers.values()) {
      if (entry.pluginId === pluginId && entry.handler.name === viewName) return entry;
    }
    return undefined;
  }

  /** Mint a stateful view instance (a chat card). */
  async createInstance(input: {
    pluginId: string;
    viewName: string;
    data?: ViewData;
    creator?: string;
    sessionId?: string;
    botId?: string;
    /** Deterministic id (page-addressed singleton); default random. */
    id?: string;
    /** Initial revision (page singletons start at the html revision). */
    revision?: number;
  }): Promise<ViewInstance> {
    if (!VIEW_NAME_RE.test(input.viewName)) {
      throw new Error(`invalid view name: ${input.viewName}`);
    }
    const now = Date.now();
    const instance: ViewInstance = {
      id: input.id ?? `view-${crypto.randomUUID()}`,
      pluginId: input.pluginId,
      viewName: input.viewName,
      data: cloneViewData(input.data ?? {}, MAX_VIEW_STATE_BYTES, 'view data'),
      revision: input.revision ?? 1,
      ...(input.creator ? { creator: input.creator } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.#instances.set(instance.id, instance);
    await this.#persistInstance(instance);
    return instance;
  }

  async getInstance(id: string): Promise<ViewInstance | undefined> {
    const cached = this.#instances.get(id);
    if (cached) return cached;
    if (!this.#storage) return undefined;
    try {
      const stored = await this.#storage.get<ViewInstance>(instanceKey(id));
      if (stored && stored.id === id) {
        this.#instances.set(id, stored);
        return stored;
      }
    } catch {
      // A storage read failure must not fabricate an instance.
    }
    return undefined;
  }

  async getReceipt(viewId: string, interactionId: string): Promise<ViewReceipt | undefined> {
    const key = receiptKey(viewId, interactionId);
    const cached = this.#receipts.get(key);
    if (cached) return cached;
    if (!this.#storage) return undefined;
    try {
      const stored = await this.#storage.get<ViewReceipt>(key);
      if (stored && stored.viewId === viewId && stored.interactionId === interactionId) {
        this.#receipts.set(key, stored);
        return stored;
      }
    } catch {
      // See getInstance.
    }
    return undefined;
  }

  /**
   * Execute one bridge action against an instance. Serialized per
   * instance; an already-recorded interaction replays its receipt
   * instead of executing twice.
   */
  async executeAction(input: {
    viewId: string;
    actionId: string;
    interactionId: string;
    expectedRevision: number;
    data: ViewData;
    principal?: ViewActionPrincipal;
  }): Promise<ViewActionOutcome> {
    return this.#withLock(input.viewId, async () => {
      const existing = await this.getReceipt(input.viewId, input.interactionId);
      if (existing) {
        return existing.status === 'ok'
          ? { kind: 'ok' as const, receipt: existing, replayed: true }
          : { kind: 'handler_error' as const, receipt: existing, replayed: true };
      }
      const instance = await this.getInstance(input.viewId);
      if (!instance) return { kind: 'not_found' as const };
      if (input.expectedRevision !== instance.revision) {
        return {
          kind: 'conflict' as const,
          snapshot: {
            data: cloneViewData(instance.data, MAX_VIEW_STATE_BYTES, 'view data'),
            revision: instance.revision,
          },
        };
      }
      const registered = this.#findHandler(instance.pluginId, instance.viewName, instance.botId);
      if (!registered) return { kind: 'no_handler' as const, instance };

      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      let result: ViewActionResult | void;
      try {
        result = await Promise.race([
          Promise.resolve(registered.handler.onAction({
            pluginId: instance.pluginId,
            viewName: instance.viewName,
            viewId: instance.id,
            actionId: input.actionId,
            interactionId: input.interactionId,
            data: cloneViewData(input.data, MAX_VIEW_ACTION_DATA_BYTES, 'action data'),
            state: cloneViewData(instance.data, MAX_VIEW_STATE_BYTES, 'view data'),
            revision: instance.revision,
            ...(input.principal ? { principal: { ...input.principal } } : {}),
            signal: controller.signal,
          })),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error(`view action timed out after ${registered.timeoutMs}ms`));
            }, registered.timeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch (error) {
        const timedOut = controller.signal.aborted;
        const receipt = await this.#recordReceipt({
          viewId: instance.id,
          interactionId: input.interactionId,
          actionId: input.actionId,
          status: 'error',
          snapshot: { data: instance.data, revision: instance.revision },
          error: {
            code: timedOut ? 'VIEW_ACTION_TIMEOUT' : 'VIEW_ACTION_FAILED',
            message: (error instanceof Error ? error.message : String(error)).slice(0, 500),
          },
          ...(input.principal ? { principalId: input.principal.id } : {}),
          createdAt: Date.now(),
        });
        return { kind: 'handler_error' as const, receipt, replayed: false };
      } finally {
        if (timer) clearTimeout(timer);
      }

      let nextData = instance.data;
      if (result && result.data !== undefined) {
        try {
          nextData = cloneViewData(result.data, MAX_VIEW_STATE_BYTES, 'view data');
        } catch (error) {
          const receipt = await this.#recordReceipt({
            viewId: instance.id,
            interactionId: input.interactionId,
            actionId: input.actionId,
            status: 'error',
            snapshot: { data: instance.data, revision: instance.revision },
            error: {
              code: 'VIEW_ACTION_FAILED',
              message: (error instanceof Error ? error.message : String(error)).slice(0, 500),
            },
            ...(input.principal ? { principalId: input.principal.id } : {}),
            createdAt: Date.now(),
          });
          return { kind: 'handler_error' as const, receipt, replayed: false };
        }
      }
      instance.data = nextData;
      instance.revision += 1;
      instance.updatedAt = Date.now();
      await this.#persistInstance(instance);
      const receipt = await this.#recordReceipt({
        viewId: instance.id,
        interactionId: input.interactionId,
        actionId: input.actionId,
        status: 'ok',
        snapshot: { data: instance.data, revision: instance.revision },
        error: null,
        ...(input.principal ? { principalId: input.principal.id } : {}),
        createdAt: Date.now(),
      });
      return { kind: 'ok' as const, receipt, replayed: false };
    });
  }

  async #recordReceipt(receipt: ViewReceipt): Promise<ViewReceipt> {
    const stored: ViewReceipt = {
      ...receipt,
      snapshot: {
        data: cloneViewData(receipt.snapshot.data, MAX_VIEW_STATE_BYTES, 'view data'),
        revision: receipt.snapshot.revision,
      },
    };
    this.#receipts.set(receiptKey(stored.viewId, stored.interactionId), stored);
    if (this.#storage) {
      try {
        await this.#storage.save(
          receiptKey(stored.viewId, stored.interactionId),
          stored,
          VIEW_RECEIPT_TTL_SECONDS,
        );
      } catch {
        // Receipt stays readable from memory for this process.
      }
    }
    return stored;
  }

  async #persistInstance(instance: ViewInstance): Promise<void> {
    if (!this.#storage) return;
    try {
      await this.#storage.save(instanceKey(instance.id), instance);
    } catch {
      // Instance stays live in memory; persistence is best-effort here
      // because the action already executed against it.
    }
  }

  async #withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(fn);
    this.#locks.set(key, current);
    try {
      return await current;
    } finally {
      if (this.#locks.get(key) === current) this.#locks.delete(key);
    }
  }
}

/**
 * Process-wide service shared by every bot's PluginManager and the v1
 * chat-view routes. Tests inject a fresh ViewActionService instead.
 */
export const sharedViewActions = new ViewActionService();

/** Chat message part shape the dashboard PluginViewCard consumes. */
export function viewPartOf(instance: ViewInstance, title?: string): ChatViewPart {
  return {
    type: 'view',
    id: instance.id,
    plugin_name: instance.pluginId,
    name: instance.viewName,
    ...(title ? { title } : {}),
    target: 'chat_message',
    data: instance.data,
    revision: instance.revision,
    view_metadata: {
      name: instance.viewName,
      title: title ?? instance.viewName,
      description: '',
    },
  };
}
