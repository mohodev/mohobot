/**
 * Cron job scheduling core shared by the admin misc domain (job CRUD) and
 * the future-task runner (recurring reschedule).
 *
 * A recurring cron job is a KV record (`v1-misc:cron:<id>`, owned by
 * src/admin/v1/domains/misc.ts) whose next occurrence is materialised as
 * one FutureTask. When that task reaches a terminal state the runner asks
 * CronRescheduler to materialise the following occurrence, so the chain
 * continues in both scheduler modes (in-process timers and Maritime
 * pollOnce wakes share the runner's poll/execute path).
 *
 * Idempotency: the materialised task id is deterministic
 * (`cron-<jobId>-<occurrenceMs>`), so duplicate materialisation attempts
 * (racing runners, reconcile sweep + settle hook, crash replay) collide
 * on FutureTaskStore.schedule's create-only CAS instead of duplicating
 * the occurrence. The job record itself is updated with compareAndSet
 * when the storage driver supports it, and only while it still points at
 * the settled task — deleting, disabling or re-arming the job therefore
 * stops the chain.
 *
 * Failure semantics: a task that fails with retries left returns to
 * pending and does NOT advance the chain (the same occurrence retries).
 * Terminal failure (retries exhausted) and uncertain delivery DO advance
 * it: one bad occurrence must not kill a recurring job. Missed
 * occurrences (process asleep/down) are skipped, not caught up in a
 * burst: the next occurrence is computed from now.
 */

import type { FutureTask, FutureTaskStore } from './future-task.js';

/** KV prefix of cron job records (admin misc domain owns the shape). */
export const CRON_JOB_KV_PREFIX = 'v1-misc:cron:';

export function cronJobKvKey(jobId: string): string {
  return `${CRON_JOB_KV_PREFIX}${encodeURIComponent(jobId)}`;
}

/** Structural subset of the misc domain's CronJobRecord. */
export interface CronJobRecordLike {
  id: string;
  cron_expression: string | null;
  timezone: string;
  enabled: boolean;
  run_once: boolean;
  run_at: string | null;
  payload: Record<string, unknown>;
  max_retries?: number;
  future_task_id: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  updated_at: string;
  [key: string]: unknown;
}

/** Structural subset of the shared Storage KV. */
export interface CronKv {
  get<T>(key: string): Promise<T | undefined>;
  save<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  query<T>(filter: { prefix?: string; limit?: number; offset?: number }): Promise<Array<{ key: string; value: T }>>;
  compareAndSet?<T>(key: string, expected: T | undefined, value: T): Promise<boolean>;
}

export class CronExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronExpressionError';
  }
}

function parseCronField(field: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new CronExpressionError(`invalid cron expression field: ${field}`);
    let lo = min;
    let hi = max;
    if (rangePart !== '*') {
      const range = (rangePart ?? '').split('-');
      lo = Number(range[0]);
      hi = range.length > 1 ? Number(range[1]) : lo;
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
        throw new CronExpressionError(`invalid cron expression field: ${field}`);
      }
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  if (out.size === 0) throw new CronExpressionError(`invalid cron expression field: ${field}`);
  return out;
}

/** Next 5-field cron occurrence (minute granularity); timezone via Intl. */
export function nextCronRun(expression: string, timezone: string, fromMs: number): number {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new CronExpressionError('cron_expression must have 5 fields (minute hour day month weekday)');
  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const doms = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12);
  const dowsRaw = parseCronField(fields[4]!, 0, 7);
  const dows = new Set([...dowsRaw].map((d) => (d === 7 ? 0 : d)));
  const domRestricted = fields[2] !== '*';
  const dowRestricted = fields[4] !== '*';
  let formatter: Intl.DateTimeFormat | undefined;
  if (timezone && timezone !== 'UTC') {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone, hourCycle: 'h23',
        minute: 'numeric', hour: 'numeric', day: 'numeric', month: 'numeric', weekday: 'short',
      });
    } catch {
      throw new CronExpressionError(`invalid timezone: ${timezone}`);
    }
  }
  const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const start = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const cap = start + 366 * 24 * 60 * 60_000;
  for (let t = start; t <= cap; t += 60_000) {
    let minute: number; let hour: number; let dom: number; let month: number; let dow: number;
    if (formatter) {
      const parts: Record<string, string> = {};
      for (const part of formatter.formatToParts(new Date(t))) parts[part.type] = part.value;
      minute = Number(parts['minute']);
      hour = Number(parts['hour']) % 24;
      dom = Number(parts['day']);
      month = Number(parts['month']);
      dow = WEEKDAYS[parts['weekday'] ?? ''] ?? -1;
    } else if (timezone === 'UTC') {
      const d = new Date(t);
      minute = d.getUTCMinutes(); hour = d.getUTCHours(); dom = d.getUTCDate();
      month = d.getUTCMonth() + 1; dow = d.getUTCDay();
    } else {
      const d = new Date(t);
      minute = d.getMinutes(); hour = d.getHours(); dom = d.getDate();
      month = d.getMonth() + 1; dow = d.getDay();
    }
    if (!minutes.has(minute) || !hours.has(hour) || !months.has(month)) continue;
    const domOk = doms.has(dom);
    const dowOk = dows.has(dow);
    // Standard cron semantics: restricted dom and dow are OR-ed.
    if (domRestricted && dowRestricted ? !(domOk || dowOk) : !(domOk && dowOk)) continue;
    return t;
  }
  throw new CronExpressionError('cron_expression has no occurrence within a year');
}

/** Deterministic future-task id for one cron occurrence (idempotency key). */
export function cronOccurrenceTaskId(jobId: string, occurrenceMs: number): string {
  return `cron-${jobId}-${occurrenceMs}`;
}

/**
 * Materialise one occurrence of a cron job as a future task. Returns the
 * task id; if the occurrence was already materialised (deterministic id
 * collision) the existing id is returned instead of throwing.
 */
export async function scheduleCronOccurrence(
  store: FutureTaskStore,
  record: Pick<CronJobRecordLike, 'id' | 'payload' | 'max_retries'>,
  occurrenceMs: number,
  owner: string,
): Promise<string> {
  const { type, ...payload } = record.payload;
  if (type === 'discord.deliver' && typeof payload['dedupeKey'] === 'string') {
    // Each occurrence is a new delivery; rotate the outbox dedupe key
    // deterministically per occurrence so duplicate materialisation of
    // the same occurrence still dedupes, later ones do not.
    payload['dedupeKey'] = `${payload['dedupeKey'].slice(0, 120)}:${occurrenceMs.toString(36)}`;
  }
  const id = cronOccurrenceTaskId(record.id, occurrenceMs);
  try {
    const task = await store.schedule({
      id,
      type: String(type),
      payload: payload as Record<string, unknown>,
      scheduledAt: occurrenceMs,
      // Prompt jobs run a full LLM turn and auto-backup packs a zip;
      // the 30s default is too tight for both.
      ...(type === 'cron.prompt' || type === 'backup.auto' ? { timeoutMs: 120_000 } : {}),
      ...(record.max_retries !== undefined ? { maxRetries: record.max_retries } : {}),
      owner,
      cronJobId: record.id,
    });
    return task.id;
  } catch (error) {
    if (error instanceof Error && error.message === 'task already exists') return id;
    throw error;
  }
}

const TERMINAL: ReadonlySet<FutureTask['status']> = new Set(['completed', 'failed', 'expired', 'uncertain']);

export interface CronReschedulerOptions {
  storage: CronKv;
  store: FutureTaskStore;
  logger?: { info(obj: unknown, msg: string): void; warn(obj: unknown, msg: string): void };
  now?: () => number;
}

/**
 * Advances recurring cron jobs after their materialised task settles, and
 * reconciles jobs whose chain was interrupted (crash between settle and
 * reschedule, or jobs created before rescheduling existed).
 */
export class CronRescheduler {
  readonly #storage: CronKv;
  readonly #store: FutureTaskStore;
  readonly #log: CronReschedulerOptions['logger'];
  readonly #now: () => number;

  constructor(opts: CronReschedulerOptions) {
    this.#storage = opts.storage;
    this.#store = opts.store;
    this.#log = opts.logger;
    this.#now = opts.now ?? Date.now;
  }

  /**
   * Called by the runner after a task reaches a terminal state. Only
   * tasks materialised as a cron occurrence carry cronJobId; manual
   * "run now" tasks deliberately do not, so they never fork the chain.
   */
  async afterSettled(task: FutureTask): Promise<void> {
    if (!task.cronJobId || !TERMINAL.has(task.status)) return;
    const record = await this.#storage.get<CronJobRecordLike>(cronJobKvKey(task.cronJobId));
    if (!record) return; // job deleted: chain stops
    await this.#advance(record, task.id, task.owner);
  }

  /**
   * Sweep enabled recurring jobs whose materialised task is terminal or
   * missing and advance them. Runs on every runner poll (timer-driven
   * in-process, wake-driven under Maritime), which also heals chains
   * broken by a crash between task settle and reschedule.
   */
  async reconcile(): Promise<void> {
    const rows = await this.#storage.query<CronJobRecordLike>({ prefix: CRON_JOB_KV_PREFIX, limit: 10_000 });
    for (const row of rows) {
      const record = row.value;
      if (!record || typeof record !== 'object' || typeof record.id !== 'string') continue;
      if (!record.enabled || record.run_once || !record.cron_expression) continue;
      if (!record.future_task_id) {
        await this.#advance(record, null, 'cron-reconcile');
        continue;
      }
      const task = await this.#store.get(record.future_task_id).catch(() => undefined);
      if (!task || TERMINAL.has(task.status)) {
        await this.#advance(record, record.future_task_id, task?.owner ?? 'cron-reconcile');
      }
    }
  }

  async #advance(record: CronJobRecordLike, settledTaskId: string | null, owner: string): Promise<void> {
    if (!record.enabled || record.run_once || !record.cron_expression) return;
    // A re-armed job points at a different task; the stale settle must
    // not fork a second chain.
    if (settledTaskId !== null && record.future_task_id !== settledTaskId) return;
    let nextMs: number;
    try {
      nextMs = nextCronRun(record.cron_expression, record.timezone || 'UTC', this.#now());
    } catch (error) {
      this.#log?.warn({ jobId: record.id, err: error instanceof Error ? error.message : String(error) }, 'cron reschedule: invalid expression, chain stopped');
      return;
    }
    const taskId = await scheduleCronOccurrence(this.#store, record, nextMs, owner);
    const nowIso = new Date(this.#now()).toISOString();
    const updated: CronJobRecordLike = {
      ...record,
      future_task_id: taskId,
      next_run_at: new Date(nextMs).toISOString(),
      ...(settledTaskId !== null ? { last_run_at: nowIso } : {}),
      updated_at: nowIso,
    };
    if (this.#storage.compareAndSet) {
      const swapped = await this.#storage.compareAndSet(cronJobKvKey(record.id), record, updated);
      if (!swapped) {
        // Lost a race with delete/edit/another rescheduler. The task we
        // materialised is deterministic, so a winning rescheduler points
        // at the same occurrence; a delete/edit leaves it orphaned but
        // harmless (it executes once, then finds no job to advance).
        this.#log?.info({ jobId: record.id, taskId }, 'cron reschedule: record changed concurrently, keeping winner');
      }
    } else {
      // No CAS: re-read and only write if the job still expects us.
      const current = await this.#storage.get<CronJobRecordLike>(cronJobKvKey(record.id));
      if (current && (settledTaskId === null || current.future_task_id === settledTaskId)) {
        await this.#storage.save(cronJobKvKey(record.id), updated);
      }
    }
  }
}
