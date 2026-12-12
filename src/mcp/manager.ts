/**
 * Config-driven MCP multi-server manager.
 *
 * Owns exactly one `McpClient` per configured server, chosen by the
 * `transport` field (`stdio` command or `http` url). Every client shares ONE
 * `McpAuditLog`, so the merged call history is the manager's `audit()` and a
 * denied call is visible no matter which server it targeted.
 *
 * Failure isolation is the point: a server that cannot be spawned, handshaked
 * or listed never throws out of `start()` - it is recorded in that server's
 * `McpServerStatus.error` and every other server keeps working.
 *
 * `reconcile()` is the live counterpart of the boot-time `start()`: the admin
 * MCP domain persists a new server list, then reconciles the running manager
 * against it - added/changed servers get a fresh client connection, removed
 * or disabled servers have their transport closed (stdio children are
 * killed by the transport), unchanged healthy servers keep their connection.
 * Per-server results are reported honestly (`applied: false` + error when a
 * connect/probe fails); the persisted config is never silently pretended to
 * be live. Config values (env/headers/command) are never logged here, only
 * server ids, tool counts and transport error messages.
 *
 * The real Stdio/Http transports are built by a small factory seam so tests
 * can inject an in-memory fake (`transportFactory`).
 */

import type { Logger } from '../core/logger.js';
import { McpAuditLog, type McpAuditEntry } from './audit.js';
import { McpClient } from './client.js';
import { McpToolPolicy, defaultPolicy, type McpToolRule } from './permissions.js';
import { HttpTransport, StdioTransport } from './transport.js';
import {
  McpError,
  type McpCallResult,
  type McpCaller,
  type McpTool,
  type McpTransport,
} from './types.js';

export interface McpServerConfig {
  id: string;
  enabled?: boolean;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** Per-server tool rules; omitted means `defaultPolicy` (fail closed). */
  policy?: McpToolRule[];
}

export interface McpServerStatus {
  id: string;
  transport: string;
  initialized: boolean;
  toolCount: number;
  error?: string;
}

/** A tool as exposed by the manager: which server owns it and what it is called. */
export interface McpToolRef {
  server: string;
  name: string;
  description?: string;
  /** JSON schema for the tool arguments, as advertised by the server. */
  inputSchema?: Record<string, unknown>;
}

/** Builds the transport for one server; overridable for tests. */
export type McpTransportFactory = (config: McpServerConfig) => McpTransport;

/** Outcome of live-applying one server config in `reconcile()`. */
export interface McpServerApplyResult {
  id: string;
  /** True when the runtime now matches the desired config for this server. */
  applied: boolean;
  connected: boolean;
  /** Tool names now cached for this server (empty when disconnected). */
  tools: string[];
  /** True when the server was removed from the runtime (delete/rename). */
  removed?: boolean;
  error?: string;
}

/** Outcome of one `reconcile()` over the whole desired server list. */
export interface McpApplyResult {
  applied: boolean;
  servers: McpServerApplyResult[];
}

/** Per-bot tool-registry refresh outcome, fanned out by the host. */
export interface McpBotRefreshResult {
  botId: string;
  /** False when the bot is not running (it picks tools up on next start). */
  refreshed: boolean;
  error?: string;
}

/** Full live-apply result the admin MCP domain reports back. */
export interface McpLiveApplyResult extends McpApplyResult {
  bots: McpBotRefreshResult[];
}

/**
 * Host-injected live capability: reconcile the shared manager against the
 * persisted server list and refresh every bot's chat-tool registry.
 */
export type McpLiveCapability = (servers: McpServerConfig[]) => Promise<McpLiveApplyResult>;

export interface McpManagerOptions {
  servers: McpServerConfig[];
  logger: Logger;
  /** Shared audit sink; defaults to a fresh in-memory log with `auditCap`. */
  audit?: McpAuditLog;
  auditCap?: number;
  /** Test seam: replaces the real Stdio/Http transports. */
  transportFactory?: McpTransportFactory;
}

interface ServerEntry {
  config: McpServerConfig;
  status: McpServerStatus;
  client?: McpClient;
  transport?: McpTransport;
  tools: McpTool[];
}

/** The optional teardown the concrete transports (and test fakes) may carry. */
interface Closable {
  close?: () => void | Promise<void>;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function closeTransport(transport: McpTransport | undefined): Promise<void> {
  const close = (transport as Closable | undefined)?.close;
  if (typeof close !== 'function') return;
  try {
    await close.call(transport);
  } catch {
    /* best effort: closing must never fail a stop() or a failed start() */
  }
}

/**
 * Normalised comparison key for a server config: schema defaults filled in
 * (enabled/args/env/headers/policy) so a config round-tripped through the
 * config domain compares equal to the boot-time one when nothing changed.
 */
function configKey(config: McpServerConfig): string {
  const sortRecord = (value: Record<string, string> | undefined): Array<[string, string]> =>
    Object.entries(value ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify({
    id: config.id,
    enabled: config.enabled !== false,
    transport: config.transport,
    command: config.command ?? '',
    args: config.args ?? [],
    env: sortRecord(config.env),
    cwd: config.cwd ?? '',
    url: config.url ?? '',
    headers: sortRecord(config.headers),
    policy: (config.policy ?? []).map((rule) => [rule.pattern, rule.minRole]),
  });
}

export class McpManager {
  readonly #entries = new Map<string, ServerEntry>();
  readonly #logger: Logger;
  readonly #audit: McpAuditLog;
  readonly #factory: McpTransportFactory;
  #startPromise: Promise<void> | undefined;
  /** Serialises start/reconcile/stop so live applies never interleave. */
  #queue: Promise<unknown> = Promise.resolve();
  #stopped = false;

  constructor(options: McpManagerOptions) {
    this.#logger = options.logger;
    this.#audit = options.audit ?? new McpAuditLog(options.auditCap);
    this.#factory = options.transportFactory ?? ((config) => this.#buildTransport(config));
    const servers = Array.isArray(options.servers) ? options.servers : [];
    for (const config of servers) {
      const id = typeof config?.id === 'string' ? config.id : '';
      if (id.length === 0) {
        this.#logger.warn({ transport: config?.transport }, 'mcp manager: skipping server without an id');
        continue;
      }
      if (this.#entries.has(id)) {
        this.#logger.warn({ server: id }, 'mcp manager: duplicate server id (keeping the last config)');
      }
      this.#entries.set(id, {
        config,
        status: { id, transport: config.transport, initialized: false, toolCount: 0 },
        tools: [],
      });
    }
  }

  /** Number of servers that are not explicitly disabled. */
  get enabledServers(): number {
    let count = 0;
    for (const entry of this.#entries.values()) if (entry.config.enabled !== false) count += 1;
    return count;
  }

  /**
   * Initialize every enabled server and cache its tools. Idempotent (including
   * concurrent calls) and never rejects: a broken server is captured in its
   * status while the rest proceed.
   */
  start(): Promise<void> {
    this.#startPromise ??= this.#enqueue(() => this.#runStart());
    return this.#startPromise;
  }

  /**
   * Live-apply a desired server list (the persisted config after an admin
   * CRUD/enable/disable mutation). Added or changed enabled servers are
   * (re)connected and re-probed (`initialize` + `tools/list`); removed or
   * disabled servers have their transport closed; unchanged healthy servers
   * keep their connection, and an unchanged but failed server is retried.
   * Never rejects: failures land in the per-server result and status.
   */
  reconcile(servers: McpServerConfig[]): Promise<McpApplyResult> {
    return this.#enqueue(() => this.#runReconcile(Array.isArray(servers) ? servers : []));
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    // Keep the chain alive without leaking rejections into later tasks.
    this.#queue = run.then(() => undefined, () => undefined);
    return run;
  }

  status(): McpServerStatus[] {
    return [...this.#entries.values()].map((entry) => ({ ...entry.status }));
  }

  /** Every cached tool, flattened across servers and deduped by server+name. */
  tools(): McpToolRef[] {
    const seen = new Set<string>();
    const refs: McpToolRef[] = [];
    for (const entry of this.#entries.values()) {
      for (const tool of entry.tools) {
        const key = `${entry.config.id}\u0000${tool.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const ref: McpToolRef = { server: entry.config.id, name: tool.name };
        if (tool.description !== undefined) ref.description = tool.description;
        if (tool.inputSchema !== undefined) ref.inputSchema = tool.inputSchema;
        refs.push(ref);
      }
    }
    return refs;
  }

  /**
   * Route a call to its server's client. The permission gate and the audit
   * record happen inside `McpClient.callTool`; an unknown, disabled or
   * failed-to-start server throws a typed `McpError` before anything runs.
   */
  async callTool(serverId: string, tool: string, args: Record<string, unknown> | undefined, caller: McpCaller): Promise<McpCallResult> {
    const entry = this.#entries.get(serverId);
    if (entry === undefined || entry.config.enabled === false || entry.client === undefined) {
      throw new McpError('tool', `mcp server '${serverId}' is not available`, { tool });
    }
    try {
      return await entry.client.callTool(tool, args, caller);
    } catch (error) {
      if (error instanceof McpError) throw error;
      throw new McpError('tool', `mcp call '${tool}' on server '${serverId}' failed: ${describe(error)}`, { tool, cause: error });
    }
  }

  /** Merged audit history (newest first) across every server client. */
  audit(): McpAuditEntry[] {
    return this.#audit.list();
  }

  /** Close every transport that exposes `close()` (stdio children die). */
  stop(): Promise<void> {
    return this.#enqueue(async () => {
      this.#stopped = true;
      for (const entry of this.#entries.values()) {
        await closeTransport(entry.transport);
        entry.transport = undefined;
        entry.client = undefined;
        entry.tools = [];
        entry.status.initialized = false;
        entry.status.toolCount = 0;
      }
    });
  }

  /** Default factory: real stdio/http transports, validated per config. */
  #buildTransport(config: McpServerConfig): McpTransport {
    if (config.transport === 'http') {
      const url = config.url;
      if (typeof url !== 'string' || url.trim().length === 0) {
        throw new Error(`mcp server '${config.id}' uses http but has no url`);
      }
      return new HttpTransport({ url, headers: config.headers });
    }
    if (config.transport === 'stdio') {
      const command = config.command;
      if (typeof command !== 'string' || command.trim().length === 0) {
        throw new Error(`mcp server '${config.id}' uses stdio but has no command`);
      }
      return new StdioTransport({ command, args: config.args, env: config.env, cwd: config.cwd, logger: this.#logger });
    }
    throw new Error(`mcp server '${config.id}' has unsupported transport '${String(config.transport)}'`);
  }

  async #runStart(): Promise<void> {
    for (const entry of this.#entries.values()) {
      if (entry.config.enabled === false || entry.status.initialized) continue;
      await this.#connect(entry);
    }
  }

  async #runReconcile(desired: McpServerConfig[]): Promise<McpApplyResult> {
    if (this.#stopped) {
      return {
        applied: false,
        servers: desired.map((config) => ({
          id: config.id, applied: false, connected: false, tools: [],
          error: 'mcp manager is stopped',
        })),
      };
    }
    const wanted = new Map<string, McpServerConfig>();
    for (const config of desired) {
      if (typeof config?.id === 'string' && config.id.length > 0) wanted.set(config.id, config);
    }
    const results: McpServerApplyResult[] = [];

    // Removed servers (delete, or the old name of a rename): kill the
    // connection first so no stdio child outlives its config.
    for (const [id, entry] of [...this.#entries]) {
      if (wanted.has(id)) continue;
      await closeTransport(entry.transport);
      this.#entries.delete(id);
      this.#logger.info({ server: id }, 'mcp server removed live');
      results.push({ id, applied: true, connected: false, tools: [], removed: true });
    }

    for (const config of wanted.values()) {
      const existing = this.#entries.get(config.id);
      const unchanged = existing !== undefined && configKey(existing.config) === configKey(config);
      if (existing && unchanged && (config.enabled === false || existing.status.initialized)) {
        existing.config = config;
        results.push({
          id: config.id, applied: true,
          connected: existing.status.initialized,
          tools: existing.tools.map((tool) => tool.name),
        });
        continue;
      }
      // New, changed, or previously-failed server: drop the old connection
      // (kills the stdio child) and rebuild from the desired config.
      if (existing) await closeTransport(existing.transport);
      const entry: ServerEntry = {
        config,
        status: { id: config.id, transport: config.transport, initialized: false, toolCount: 0 },
        tools: [],
      };
      this.#entries.set(config.id, entry);
      if (config.enabled === false) {
        this.#logger.info({ server: config.id }, 'mcp server disabled live');
        results.push({ id: config.id, applied: true, connected: false, tools: [] });
        continue;
      }
      const error = await this.#connect(entry);
      if (error === undefined) {
        this.#logger.info({ server: config.id, tools: entry.tools.length }, 'mcp server applied live');
        results.push({
          id: config.id, applied: true, connected: true,
          tools: entry.tools.map((tool) => tool.name),
        });
      } else {
        results.push({ id: config.id, applied: false, connected: false, tools: [], error });
      }
    }
    return { applied: results.every((result) => result.applied), servers: results };
  }

  /**
   * Connect one entry (transport + initialize + tools/list). Returns the
   * error message on failure (status/tool cache already updated, transport
   * closed) or undefined on success. Never logs config values.
   */
  async #connect(entry: ServerEntry): Promise<string | undefined> {
    let transport: McpTransport | undefined;
    try {
      transport = this.#factory(entry.config);
      const client = new McpClient(transport, this.#logger, {
        policy: entry.config.policy ? new McpToolPolicy(entry.config.policy) : defaultPolicy,
        audit: this.#audit,
      });
      await client.initialize();
      const tools = await client.listTools();
      entry.transport = transport;
      entry.client = client;
      entry.tools = tools;
      entry.status.initialized = true;
      entry.status.toolCount = tools.length;
      entry.status.error = undefined;
      return undefined;
    } catch (error) {
      entry.transport = undefined;
      entry.client = undefined;
      entry.status.initialized = false;
      entry.status.toolCount = 0;
      entry.status.error = describe(error);
      entry.tools = [];
      this.#logger.warn({ server: entry.config.id, err: entry.status.error }, 'mcp server failed to start');
      await closeTransport(transport);
      return entry.status.error;
    }
  }
}
