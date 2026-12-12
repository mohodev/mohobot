import { describe, expect, it } from 'vitest';
import { MemoryStorage } from '../storage/memory.js';
import { createNullLogger } from '../core/logger.js';
import { FutureTaskStore, type FutureTask } from './future-task.js';
import { FutureTaskRunner } from './future-task-runner.js';
import {
  CronRescheduler,
  cronJobKvKey,
  scheduleCronOccurrence,
  type CronJobRecordLike,
} from './cron-schedule.js';

async function setup() {
  const storage = new MemoryStorage({ logger: createNullLogger() });
  await storage.init();
  const store = new FutureTaskStore(storage);
  const rescheduler = new CronRescheduler({ storage, store, logger: createNullLogger() });
  return { storage, store, rescheduler };
}

function jobRecord(overrides: Partial<CronJobRecordLike> = {}): CronJobRecordLike {
  return {
    id: 'job-1',
    cron_expression: '* * * * *',
    timezone: 'UTC',
    enabled: true,
    run_once: false,
    run_at: null,
    payload: { type: 'world.tick', botId: 'main' },
    future_task_id: null,
    next_run_at: null,
    last_run_at: null,
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

/** Save a job whose current occurrence is already due. */
async function armDueJob(
  storage: MemoryStorage, store: FutureTaskStore,
  overrides: Partial<CronJobRecordLike> = {},
): Promise<{ record: CronJobRecordLike; taskId: string }> {
  const record = jobRecord(overrides);
  const dueMs = Date.now() - 1_000;
  const taskId = await scheduleCronOccurrence(store, record, dueMs, 'admin-1');
  record.future_task_id = taskId;
  record.next_run_at = new Date(dueMs).toISOString();
  await storage.save(cronJobKvKey(record.id), record);
  return { record, taskId };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

async function cronTasks(store: FutureTaskStore): Promise<FutureTask[]> {
  return (await store.list({ limit: 500 })).filter((t) => t.cronJobId === 'job-1');
}

describe('cron recurring reschedule', () => {
  it('maritime pollOnce: due occurrence executes and next is materialised', async () => {
    const { storage, store, rescheduler } = await setup();
    const { taskId } = await armDueJob(storage, store);
    const runner = new FutureTaskRunner({ store, logger: createNullLogger(), cronRescheduler: rescheduler });
    let runs = 0;
    runner.register('world.tick', async () => { runs += 1; return { ok: true }; });

    await runner.pollOnce(); // never start()ed: maritime wake path
    await waitFor(async () => (await cronTasks(store)).some((t) => t.status === 'pending' && t.id !== taskId));

    expect(runs).toBe(1);
    expect((await store.get(taskId))?.status).toBe('completed');
    const record = await storage.get<CronJobRecordLike>(cronJobKvKey('job-1'));
    expect(record?.future_task_id).not.toBe(taskId);
    expect(Date.parse(record!.next_run_at!)).toBeGreaterThan(Date.now());
    expect(record?.last_run_at).toBeTruthy();
    const next = await store.get(record!.future_task_id!);
    expect(next?.cronJobId).toBe('job-1');
    expect(next?.scheduledAt).toBe(Date.parse(record!.next_run_at!));
    await runner.stop();
  });

  it('in-process timers: start() polling also advances the chain', async () => {
    const { storage, store, rescheduler } = await setup();
    const { taskId } = await armDueJob(storage, store);
    const runner = new FutureTaskRunner({
      store, logger: createNullLogger(), cronRescheduler: rescheduler, pollIntervalMs: 20,
    });
    runner.register('world.tick', async () => ({ ok: true }));
    runner.start();
    try {
      await waitFor(async () => {
        const record = await storage.get<CronJobRecordLike>(cronJobKvKey('job-1'));
        return Boolean(record?.future_task_id && record.future_task_id !== taskId);
      });
    } finally {
      await runner.stop();
    }
    expect((await store.get(taskId))?.status).toBe('completed');
  });

  it('duplicate settle/reconcile attempts materialise exactly one next occurrence', async () => {
    const { storage, store, rescheduler } = await setup();
    const { taskId } = await armDueJob(storage, store);
    const claimed = await store.claim(taskId, 'w1');
    const settled = await store.complete(taskId, { ok: true });
    expect(claimed?.cronJobId).toBe('job-1');

    await Promise.all([
      rescheduler.afterSettled(settled),
      rescheduler.afterSettled(settled),
      rescheduler.reconcile(),
      rescheduler.reconcile(),
    ]);
    const pending = (await cronTasks(store)).filter((t) => t.status === 'pending');
    expect(pending).toHaveLength(1);
    const record = await storage.get<CronJobRecordLike>(cronJobKvKey('job-1'));
    expect(record?.future_task_id).toBe(pending[0]!.id);
  });

  it('deleting the job stops the chain (settle and reconcile)', async () => {
    const { storage, store, rescheduler } = await setup();
    const { taskId } = await armDueJob(storage, store);
    await store.claim(taskId, 'w1');
    const settled = await store.complete(taskId, { ok: true });
    await storage.delete(cronJobKvKey('job-1'));

    await rescheduler.afterSettled(settled);
    await rescheduler.reconcile();
    expect((await cronTasks(store)).filter((t) => t.status === 'pending')).toHaveLength(0);
  });

  it('disabled job does not advance', async () => {
    const { storage, store, rescheduler } = await setup();
    const { record, taskId } = await armDueJob(storage, store);
    await storage.save(cronJobKvKey('job-1'), { ...record, enabled: false });
    await store.claim(taskId, 'w1');
    const settled = await store.complete(taskId, { ok: true });

    await rescheduler.afterSettled(settled);
    await rescheduler.reconcile();
    expect((await cronTasks(store)).filter((t) => t.status === 'pending')).toHaveLength(0);
  });

  it('terminal failure advances; retry-pending waits for the same occurrence', async () => {
    const { storage, store, rescheduler } = await setup();
    const { taskId } = await armDueJob(storage, store);
    const runner = new FutureTaskRunner({ store, logger: createNullLogger(), cronRescheduler: rescheduler });
    let attempts = 0;
    runner.register('world.tick', async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('boom');
      return { ok: true };
    });

    // Attempt 1 fails with retries left -> pending again, no next yet.
    await runner.pollOnce();
    await waitFor(async () => (await store.get(taskId))?.status === 'pending' && attempts === 1);
    expect((await cronTasks(store)).filter((t) => t.id !== taskId)).toHaveLength(0);

    // Attempt 2 fails, attempt 3 succeeds -> chain advances once.
    await runner.pollOnce();
    await waitFor(async () => attempts === 2 && (await store.get(taskId))?.status === 'pending');
    await runner.pollOnce();
    await waitFor(async () => (await cronTasks(store)).some((t) => t.status === 'pending' && t.id !== taskId));
    expect((await store.get(taskId))?.status).toBe('completed');
    await runner.stop();
  });

  it('exhausted retries (terminal failed) still advance the chain', async () => {
    const { storage, store, rescheduler } = await setup();
    const record = jobRecord();
    const dueMs = Date.now() - 1_000;
    // maxRetries 0 via direct schedule with the deterministic id shape.
    const task = await store.schedule({
      id: `cron-job-1-${dueMs}`, type: 'world.tick', payload: { botId: 'main' },
      scheduledAt: dueMs, owner: 'admin-1', cronJobId: 'job-1', maxRetries: 0,
    });
    record.future_task_id = task.id;
    await storage.save(cronJobKvKey('job-1'), record);
    const runner = new FutureTaskRunner({ store, logger: createNullLogger(), cronRescheduler: rescheduler });
    runner.register('world.tick', async () => { throw new Error('always'); });

    await runner.pollOnce();
    await waitFor(async () => (await cronTasks(store)).some((t) => t.status === 'pending' && t.id !== task.id));
    expect((await store.get(task.id))?.status).toBe('failed');
    await runner.stop();
  });

  it('reconcile heals a legacy job whose task settled without reschedule', async () => {
    const { storage, store, rescheduler } = await setup();
    const record = jobRecord();
    const legacy = await store.schedule({
      type: 'world.tick', payload: { botId: 'main' }, scheduledAt: Date.now() - 1_000, owner: 'admin-1',
    });
    await store.claim(legacy.id, 'w1');
    await store.complete(legacy.id, { ok: true });
    record.future_task_id = legacy.id;
    await storage.save(cronJobKvKey('job-1'), record);

    await rescheduler.reconcile();
    const updated = await storage.get<CronJobRecordLike>(cronJobKvKey('job-1'));
    expect(updated?.future_task_id).not.toBe(legacy.id);
    expect((await store.get(updated!.future_task_id!))?.status).toBe('pending');
  });

  it('manual run-now tasks (no cronJobId) never fork the chain', async () => {
    const { storage, store, rescheduler } = await setup();
    const { taskId } = await armDueJob(storage, store);
    const manual = await store.schedule({
      type: 'world.tick', payload: { botId: 'main' }, scheduledAt: Date.now() - 1_000, owner: 'admin-1',
    });
    await store.claim(manual.id, 'w1');
    const settled = await store.complete(manual.id, { ok: true });
    await rescheduler.afterSettled(settled);
    const record = await storage.get<CronJobRecordLike>(cronJobKvKey('job-1'));
    expect(record?.future_task_id).toBe(taskId);
    expect(await cronTasks(store)).toHaveLength(1);
  });

  it('discord dedupeKey rotates deterministically per occurrence', async () => {
    const { store } = await setup();
    const record = jobRecord({
      payload: { type: 'discord.deliver', botId: 'main', channelId: '123', dedupeKey: 'base', content: 'hi' },
    });
    const first = await scheduleCronOccurrence(store, record, 1_800_000_000_000, 'admin-1');
    const again = await scheduleCronOccurrence(store, record, 1_800_000_000_000, 'admin-1');
    const second = await scheduleCronOccurrence(store, record, 1_800_000_060_000, 'admin-1');
    expect(again).toBe(first);
    expect(second).not.toBe(first);
    const a = await store.get(first);
    const b = await store.get(second);
    expect(a?.payload['dedupeKey']).not.toBe(b?.payload['dedupeKey']);
    expect(String(a?.payload['dedupeKey'])).toContain('base:');
  });
});
