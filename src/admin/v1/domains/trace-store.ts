/**
 * Trace history store for the AstrBot `/api/v1/trace/*` surface.
 *
 * One row per finished request chain (webchat run, maritime chat turn;
 * discord/admin sources are reserved in the model for later wiring).
 * This is deliberately a *summary* trace, not a span tree: id, timing,
 * source/bot/session/actor, provider/model, token usage when the runner
 * reported it, tool/plugin call counts, outcome and a redacted error
 * summary. Message bodies are never stored — content is represented
 * only by character count plus a truncated SHA-256 fingerprint, so the
 * history can correlate a trace with a conversation without becoming a
 * second copy of the conversation. Error summaries pass through
 * secret redaction before they reach disk.
 *
 * Layout mirrors the chat/files domains: a dedicated SQLite file
 * `<dataDir>/trace/trace.db` (the main mohobot.db schema is guarded by
 * storage/migrations.ts and rejects unexpected tables). Settings
 * (enabled / level / retention) live in the same file so the recording
 * points and the settings route always read one source of truth:
 * disabling recording, restricting to errors, or shrinking retention
 * takes effect on the next recorded event, and retention is also
 * enforced on read so aged rows disappear even without new traffic.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { resolveDataDir } from '../../../core/data-dir.js';

export type TraceSource = 'chat' | 'discord' | 'maritime' | 'admin';
export type TraceStatus = 'ok' | 'error';
/** `info` records every finished chain; `error` records failures only. */
export type TraceLevel = 'info' | 'error';

export interface TraceSettings {
  enabled: boolean;
  level: TraceLevel;
  retention_days: number;
  max_entries: number;
}

export const DEFAULT_TRACE_SETTINGS: TraceSettings = {
  enabled: true,
  level: 'info',
  retention_days: 30,
  max_entries: 5_000,
};

export interface TraceEventInput {
  /** Stable id (chat run id); generated when absent. Re-recording the
   * same id replaces the row, so a terminal hook firing twice is safe. */
  id?: string;
  source: TraceSource;
  status: TraceStatus;
  /** completed | failed | stopped | merged | skipped | ... */
  outcome?: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  botId?: string | null;
  sessionId?: string | null;
  actorId?: string | null;
  provider?: string | null;
  model?: string | null;
  /** Fingerprinted (length + hash) and discarded; never persisted. */
  inputText?: string;
  outputText?: string;
  inputChars?: number;
  inputHash?: string | null;
  outputChars?: number;
  outputHash?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
  toolCalls?: number;
  pluginCalls?: number;
  errorCode?: string | null;
  errorSummary?: string | null;
}

/** Wire shape for history/detail (snake_case, AstrBot frontend style). */
export interface TraceRecord {
  trace_id: string;
  id: string;
  source: TraceSource;
  platform: TraceSource;
  status: TraceStatus;
  outcome: string;
  started_at: string;
  finished_at: string;
  timestamp: string;
  duration_ms: number;
  bot_id: string | null;
  session_id: string | null;
  actor_id: string | null;
  sender_id: string | null;
  provider: string | null;
  model: string | null;
  input_chars: number;
  input_hash: string | null;
  output_chars: number;
  output_hash: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  total_tokens: number | null;
  tool_calls: number;
  plugin_calls: number;
  has_error: boolean;
  has_model: boolean;
  has_plugin: boolean;
  error_code: string | null;
  error_summary: string | null;
}

export interface TraceListQuery {
  page?: number;
  limit?: number;
  cursor?: string;
  query?: string;
  errors?: boolean;
  models?: boolean;
  plugins?: boolean;
  source?: string;
  status?: string;
  botId?: string;
  sessionId?: string;
  provider?: string;
  model?: string;
}

export interface TraceListResult {
  traces: TraceRecord[];
  total: number;
  page: number;
  limit: number;
  has_more: boolean;
  next_cursor: string | null;
}

export class TraceStoreError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'TraceStoreError';
  }
}

const SOURCES = new Set<string>(['chat', 'discord', 'maritime', 'admin']);
const MAX_ID_CHARS = 128;
const MAX_ERROR_CHARS = 300;

/** Length + truncated SHA-256; the text itself is never stored. */
export function fingerprint(text: string | undefined | null): { chars: number; hash: string | null } {
  if (!text) return { chars: 0, hash: null };
  return {
    chars: text.length,
    hash: createHash('sha256').update(text).digest('hex').slice(0, 16),
  };
}

/** Redact credential-shaped substrings from an error summary. */
export function redactErrorSummary(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|authorization)\s*[:=]\s*\S+/gi,
      '$1=[redacted]',
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1[redacted]@')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_ERROR_CHARS ? `${cleaned.slice(0, MAX_ERROR_CHARS)}…` : cleaned;
}

function cleanId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, MAX_ID_CHARS);
  return cleaned || null;
}

function cleanCount(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : null;
}

/**
 * Token usage from a runner `agentStats` payload (AstrBot shape
 * `{token_usage:{input_other,input_cached,output}}`, plus the flat
 * `input_tokens`/`output_tokens` spellings). Absent usage stays null —
 * never estimated.
 */
export function tokensFromAgentStats(stats: unknown): {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
} {
  const none = { inputTokens: null, outputTokens: null, cachedInputTokens: null };
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return none;
  const root = stats as Record<string, unknown>;
  const usage = root['token_usage'] && typeof root['token_usage'] === 'object'
    ? root['token_usage'] as Record<string, unknown>
    : root;
  const num = (...keys: string[]): number | null => {
    for (const key of keys) {
      const value = usage[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value);
    }
    return null;
  };
  return {
    inputTokens: num('input_other', 'input_tokens', 'input'),
    outputTokens: num('output', 'output_tokens'),
    cachedInputTokens: num('input_cached', 'cached_input_tokens', 'cache_read'),
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS trace_events (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  outcome TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  bot_id TEXT,
  session_id TEXT,
  actor_id TEXT,
  provider TEXT,
  model TEXT,
  input_chars INTEGER NOT NULL DEFAULT 0,
  input_hash TEXT,
  output_chars INTEGER NOT NULL DEFAULT 0,
  output_hash TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_input_tokens INTEGER,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  plugin_calls INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_summary TEXT
);
CREATE INDEX IF NOT EXISTS idx_trace_events_started
  ON trace_events (started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_trace_events_status
  ON trace_events (status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_events_source
  ON trace_events (source, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_events_session
  ON trace_events (session_id, started_at DESC);
CREATE TABLE IF NOT EXISTS trace_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS trace_meta (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0
);
`;

interface TraceDbRow {
  id: string;
  source: string;
  status: string;
  outcome: string;
  started_at: number;
  finished_at: number;
  duration_ms: number;
  bot_id: string | null;
  session_id: string | null;
  actor_id: string | null;
  provider: string | null;
  model: string | null;
  input_chars: number;
  input_hash: string | null;
  output_chars: number;
  output_hash: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  tool_calls: number;
  plugin_calls: number;
  error_code: string | null;
  error_summary: string | null;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function recordOut(row: TraceDbRow): TraceRecord {
  const totalTokens = row.input_tokens === null && row.output_tokens === null
    ? null
    : (row.input_tokens ?? 0) + (row.output_tokens ?? 0) + (row.cached_input_tokens ?? 0);
  return {
    trace_id: row.id,
    id: row.id,
    source: row.source as TraceSource,
    platform: row.source as TraceSource,
    status: row.status as TraceStatus,
    outcome: row.outcome,
    started_at: iso(row.started_at),
    finished_at: iso(row.finished_at),
    timestamp: iso(row.started_at),
    duration_ms: row.duration_ms,
    bot_id: row.bot_id,
    session_id: row.session_id,
    actor_id: row.actor_id,
    sender_id: row.actor_id,
    provider: row.provider,
    model: row.model,
    input_chars: row.input_chars,
    input_hash: row.input_hash,
    output_chars: row.output_chars,
    output_hash: row.output_hash,
    input_tokens: row.input_tokens,
    output_tokens: row.output_tokens,
    cached_input_tokens: row.cached_input_tokens,
    total_tokens: totalTokens,
    tool_calls: row.tool_calls,
    plugin_calls: row.plugin_calls,
    has_error: row.status === 'error',
    has_model: Boolean(row.provider || row.model),
    has_plugin: row.plugin_calls > 0,
    error_code: row.error_code,
    error_summary: row.error_summary,
  };
}

function normalizeSettings(raw: unknown): TraceSettings {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const level = value['level'];
  const retention = value['retention_days'];
  const maxEntries = value['max_entries'];
  return {
    enabled: typeof value['enabled'] === 'boolean' ? value['enabled'] : DEFAULT_TRACE_SETTINGS.enabled,
    level: level === 'error' ? 'error' : 'info',
    retention_days: typeof retention === 'number' && Number.isFinite(retention)
      ? Math.min(3650, Math.max(1, Math.trunc(retention)))
      : DEFAULT_TRACE_SETTINGS.retention_days,
    max_entries: typeof maxEntries === 'number' && Number.isFinite(maxEntries)
      ? Math.min(1_000_000, Math.max(10, Math.trunc(maxEntries)))
      : DEFAULT_TRACE_SETTINGS.max_entries,
  };
}

export interface TraceStoreOptions {
  rootDir?: string;
  dataDir?: string;
  dbPath?: string;
  now?: () => number;
}

export class TraceStore {
  readonly dataDir: string;
  readonly #db: InstanceType<typeof Database>;
  readonly #now: () => number;

  constructor(opts: TraceStoreOptions = {}) {
    this.dataDir = resolveDataDir({ dataDir: opts.dataDir, rootDir: opts.rootDir });
    const dbPath = opts.dbPath ?? path.join(this.dataDir, 'trace', 'trace.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.#db = new Database(dbPath);
    this.#db.pragma('journal_mode = WAL');
    this.#db.pragma('synchronous = NORMAL');
    this.#db.exec(SCHEMA);
    this.#now = opts.now ?? Date.now;
  }

  close(): void {
    try {
      this.#db.close();
    } catch {
      /* closing twice is not an error worth propagating */
    }
  }

  /* ---------------- settings ---------------- */

  getSettings(): TraceSettings {
    const row = this.#db.prepare('SELECT json FROM trace_settings WHERE id = 1')
      .get() as { json: string } | undefined;
    if (!row) return { ...DEFAULT_TRACE_SETTINGS };
    try {
      return normalizeSettings(JSON.parse(row.json) as unknown);
    } catch {
      return { ...DEFAULT_TRACE_SETTINGS };
    }
  }

  /**
   * Validate and persist a settings patch. Unknown keys are ignored
   * (the frontend request type is open), known keys must be well-typed.
   * Shrinking retention prunes immediately.
   */
  updateSettings(patch: Record<string, unknown>): TraceSettings {
    const current = this.getSettings();
    const next: TraceSettings = { ...current };
    if ('enabled' in patch) {
      if (typeof patch['enabled'] !== 'boolean') throw new TraceStoreError(400, 'enabled must be a boolean');
      next.enabled = patch['enabled'];
    }
    if ('level' in patch) {
      const level = patch['level'];
      // Minimum-severity spellings collapse onto the two real levels.
      if (level === 'info' || level === 'debug') next.level = 'info';
      else if (level === 'error' || level === 'warn') next.level = 'error';
      else throw new TraceStoreError(400, 'level must be one of debug|info|warn|error');
    }
    if ('retention_days' in patch) {
      const value = patch['retention_days'];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 3650) {
        throw new TraceStoreError(400, 'retention_days must be an integer between 1 and 3650');
      }
      next.retention_days = value;
    }
    if ('max_entries' in patch) {
      const value = patch['max_entries'];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 10 || value > 1_000_000) {
        throw new TraceStoreError(400, 'max_entries must be an integer between 10 and 1000000');
      }
      next.max_entries = value;
    }
    this.#db.prepare(
      'INSERT INTO trace_settings (id, json) VALUES (1, ?) '
      + 'ON CONFLICT(id) DO UPDATE SET json = excluded.json',
    ).run(JSON.stringify(next));
    this.prune(next);
    return next;
  }

  /* ---------------- recording ---------------- */

  /**
   * Persist one finished chain. Returns null (and stores nothing) when
   * recording is disabled or the level filter excludes it. Retention
   * (age + entry cap) is enforced after every insert.
   */
  record(input: TraceEventInput): TraceRecord | null {
    const settings = this.getSettings();
    if (!settings.enabled) return null;
    if (settings.level === 'error' && input.status !== 'error') return null;
    const startedAt = Number.isFinite(input.startedAt) ? Math.trunc(input.startedAt) : this.#now();
    const finishedAt = Number.isFinite(input.finishedAt)
      ? Math.max(startedAt, Math.trunc(input.finishedAt!))
      : Math.max(startedAt, this.#now());
    const durationMs = typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
      ? Math.max(0, Math.trunc(input.durationMs))
      : finishedAt - startedAt;
    const inputPrint = input.inputText !== undefined
      ? fingerprint(input.inputText)
      : { chars: cleanCount(input.inputChars) ?? 0, hash: cleanId(input.inputHash) };
    const outputPrint = input.outputText !== undefined
      ? fingerprint(input.outputText)
      : { chars: cleanCount(input.outputChars) ?? 0, hash: cleanId(input.outputHash) };
    const outcome = typeof input.outcome === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(input.outcome)
      ? input.outcome
      : input.status === 'error' ? 'failed' : 'completed';
    const row: TraceDbRow = {
      id: cleanId(input.id) ?? randomUUID(),
      source: SOURCES.has(input.source) ? input.source : 'admin',
      status: input.status === 'error' ? 'error' : 'ok',
      outcome,
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: durationMs,
      bot_id: cleanId(input.botId),
      session_id: cleanId(input.sessionId),
      actor_id: cleanId(input.actorId),
      provider: cleanId(input.provider),
      model: cleanId(input.model),
      input_chars: inputPrint.chars,
      input_hash: inputPrint.hash,
      output_chars: outputPrint.chars,
      output_hash: outputPrint.hash,
      input_tokens: cleanCount(input.inputTokens),
      output_tokens: cleanCount(input.outputTokens),
      cached_input_tokens: cleanCount(input.cachedInputTokens),
      tool_calls: cleanCount(input.toolCalls) ?? 0,
      plugin_calls: cleanCount(input.pluginCalls) ?? 0,
      error_code: input.status === 'error' ? cleanId(input.errorCode) : null,
      error_summary: input.status === 'error' ? redactErrorSummary(input.errorSummary) : null,
    };
    this.#db.prepare(
      `INSERT OR REPLACE INTO trace_events (
         id, source, status, outcome, started_at, finished_at, duration_ms,
         bot_id, session_id, actor_id, provider, model,
         input_chars, input_hash, output_chars, output_hash,
         input_tokens, output_tokens, cached_input_tokens,
         tool_calls, plugin_calls, error_code, error_summary
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id, row.source, row.status, row.outcome, row.started_at, row.finished_at,
      row.duration_ms, row.bot_id, row.session_id, row.actor_id, row.provider, row.model,
      row.input_chars, row.input_hash, row.output_chars, row.output_hash,
      row.input_tokens, row.output_tokens, row.cached_input_tokens,
      row.tool_calls, row.plugin_calls, row.error_code, row.error_summary,
    );
    this.prune(settings);
    return recordOut(row);
  }

  /** Enforce age + entry-count retention; returns rows removed. */
  prune(settings: TraceSettings = this.getSettings()): number {
    const cutoff = this.#now() - settings.retention_days * 86_400_000;
    const aged = this.#db.prepare('DELETE FROM trace_events WHERE started_at < ?').run(cutoff);
    const overflow = this.#db.prepare(
      `DELETE FROM trace_events WHERE id NOT IN (
         SELECT id FROM trace_events ORDER BY started_at DESC, id DESC LIMIT ?
       )`,
    ).run(settings.max_entries);
    const removed = aged.changes + overflow.changes;
    if (removed > 0) {
      this.#db.prepare(
        'INSERT INTO trace_meta (key, value) VALUES (\'dropped\', ?) '
        + 'ON CONFLICT(key) DO UPDATE SET value = value + excluded.value',
      ).run(removed);
    }
    return removed;
  }

  /* ---------------- queries ---------------- */

  list(query: TraceListQuery = {}): TraceListResult {
    this.prune();
    const limit = Math.min(200, Math.max(1, Math.trunc(query.limit ?? 50) || 50));
    const page = Math.max(1, Math.trunc(query.page ?? 1) || 1);
    const where: string[] = [];
    const args: unknown[] = [];
    if (query.errors) where.push("status = 'error'");
    if (query.models) where.push('(provider IS NOT NULL OR model IS NOT NULL)');
    if (query.plugins) where.push('plugin_calls > 0');
    if (query.source) {
      if (!SOURCES.has(query.source)) throw new TraceStoreError(400, `invalid source: ${query.source}`);
      where.push('source = ?');
      args.push(query.source);
    }
    if (query.status) {
      if (query.status !== 'ok' && query.status !== 'error') {
        throw new TraceStoreError(400, `invalid status: ${query.status}`);
      }
      where.push('status = ?');
      args.push(query.status);
    }
    for (const [column, value] of [
      ['bot_id', query.botId],
      ['session_id', query.sessionId],
      ['provider', query.provider],
      ['model', query.model],
    ] as const) {
      if (value) {
        where.push(`${column} = ?`);
        args.push(value);
      }
    }
    const text = typeof query.query === 'string' ? query.query.trim() : '';
    if (text) {
      // Metadata search only: bodies are not stored, so they cannot match.
      const like = `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      where.push(
        '(id LIKE ? ESCAPE \'\\\' OR source LIKE ? ESCAPE \'\\\' OR bot_id LIKE ? ESCAPE \'\\\''
        + ' OR session_id LIKE ? ESCAPE \'\\\' OR actor_id LIKE ? ESCAPE \'\\\''
        + ' OR provider LIKE ? ESCAPE \'\\\' OR model LIKE ? ESCAPE \'\\\''
        + ' OR outcome LIKE ? ESCAPE \'\\\' OR error_code LIKE ? ESCAPE \'\\\''
        + ' OR error_summary LIKE ? ESCAPE \'\\\')',
      );
      for (let i = 0; i < 10; i += 1) args.push(like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (this.#db.prepare(`SELECT COUNT(*) AS n FROM trace_events ${whereSql}`)
      .get(...args) as { n: number }).n;

    let cursorWhere = '';
    const cursorArgs: unknown[] = [];
    if (query.cursor) {
      const decoded = decodeCursor(query.cursor);
      cursorWhere = '(started_at < ? OR (started_at = ? AND id < ?))';
      cursorArgs.push(decoded.startedAt, decoded.startedAt, decoded.id);
    }
    const pageWhere = [whereSql.replace(/^WHERE /, ''), cursorWhere].filter(Boolean).join(' AND ');
    const rows = this.#db.prepare(
      `SELECT * FROM trace_events ${pageWhere ? `WHERE ${pageWhere}` : ''}
       ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(...args, ...cursorArgs, limit + 1, query.cursor ? 0 : (page - 1) * limit) as TraceDbRow[];
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows[pageRows.length - 1];
    return {
      traces: pageRows.map(recordOut),
      total,
      page,
      limit,
      has_more: hasMore,
      next_cursor: hasMore && last ? encodeCursor(last.started_at, last.id) : null,
    };
  }

  get(id: string): TraceRecord | undefined {
    this.prune();
    const row = this.#db.prepare('SELECT * FROM trace_events WHERE id = ?')
      .get(id) as TraceDbRow | undefined;
    return row ? recordOut(row) : undefined;
  }

  count(): number {
    return (this.#db.prepare('SELECT COUNT(*) AS n FROM trace_events').get() as { n: number }).n;
  }

  storageInfo(): { error: null; dropped: number; entries: number; db_bytes: number } {
    const dropped = this.#db.prepare("SELECT value FROM trace_meta WHERE key = 'dropped'")
      .get() as { value: number } | undefined;
    const pageCount = this.#db.pragma('page_count', { simple: true }) as number;
    const pageSize = this.#db.pragma('page_size', { simple: true }) as number;
    return {
      error: null,
      dropped: dropped?.value ?? 0,
      entries: this.count(),
      db_bytes: pageCount * pageSize,
    };
  }
}

function encodeCursor(startedAt: number, id: string): string {
  return Buffer.from(JSON.stringify({ s: startedAt, i: id }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { startedAt: number; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      s?: unknown; i?: unknown;
    };
    if (typeof parsed.s !== 'number' || typeof parsed.i !== 'string') throw new Error('shape');
    return { startedAt: parsed.s, id: parsed.i };
  } catch {
    throw new TraceStoreError(400, 'invalid cursor');
  }
}

/* ------------------------------------------------------------------ */
/* Resolution from domain deps                                         */
/* ------------------------------------------------------------------ */

export interface TraceDeps {
  traceStore?: TraceStore;
  dataDir?: string;
  rootDir?: string;
  opts?: { traceStore?: TraceStore; dataDir?: string; rootDir?: string };
}

const storeCache = new Map<string, TraceStore>();

/** Shared store per dataDir (recording points and routes agree). */
export function resolveTraceStore(deps: TraceDeps = {}): TraceStore {
  const injected = deps.traceStore ?? deps.opts?.traceStore;
  if (injected) return injected;
  const dataDir = resolveDataDir({
    dataDir: deps.dataDir ?? deps.opts?.dataDir,
    rootDir: deps.rootDir ?? deps.opts?.rootDir,
  });
  let store = storeCache.get(dataDir);
  if (!store) {
    store = new TraceStore({ dataDir });
    storeCache.set(dataDir, store);
  }
  return store;
}

/**
 * Recording-point variant: only resolve when the host actually wired a
 * data directory (or a store). Bare unit-test deps without either must
 * not create `<cwd>/data/trace/` as a side effect of a chat run.
 */
export function resolveTraceStoreForRecording(deps: TraceDeps = {}): TraceStore | undefined {
  if (deps.traceStore ?? deps.opts?.traceStore) return resolveTraceStore(deps);
  const wired = deps.dataDir ?? deps.opts?.dataDir ?? deps.rootDir ?? deps.opts?.rootDir;
  if (!wired) return undefined;
  try {
    return resolveTraceStore(deps);
  } catch {
    return undefined;
  }
}

/** Record without ever breaking the main flow. */
export function recordTraceSafe(
  target: TraceStore | TraceDeps | undefined,
  input: TraceEventInput,
): TraceRecord | null {
  try {
    const store = target instanceof TraceStore
      ? target
      : target ? resolveTraceStoreForRecording(target) : undefined;
    return store ? store.record(input) : null;
  } catch {
    return null;
  }
}
