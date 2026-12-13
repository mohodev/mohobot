import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  applyUpdate,
  checkForUpdates,
  clearUpdateCheckCache,
  compareSemver,
  getChangelog,
  listChangelogs,
  listReleases,
  parseChangelog,
  pipInstallRefusal,
  sanitizeGitError,
  updateApplyRefusal,
  updateProgress,
  type UpdateGitResult,
  type UpdateGitRunner,
  type UpdateSpawnSpec,
} from './updates.js';

type Rec = Record<string, any>;

const HEAD = 'a'.repeat(40);
const REMOTE_HEAD = 'b'.repeat(40);

const tmpDirs: string[] = [];
function tmpRoot(version = '1.2.3'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moho-updates-'));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'mohobot', version }));
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => clearUpdateCheckCache());

/** 按 args 精确匹配的 mock git；未登记的命令 code=1。记录调用序列。 */
function mockGit(table: Record<string, Partial<UpdateGitResult>>) {
  const calls: string[] = [];
  const runner: UpdateGitRunner = {
    async run(args) {
      const key = args.join(' ');
      calls.push(key);
      const hit = table[key];
      if (!hit) return { code: 1, stdout: '', stderr: `unexpected: ${key}` };
      return { code: 0, stdout: '', stderr: '', ...hit };
    },
  };
  return { runner, calls };
}

function gitTable(overrides: Record<string, Partial<UpdateGitResult>> = {}) {
  return {
    'rev-parse HEAD': { stdout: `${HEAD}\n` },
    'symbolic-ref --quiet --short HEAD': { stdout: 'master\n' },
    'rev-parse --abbrev-ref --symbolic-full-name @{u}': { stdout: 'origin/master\n' },
    'rev-parse @{u}': { stdout: `${HEAD}\n` },
    'rev-list --left-right --count HEAD...@{u}': { stdout: '0\t0\n' },
    'status --porcelain --untracked-files=no': { stdout: '' },
    remote: { stdout: 'origin\n' },
    'ls-remote --heads --tags origin': {
      stdout: `${HEAD}\trefs/heads/master\n${HEAD}\trefs/tags/v1.2.3\n`,
    },
    ...overrides,
  };
}

describe('updates check', () => {
  it('up_to_date when remote head matches local HEAD', async () => {
    const root = tmpRoot();
    const { runner } = mockGit(gitTable());
    const res = await checkForUpdates(root, { runner, env: {} }) as Rec;
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      current_version: '1.2.3', latest_version: '1.2.3',
      has_update: false, checked: true, state: 'up_to_date', degraded: false, cached: false,
    });
    expect(res.body.data.git).toMatchObject({ head: HEAD, branch: 'master', upstream: 'origin/master', ahead: 0, behind: 0, dirty: false });
    expect(res.body.data.remote).toEqual({ name: 'origin', branch: 'master', head: HEAD });
    // UI renders opt-in state from check: default off + how to enable.
    expect(res.body.data.dashboard_update).toMatchObject({
      env: 'MOHO_ALLOW_DASHBOARD_UPDATE', enabled: false,
    });
    expect(res.body.data.dashboard_update.how_to_enable).toContain('MOHO_ALLOW_DASHBOARD_UPDATE=1');
    expect(res.body.data.dashboard_update.behavior).toContain('no automatic restart');
  });

  it('update_available when behind fetched upstream', async () => {
    const root = tmpRoot();
    const { runner } = mockGit(gitTable({
      'rev-parse @{u}': { stdout: `${REMOTE_HEAD}\n` },
      'rev-list --left-right --count HEAD...@{u}': { stdout: '0\t3\n' },
      'ls-remote --heads --tags origin': { stdout: `${REMOTE_HEAD}\trefs/heads/master\n` },
    }));
    const res = await checkForUpdates(root, { runner, env: {} }) as Rec;
    expect(res.body.data).toMatchObject({ state: 'update_available', has_update: true, checked: true });
    expect(res.body.data.git.behind).toBe(3);
  });

  it('update_available when remote tag semver is newer', async () => {
    const root = tmpRoot();
    const { runner } = mockGit(gitTable({
      'ls-remote --heads --tags origin': {
        stdout: `${HEAD}\trefs/heads/master\n${REMOTE_HEAD}\trefs/tags/v1.3.0\n${REMOTE_HEAD}\trefs/tags/v1.3.0^{}\n`,
      },
    }));
    const res = await checkForUpdates(root, { runner, env: {} }) as Rec;
    expect(res.body.data).toMatchObject({
      state: 'update_available', has_update: true, latest_version: '1.3.0',
    });
  });

  it('remote_differs keeps has_update null instead of fabricating', async () => {
    const root = tmpRoot();
    const { runner } = mockGit(gitTable({
      'ls-remote --heads --tags origin': { stdout: `${REMOTE_HEAD}\trefs/heads/master\n` },
    }));
    const res = await checkForUpdates(root, { runner, env: {} }) as Rec;
    expect(res.body.data).toMatchObject({ state: 'remote_differs', has_update: null, checked: true });
    expect(res.body.data.note).toContain('cannot be proven');
  });

  it('check_failed on ls-remote error, URL sanitized, has_update null', async () => {
    const root = tmpRoot();
    const { runner } = mockGit(gitTable({
      'ls-remote --heads --tags origin': {
        code: 128,
        stderr: "fatal: unable to access 'https://user:secret-token@github.com/mohodev/mohobot.git/': Could not resolve host",
      },
    }));
    const res = await checkForUpdates(root, { runner, env: {} }) as Rec;
    expect(res.body.data).toMatchObject({ state: 'check_failed', has_update: null, checked: false });
    expect(res.body.data.error).not.toContain('secret-token');
    expect(res.body.data.error).not.toContain('github.com');
    expect(res.body.data.error).toContain('[remote-url]');
  });

  it('no_remote when git config has no remotes; ls-remote never runs', async () => {
    const root = tmpRoot();
    const { runner, calls } = mockGit(gitTable({ remote: { stdout: '' } }));
    const res = await checkForUpdates(root, { runner, env: {} }) as Rec;
    expect(res.body.data).toMatchObject({ state: 'no_remote', checked: false, has_update: false });
    expect(calls.some((c) => c.startsWith('ls-remote'))).toBe(false);
  });

  it('configured remote name not in git config is refused (no URL injection)', async () => {
    const root = tmpRoot();
    const { runner, calls } = mockGit(gitTable());
    const res = await checkForUpdates(root, {
      runner, env: { MOHO_UPDATE_REMOTE: 'https://evil.example/repo.git' },
    }) as Rec;
    expect(res.body.data.state).toBe('no_remote');
    expect(calls.some((c) => c.startsWith('ls-remote'))).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('evil.example');
  });

  it('check_disabled via env skips network, reports fetched-upstream state', async () => {
    const root = tmpRoot();
    const { runner, calls } = mockGit(gitTable({
      'rev-list --left-right --count HEAD...@{u}': { stdout: '1\t2\n' },
    }));
    const res = await checkForUpdates(root, { runner, env: { MOHO_UPDATE_CHECK: 'off' } }) as Rec;
    expect(res.body.data).toMatchObject({ state: 'check_disabled', checked: false, has_update: true });
    expect(calls.some((c) => c.startsWith('ls-remote'))).toBe(false);
  });

  it('not_a_git_checkout still reports local version honestly', async () => {
    const root = tmpRoot('2.0.0');
    const { runner } = mockGit({ 'rev-parse HEAD': { code: 128, stderr: 'not a git repository' } });
    const res = await checkForUpdates(root, { runner, env: {} }) as Rec;
    expect(res.body.data).toMatchObject({
      current_version: '2.0.0', state: 'not_a_git_checkout', has_update: null, checked: false, git: null,
    });
  });

  it('caches within TTL, refresh bypasses, expiry re-checks', async () => {
    const root = tmpRoot();
    const { runner, calls } = mockGit(gitTable());
    let now = 1_000_000;
    const deps = { runner, env: {}, now: () => now, cacheTtlMs: 60_000 };
    const lsCount = () => calls.filter((c) => c.startsWith('ls-remote')).length;
    const first = await checkForUpdates(root, deps) as Rec;
    const second = await checkForUpdates(root, deps) as Rec;
    expect(first.body.data.cached).toBe(false);
    expect(second.body.data.cached).toBe(true);
    expect(second.body.data.checked_at).toBe(first.body.data.checked_at);
    expect(lsCount()).toBe(1);
    const refreshed = await checkForUpdates(root, deps, { refresh: true }) as Rec;
    expect(refreshed.body.data.cached).toBe(false);
    expect(lsCount()).toBe(2);
    now += 61_000;
    const expired = await checkForUpdates(root, deps) as Rec;
    expect(expired.body.data.cached).toBe(false);
    expect(lsCount()).toBe(3);
  });
});

describe('updates releases', () => {
  const tagArgs = 'tag --list --sort=-v:refname --format=%(refname:short)%09%(creatordate:iso-strict)%09%(objectname)';
  it('lists local git tags with current marker', async () => {
    const root = tmpRoot();
    const { runner } = mockGit({
      [tagArgs]: { stdout: `v1.2.3\t2026-12-01T00:00:00+08:00\t${HEAD}\nv1.2.2\t2026-11-01T00:00:00+08:00\t${REMOTE_HEAD}\n` },
    });
    const res = await listReleases(root, { runner, env: {} }) as Rec;
    expect(res.body.data).toMatchObject({ total: 2, source: 'git-tags', current_version: '1.2.3', degraded: false });
    expect(res.body.data.items[0]).toMatchObject({ version: '1.2.3', tag: 'v1.2.3', current: true });
    expect(res.body.data.items[1].current).toBe(false);
  });

  it('no tags is a true empty set with note', async () => {
    const root = tmpRoot();
    const { runner } = mockGit({ [tagArgs]: { stdout: '' } });
    const res = await listReleases(root, { runner, env: {} }) as Rec;
    expect(res.body.data).toMatchObject({ items: [], total: 0, source: 'git-tags' });
    expect(res.body.data.note).toContain('no git tags');
  });
});

describe('changelogs', () => {
  it('parses CHANGELOG.md sections, get + 404 with available versions', async () => {
    const root = tmpRoot();
    fs.writeFileSync(path.join(root, 'CHANGELOG.md'), [
      '# Changelog', '',
      '## [1.2.3] - 2026-12-01', '', '- fixed things', '',
      '## v1.2.2 - 2026-11-01', '', '- older', '',
    ].join('\n'));
    const { runner } = mockGit({});
    const list = await listChangelogs(root, { runner, env: {} }) as Rec;
    expect(list.body.data).toMatchObject({ source: 'CHANGELOG.md', degraded: false });
    expect(list.body.data.versions).toEqual([
      { version: '1.2.3', date: '2026-12-01' },
      { version: '1.2.2', date: '2026-11-01' },
    ]);
    const got = await getChangelog(root, 'v1.2.3', { runner, env: {} }) as Rec;
    expect(got.status).toBe(200);
    expect(got.body.data.content).toContain('fixed things');
    const missing = await getChangelog(root, '9.9.9', { runner, env: {} }) as Rec;
    expect(missing.status).toBe(404);
    expect(missing.body.data.available_versions).toEqual(['1.2.3', '1.2.2']);
  });

  it('falls back to git-log summary when no CHANGELOG and no tags', async () => {
    const root = tmpRoot();
    const logArgs = 'log --max-count=50 --date=iso-strict --format=%H%x09%ad%x09%s';
    const log1Args = 'log --max-count=1 --date=iso-strict --format=%H%x09%ad%x09%s';
    const tagArgs = 'tag --list --sort=-v:refname --format=%(refname:short)%09%(creatordate:iso-strict)%09%(objectname)';
    const { runner } = mockGit({
      [tagArgs]: { stdout: '' },
      [log1Args]: { stdout: `${HEAD}\t2026-12-12T00:00:00+08:00\tfeat: x\n` },
      [logArgs]: { stdout: `${HEAD}\t2026-12-12T00:00:00+08:00\tfeat: x\n${REMOTE_HEAD}\t2026-12-11T00:00:00+08:00\tfix: y\n` },
    });
    const list = await listChangelogs(root, { runner, env: {} }) as Rec;
    expect(list.body.data).toMatchObject({ source: 'git-log', current_version: '1.2.3' });
    expect(list.body.data.versions[0].version).toBe('unreleased');
    const got = await getChangelog(root, 'unreleased', { runner, env: {} }) as Rec;
    expect(got.status).toBe(200);
    expect(got.body.data.commits).toHaveLength(2);
    expect(got.body.data.content).toContain('feat: x');
    const missing = await getChangelog(root, '1.2.3', { runner, env: {} }) as Rec;
    expect(missing.status).toBe(404);
    expect(missing.body.data.available_versions).toEqual(['unreleased']);
  });

  it('parseChangelog ignores non-version headings', () => {
    const entries = parseChangelog('# Changelog\n\n## Unreleased\n\n- wip\n\n## [1.0.0] - 2026-01-01\n\n- first\n');
    expect(entries).toEqual([{ version: '1.0.0', date: '2026-01-01', content: '- first' }]);
  });
});

describe('updates progress / apply', () => {
  it('progress 404 when no update lock exists', () => {
    const root = tmpRoot();
    const res = updateProgress(root, 'whatever') as Rec;
    expect(res.status).toBe(404);
    expect(res.body.message).toContain('no update is running');
    expect(res.body.data.controlled_flow.length).toBeGreaterThan(0);
  });

  it('progress reads lock owner + pid liveness; unknown id 404', () => {
    const root = tmpRoot();
    const lockDir = path.join(root, '.mohobot-update.lock');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'),
      JSON.stringify({ pid: 4242, startedAt: '2026-12-12T00:00:00.000Z' }));
    const running = updateProgress(root, 'current', { pidAlive: () => true }) as Rec;
    expect(running.status).toBe(200);
    expect(running.body.data).toMatchObject({
      task_id: '4242', status: 'running', pid: 4242, progress: null, degraded: false,
    });
    const byPid = updateProgress(root, '4242', { pidAlive: () => false }) as Rec;
    expect(byPid.body.data.status).toBe('stale_lock');
    expect(byPid.body.data.note).toContain('remove .mohobot-update.lock');
    const unknown = updateProgress(root, '9999', { pidAlive: () => true }) as Rec;
    expect(unknown.status).toBe(404);
  });

  it('apply refusal is 409 with controlled flow for core and dashboard', () => {
    for (const kind of ['core', 'dashboard'] as const) {
      const res = updateApplyRefusal(kind) as Rec;
      expect(res.status).toBe(409);
      expect(res.body.data).toMatchObject({ degraded: true, kind });
      expect(res.body.data.controlled_flow.join(' ')).toContain('npm run update');
      expect(res.body.data.check_endpoint).toContain('/api/v1/updates/check');
    }
  });
});

describe('updates apply (opt-in controlled, all mocked)', () => {
  const OPT_IN = { MOHO_ALLOW_DASHBOARD_UPDATE: '1' };

  function applyRoot(withScript = true): { root: string; dataDir: string } {
    const root = tmpRoot();
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    if (withScript) {
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, 'scripts', 'update.ts'), '// mock');
      fs.mkdirSync(path.join(root, 'node_modules', 'tsx', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '// mock');
    }
    return { root, dataDir };
  }
  function mockSpawner(pid = 7777) {
    const specs: UpdateSpawnSpec[] = [];
    let exitCb: ((code: number | null) => void) | null = null;
    return {
      specs,
      fireExit: (code: number | null) => exitCb?.(code),
      spawnUpdate: (spec: UpdateSpawnSpec) => {
        specs.push(spec);
        return { pid, onExit: (cb: (code: number | null) => void) => { exitCb = cb; } };
      },
    };
  }

  it('default refusal: opt-in off never spawns, even with confirmed=true', async () => {
    const { root, dataDir } = applyRoot();
    const { runner } = mockGit(gitTable());
    const spawner = mockSpawner();
    const res = await applyUpdate(root, dataDir, 'core', { confirmed: true },
      { runner, env: {}, spawnUpdate: spawner.spawnUpdate }) as Rec;
    expect(res.status).toBe(409);
    expect(res.body.data).toMatchObject({
      degraded: true, kind: 'core',
      opt_in: {
        env: 'MOHO_ALLOW_DASHBOARD_UPDATE', enabled: false,
        how_to_enable: expect.stringContaining('MOHO_ALLOW_DASHBOARD_UPDATE=1'),
        behavior: expect.stringContaining('guarded host update flow'),
      },
    });
    expect(spawner.specs).toHaveLength(0);
    // 非 1/true/yes 的值一律视为关。
    const res2 = await applyUpdate(root, dataDir, 'dashboard', { confirmed: true },
      { runner, env: { MOHO_ALLOW_DASHBOARD_UPDATE: 'on' }, spawnUpdate: spawner.spawnUpdate }) as Rec;
    expect(res2.status).toBe(409);
    expect(spawner.specs).toHaveLength(0);
  });

  it('opt-in on but confirmed missing -> 400, no spawn', async () => {
    const { root, dataDir } = applyRoot();
    const { runner } = mockGit(gitTable());
    const spawner = mockSpawner();
    const res = await applyUpdate(root, dataDir, 'core', {},
      { runner, env: OPT_IN, spawnUpdate: spawner.spawnUpdate }) as Rec;
    expect(res.status).toBe(400);
    expect(spawner.specs).toHaveLength(0);
  });

  it('image deployment (no git tree / update script) -> 409 deployment=image', async () => {
    const { root, dataDir } = applyRoot(false);
    const { runner } = mockGit(gitTable());
    const spawner = mockSpawner();
    const res = await applyUpdate(root, dataDir, 'core', { confirmed: true },
      { runner, env: OPT_IN, spawnUpdate: spawner.spawnUpdate }) as Rec;
    expect(res.status).toBe(409);
    expect(res.body.data.deployment).toBe('image');
    expect(res.body.message).toContain('rebuild the image');
    expect(spawner.specs).toHaveLength(0);
  });

  it('dirty tree / ahead / diverged / lock present all refuse before spawn', async () => {
    const { root, dataDir } = applyRoot();
    const spawner = mockSpawner();
    const dirty = mockGit(gitTable({
      'status --porcelain --untracked-files=no': { stdout: ' M src/index.ts\n' },
    }));
    const dirtyRes = await applyUpdate(root, dataDir, 'core', { confirmed: true },
      { runner: dirty.runner, env: OPT_IN, spawnUpdate: spawner.spawnUpdate }) as Rec;
    expect(dirtyRes.status).toBe(409);
    expect(dirtyRes.body.message).toContain('dirty');

    const diverged = mockGit(gitTable({
      'rev-list --left-right --count HEAD...@{u}': { stdout: '1\t2\n' },
    }));
    const divRes = await applyUpdate(root, dataDir, 'core', { confirmed: true },
      { runner: diverged.runner, env: OPT_IN, spawnUpdate: spawner.spawnUpdate }) as Rec;
    expect(divRes.status).toBe(409);
    expect(divRes.body.message).toContain('diverged');

    const ahead = mockGit(gitTable({
      'rev-list --left-right --count HEAD...@{u}': { stdout: '2\t0\n' },
    }));
    const aheadRes = await applyUpdate(root, dataDir, 'core', { confirmed: true },
      { runner: ahead.runner, env: OPT_IN, spawnUpdate: spawner.spawnUpdate }) as Rec;
    expect(aheadRes.status).toBe(409);
    expect(aheadRes.body.message).toContain('ahead');

    fs.mkdirSync(path.join(root, '.mohobot-update.lock'));
    const clean = mockGit(gitTable());
    const lockRes = await applyUpdate(root, dataDir, 'core', { confirmed: true },
      { runner: clean.runner, env: OPT_IN, spawnUpdate: spawner.spawnUpdate }) as Rec;
    expect(lockRes.status).toBe(409);
    expect(lockRes.body.message).toContain('already running');
    expect(spawner.specs).toHaveLength(0);
  });

  it('happy path: spawns guarded script detached, task record + progress lifecycle', async () => {
    const { root, dataDir } = applyRoot();
    const { runner } = mockGit(gitTable({
      'rev-list --left-right --count HEAD...@{u}': { stdout: '0\t3\n' },
    }));
    const spawner = mockSpawner();
    const res = await applyUpdate(root, dataDir, 'dashboard', { confirmed: true },
      { runner, env: OPT_IN, spawnUpdate: spawner.spawnUpdate }) as Rec;
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({
      task_id: '7777', kind: 'dashboard', status: 'running', pid: 7777,
      pre_head: HEAD, behind: 3, auto_restart: false,
      restart_required_after_update: true, degraded: false,
    });
    expect(spawner.specs).toHaveLength(1);
    const spec = spawner.specs[0]!;
    expect(spec.command).toBe(process.execPath);
    expect(spec.args[0]).toContain(path.join('node_modules', 'tsx', 'dist', 'cli.mjs'));
    expect(spec.args[1]).toBe(path.join(root, 'scripts', 'update.ts'));
    expect(spec.args[2]).toBe(`--data-dir=${dataDir}`);
    expect(spec.cwd).toBe(root);
    expect(spec.logFile).toContain(path.join(dataDir, 'logs', 'update-'));

    // 任务记录落盘；progress（无锁）按 pid 存活报 running。
    const record = JSON.parse(fs.readFileSync(path.join(dataDir, 'update-task.json'), 'utf8'));
    expect(record).toMatchObject({ task_id: '7777', status: 'running', kind: 'dashboard' });
    const running = updateProgress(root, '7777', { pidAlive: () => true }, dataDir) as Rec;
    expect(running.body.data).toMatchObject({ status: 'running', kind: 'dashboard', progress: null });
    const gone = updateProgress(root, 'current', { pidAlive: () => false }, dataDir) as Rec;
    expect(gone.body.data.status).toBe('unknown');

    // 子进程成功退出 -> completed + restart_required，绝不自动重启。
    spawner.fireExit(0);
    const done = updateProgress(root, '7777', { pidAlive: () => false }, dataDir) as Rec;
    expect(done.body.data).toMatchObject({
      status: 'completed', exit_code: 0, restart_required: true,
    });
    expect(done.body.data.note).toContain('explicit restart');
  });

  it('failed updater is reported as failed with recovery note, not success', async () => {
    const { root, dataDir } = applyRoot();
    const { runner } = mockGit(gitTable());
    const spawner = mockSpawner(8888);
    const res = await applyUpdate(root, dataDir, 'core', { confirmed: true },
      { runner, env: OPT_IN, spawnUpdate: spawner.spawnUpdate }) as Rec;
    expect(res.status).toBe(202);
    spawner.fireExit(1);
    const done = updateProgress(root, '8888', { pidAlive: () => false }, dataDir) as Rec;
    expect(done.body.data).toMatchObject({ status: 'failed', exit_code: 1, restart_required: false });
    expect(done.body.data.note).toContain('no automatic reset');
  });

  it('pip refusal argues no Python consumer', () => {
    const res = pipInstallRefusal() as Rec;
    expect(res.status).toBe(409);
    expect(res.body.data).toMatchObject({ degraded: true, reason: 'no_python_consumer' });
    expect(res.body.data.alternatives.join(' ')).toContain('npm');
  });
});

describe('helpers', () => {
  it('compareSemver orders releases and prereleases', () => {
    expect(compareSemver('1.2.3', 'v1.2.3')).toBe(0);
    expect(compareSemver('1.3.0', '1.2.9')).toBe(1);
    expect(compareSemver('1.0.0-beta.1', '1.0.0')).toBe(-1);
    expect(compareSemver('not-a-version', '1.0.0')).toBeNull();
  });

  it('sanitizeGitError strips ssh-style remotes and truncates', () => {
    expect(sanitizeGitError('fatal: git@github.com:mohodev/mohobot.git denied'))
      .not.toContain('github.com');
    expect(sanitizeGitError('x'.repeat(400))).toHaveLength(301);
  });
});
