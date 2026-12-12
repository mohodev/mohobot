/**
 * Logging with mandatory secret redaction.
 *
 * Security requirement: tokens and API keys must NEVER reach a log sink.
 * Redaction happens twice - structurally (pino redact paths) and textually
 * (registered secret values are masked anywhere they appear in a string).
 */

import pino, { type Logger as PinoLogger } from 'pino';
import type { LogSink } from './log-buffer.js';

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface Logger {
  trace(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  fatal(obj: unknown, msg?: string): void;
  child(bindings: Record<string, unknown>): Logger;
}

const REDACT_PATHS = [
  'token',
  'discordToken',
  'apiKey',
  'api_key',
  'authorization',
  'password',
  'secret',
  'content',
  'prompt',
  'body',
  'messages',
  '*.token',
  '*.apiKey',
  '*.api_key',
  '*.authorization',
  '*.content',
  '*.prompt',
  '*.body',
  '*.messages',
  'config.discord.token',
  'config.ai.apiKey',
  'headers.authorization',
];

const MASK = '[REDACTED]';

/** Values registered here are masked out of every log string. */
const secrets = new Set<string>();

/** Register a secret so it can never leak through a message body. */
export function registerSecret(value: string | undefined | null): void {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (trimmed.length < 8) return; // too short to mask safely
  secrets.add(trimmed);
}

export function clearSecrets(): void {
  secrets.clear();
}

/** Mask every registered secret occurring in the given text. */
export function scrub(text: string): string {
  let out = text;
  for (const secret of secrets) {
    if (out.includes(secret)) out = out.split(secret).join(MASK);
  }
  // Defensive patterns for secrets never registered (e.g. echoed by an API).
  out = out.replace(/(Bot\s+)[A-Za-z0-9._-]{20,}/g, `$1${MASK}`);
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._-]{20,}/g, `$1${MASK}`);
  out = out.replace(/\bsk-[A-Za-z0-9]{16,}\b/g, MASK);
  return out;
}

function scrubDeep(value: unknown, depth = 0): unknown {
  if (depth > 6) return value;
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, depth + 1));
  if (value instanceof Error) {
    return { name: value.name, message: scrub(value.message), stack: value.stack ? scrub(value.stack) : undefined };
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Per-plugin log levels (v1 plugins log-level route)                   */
/*                                                                     */
/* Plugin loggers are children bound with `{ plugin: <id> }`            */
/* (PluginManager.#makeContext). A level registered here gates that    */
/* plugin's logger at call time, so changes apply to already-loaded    */
/* plugins without a reload: entries below the override reach neither  */
/* the log-buffer sink nor pino. Overrides looser than the global      */
/* level also work: plugin children are created at pino level 'trace'  */
/* and this gate enforces the effective level (override, else the      */
/* global level the root logger was created with). With no override    */
/* the sink keeps receiving every level, exactly as before; only the   */
/* pino side is gated, by the global level pino itself would apply.    */
/* Persistence lives in config `mohobot.plugins.logLevels`; the host   */
/* applies it at boot / config reload via applyPluginLogLevels, and    */
/* the v1 route applies single changes via setPluginLogLevel.          */
/* ------------------------------------------------------------------ */

const LEVEL_RANK: Record<LogLevel, number> = {
  trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60,
};

const pluginLogLevels = new Map<string, LogLevel>();

function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && value in LEVEL_RANK;
}

/** Set (or with null, clear) one plugin's level override, effective now. */
export function setPluginLogLevel(pluginId: string, level: LogLevel | null): void {
  if (level === null) pluginLogLevels.delete(pluginId);
  else pluginLogLevels.set(pluginId, level);
}

export function getPluginLogLevel(pluginId: string): LogLevel | null {
  return pluginLogLevels.get(pluginId) ?? null;
}

/**
 * Replace all overrides from a persisted `mohobot.plugins.logLevels`
 * record. Null / unknown values mean "follow global" and are dropped.
 */
export function applyPluginLogLevels(record: Record<string, unknown> | undefined | null): void {
  pluginLogLevels.clear();
  if (!record || typeof record !== 'object') return;
  for (const [pluginId, level] of Object.entries(record)) {
    if (isLogLevel(level)) pluginLogLevels.set(pluginId, level);
  }
}

function wrap(
  base: PinoLogger,
  sink?: LogSink,
  bindings: Record<string, unknown> = {},
  globalLevel: LogLevel = 'info',
): Logger {
  const call = (level: LogLevel) => (obj: unknown, msg?: string) => {
    const pluginId = typeof bindings['plugin'] === 'string' ? bindings['plugin'] : undefined;
    const override = pluginId ? pluginLogLevels.get(pluginId) : undefined;
    // Below the plugin override: dropped everywhere (sink + console).
    if (override && LEVEL_RANK[level] < LEVEL_RANK[override]) return;
    const safeMsg = typeof msg === 'string' ? scrub(msg) : undefined;
    const safeObj = typeof obj === 'string' ? undefined : scrubDeep(obj);
    sink?.write({ level, bindings: scrubDeep(bindings) as Record<string, unknown>, message: typeof obj === 'string' ? scrub(obj) : safeMsg, data: safeObj });
    // Pino side: plugin children run at 'trace' (see child below), so
    // enforce the effective level here; non-plugin loggers keep pino's
    // own global filtering, which this duplicates harmlessly.
    if (LEVEL_RANK[level] < LEVEL_RANK[override ?? globalLevel]) return;
    if (typeof obj === 'string') {
      base[level](scrub(obj));
      return;
    }
    base[level](safeObj as object, safeMsg);
  };
  return {
    trace: call('trace'),
    debug: call('debug'),
    info: call('info'),
    warn: call('warn'),
    error: call('error'),
    fatal: call('fatal'),
    child: (childBindings) => {
      const safe = scrubDeep(childBindings) as Record<string, unknown>;
      // Plugin-bound children must be able to emit below the global
      // level when an override asks for it; the call gate above is
      // what actually filters them.
      const childBase = typeof safe['plugin'] === 'string'
        ? base.child(safe, { level: 'trace' })
        : base.child(safe);
      return wrap(childBase, sink, { ...bindings, ...safe }, globalLevel);
    },
  };
}

export interface LoggerOptions {
  level?: LogLevel;
  pretty?: boolean;
  name?: string;
  sink?: LogSink;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? (process.env.LOG_LEVEL as LogLevel | undefined) ?? 'info';
  const pretty = options.pretty ?? process.env.NODE_ENV !== 'production';
  const base = pino({
    name: options.name ?? 'mohobot',
    level,
    redact: { paths: REDACT_PATHS, censor: MASK },
    ...(pretty
      ? {
          transport: {
            target: 'pino-pretty',
            options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' },
          },
        }
      : {}),
  });
  return wrap(base, options.sink, options.name ? { component: options.name } : {}, isLogLevel(level) ? level : 'info');
}

/** Silent logger for tests. */
export function createNullLogger(): Logger {
  const noop = () => {};
  const self: Logger = {
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child: () => self,
  };
  return self;
}
