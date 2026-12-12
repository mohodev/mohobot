import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import {
  AUTO_BACKUP_TASK_TYPE,
  resolveAutoBackupRetention,
  routes,
  runAutoBackup,
  zipStore,
} from './misc.js';
import { FutureTaskStore } from '../../../tasks/future-task.js';
import { FutureTaskRunner } from '../../../tasks/future-task-runner.js';
import { CronRescheduler } from '../../../tasks/cron-schedule.js';
import { MemoryStorage } from '../../../storage/memory.js';
import { createNullLogger } from '../../../core/logger.js';

type Rec = Record<string, any>;

function route(method: string, pathName: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === pathName);
  if (!found) throw new Error(`route not registered: ${method} ${pathName}`);
  return found;
}
async function call(method: string, pathName: string, ctx: Rec = {}): Promise<Rec> {
  return route(method, pathName).handler({
    params: {}, query: {}, body: {}, principal: { id: 'admin-1' }, ...ctx,
  });
}

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  delete process.env['MOHO_AUTO_BACKUP_RETAIN_COUNT'];
  delete process.env['MOHO_AUTO_BACKUP_RETAIN_MAX_BYTES'];
});

async function makeDeps(extraOpts: Rec = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moho-backup-auto-'));
  tmpDirs.push(rootDir);
  const storage = new MemoryStorage({ logger: createNullLogger() });
  await storage.init();
  const futureTasks = new FutureTaskStore(storage);
  const dataDir = path.join(rootDir, 'data');
  fs.mkdirSync(path.join(dataDir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config', 'global.yaml'), 'bot:\n  name: test\n');
  fs.writeFileSync(path.join(dataDir, '.env.local'), 'SECRET=should-not-backup\n');
  const deps = {
    opts: { rootDir, dataDir, storage, snapshots: () => [{ id: 'main' }], ...extraOpts },
    futureTasks,
  };
  return { deps, storage, futureTasks, rootDir, dataDir };
}

function backupNames(dataDir: string): string[] {
  try {
    return fs.readdirSync(path.join(dataDir, 'backups')).sort();
  } catch {
    return [];
  }
}
async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe('auto backup switch + status', () => {
  it('is off by default; cron job toggles it and list reflects next run', async () => {
    const { deps, futureTasks } = await makeDeps();
    const before = await call('GET', '/api/v1/backups', { deps });
    expect(before.body.data.auto_backup.enabled).toBe(false);
    expect(before.body.data.auto_backup.next_run_at).toBeNull();
    expect(before.body.data.auto_backup.note).toContain('off by default');
    expect(before.body.data.auto_backup.retention.retain_count).toBe(7);
    expect(before.body.data.auto_backup.retention.retain_max_bytes).toBe(512 * 1024 * 1024);
    expect(before.body.data.auto_backup.last_run).toBeNull();

    const invalid = await call('POST', '/api/v1/cron/jobs', {
      deps,
      body: {
        name: 'auto-backup', cron_expression: '0 3 * * *',
        payload: { type: 'backup.auto', retain_count: 0 },
      },
    });
    expect(invalid.status).toBe(400);

    const created = await call('POST', '/api/v1/cron/jobs', {
      deps,
      body: {
        name: 'auto-backup', cron_expression: '0 3 * * *', timezone: 'UTC',
        payload: { type: 'backup.auto', retain_count: 5 },
      },
    });
    expect(created.status).toBe(201);
    const job = created.body.data;
    expect(job.payload).toEqual({ type: 'backup.auto', retain_count: 5 });
    const task = await futureTasks.get(job.future_task_id);
    expect(task?.type).toBe(AUTO_BACKUP_TASK_TYPE);
    expect(task?.cronJobId).toBe(job.id);
    expect(task?.timeoutMs).toBe(120_000);

    const listed = await call('GET', '/api/v1/backups', { deps });
    expect(listed.body.data.auto_backup.enabled).toBe(true);
    expect(listed.body.data.auto_backup.next_run_at).toBe(job.next_run_at);
    expect(listed.body.data.auto_backup.jobs[0].retain_count).toBe(5);

    // 关开关：pending occurrence 被取消，且已物化 occurrence 执行时跳过。
    const paused = await call('PATCH', '/api/v1/cron/jobs/{job_id}', {
      deps, params: { job_id: job.id }, body: { enabled: false },
    });
    expect(paused.body.data.enabled).toBe(false);
    expect(await futureTasks.get(job.future_task_id)).toBeUndefined();
    const skipped = await runAutoBackup(deps, { cronJobId: job.id, payload: {} });
    expect(skipped['skipped']).toBe(true);
    const after = await call('GET', '/api/v1/backups', { deps });
    expect(after.body.data.auto_backup.enabled).toBe(false);
    expect(after.body.data.auto_backup.next_run_at).toBeNull();
    expect(after.body.data.auto_backup.last_run.last_status).toBe('skipped');
    expect(after.body.data.items).toHaveLength(0);
  });

  it('retention policy resolves env, payload override, and warns on invalid', () => {
    process.env['MOHO_AUTO_BACKUP_RETAIN_COUNT'] = '3';
    process.env['MOHO_AUTO_BACKUP_RETAIN_MAX_BYTES'] = 'not-a-number';
    const fromEnv = resolveAutoBackupRetention();
    expect(fromEnv.retainCount).toBe(3);
    expect(fromEnv.retainMaxBytes).toBe(512 * 1024 * 1024);
    expect(fromEnv.warnings.join(' ')).toContain('MOHO_AUTO_BACKUP_RETAIN_MAX_BYTES');
    const overridden = resolveAutoBackupRetention({ retain_count: 2, retain_max_bytes: 0 });
    expect(overridden.retainCount).toBe(2);
    expect(overridden.retainMaxBytes).toBe(0);
  });
});

describe('auto backup scheduling trigger', () => {
  it('pollOnce executes a due occurrence and CronRescheduler advances the chain', async () => {
    const { deps, storage, futureTasks, dataDir } = await makeDeps();
    const created = await call('POST', '/api/v1/cron/jobs', {
      deps,
      body: {
        name: 'auto-backup', cron_expression: '0 3 * * *', timezone: 'UTC',
        payload: { type: 'backup.auto' },
      },
    });
    const job = created.body.data;
    // 把 occurrence 拨到已到期，模拟 Maritime wake / in-process poll。
    const occurrence = await futureTasks.get(job.future_task_id);
    await storage.save(`future-task:${job.future_task_id}`,
      { ...occurrence, scheduledAt: Date.now() - 1_000 });

    const runner = new FutureTaskRunner({
      store: futureTasks,
      logger: createNullLogger(),
      cronRescheduler: new CronRescheduler({ storage, store: futureTasks }),
    });
    runner.register(AUTO_BACKUP_TASK_TYPE, async (task) => runAutoBackup(
      deps, { cronJobId: task.cronJobId, payload: task.payload },
    ));
    await runner.pollOnce();
    await waitFor(async () => (await futureTasks.get(job.future_task_id))?.status === 'completed',
      'occurrence completion');

    const names = backupNames(dataDir).filter((n) => n.endsWith('.zip'));
    expect(names).toHaveLength(1);
    const listed = await call('GET', '/api/v1/backups', { deps });
    expect(listed.body.data.items[0].source).toBe('auto');
    expect(listed.body.data.items[0].auto).toBe(true);
    expect(listed.body.data.auto_backup.last_run.last_status).toBe('completed');
    expect(listed.body.data.auto_backup.last_run.last_filename).toBe(names[0]);
    expect(listed.body.data.auto_backup.retention.auto_count).toBe(1);

    // 提前执行同一槽位时确定性 id 防重复物化；槽位过后 reconcile
    // 把链续排到下一个 pending occurrence（poll 每轮都会跑 reconcile）。
    await new CronRescheduler({
      storage, store: futureTasks, now: () => Date.now() + 2 * 24 * 3600_000,
    }).reconcile();
    const jobs = await call('GET', '/api/v1/cron/jobs', { deps });
    const advanced = jobs.body.data.items.find((j: Rec) => j.id === job.id);
    expect(advanced.future_task_id).not.toBe(job.future_task_id);
    expect(Date.parse(advanced.next_run_at)).toBeGreaterThan(Date.now());
    const nextTask = await futureTasks.get(advanced.future_task_id);
    expect(nextTask?.status).toBe('pending');
    expect(nextTask?.type).toBe(AUTO_BACKUP_TASK_TYPE);
    await runner.stop(100);
  });
});

describe('auto backup retention', () => {
  it('keeps newest N auto backups and never deletes manual/pre-restore/foreign/renamed', async () => {
    const { deps, dataDir } = await makeDeps();
    const manual = await call('POST', '/api/v1/backups', { deps, body: {} });
    const manualName = manual.body.data.filename as string;
    const imported = await call('POST', '/api/v1/backups/{filename}/import', {
      deps, params: { filename: manualName }, body: { confirmed: true },
    });
    const preRestoreName = imported.body.data.pre_restore_backup as string;
    const foreign = zipStore([{ name: 'x.txt', data: Buffer.from('foreign') }]);
    const uploaded = await call('POST', '/api/v1/backups/upload', {
      deps,
      body: {
        fields: {},
        files: [{
          name: 'file', filename: 'mohobot-backup-foreign.zip',
          contentType: 'application/zip', data: foreign,
        }],
      },
    });
    expect(uploaded.status).toBe(200);

    for (let i = 0; i < 3; i += 1) {
      const result = await runAutoBackup(deps, { payload: { retain_count: 2 } });
      expect(result['source']).toBe('auto');
    }
    let listed = await call('GET', '/api/v1/backups', { deps });
    const bySource = (source: string) => listed.body.data.items
      .filter((item: Rec) => item.source === source)
      .map((item: Rec) => item.filename);
    expect(bySource('auto')).toHaveLength(2);
    expect(bySource('export')).toContain(manualName);
    expect(bySource('pre-restore')).toContain(preRestoreName);
    expect(backupNames(dataDir)).toContain('mohobot-backup-foreign.zip');

    // 改名 = 用户认领，退出保留清理。
    const autoName = bySource('auto')[0] as string;
    const renamed = await call('PATCH', '/api/v1/backups/{filename}', {
      deps, params: { filename: autoName }, body: { new_name: 'keep-me' },
    });
    expect(renamed.body.data.filename).toBe('keep-me.zip');
    const result = await runAutoBackup(deps, { payload: { retain_count: 1 } });
    expect((result['retention'] as Rec)['deleted']).toHaveLength(1);
    listed = await call('GET', '/api/v1/backups', { deps });
    const names = listed.body.data.items.map((item: Rec) => item.filename);
    expect(names).toContain('keep-me.zip');
    expect(names).toContain(manualName);
    expect(names).toContain(preRestoreName);
    expect(names).toContain('mohobot-backup-foreign.zip');
    expect(listed.body.data.auto_backup.retention.auto_count).toBe(1);
  });

  it('byte cap deletes oldest but always keeps the newest auto backup', async () => {
    const { deps, dataDir } = await makeDeps();
    await runAutoBackup(deps, { payload: { retain_count: 100 } });
    await runAutoBackup(deps, { payload: { retain_count: 100 } });
    const result = await runAutoBackup(deps, {
      payload: { retain_count: 100, retain_max_bytes: 1 },
    });
    const retention = result['retention'] as Rec;
    expect(retention['kept_count']).toBe(1);
    expect(retention['deleted']).toHaveLength(2);
    const zips = backupNames(dataDir).filter((n) => n.endsWith('.zip'));
    expect(zips).toEqual([result['filename']]);
  });
});

describe('backup disk guard', () => {
  it('fails clearly with 507 and writes no partial file when space is insufficient', async () => {
    const { deps, dataDir } = await makeDeps({ freeSpaceBytes: () => 0 });
    const manual = await call('POST', '/api/v1/backups', { deps, body: {} });
    expect(manual.status).toBe(507);
    expect(manual.body.message).toContain('insufficient disk space');
    expect(backupNames(dataDir)).toEqual([]);

    const payload = zipStore([{ name: 'x.txt', data: Buffer.from('x') }]);
    const uploaded = await call('POST', '/api/v1/backups/upload', {
      deps,
      body: {
        fields: {},
        files: [{
          name: 'file', filename: 'up.zip', contentType: 'application/zip', data: payload,
        }],
      },
    });
    expect(uploaded.status).toBe(507);
    expect(backupNames(dataDir)).toEqual([]);

    await expect(runAutoBackup(deps, { payload: {} })).rejects.toThrow('insufficient disk space');
    expect(backupNames(dataDir)).toEqual([]);
    const listed = await call('GET', '/api/v1/backups', { deps });
    expect(listed.body.data.auto_backup.last_run.last_status).toBe('failed');
    expect(listed.body.data.auto_backup.last_run.last_error).toContain('insufficient disk space');
  });
});
