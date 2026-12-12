import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './plugins.js';
import {
  buildGitCloneArgs,
  cloneGitRepository,
  parseGitInstallRequest,
  GitInstallError,
  type GitRunner,
} from './plugin-git-install.js';
import { installPluginTree, readPluginTree } from './plugin-install.js';
import type { ConfigKv } from './config-store.js';

type Rec = Record<string, any>;
const execFileAsync = promisify(execFile);
const COMMIT = 'a'.repeat(40);

class FakeKv implements ConfigKv {
  readonly rows = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    const value = this.rows.get(key);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }
  async save<T>(key: string, value: T): Promise<void> {
    this.rows.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<void> {
    this.rows.delete(key);
  }
  async query<T>(filter: { prefix?: string }): Promise<Array<{ key: string; value: T }>> {
    return [...this.rows.entries()]
      .filter(([key]) => !filter.prefix || key.startsWith(filter.prefix))
      .map(([key, value]) => ({ key, value: structuredClone(value) as T }));
  }
}

let rootDir: string;
const installRoot = () => path.join(rootDir, 'data', 'plugins-installed');

function pluginFiles(id = 'demo-git', extra: Record<string, string> = {}): Record<string, string> {
  return {
    'plugin.json': JSON.stringify({ name: id, version: '1.0.0', main: 'index.ts', description: 'git demo' }),
    'index.ts': `export default { name: '${id}' };\n`,
    ...extra,
  };
}

interface FakeGit {
  calls: string[][];
  runGit: GitRunner;
}
/** Simulated clone: materializes `files` + a .git dir; answers verify calls. */
function fakeGit(files: Record<string, string>, mutate?: (dest: string) => Promise<void>): FakeGit {
  const calls: string[][] = [];
  let source = '';
  const runGit: GitRunner = async (args) => {
    calls.push(args);
    if (args.includes('clone')) {
      source = args[args.length - 2]!;
      const dest = args[args.length - 1]!;
      await fs.mkdir(path.join(dest, '.git'), { recursive: true });
      for (const [name, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(dest, name)), { recursive: true });
        await fs.writeFile(path.join(dest, name), content);
      }
      if (mutate) await mutate(dest);
      return { stdout: '', stderr: '' };
    }
    if (args.includes('get-url')) return { stdout: `${source}\n`, stderr: '' };
    if (args.includes('rev-parse')) return { stdout: `${COMMIT}\n`, stderr: '' };
    throw new Error(`unexpected git args: ${args.join(' ')}`);
  };
  return { calls, runGit };
}

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

function deps(seams: Rec, overrides: Rec = {}): Rec {
  return {
    opts: { rootDir, storage: new FakeKv(), snapshots: () => [] },
    pluginGitInstall: { lookup: publicLookup, ...seams },
    ...overrides,
  };
}

async function callGit(depsValue: Rec, body: Rec): Promise<Rec> {
  const route = (routes as unknown as Rec[]).find(
    (r) => r.method === 'POST' && r.path === '/api/v1/plugins/install/git',
  )!;
  return route.handler({ deps: depsValue, params: {}, query: {}, body, principal: { id: 'admin-1' } });
}

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-plugin-git-'));
  await fs.mkdir(path.join(rootDir, 'plugins'), { recursive: true });
});
afterEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe('git install request validation', () => {
  it('accepts an https repository URL with a branch/tag ref', () => {
    const parsed = parseGitInstallRequest({ repository: 'https://git.example.com/acme/demo.git', ref: 'v1.2.3' });
    expect(parsed.url.href).toBe('https://git.example.com/acme/demo.git');
    expect(parsed.ref).toBe('v1.2.3');
    expect(parseGitInstallRequest({ url: 'https://git.example.com/a/b', branch: 'feat/x' }).ref).toBe('feat/x');
  });

  it('refuses non-https schemes, credentials, ports, local names, and smuggled fields', () => {
    for (const body of [
      { repository: 'ssh://git@git.example.com/a/b.git' },
      { repository: 'git://git.example.com/a/b.git' },
      { repository: 'file:///etc/passwd' },
      { repository: 'ext::sh -c id' },
      { repository: 'git@github.com:acme/demo.git' },
      { repository: 'http://git.example.com/a/b.git' },
      { repository: 'https://user:secret@git.example.com/a/b.git' },
      { repository: 'https://git.example.com:8443/a/b.git' },
      { repository: 'https://localhost/a/b.git' },
      { repository: 'https://nas.local/a/b.git' },
      { repository: 'https://127.0.0.1/a/b.git', proxy: 'https://proxy.example.com' },
      { repository: 'https://git.example.com/a/b.git?x=1' },
      { repository: 'https://git.example.com/' },
      { repository: 'https://git.example.com/a/b.git', download_url: 'https://x.example.com/a.zip' },
      { repository: 'https://git.example.com/a/b.git', url: 'https://other.example.com/a/b.git' },
      {},
    ]) {
      expect(() => parseGitInstallRequest(body), JSON.stringify(body)).toThrow(GitInstallError);
    }
  });

  it('refuses ref parameter injection', () => {
    for (const ref of ['--upload-pack=touch /tmp/x', '-x', '../evil', 'a..b', 'a//b', 'a@{1}', 'HEAD', 'a.lock', 'a b']) {
      expect(
        () => parseGitInstallRequest({ repository: 'https://git.example.com/a/b.git', ref }),
        ref,
      ).toThrow(GitInstallError);
    }
  });

  it('clone args pin the validated IP and disable hooks/submodules/redirects', () => {
    const args = buildGitCloneArgs({
      source: 'https://git.example.com/a/b.git',
      destDir: '/tmp/staging/repo',
      ref: 'main',
      hostname: 'git.example.com',
      pinnedAddresses: [{ address: '93.184.216.34', family: 4 }],
    });
    const joined = args.join(' ');
    expect(joined).toContain('core.hooksPath=/dev/null');
    expect(joined).toContain('credential.helper=');
    expect(joined).toContain('protocol.allow=never');
    expect(joined).toContain('protocol.https.allow=always');
    expect(joined).toContain('http.followRedirects=false');
    expect(joined).toContain('http.curloptResolve=git.example.com:443:93.184.216.34');
    expect(joined).toContain('filter.lfs.smudge=cat');
    expect(args).toContain('--depth');
    expect(args).toContain('--no-recurse-submodules');
    expect(args).toContain('--template=');
    expect(args.slice(-5)).toEqual(['--branch', 'main', '--', 'https://git.example.com/a/b.git', '/tmp/staging/repo']);
  });
});

describe('POST /api/v1/plugins/install/git', () => {
  it('clones, lands disabled by default, and records provenance', async () => {
    const git = fakeGit(pluginFiles());
    const depsValue = deps({ runGit: git.runGit });
    const res = await callGit(depsValue, { repository: 'https://git.example.com/acme/demo-git.git', ref: 'main' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      plugin_id: 'demo-git',
      version: '1.0.0',
      install_method: 'git',
      installed: true,
      loaded: false,
      enabled: false,
      disabled_by_default: true,
      source_url: 'https://git.example.com/acme/demo-git.git',
      git_ref: 'main',
      git_commit: COMMIT,
    });
    const installed = path.join(installRoot(), 'demo-git');
    await expect(fs.readFile(path.join(installed, 'index.ts'), 'utf8')).resolves.toContain('demo-git');
    await expect(fs.stat(path.join(installed, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    const receipt = JSON.parse(await fs.readFile(path.join(installed, '.mohobot-install.json'), 'utf8'));
    expect(receipt).toMatchObject({
      install_method: 'git',
      source_url: 'https://git.example.com/acme/demo-git.git',
      git_ref: 'main',
      git_commit: COMMIT,
      disabled_by_default: true,
      loaded: false,
    });
    // Staging clone is cleaned up; only the landed plugin remains.
    expect(await fs.readdir(installRoot())).toEqual(['demo-git']);
    // Clone ran with the pinned, isolated argument array.
    const cloneArgs = git.calls.find((a) => a.includes('clone'))!;
    expect(cloneArgs.join(' ')).toContain('http.curloptResolve=git.example.com:443:93.184.216.34');

    // Deny entry persisted: the list shows it disabled, not merely unloaded.
    const listRoute = (routes as unknown as Rec[]).find(
      (r) => r.method === 'GET' && r.path === '/api/v1/plugins',
    )!;
    const list = await listRoute.handler({ deps: depsValue, params: {}, query: {}, body: {} });
    const demo = (list.body.data as Rec[]).find((p) => p.name === 'demo-git')!;
    expect(demo).toMatchObject({ enabled: false, activated: false, reserved: false });
    expect(demo.mohobot.denied_by_config).toBe(true);
    expect(demo.install_source).toEqual({
      install_method: 'git',
      source_url: 'https://git.example.com/acme/demo-git.git',
    });

    // Second install of the same id is a 409, never a silent replace.
    const again = await callGit(depsValue, { repository: 'https://git.example.com/acme/demo-git.git' });
    expect(again.status).toBe(409);
    expect(again.body.message).toContain('already installed');
  });

  it('refuses private DNS answers before git ever runs', async () => {
    const git = fakeGit(pluginFiles());
    const depsValue = deps({
      runGit: git.runGit,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }],
    });
    const res = await callGit(depsValue, { repository: 'https://git.example.com/acme/demo-git.git' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('non-public address');
    expect(git.calls).toEqual([]);
  });

  it('refuses a private IP-literal host and injected refs without cloning', async () => {
    const git = fakeGit(pluginFiles());
    const depsValue = deps({ runGit: git.runGit });
    for (const body of [
      { repository: 'https://192.168.1.10/acme/demo.git' },
      { repository: 'https://[::1]/acme/demo.git' },
      { repository: 'https://git.example.com/acme/demo.git', ref: '--upload-pack=id' },
      { repository: 'ssh://git@git.example.com/acme/demo.git' },
    ]) {
      const res = await callGit(depsValue, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(git.calls).toEqual([]);
  });

  it('refuses when no config store can persist disabled-by-default', async () => {
    const git = fakeGit(pluginFiles());
    const res = await callGit(
      { opts: { rootDir, snapshots: () => [] }, pluginGitInstall: { lookup: publicLookup, runGit: git.runGit } },
      { repository: 'https://git.example.com/acme/demo-git.git' },
    );
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('disabled-by-default');
    expect(git.calls).toEqual([]);
  });

  it('rejects oversize clones and cleans staging', async () => {
    const git = fakeGit(pluginFiles('demo-git', { 'big.bin': 'x'.repeat(8192) }));
    const res = await callGit(
      deps({ runGit: git.runGit, maxCloneBytes: 1024 }),
      { repository: 'https://git.example.com/acme/demo-git.git' },
    );
    expect(res.status).toBe(413);
    expect(await fs.readdir(installRoot())).toEqual([]);
  });

  it('rejects symlinks, submodules, and a missing root manifest', async () => {
    const symlinkGit = fakeGit(pluginFiles(), async (dest) => {
      await fs.symlink('/etc/passwd', path.join(dest, 'evil-link'));
    });
    const symlinkRes = await callGit(
      deps({ runGit: symlinkGit.runGit }),
      { repository: 'https://git.example.com/acme/demo-git.git' },
    );
    expect(symlinkRes.status).toBe(400);
    expect(symlinkRes.body.message).toContain('symlink');

    const submoduleGit = fakeGit(pluginFiles('demo-git', {
      '.gitmodules': '[submodule "x"]\n\tpath = x\n\turl = https://example.com/x.git\n',
    }));
    const submoduleRes = await callGit(
      deps({ runGit: submoduleGit.runGit }),
      { repository: 'https://git.example.com/acme/demo-git.git' },
    );
    expect(submoduleRes.status).toBe(400);
    expect(submoduleRes.body.message).toContain('submodules');

    const noManifestGit = fakeGit({ 'index.ts': 'export default {};\n' });
    const noManifestRes = await callGit(
      deps({ runGit: noManifestGit.runGit }),
      { repository: 'https://git.example.com/acme/demo-git.git' },
    );
    expect(noManifestRes.status).toBe(400);
    expect(noManifestRes.body.message).toContain('plugin.json must be at the repository root');
    expect(await fs.readdir(installRoot())).toEqual([]);
  });

  it('refuses a bundled-id conflict before persisting any deny entry', async () => {
    await fs.mkdir(path.join(rootDir, 'plugins', 'demo-git'), { recursive: true });
    await fs.writeFile(
      path.join(rootDir, 'plugins', 'demo-git', 'plugin.json'),
      JSON.stringify({ name: 'demo-git', version: '9.9.9', main: 'index.ts' }),
    );
    const git = fakeGit(pluginFiles());
    const depsValue = deps({ runGit: git.runGit });
    const res = await callGit(depsValue, { repository: 'https://git.example.com/acme/demo-git.git' });
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('bundled');
    expect(await fs.readdir(installRoot())).toEqual([]);
  });
});

describe('cloneGitRepository with a real local git fixture', () => {
  async function makeSourceRepo(): Promise<{ source: string; commit: string }> {
    const source = path.join(rootDir, 'source-repo');
    await fs.mkdir(source, { recursive: true });
    const git = (args: string[]) => execFileAsync('git', args, { cwd: source });
    await git(['init', '-q', '-b', 'main']);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'test']);
    for (const [name, content] of Object.entries(pluginFiles('demo-local'))) {
      await fs.writeFile(path.join(source, name), content);
    }
    // A hook in the source repo must never run or be copied by cloning.
    const hook = path.join(source, '.git', 'hooks', 'post-checkout');
    await fs.writeFile(hook, `#!/bin/sh\ntouch ${path.join(rootDir, 'hook-ran')}\n`);
    await fs.chmod(hook, 0o755);
    await git(['add', '.']);
    await git(['commit', '-qm', 'one']);
    await git(['tag', 'v1.0.0']);
    const { stdout } = await git(['rev-parse', 'HEAD']);
    return { source, commit: stdout.trim() };
  }

  it('shallow-clones a tag, verifies origin/HEAD, and lands via the tree pipeline', async () => {
    const { source, commit } = await makeSourceRepo();
    const destDir = path.join(rootDir, 'clone-dest');
    const homeDir = path.join(rootDir, 'clone-home');
    await fs.mkdir(homeDir);
    const cloned = await cloneGitRepository({
      source: `file://${source}`,
      destDir,
      homeDir,
      ref: 'v1.0.0',
      timeoutMs: 30_000,
      maxCloneBytes: 16 * 1024 * 1024,
      allowLocalSource: true,
    });
    expect(cloned.commit).toBe(commit);
    await expect(fs.stat(path.join(rootDir, 'hook-ran'))).rejects.toMatchObject({ code: 'ENOENT' });

    const files = await readPluginTree(destDir);
    expect([...files.keys()].sort()).toEqual(['index.ts', 'plugin.json']);
    const installed = await installPluginTree(
      { rootDir, dataDir: path.join(rootDir, 'data') },
      files,
      { installMethod: 'git', sourceUrl: 'https://git.example.com/acme/demo-local.git', disabledByDefault: true },
    );
    expect(installed.status).toBe(201);
    expect((installed.body as Rec).data).toMatchObject({
      plugin_id: 'demo-local', install_method: 'git', enabled: false, disabled_by_default: true,
    });
  });

  it('reports a missing git binary as 503, never fake success', async () => {
    await expect(cloneGitRepository({
      source: 'https://git.example.com/acme/demo.git',
      destDir: path.join(rootDir, 'dest'),
      homeDir: rootDir,
      timeoutMs: 5_000,
      maxCloneBytes: 1024 * 1024,
      gitBinary: '/nonexistent/git-xyz',
    })).rejects.toMatchObject({ status: 503 });
  });

  it('times out a hung clone', async () => {
    const script = path.join(rootDir, 'slow-git');
    await fs.writeFile(script, '#!/bin/sh\nsleep 5\n');
    await fs.chmod(script, 0o755);
    await expect(cloneGitRepository({
      source: 'https://git.example.com/acme/demo.git',
      destDir: path.join(rootDir, 'dest'),
      homeDir: rootDir,
      timeoutMs: 300,
      maxCloneBytes: 1024 * 1024,
      gitBinary: script,
    })).rejects.toMatchObject({ status: 504 });
  });
});
