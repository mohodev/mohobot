import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// registry.ts 由框架包提供，尚未落地；defineRoute 在测试里是恒等函数。
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { crc32, nextCronRun, parseZip, routes, zipStore } from './misc.js';
import { FilesStore } from './files-store.js';
import { FutureTaskStore } from '../../../tasks/future-task.js';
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
function tmpRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moho-misc-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function makeDeps(rootDir = tmpRoot()) {
  const storage = new MemoryStorage({ logger: createNullLogger() });
  await storage.init();
  const futureTasks = new FutureTaskStore(storage);
  const dataDir = path.join(rootDir, 'data');
  fs.mkdirSync(path.join(dataDir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config', 'global.yaml'), 'bot:\n  name: test\n');
  fs.writeFileSync(path.join(dataDir, '.env.local'), 'SECRET=should-not-backup\n');
  const deps = {
    opts: {
      rootDir,
      dataDir,
      storage,
      snapshots: () => [{ id: 'main' }],
    },
    futureTasks,
  };
  return { deps, storage, futureTasks, rootDir, dataDir };
}

describe('v1 misc route table', () => {
  it('registers every misc frontend path exactly once with permissions', () => {
    const keys = (routes as unknown as Rec[]).map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of [
      'GET /api/v1/config-routes', 'PUT /api/v1/config-routes/{umo}',
      'GET /api/v1/cron/jobs', 'POST /api/v1/cron/jobs/{job_id}/run',
      'GET /api/v1/backups', 'POST /api/v1/backups/{filename}/import',
      'GET /api/v1/commands', 'GET /api/v1/tools',
      'GET /api/v1/session-groups', 'GET /api/v1/sessions/rules',
      'GET /api/v1/updates/check', 'GET /api/v1/t2i/templates',
      'GET /api/v1/trace/history',
    ]) expect(keys).toContain(key);
    for (const r of routes as unknown as Rec[]) {
      expect(r.permission, `${r.method} ${r.path}`).toBeTruthy();
      expect(['real', 'degraded']).toContain(r.status);
    }
    const importRoute = route('POST', '/api/v1/backups/{filename}/import');
    expect(importRoute.risk).toBe('dangerous');
    expect(importRoute.confirmation).toBe(true);
    expect(route('GET', '/api/v1/cron/jobs').permission).toBe('cron.read');
    expect(route('POST', '/api/v1/backups').permission).toBe('backups.write');
  });
});

describe('cron jobs', () => {
  it('nextCronRun handles steps, lists and timezones', () => {
    const from = Date.parse('2026-01-01T00:00:30Z');
    expect(new Date(nextCronRun('*/15 * * * *', 'UTC', from)).toISOString())
      .toBe('2026-01-01T00:15:00.000Z');
    expect(new Date(nextCronRun('0 9 * * 1', 'UTC', from)).toISOString())
      .toBe('2026-01-05T09:00:00.000Z');
    // Asia/Shanghai 09:00 == 01:00 UTC
    expect(new Date(nextCronRun('0 9 * * *', 'Asia/Shanghai', from)).toISOString())
      .toBe('2026-01-01T01:00:00.000Z');
    expect(() => nextCronRun('bad', 'UTC', from)).toThrow();
    expect(() => nextCronRun('0 9 * * *', 'No/Such_Zone', from)).toThrow();
  });

  it('creates a run_once job backed by a real future task, pause/resume/run/delete', async () => {
    const { deps, futureTasks } = await makeDeps();
    const runAt = new Date(Date.now() + 3_600_000).toISOString();
    const created = await call('POST', '/api/v1/cron/jobs', {
      deps,
      body: {
        name: 'tick', run_once: true, run_at: runAt, max_retries: 5,
        payload: { type: 'world.tick', botId: 'main' },
      },
    });
    expect(created.status).toBe(201);
    const job = created.body.data;
    expect(job.future_task_id).toBeTruthy();
    const task = await futureTasks.get(job.future_task_id);
    expect(task?.type).toBe('world.tick');
    expect(task?.status).toBe('pending');
    // 旧 future/schedule 的 maxRetries 经 max_retries 透传
    expect(task?.maxRetries).toBe(5);
    expect(job.max_retries).toBe(5);

    const listed = await call('GET', '/api/v1/cron/jobs', { deps });
    expect(listed.body.data.items.map((j: Rec) => j.id)).toContain(job.id);
    // 被 job 引用的 future task 不重复出现
    expect(listed.body.data.items.filter((j: Rec) => j.id === `future:${job.future_task_id}`)).toHaveLength(0);
    // type=future 是旧 /api/tasks/future 等价视图：含被 job 引用的 occurrence
    const futureListed = await call('GET', '/api/v1/cron/jobs', { deps, query: { type: 'future' } });
    const futureItem = futureListed.body.data.items.find((j: Rec) => j.id === `future:${job.future_task_id}`);
    expect(futureItem).toMatchObject({ type: 'world.tick', status: 'pending', max_retries: 5 });

    const paused = await call('PATCH', '/api/v1/cron/jobs/{job_id}', {
      deps, params: { job_id: job.id }, body: { enabled: false },
    });
    expect(paused.body.data.enabled).toBe(false);
    expect(await futureTasks.get(job.future_task_id)).toBeUndefined();

    const resumed = await call('PATCH', '/api/v1/cron/jobs/{job_id}', {
      deps, params: { job_id: job.id }, body: { enabled: true },
    });
    expect(resumed.body.data.future_task_id).toBeTruthy();
    expect(resumed.body.data.future_task_id).not.toBe(job.future_task_id);

    const ran = await call('POST', '/api/v1/cron/jobs/{job_id}/run', {
      deps, params: { job_id: job.id },
    });
    expect(ran.body.data.scheduled).toBe(true);
    const immediate = await futureTasks.get(ran.body.data.run_future_task_id);
    expect(immediate?.scheduledAt).toBeLessThanOrEqual(Date.now() + 1000);

    const deleted = await call('DELETE', '/api/v1/cron/jobs/{job_id}', {
      deps, params: { job_id: job.id },
    });
    expect(deleted.body.data.deleted).toBe(true);
    expect(await futureTasks.get(resumed.body.data.future_task_id)).toBeUndefined();
  });

  it('maps AstrBot prompt cron jobs (session + note) to a cron.prompt future task', async () => {
    const { deps, futureTasks } = await makeDeps();
    const res = await call('POST', '/api/v1/cron/jobs', {
      deps,
      body: {
        name: 'prompt', cron_expression: '0 9 * * *', session: 'main:GroupMessage:123456',
        note: 'say hello', persona_id: 'someone',
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.data.payload).toEqual({
      type: 'cron.prompt', botId: 'main', channelId: '123456', prompt: 'say hello',
    });
    expect(res.body.data.recurring_reschedule).toBe(true);
    expect(res.body.data.stored_only_fields).toEqual(['persona_id']);
    const task = await futureTasks.get(res.body.data.future_task_id);
    expect(task?.type).toBe('cron.prompt');
    expect(task?.cronJobId).toBe(res.body.data.id);
    expect(task?.timeoutMs).toBe(120_000);
    // Deterministic occurrence id (idempotency key for reschedule).
    expect(task?.id).toBe(`cron-${res.body.data.id}-${task!.scheduledAt}`);

    // FriendMessage sessions have no DM channel resolution: honest 409.
    const dm = await call('POST', '/api/v1/cron/jobs', {
      deps,
      body: {
        name: 'dm-prompt', cron_expression: '0 9 * * *', session: 'main:FriendMessage:999',
        note: 'say hello',
      },
    });
    expect(dm.status).toBe(409);
    expect(dm.body.message).toContain('FriendMessage');
  });

  it('maps interval system tasks pause/resume/run and refuses delete', async () => {
    const { deps } = await makeDeps();
    const task = {
      id: 't1', name: 'main:world-tick', controlName: 'world-tick', kind: 'interval',
      state: 'pending', paused: false, runs: 3, errors: 0, history: [],
    };
    const taskControl = {
      list: () => [{ ...task }],
      pause: () => ({ ...task, paused: true, state: 'paused' }),
      resume: () => ({ ...task, paused: false }),
      runNow: async () => ({ ...task, runs: 4 }),
    };
    const withControl = { ...deps, opts: { ...deps.opts, taskControl } };
    const listed = await call('GET', '/api/v1/cron/jobs', { deps: withControl });
    const interval = listed.body.data.items.find((j: Rec) => j.type === 'interval');
    expect(interval.id).toBe('interval:t1');
    const paused = await call('PATCH', '/api/v1/cron/jobs/{job_id}', {
      deps: withControl, params: { job_id: 'interval:t1' }, body: { enabled: false },
    });
    expect(paused.body.data.enabled).toBe(false);
    const ran = await call('POST', '/api/v1/cron/jobs/{job_id}/run', {
      deps: withControl, params: { job_id: 'interval:t1' },
    });
    expect(ran.body.data.ran).toBe(true);
    const deleted = await call('DELETE', '/api/v1/cron/jobs/{job_id}', {
      deps: withControl, params: { job_id: 'interval:t1' },
    });
    expect(deleted.status).toBe(409);
  });
});

describe('backups', () => {
  it('zip round-trips and CRC is standard', () => {
    const zip = zipStore([{ name: 'a.txt', data: Buffer.from('hello') }]);
    const entries = parseZip(zip);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe('a.txt');
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  it('export excludes secrets, check validates, import restores with pre-restore backup', async () => {
    const { deps, dataDir } = await makeDeps();
    const created = await call('POST', '/api/v1/backups', { deps, body: {} });
    expect(created.status).toBe(200);
    const filename = created.body.data.filename as string;
    expect(filename).toMatch(/\.zip$/);
    // mohobot_version 是主字段；astrbot_version 仅兼容别名，同值。
    expect(created.body.data.mohobot_version).toBeTruthy();
    expect(created.body.data.astrbot_version).toBe(created.body.data.mohobot_version);

    const progress = await call('GET', '/api/v1/backups/tasks/{task_id}', {
      deps, params: { task_id: created.body.data.task_id },
    });
    expect(progress.body.data.status).toBe('completed');
    expect(progress.body.data.result.filename).toBe(filename);

    const downloaded = await call('GET', '/api/v1/backups/{filename}', {
      deps, params: { filename },
    });
    expect(Buffer.isBuffer(downloaded.body)).toBe(true);
    expect(downloaded.body.includes(Buffer.from('should-not-backup'))).toBe(false);
    expect(downloaded.body.includes(Buffer.from('global.yaml'))).toBe(true);
    // manifest 主字段 mohobot_version 与兼容别名 astrbot_version 同值写入。
    expect(downloaded.body.includes(Buffer.from('"mohobot_version"'))).toBe(true);
    expect(downloaded.body.includes(Buffer.from('"astrbot_version"'))).toBe(true);

    const checked = await call('POST', '/api/v1/backups/{filename}/check', {
      deps, params: { filename },
    });
    expect(checked.body.data.valid).toBe(true);
    expect(checked.body.data.can_import).toBe(true);
    expect(checked.body.data.backup_summary.has_config).toBe(true);

    // 未确认拒绝恢复
    const unconfirmed = await call('POST', '/api/v1/backups/{filename}/import', {
      deps, params: { filename }, body: {},
    });
    expect(unconfirmed.status).toBe(400);

    fs.writeFileSync(path.join(dataDir, 'config', 'global.yaml'), 'bot:\n  name: changed\n');
    const imported = await call('POST', '/api/v1/backups/{filename}/import', {
      deps, params: { filename }, body: { confirmed: true },
    });
    expect(imported.status).toBe(200);
    expect(imported.body.data.restored_files).toBeGreaterThan(0);
    expect(imported.body.data.pre_restore_backup).toMatch(/\.zip$/);
    expect(fs.readFileSync(path.join(dataDir, 'config', 'global.yaml'), 'utf8'))
      .toContain('name: test');

    const listed = await call('GET', '/api/v1/backups', { deps });
    expect(listed.body.data.items.map((i: Rec) => i.filename)).toContain(filename);
    const listedItem = listed.body.data.items.find((i: Rec) => i.filename === filename);
    expect(listedItem.mohobot_version).toBeTruthy();
    expect(listedItem.astrbot_version).toBe(listedItem.mohobot_version);

    const renamed = await call('PATCH', '/api/v1/backups/{filename}', {
      deps, params: { filename }, body: { new_name: 'my-backup' },
    });
    expect(renamed.body.data.filename).toBe('my-backup.zip');
    const deleted = await call('DELETE', '/api/v1/backups/{filename}', {
      deps, params: { filename: 'my-backup.zip' },
    });
    expect(deleted.body.data.deleted).toBe(true);
    const traversal = await call('GET', '/api/v1/backups/{filename}', {
      deps, params: { filename: '../secret.zip' },
    });
    expect(traversal.status).toBe(400);
  });

  it('foreign zip uploads but cannot be imported', async () => {
    const { deps } = await makeDeps();
    const foreign = zipStore([{ name: 'data/cmd_config.json', data: Buffer.from('{}') }]);
    const uploaded = await call('POST', '/api/v1/backups/upload', {
      deps,
      body: { fields: {}, files: [{ name: 'file', filename: 'astrbot.zip', contentType: 'application/zip', data: foreign }] },
    });
    expect(uploaded.status).toBe(200);
    const checked = await call('POST', '/api/v1/backups/{filename}/check', {
      deps, params: { filename: 'astrbot.zip' },
    });
    // data/cmd_config.json is not the AstrBot backup layout
    // (config/cmd_config.json at zip root), so it stays unrecognized.
    expect(checked.body.data.valid).toBe(false);
    expect(checked.body.data.can_import).toBe(false);
    const imported = await call('POST', '/api/v1/backups/{filename}/import', {
      deps, params: { filename: 'astrbot.zip' }, body: { confirmed: true },
    });
    expect(imported.status).toBe(422);
  });


  it('imports an AstrBot backup partially: mapped items land, dropped items reported, keys env-ified', async () => {
    const { deps, dataDir, storage } = await makeDeps();
    const { createHash } = await import('node:crypto');
    const mainDb = JSON.stringify({
      personas: [{
        persona_id: 'alice', system_prompt: 'You are Alice, a helpful assistant with a long prompt.',
        begin_dialogs: ['hi', 'hello'], tools: null, skills: ['demo-skill'],
        custom_error_message: 'oops', folder_id: 'folder-1', sort_order: 3,
      }, { persona_id: '', system_prompt: '' }],
      persona_folders: [{ folder_id: 'folder-1', name: 'Main', parent_id: null, sort_order: 0 }],
      cron_jobs: [{
        job_id: 'job-1', name: 'morning', job_type: 'active_agent',
        cron_expression: '0 9 * * *', timezone: 'Asia/Shanghai', enabled: true,
        payload: { session: 'main:GroupMessage:123456789', note: 'say good morning' },
      }, {
        job_id: 'job-2', name: 'dm', job_type: 'active_agent',
        cron_expression: '0 9 * * *', payload: { session: 'main:FriendMessage:42', note: 'hi' },
      }],
      conversations_v3: [{ id: 1 }, { id: 2 }],
      api_keys: [{ id: 1, key: 'should-never-import' }],
    });
    const cmdConfig = JSON.stringify({
      provider_sources: [{
        id: 'openai-main', provider: 'openai', enable: true,
        api_base: 'https://api.example.com/v1', key: ['sk-plaintext-test-key'],
      }],
      provider: [{
        id: 'gpt-test', enable: true, provider_source_id: 'openai-main', model: 'gpt-test-1',
      }],
      provider_settings: { default_provider_id: 'gpt-test', request_max_retries: 2 },
      platform_settings: { rate_limit: { time: 60, count: 5 }, wake_prefix: ['/'] },
      platform: [{ id: 'qq', type: 'aiocqhttp', token: 'platform-token' }],
      dashboard: { username: 'astrbot', password: 'hash' },
    });
    const mcpConfig = JSON.stringify({
      mcpServers: {
        demo: { command: 'demo-mcp', args: ['--stdio'], env: { DEMO_API_KEY: 'mcp-secret', PLAIN: 'keep' } },
        remote: { url: 'https://mcp.example.com/rpc', headers: { Authorization: 'Bearer x', 'X-Plain': 'keep' } },
      },
    });
    const manifest = JSON.stringify({
      version: '1.1', astrbot_version: '4.9.0', exported_at: '2026-12-01T00:00:00Z',
      has_knowledge_bases: true, has_config: true,
      schema_version: { main_db: 'v4', kb_db: 'v1' },
      tables: { main_db: ['personas', 'persona_folders', 'cron_jobs', 'conversations_v3', 'api_keys'] },
      directories: ['plugins', 'skills', 't2i_templates'],
      checksums: {
        'databases/main_db.json': `sha256:${createHash('sha256').update(mainDb).digest('hex')}`,
        'config/cmd_config.json': `sha256:${createHash('sha256').update(cmdConfig).digest('hex')}`,
      },
    });
    const zip = zipStore([
      { name: 'manifest.json', data: Buffer.from(manifest) },
      { name: 'databases/main_db.json', data: Buffer.from(mainDb) },
      { name: 'databases/kb_metadata.json', data: Buffer.from('{"knowledge_bases":[{}]}') },
      { name: 'config/cmd_config.json', data: Buffer.from(cmdConfig) },
      { name: 'config/mcp_server.json', data: Buffer.from(mcpConfig) },
      { name: 'directories/plugins/demo/main.py', data: Buffer.from('print(1)') },
      { name: 'directories/skills/demo-skill/SKILL.md', data: Buffer.from('---\nname: demo-skill\ndescription: demo\n---\nDo demo things.\n') },
      { name: 'directories/skills/demo-skill/notes.txt', data: Buffer.from('notes') },
      { name: 'directories/t2i_templates/fancy.html', data: Buffer.from('<html>{{ text }}</html>') },
      { name: 'files/attachments/att-1.png', data: Buffer.from('png') },
    ]);
    const uploaded = await call('POST', '/api/v1/backups/upload', {
      deps,
      body: { fields: {}, files: [{ name: 'file', filename: 'astrbot_backup.zip', contentType: 'application/zip', data: zip }] },
    });
    expect(uploaded.status).toBe(200);

    const checked = await call('POST', '/api/v1/backups/{filename}/check', {
      deps, params: { filename: 'astrbot_backup.zip' },
    });
    expect(checked.body.data.format).toBe('astrbot');
    expect(checked.body.data.valid).toBe(true);
    expect(checked.body.data.can_import).toBe(true);
    expect(checked.body.data.backup_version).toBe('4.9.0');
    const plan = checked.body.data.backup_summary.import_plan;
    expect(plan.mapped).toContainEqual({ kind: 'personas', count: 1 });
    expect(plan.mapped).toContainEqual({ kind: 'providers', count: 1 });
    expect(plan.mapped).toContainEqual({ kind: 'skills', count: 1 });
    expect(plan.dropped.map((item: Rec) => item.kind)).toEqual(expect.arrayContaining([
      'table:conversations_v3', 'table:api_keys', 'platform_adapters',
      'directories:plugins', 'knowledge_bases', 'cron_jobs_unmappable',
    ]));
    expect(checked.body.data.warnings.join(' ')).toContain('partial import');

    const imported = await call('POST', '/api/v1/backups/{filename}/import', {
      deps, params: { filename: 'astrbot_backup.zip' }, body: { confirmed: true },
    });
    expect(imported.status).toBe(200);
    expect(imported.body.data.format).toBe('astrbot');
    expect(imported.body.data.imported).toMatchObject({
      personas: 1, persona_folders: 1, provider_sources: 1, providers: 1,
      mcp_servers: 2, skills: 1, t2i_templates: 1, cron_jobs: 1,
    });
    expect(imported.body.data.pre_restore_backup).toMatch(/\.zip$/);
    // Persona file + meta landed.
    expect(fs.readFileSync(path.join(dataDir, 'characters', 'alice.md'), 'utf8'))
      .toContain('You are Alice');
    const meta = await storage.get<Rec>('persona-meta:v1');
    expect(meta?.folders).toHaveLength(1);
    expect(meta?.personas?.alice?.begin_dialogs).toEqual(['hi', 'hello']);
    // Provider merged into config.json with the plaintext key env-ified.
    const configJson = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
    expect(configJson).not.toContain('sk-plaintext-test-key');
    expect(configJson).not.toContain('platform-token');
    const parsedConfig = JSON.parse(configJson) as Rec;
    expect(parsedConfig.provider_settings.default_provider_id).toBe('gpt-test');
    expect(parsedConfig.provider_sources[0].key[0]).toMatch(/^\$\{ASTRBOT_IMPORT_/);
    expect(parsedConfig.platform_settings.rate_limit).toEqual({ time: 60, count: 5 });
    expect(parsedConfig.platform).toBeUndefined();
    const envLocal = fs.readFileSync(path.join(dataDir, '.env.local'), 'utf8');
    expect(envLocal).toContain('sk-plaintext-test-key');
    expect(imported.body.data.env_vars.length).toBe(1);
    // Skill + t2i + cron (disabled) landed; MCP disabled with secrets stripped.
    expect(fs.existsSync(path.join(dataDir, 'skills', 'demo-skill', 'SKILL.md'))).toBe(true);
    const cron = await call('GET', '/api/v1/cron/jobs', { deps });
    const job = (cron.body.data.items as Rec[]).find((item) => item.id === 'job-1');
    expect(job?.enabled).toBe(false);
    expect(job?.payload).toMatchObject({ type: 'cron.prompt', channelId: '123456789' });
    const systemConfig = await storage.get<Rec>('v1-config:system');
    const servers = systemConfig?.mohobot?.mcp?.servers as Rec[] | undefined;
    expect(servers?.map((server) => server.id).sort()).toEqual(['demo', 'remote']);
    expect(servers?.every((server) => server.enabled === false)).toBe(true);
    expect(JSON.stringify(servers)).not.toContain('mcp-secret');
    expect(JSON.stringify(servers)).not.toContain('Bearer x');

    // Re-import is a merge: existing skill/cron/mcp are skipped, not duplicated.
    const again = await call('POST', '/api/v1/backups/{filename}/import', {
      deps, params: { filename: 'astrbot_backup.zip' }, body: { confirmed: true },
    });
    expect(again.status).toBe(200);
    expect(again.body.data.imported.skills).toBe(0);
    expect(again.body.data.imported.cron_jobs).toBe(0);
    expect(again.body.data.imported.mcp_servers).toBe(0);
  });

  it('AstrBot package with a bad checksum or nothing mappable cannot be imported', async () => {
    const { deps } = await makeDeps();
    const corrupt = zipStore([
      {
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify({
          version: '1.1', astrbot_version: '4.9.0', has_config: true,
          checksums: { 'config/cmd_config.json': `sha256:${'0'.repeat(64)}` },
        })),
      },
      { name: 'config/cmd_config.json', data: Buffer.from('{"provider":[]}') },
    ]);
    await call('POST', '/api/v1/backups/upload', {
      deps,
      body: { fields: {}, files: [{ name: 'file', filename: 'corrupt.zip', contentType: 'application/zip', data: corrupt }] },
    });
    const checkedCorrupt = await call('POST', '/api/v1/backups/{filename}/check', {
      deps, params: { filename: 'corrupt.zip' },
    });
    expect(checkedCorrupt.body.data.valid).toBe(false);
    expect(checkedCorrupt.body.data.error).toContain('checksum mismatch');

    const empty = zipStore([
      { name: 'directories/plugins/demo/main.py', data: Buffer.from('print(1)') },
      { name: 'databases/main_db.json', data: Buffer.from('{"conversations_v3":[{}]}') },
    ]);
    await call('POST', '/api/v1/backups/upload', {
      deps,
      body: { fields: {}, files: [{ name: 'file', filename: 'empty-astrbot.zip', contentType: 'application/zip', data: empty }] },
    });
    const checkedEmpty = await call('POST', '/api/v1/backups/{filename}/check', {
      deps, params: { filename: 'empty-astrbot.zip' },
    });
    expect(checkedEmpty.body.data.valid).toBe(true);
    expect(checkedEmpty.body.data.can_import).toBe(false);
    expect(checkedEmpty.body.data.error).toContain('nothing in it maps');
    const importedEmpty = await call('POST', '/api/v1/backups/{filename}/import', {
      deps, params: { filename: 'empty-astrbot.zip' }, body: { confirmed: true },
    });
    expect(importedEmpty.status).toBe(422);
  });

  it('chunked backup upload reuses FilesStore sessions', async () => {
    const { deps, dataDir } = await makeDeps();
    const filesStore = new FilesStore({ dataDir, chunkSize: 16 });
    const withStore = { ...deps, filesStore };
    const payload = zipStore([{ name: 'x.txt', data: Buffer.from('chunked-backup-content') }]);
    const init = await call('POST', '/api/v1/backups/upload/init', {
      deps: withStore, body: { filename: 'chunked.zip', total_size: payload.length },
    });
    expect(init.status).toBe(200);
    const uploadId = init.body.data.upload_id as string;
    const totalChunks = init.body.data.total_chunks as number;
    for (let i = 0; i < totalChunks; i += 1) {
      const chunk = payload.subarray(i * 16, (i + 1) * 16);
      const res = await call('POST', '/api/v1/backups/upload/chunk', {
        deps: withStore,
        body: {
          fields: { upload_id: uploadId, chunk_index: String(i) },
          files: [{ name: 'chunk', filename: 'chunk', contentType: 'application/octet-stream', data: Buffer.from(chunk) }],
        },
      });
      expect(res.status).toBe(200);
    }
    const status = await call('POST', '/api/v1/backups/upload/status', {
      deps: withStore, body: { upload_id: uploadId },
    });
    expect(status.body.data.complete).toBe(true);
    const complete = await call('POST', '/api/v1/backups/upload/complete', {
      deps: withStore, body: { upload_id: uploadId },
    });
    expect(complete.body.data.filename).toBe('chunked.zip');
    const listed = await call('GET', '/api/v1/backups', { deps: withStore });
    expect(listed.body.data.items.map((i: Rec) => i.filename)).toContain('chunked.zip');
    filesStore.close();
  });
});

describe('commands / tools / skills', () => {
  it('lists real commands/tools and persists enable/alias/permission writes', async () => {
    const { deps, storage } = await makeDeps();
    const appliedPolicies: Rec[] = [];
    const withFanout = {
      ...deps,
      applyToolCommandPolicy: async (policy: Rec) => {
        appliedPolicies.push(policy);
        return { applied: true, bots: [{ botId: 'main', refreshed: true }] };
      },
      opts: {
        ...deps.opts,
        mcp: { tools: () => [{ server: 'srv', name: 'search', description: 'web search' }] },
      },
      pluginCommands: () => [{ pluginId: 'fun', name: 'hi', description: 'say hi' }],
    };

    const commands = await call('GET', '/api/v1/commands', { deps: withFanout });
    const names = commands.body.data.items.map((i: Rec) => i.handler_full_name);
    expect(names).toContain('operator.diag');
    expect(names).toContain('admin.favor');
    expect(names).toContain('fun.hi');
    expect(commands.body.data.summary.disabled).toBe(0);
    expect(route('PATCH', '/api/v1/commands/{command_id}').status).toBe('real');
    expect(route('PATCH', '/api/v1/tools/{tool_id}/enabled').status).toBe('real');
    expect(route('PATCH', '/api/v1/tools/{tool_id}/permission').status).toBe('real');

    // Command disable + rename + permission persist and reflect in list.
    const patch = await call('PATCH', '/api/v1/commands/{command_id}', {
      deps: withFanout, params: { command_id: 'fun.hi' },
      body: { enabled: false, alias: 'hello', aliases: ['hey'], permission_group: 'admin' },
    });
    expect(patch.status).toBe(200);
    expect(patch.body.data).toMatchObject({
      handler_full_name: 'fun.hi', enabled: false, current_fragment: 'hello',
      effective_command: 'hello', aliases: ['hey'], permission: 'admin',
      saved: true, applied: true, restart_required: false,
    });
    const after = await call('GET', '/api/v1/commands', { deps: withFanout });
    expect(after.body.data.summary.disabled).toBe(1);

    // Trigger collision with an existing command is refused.
    const collide = await call('PATCH', '/api/v1/commands/{command_id}', {
      deps: withFanout, params: { command_id: 'fun.hi' }, body: { alias: 'favor' },
    });
    expect(collide.status).toBe(409);

    const missing = await call('PATCH', '/api/v1/commands/{command_id}', {
      deps: withFanout, params: { command_id: 'nope.nope' }, body: { enabled: false },
    });
    expect(missing.status).toBe(404);
    const badPerm = await call('PATCH', '/api/v1/commands/{command_id}', {
      deps: withFanout, params: { command_id: 'fun.hi' }, body: { permission_group: 'root' },
    });
    expect(badPerm.status).toBe(400);

    // Tools: operator + builtin + MCP, source-qualified ids.
    const tools = await call('GET', '/api/v1/tools', { deps: withFanout });
    expect(Array.isArray(tools.body.data)).toBe(true);
    const byId = new Map(tools.body.data.map((t: Rec) => [t.id, t]));
    expect(byId.get('operator:diag')).toMatchObject({ active: true, permission: 'admin' });
    expect(byId.get('builtin:search_song')).toMatchObject({ active: true, origin: 'builtin' });
    expect(byId.get('mcp:srv:search')).toMatchObject({ active: true, origin: 'mcp' });

    // Disable an MCP tool by bare name (frontend shape): saved + applied
    // via fan-out, list reflects it, persistence survives a fresh read.
    const toggle = await call('PATCH', '/api/v1/tools/{tool_id}/enabled', {
      deps: withFanout, params: { tool_id: 'search' }, body: { enabled: false },
    });
    expect(toggle.status).toBe(200);
    expect(toggle.body.data).toMatchObject({
      id: 'mcp:srv:search', enabled: false, active: false,
      saved: true, applied: true, restart_required: false,
    });
    expect(appliedPolicies.at(-1)?.tools['mcp:srv:search']).toEqual({ enabled: false });
    const persisted = await storage.get<Rec>('v1-misc:commands-tools-policy');
    expect(persisted?.tools['mcp:srv:search']).toEqual({ enabled: false });
    expect(persisted?.commands['fun.hi']).toMatchObject({ enabled: false, alias: 'hello' });
    const toolsAfter = await call('GET', '/api/v1/tools', { deps: withFanout });
    expect(toolsAfter.body.data.find((t: Rec) => t.id === 'mcp:srv:search').active).toBe(false);
    const onlyDisabled = await call('GET', '/api/v1/tools', {
      deps: withFanout, query: { enabled: 'false' },
    });
    expect(onlyDisabled.body.data.map((t: Rec) => t.id)).toEqual(['mcp:srv:search']);

    // Re-enable restores.
    const restore = await call('PATCH', '/api/v1/tools/{tool_id}/enabled', {
      deps: withFanout, params: { tool_id: 'mcp:srv:search' }, body: { enabled: true },
    });
    expect(restore.body.data.active).toBe(true);

    // Permission override persists and is reported configured.
    const perm = await call('PATCH', '/api/v1/tools/{tool_id}/permission', {
      deps: withFanout, params: { tool_id: 'search_song' }, body: { permission: 'admin' },
    });
    expect(perm.status).toBe(200);
    expect(perm.body.data).toMatchObject({
      id: 'builtin:search_song', permission: 'admin', permission_configured: true, applied: true,
    });
    const badToolPerm = await call('PATCH', '/api/v1/tools/{tool_id}/permission', {
      deps: withFanout, params: { tool_id: 'search_song' }, body: { permission: 'root' },
    });
    expect(badToolPerm.status).toBe(400);
    const missingTool = await call('PATCH', '/api/v1/tools/{tool_id}/enabled', {
      deps: withFanout, params: { tool_id: 'nope' }, body: { enabled: false },
    });
    expect(missingTool.status).toBe(404);

  });

  it('reports saved-but-not-applied for tools when no fan-out is wired', async () => {
    const { deps } = await makeDeps();
    const toggle = await call('PATCH', '/api/v1/tools/{tool_id}/enabled', {
      deps, params: { tool_id: 'search_song' }, body: { enabled: false },
    });
    expect(toggle.status).toBe(200);
    expect(toggle.body.data).toMatchObject({
      saved: true, applied: false, restart_required: true,
    });
    // Operator tools gate at dispatch from KV, so they apply regardless.
    const opToggle = await call('PATCH', '/api/v1/tools/{tool_id}/enabled', {
      deps, params: { tool_id: 'diag' }, body: { enabled: false },
    });
    expect(opToggle.body.data).toMatchObject({ applied: true, restart_required: false });
    const commands = await call('GET', '/api/v1/commands', { deps });
    const diag = commands.body.data.items.find((i: Rec) => i.handler_full_name === 'operator.diag');
    expect(diag.enabled).toBe(false);
  });
});

describe('config-routes / session rules / groups', () => {
  it('persists routing, rules and groups in KV with applied=true (runtime consumed)', async () => {
    const { deps, storage } = await makeDeps();
    await storage.save('session:main:chan-1:user-1', { kind: 'session' });

    const upsert = await call('PUT', '/api/v1/config-routes/{umo}', {
      deps, params: { umo: 'main:GroupMessage:chan-1' }, body: { config_id: 'default' },
    });
    expect(upsert.body.data.applied).toBe(true);
    expect(upsert.body.data.consumed_fields).toContain('platform_settings.rate_limit.count');
    expect(upsert.body.data.stored_only_fields).toContain('provider_settings.default_provider_id');
    const replaced = await call('PUT', '/api/v1/config-routes', {
      deps, body: { routing: { 'main:*:*': 'default' } },
    });
    expect(replaced.body.data.routing).toEqual({ 'main:*:*': 'default' });
    const listed = await call('GET', '/api/v1/config-routes', { deps });
    expect(listed.body.data.routing).toEqual({ 'main:*:*': 'default' });
    const removed = await call('DELETE', '/api/v1/config-routes/{umo}', {
      deps, params: { umo: 'main:*:*' },
    });
    expect(removed.body.data.deleted).toBe(true);

    const rule = await call('POST', '/api/v1/sessions/rules', {
      deps,
      body: {
        umo: 'main:FriendMessage:user-1', rule_key: 'config_overrides',
        rule_value: { 'provider_settings.enable': false }, user_alias: 'Alice',
      },
    });
    expect(rule.body.data.overrides).toEqual({ 'provider_settings.enable': false });
    expect(rule.body.data.user_alias).toBe('Alice');
    const rules = await call('GET', '/api/v1/sessions/rules', { deps, query: { page: 1, page_size: 100 } });
    expect(rules.body.data.total).toBe(1);
    expect(rules.body.data.rules[0].umo).toBe('main:FriendMessage:user-1');
    const overrides = await call('GET', '/api/v1/sessions/overrides', {
      deps, query: { umo: 'main:FriendMessage:user-1' },
    });
    expect(overrides.body.data.display_name).toBe('Alice');

    const active = await call('GET', '/api/v1/sessions/active-umos', { deps });
    expect(active.body.data.umos).toContain('main:FriendMessage:user-1');
    const senders = await call('GET', '/api/v1/sessions/senders', { deps });
    expect(senders.body.data.senders[0].sender_id).toBe('user-1');

    const group = await call('POST', '/api/v1/session-groups', {
      deps, body: { name: 'friends', umos: ['main:FriendMessage:user-1'], profile_id: 'default' },
    });
    expect(group.body.data.applied).toBe(true);
    expect(group.body.data.profile_id).toBe('default');
    expect(group.status).toBe(201);
    const groupId = group.body.data.id as string;
    const updated = await call('PUT', '/api/v1/session-groups/{group_id}', {
      deps, params: { group_id: groupId }, body: { add_umos: ['main:FriendMessage:user-2'] },
    });
    expect(updated.body.data.umos).toHaveLength(2);
    const groups = await call('GET', '/api/v1/session-groups', { deps });
    expect(groups.body.data.groups).toHaveLength(1);

    const cleared = await call('POST', '/api/v1/sessions/rules/delete', {
      deps, body: { umo: 'main:FriendMessage:user-1', rule_key: 'config_binding' },
    });
    expect(cleared.body.data.deleted).toBe(1);
    const deletedGroup = await call('DELETE', '/api/v1/session-groups/{group_id}', {
      deps, params: { group_id: groupId },
    });
    expect(deletedGroup.body.data.deleted).toBe(true);
  });
});

describe('updates / trace / t2i / bridge surface', () => {
  it('updates reads are real, apply refused by default (opt-in off), pip refused; trace is real (see trace.test.ts)', async () => {
    const { deps } = await makeDeps();
    // tmp root 不是 git checkout：check 如实报 state，不编造 has_update。
    const check = await call('GET', '/api/v1/updates/check', { deps });
    expect(check.body.data.checked).toBe(false);
    expect(check.body.data.has_update).toBeNull();
    expect(check.body.data.state).toBe('not_a_git_checkout');
    expect(check.body.data.degraded).toBe(false);
    expect(check.body.data.current_version).toBeTruthy();
    const releases = await call('GET', '/api/v1/updates/releases', { deps });
    expect(releases.body.data).toMatchObject({ items: [], total: 0, source: 'none', degraded: false });
    const progress = await call('GET', '/api/v1/updates/progress/{task_id}', {
      deps, params: { task_id: 'nope' },
    });
    expect(progress.status).toBe(404);
    expect(progress.body.message).toContain('no update is running');
    const core = await call('POST', '/api/v1/updates/core', { deps, body: {} });
    expect(core.status).toBe(409);
    expect(core.body.data.degraded).toBe(true);
    expect(core.body.data.controlled_flow.join(' ')).toContain('npm run update');
    const dashboard = await call('POST', '/api/v1/updates/dashboard', { deps, body: {} });
    expect(dashboard.status).toBe(409);
    expect(dashboard.body.data.kind).toBe('dashboard');
    const pip = await call('POST', '/api/v1/pip/install', { deps, body: { package: 'x' } });
    expect(pip.status).toBe(409);
    const changelogs = await call('GET', '/api/v1/changelogs', { deps });
    expect(changelogs.body.data.versions).toEqual([]);
    expect(changelogs.body.data).toMatchObject({ source: 'none', degraded: false });
    const changelog = await call('GET', '/api/v1/changelogs/{version}', {
      deps, params: { version: '1.0.0' },
    });
    expect(changelog.status).toBe(404);
    // 路由 status：读 real；apply 默认 opt-in 关、默认部署只会 409
    // 拒绝，故 degraded（opt-in 后受控执行，成功 payload 带
    // degraded:false 明示）；pip 无 Python 消费者 degraded。
    for (const pathName of [
      '/api/v1/updates/check', '/api/v1/updates/releases',
      '/api/v1/updates/progress/{task_id}', '/api/v1/changelogs', '/api/v1/changelogs/{version}',
    ]) expect(route('GET', pathName).status, pathName).toBe('real');
    for (const pathName of ['/api/v1/updates/core', '/api/v1/updates/dashboard']) {
      const r = route('POST', pathName);
      expect(r.status, pathName).toBe('degraded');
      expect(r.risk, pathName).toBe('dangerous');
      expect(r.confirmation, pathName).toBe(true);
    }
    const pipRoute = route('POST', '/api/v1/pip/install');
    expect(pipRoute.status).toBe('degraded');
    expect(pipRoute.risk).toBe('dangerous');
    expect(pipRoute.confirmation).toBe(true);
    const history = await call('GET', '/api/v1/trace/history', { deps, query: { page: 1 } });
    expect(history.body.data.traces).toEqual([]);
    expect(history.body.data.degraded).toBeUndefined();
    const detail = await call('GET', '/api/v1/trace/{trace_id}', { deps, params: { trace_id: 'x' } });
    expect(detail.status).toBe(404);
    const settings = await call('PUT', '/api/v1/trace/settings', { deps, body: { enabled: true } });
    expect(settings.status).toBe(200);
    expect(settings.body.data.enabled).toBe(true);
  });

  it('t2i templates persist in KV, base cannot be deleted', async () => {
    const { deps } = await makeDeps();
    const list = await call('GET', '/api/v1/t2i/templates', { deps });
    expect(list.body.data).toEqual(['base']);
    const created = await call('POST', '/api/v1/t2i/templates', {
      deps, body: { name: 'card', content: '<div>hi</div>' },
    });
    expect(created.status).toBe(201);
    const got = await call('GET', '/api/v1/t2i/templates/{name}', { deps, params: { name: 'card' } });
    expect(got.body.data.content).toBe('<div>hi</div>');
    const active = await call('PUT', '/api/v1/t2i/templates/active', { deps, body: { name: 'card' } });
    expect(active.body.data.active_template).toBe('card');
    const delBase = await call('DELETE', '/api/v1/t2i/templates/{name}', { deps, params: { name: 'base' } });
    expect(delBase.status).toBe(409);
    const del = await call('DELETE', '/api/v1/t2i/templates/{name}', { deps, params: { name: 'card' } });
    expect(del.body.data.deleted).toBe(true);
    const activeAfter = await call('GET', '/api/v1/t2i/templates/active', { deps });
    expect(activeAfter.body.data.active_template).toBe('base');
    expect(activeAfter.body.data.applied).toBe(true);
  });

  it('t2i render consumes the active template as SVG; PNG refused honestly', async () => {
    const { deps } = await makeDeps();
    for (const [method, pathName] of [
      ['GET', '/api/v1/t2i/templates'], ['POST', '/api/v1/t2i/templates'],
      ['GET', '/api/v1/t2i/templates/active'], ['PUT', '/api/v1/t2i/templates/active'],
      ['POST', '/api/v1/t2i/templates/default/reset'],
      ['GET', '/api/v1/t2i/templates/{name}'], ['PUT', '/api/v1/t2i/templates/{name}'],
      ['DELETE', '/api/v1/t2i/templates/{name}'], ['POST', '/api/v1/t2i/render'],
    ] as const) expect(route(method, pathName).status).toBe('real');

    const dark = '<html><head><style>body{background:#112233;color:#ffffff}'
      + '</style><script src="https://evil.example/x.js"></script></head>'
      + '<body><div class="t2i">{{ text | safe }}</div></body></html>';
    await call('POST', '/api/v1/t2i/templates', { deps, body: { name: 'dark', content: dark } });
    await call('PUT', '/api/v1/t2i/templates/active', { deps, body: { name: 'dark' } });

    // No template named -> active template drives the render.
    const rendered = await call('POST', '/api/v1/t2i/render', {
      deps, body: { text: '你好 <b>世界</b>' },
    });
    expect(rendered.status).toBe(200);
    expect(rendered.body.data).toMatchObject({
      format: 'svg', content_type: 'image/svg+xml', template: 'dark',
    });
    expect(rendered.body.data.svg).toContain('fill="#112233"');
    expect(rendered.body.data.svg).toContain('&lt;b&gt;');
    expect(rendered.body.data.svg).not.toContain('evil.example');
    expect(rendered.body.data.width).toBe(800);
    expect(rendered.body.data.height).toBeGreaterThan(0);

    // Named template overrides active; base falls back to the default.
    const base = await call('POST', '/api/v1/t2i/render', {
      deps, body: { text: 'hi', template: 'base', width: 640 },
    });
    expect(base.body.data.template).toBe('base');
    expect(base.body.data.width).toBe(640);
    expect(base.body.data.svg).toContain('fill="#ffffff"');

    // html format: sanitized + substituted, text escaped despite | safe.
    const html = await call('POST', '/api/v1/t2i/render', {
      deps, body: { text: '<i>x</i>', format: 'html' },
    });
    expect(html.body.data.format).toBe('html');
    expect(html.body.data.html).toContain('&lt;i&gt;x&lt;/i&gt;');
    expect(html.body.data.html).not.toContain('<script');
    expect(html.body.data.html).not.toContain('evil.example');

    // No rasterizer dependency -> PNG is an explicit structured 422
    // (SVG-only capabilities), never a fake image.
    const png = await call('POST', '/api/v1/t2i/render', {
      deps, body: { text: 'hi', format: 'png' },
    });
    expect(png.status).toBe(422);
    expect(png.body.message).toContain('SVG-only');
    expect(png.body.message).toContain('format=svg');
    expect(png.body.data.capabilities).toMatchObject({
      supported_formats: ['svg', 'html'],
      png: { available: false },
    });
    expect(png.body.data.capabilities.png.hint).toContain('browser');
    // Success responses carry the same capability block.
    expect(rendered.body.data.capabilities.png.available).toBe(false);

    // Inline template_content renders unsaved editor content, same
    // sanitization, without persisting a template.
    const inline = await call('POST', '/api/v1/t2i/render', {
      deps,
      body: {
        text: 'inline <b>preview</b>',
        template_content: '<style>body{background:#000000;color:#ffffff}</style>'
          + '<script src="https://evil.example/x.js"></script>{{ text | safe }}',
      },
    });
    expect(inline.status).toBe(200);
    expect(inline.body.data.template).toBe('inline');
    expect(inline.body.data.svg).toContain('fill="#000000"');
    expect(inline.body.data.svg).toContain('&lt;b&gt;');
    expect(inline.body.data.svg).not.toContain('evil.example');
    const listAfter = await call('GET', '/api/v1/t2i/templates', { deps });
    expect(listAfter.body.data).not.toContain('inline');

    const missing = await call('POST', '/api/v1/t2i/render', {
      deps, body: { text: 'hi', template: 'nope' },
    });
    expect(missing.status).toBe(404);
    const empty = await call('POST', '/api/v1/t2i/render', { deps, body: { text: '  ' } });
    expect(empty.status).toBe(400);

    // Resetting default restores the built-in base content.
    const reset = await call('POST', '/api/v1/t2i/templates/default/reset', { deps });
    expect(reset.body.data.applied).toBe(true);
    expect(reset.body.data.content).toContain('{{ text | safe }}');
  });
});

describe('AstrBot 4.28 sessions list + batch provider/service', () => {
  async function seedSessions() {
    const ctx = await makeDeps();
    const { storage, dataDir } = ctx;
    await storage.save('session:main:chan-1', { messages: [] });
    await storage.save('session:main:dm-1:user-9', { messages: [] });
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
      provider_sources: [
        { id: 'src', type: 'openai_chat_completion', api_base: 'https://example.invalid/v1', key: ['${TEST_KEY}'] },
        { id: 'tts-src', type: 'openai_tts_api', api_base: 'https://example.invalid/v1', key: ['${TEST_KEY}'] },
      ],
      provider: [
        { id: 'alt/model', provider_source_id: 'src', model: 'model', enable: true },
        { id: 'tts/voice', provider_source_id: 'tts-src', model: 'voice', enable: true },
        { id: 'off/model', provider_source_id: 'src', model: 'model', enable: false },
      ],
      provider_settings: {},
    }), 'utf8');
    return ctx;
  }

  it('GET /sessions lists the unified UMO table with filters + pagination', async () => {
    const { deps } = await seedSessions();
    const all = await call('GET', '/api/v1/sessions', { deps, query: {} });
    expect(all.status).toBe(200);
    expect(all.body.data.total).toBe(2);
    expect(all.body.data.sessions.map((s: Rec) => s.umo).sort()).toEqual([
      'main:FriendMessage:user-9', 'main:GroupMessage:chan-1',
    ]);
    const group = await call('GET', '/api/v1/sessions', {
      deps, query: { message_type: 'GroupMessage', platform: 'main', page: '1', page_size: '1' },
    });
    expect(group.body.data.total).toBe(1);
    expect(group.body.data.sessions[0]).toMatchObject({
      umo: 'main:GroupMessage:chan-1', platform: 'main',
      session_enabled: true, llm_enabled: true, tts_enabled: true,
      provider_id: null, active: true,
    });
    const search = await call('GET', '/api/v1/sessions', { deps, query: { search: 'user-9' } });
    expect(search.body.data.total).toBe(1);
  });

  it('PATCH provider validates against configured providers and persists per session', async () => {
    const { deps } = await seedSessions();
    const bad = await call('PATCH', '/api/v1/sessions/provider', {
      deps, body: { umo: 'main:GroupMessage:chan-1', provider_id: 'nope/model' },
    });
    expect(bad.status).toBe(400);
    const wrongType = await call('PATCH', '/api/v1/sessions/provider', {
      deps, body: { umo: 'main:GroupMessage:chan-1', provider_id: 'tts/voice' },
    });
    expect(wrongType.status).toBe(400);
    const disabled = await call('PATCH', '/api/v1/sessions/provider', {
      deps, body: { umo: 'main:GroupMessage:chan-1', provider_id: 'off/model' },
    });
    expect(disabled.status).toBe(400);

    const okRes = await call('PATCH', '/api/v1/sessions/provider', {
      deps, body: { scope: 'group', provider_id: 'alt/model', provider_type: 'chat_completion' },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.data).toMatchObject({ updated: 1, provider_id: 'alt/model', applied: true });
    const listed = await call('GET', '/api/v1/sessions', { deps, query: { message_type: 'GroupMessage' } });
    expect(listed.body.data.sessions[0].provider_id).toBe('alt/model');
    expect(listed.body.data.sessions[0].providers.chat_completion).toBe('alt/model');

    const tts = await call('PATCH', '/api/v1/sessions/provider', {
      deps,
      body: { umos: ['main:GroupMessage:chan-1'], provider_id: 'tts/voice', provider_type: 'text_to_speech' },
    });
    expect(tts.status).toBe(200);
    expect(tts.body.data.stored_only_fields).toContain('session_provider.text_to_speech');

    const cleared = await call('PATCH', '/api/v1/sessions/provider', {
      deps, body: { umo: 'main:GroupMessage:chan-1', provider_id: null },
    });
    expect(cleared.status).toBe(200);
    const after = await call('GET', '/api/v1/sessions', { deps, query: { message_type: 'GroupMessage' } });
    expect(after.body.data.sessions[0].provider_id).toBeNull();
    expect(after.body.data.sessions[0].providers.text_to_speech).toBe('tts/voice');
  });

  it('PATCH service batch-toggles session/LLM/TTS and mirrors provider enable', async () => {
    const { deps, storage } = await seedSessions();
    const res = await call('PATCH', '/api/v1/sessions/service', {
      deps, body: { scope: 'all', llm_enabled: false, tts_enabled: false },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.updated).toBe(2);
    const listed = await call('GET', '/api/v1/sessions', { deps, query: {} });
    for (const session of listed.body.data.sessions) {
      expect(session).toMatchObject({ session_enabled: true, llm_enabled: false, tts_enabled: false });
    }
    const rule = await storage.get<Rec>(
      `v1-misc:session-rule:${encodeURIComponent('main:GroupMessage:chan-1')}`,
    );
    expect(rule?.rules.config_overrides.provider_settings.enable).toBe(false);

    expect((await call('PATCH', '/api/v1/sessions/service', {
      deps, body: { scope: 'all' },
    })).status).toBe(400);
    expect((await call('PATCH', '/api/v1/sessions/service', {
      deps, body: { scope: 'custom_group', llm_enabled: true },
    })).status).toBe(400);
    expect((await call('PATCH', '/api/v1/sessions/provider', {
      deps, body: { provider_id: 'alt/model' },
    })).status).toBe(400);
  });
});
