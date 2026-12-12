import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { OperatorEnv } from './registry.js';
import {
  listOperatorToolDescriptors,
  operatorTools,
  parseGitArgs,
  parseVerifyArgs,
  isSafeRepoPath,
  VERIFY_SCRIPTS,
} from './tools.js';

const DEFAULTS = { timeoutMs: 180_000, timeoutMaxMs: 600_000 };

function env(overrides: Partial<OperatorEnv> = {}): OperatorEnv {
  return {
    callerId: 'admin-1',
    isAdmin: true,
    storage: {
      async get() { return undefined; },
      async save() {},
      async delete() {},
      async query() { return []; },
    },
    logger: { warn() {}, error() {}, info() {} } as unknown as OperatorEnv['logger'],
    rootDir: '/repo',
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    ...overrides,
  };
}

describe('git argument validation', () => {
  it('only allows read subcommands', () => {
    for (const sub of ['status', 'log', 'diff', 'show']) {
      expect(parseGitArgs([sub, sub === 'show' ? 'abc1234' : undefined as never].filter(Boolean)).ok).toBe(true);
    }
    expect(parseGitArgs(['push']).ok).toBe(false);
    expect(parseGitArgs(['commit', '-m', 'x']).ok).toBe(false);
    expect(parseGitArgs(['reset', '--hard']).ok).toBe(false);
    expect(parseGitArgs(['clean', '-fd']).ok).toBe(false);
    expect(parseGitArgs(['checkout', 'master']).ok).toBe(false);
    expect(parseGitArgs([]).ok).toBe(false);
  });

  it('builds the intended argv', () => {
    expect(parseGitArgs(['status'])).toEqual({ ok: true, argv: ['status', '--porcelain=v1', '--branch'] });
    expect(parseGitArgs(['log', '5'])).toEqual({ ok: true, argv: ['log', '--max-count=5', '--format=%h %ad %an %s', '--date=short'] });
    expect(parseGitArgs(['diff', 'src/pipeline/pipeline.ts'])).toEqual({
      ok: true,
      argv: ['diff', '--stat', '--', 'src/pipeline/pipeline.ts'],
    });
  });

  it('bounds log counts', () => {
    for (const bad of ['0', '101', '1000', '-1', 'abc', '']) {
      expect(parseGitArgs(['log', bad]).ok).toBe(false);
    }
    expect(parseGitArgs(['log', '100']).ok).toBe(true);
  });

  it('rejects traversal and absolute paths in diff', () => {
    expect(isSafeRepoPath('../data/.env')).toBe(false);
    expect(isSafeRepoPath('data/../../etc/passwd')).toBe(false);
    expect(isSafeRepoPath('/etc/passwd')).toBe(false);
    expect(isSafeRepoPath('~/.ssh/id_rsa')).toBe(false);
    expect(isSafeRepoPath('data/config/global.yaml')).toBe(true);
    expect(parseGitArgs(['diff', '../../data/.env']).ok).toBe(false);
  });

  it('validates the show revision', () => {
    expect(parseGitArgs(['show', '9f13d0a']).ok).toBe(true);
    expect(parseGitArgs(['show', 'HEAD']).ok).toBe(false);
    expect(parseGitArgs(['show', '$(cat data/.env)']).ok).toBe(false);
    expect(parseGitArgs(['show']).ok).toBe(false);
  });
});

describe('verify argument validation', () => {
  it('only allows offline offline scripts', () => {
    for (const script of VERIFY_SCRIPTS) {
      expect(parseVerifyArgs([script], DEFAULTS).ok).toBe(true);
    }
    for (const bad of ['deploy', 'update', 'start', '']) {
      expect(parseVerifyArgs([bad], DEFAULTS).ok).toBe(false);
    }
  });

  it('clamps the timeout to the configured ceiling', () => {
    expect(parseVerifyArgs(['test'], DEFAULTS)).toEqual({
      ok: true,
      argv: [String(180_000), 'test'],
    });
    expect(parseVerifyArgs(['test', '900'], DEFAULTS)).toEqual({
      ok: true,
      argv: [String(600_000), 'test'],
    });
    expect(parseVerifyArgs(['test', '30'], DEFAULTS)).toEqual({
      ok: true,
      argv: ['30000', 'test'],
    });
    expect(parseVerifyArgs(['test', '0'], DEFAULTS).ok).toBe(true);
    expect(parseVerifyArgs(['test', 'abc'], DEFAULTS).ok).toBe(false);
  });
});

describe('registered tools', () => {
  it('exposes git as read and verify as confirmed write', () => {
    const git = operatorTools.find((entry) => entry.name === 'git')!;
    const verify = operatorTools.find((entry) => entry.name === 'verify')!;
    expect(git.risk).toBe('read');
    expect(git.confirm).toBeUndefined();
    expect(verify.risk).toBe('write');
    expect(verify.confirm).toBe(true);
  });

  it('returns the redacted failure body when git exits non-zero', async () => {
    const git = operatorTools.find((entry) => entry.name === 'git')!;
    const result = await git.run(['log'], env({
      exec: async () => ({ code: 128, stdout: '', stderr: 'fatal: not a git repository' }),
    }));
    expect(result.ok).toBe(false);
    expect(result.output).toContain('128');
    expect(result.output).not.toContain('Token');
  });

  it('reports a green verify run', async () => {
    const verify = operatorTools.find((entry) => entry.name === 'verify')!;
    const result = await verify.run(['typecheck'], env({
      exec: async (_cmd, args) => {
        expect(args).toEqual(['run', '--silent', 'typecheck', '--prefix', '/repo']);
        return { code: 0, stdout: 'ok', stderr: '' };
      },
    }));
    expect(result.ok).toBe(true);
    expect(result.output).toContain('typecheck 通过');
  });
});

describe('tool descriptors', () => {
  it('exposes a data-only view without run functions', () => {
    const descriptors = listOperatorToolDescriptors();
    expect(descriptors.length).toBe(operatorTools.length);
    for (const descriptor of descriptors) {
      expect(descriptor).not.toHaveProperty('run');
      expect(typeof descriptor.name).toBe('string');
      expect(['read', 'write', 'danger']).toContain(descriptor.risk);
      expect(typeof descriptor.confirm).toBe('boolean');
    }
    expect(JSON.parse(JSON.stringify(descriptors))).toHaveLength(descriptors.length);
    expect(descriptors.find((d) => d.name === 'restart')).toMatchObject({ risk: 'write', confirm: true });
  });

  it('describes an injected list too', () => {
    const custom = listOperatorToolDescriptors([{
      name: 'x', risk: 'read', usage: '?op x', description: 'd', async run() { return { ok: true, output: '' }; },
    }]);
    expect(custom).toEqual([{ name: 'x', risk: 'read', usage: '?op x', description: 'd', confirm: false }]);
  });
});

describe('config tool DATA_DIR rebase', () => {
  const roots: string[] = [];
  const savedDataDir = process.env['MOHO_DATA_DIR'];

  afterEach(async () => {
    if (savedDataDir === undefined) delete process.env['MOHO_DATA_DIR'];
    else process.env['MOHO_DATA_DIR'] = savedDataDir;
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  async function tempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    roots.push(dir);
    return dir;
  }

  function configTool() {
    return operatorTools.find((entry) => entry.name === 'config')!;
  }

  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

  it('writes data/config/... onto an external DATA_DIR, never a shadow tree under APP_ROOT', async () => {
    const rootDir = await tempDir('mohobot-op-app-');
    const dataDir = path.join(await tempDir('mohobot-op-vol-'), 'data');
    const write = await configTool().run(
      ['write', 'data/config/bots/main.local.yaml', b64('admin:\n  enabled: true\n')],
      env({ rootDir, dataDir }),
    );
    expect(write.ok).toBe(true);
    await expect(fs.readFile(path.join(dataDir, 'config', 'bots', 'main.local.yaml'), 'utf8'))
      .resolves.toContain('enabled: true');
    // No shadow <APP_ROOT>/data was created.
    await expect(fs.access(path.join(rootDir, 'data'))).rejects.toThrow();

    const read = await configTool().run(['read', 'data/config/bots/main.local.yaml'], env({ rootDir, dataDir }));
    expect(read.ok).toBe(true);
    expect(read.output).toContain('enabled: true');
  });

  it('honors MOHO_DATA_DIR when no explicit dataDir is injected', async () => {
    const rootDir = await tempDir('mohobot-op-app-');
    const dataDir = path.join(await tempDir('mohobot-op-vol-'), 'data');
    process.env['MOHO_DATA_DIR'] = dataDir;
    const write = await configTool().run(
      ['write', 'data/config/global.local.yaml', b64('logLevel: debug\n')],
      env({ rootDir }),
    );
    expect(write.ok).toBe(true);
    await expect(fs.readFile(path.join(dataDir, 'config', 'global.local.yaml'), 'utf8'))
      .resolves.toContain('debug');
    await expect(fs.access(path.join(rootDir, 'data'))).rejects.toThrow();
  });

  it('keeps the historical in-tree location when DATA_DIR is not external', async () => {
    delete process.env['MOHO_DATA_DIR'];
    const rootDir = await tempDir('mohobot-op-app-');
    const write = await configTool().run(
      ['write', 'data/config/global.local.yaml', b64('logLevel: debug\n')],
      env({ rootDir }),
    );
    expect(write.ok).toBe(true);
    await expect(fs.readFile(path.join(rootDir, 'data', 'config', 'global.local.yaml'), 'utf8'))
      .resolves.toContain('debug');
  });

  it('keeps the whitelist strict on the volume: prefix, extension, traversal, secrets', async () => {
    const rootDir = await tempDir('mohobot-op-app-');
    const dataDir = path.join(await tempDir('mohobot-op-vol-'), 'data');
    const cases: Array<[string, string]> = [
      ['write', 'data/provider.yaml'],
      ['write', 'data/config/.env.local.yaml'],
      ['write', 'data/config/global.yaml/../.env'],
      ['write', 'data/config/../../.env.local'],
      ['write', '/etc/cron.d/x.yaml'],
      ['write', 'data/config/notes.txt'],
      ['write', 'data/config/mohobot.db'],
      ['read', 'data/config/global.yaml/../../.env.local'],
      ['read', 'config/global.yaml'],
    ];
    for (const [action, candidate] of cases) {
      const args = action === 'write' ? [action, candidate, b64('x: 1\n')] : [action, candidate];
      const result = await configTool().run(args, env({ rootDir, dataDir }));
      expect(result.ok, candidate).toBe(false);
    }
    // Nothing was created on either root by the refused writes.
    await expect(fs.access(dataDir)).rejects.toThrow();
    await expect(fs.access(path.join(rootDir, 'data'))).rejects.toThrow();
  });

  it('refuses symlink segments below <DATA_DIR>/config so writes cannot escape the volume config root', async () => {
    const rootDir = await tempDir('mohobot-op-app-');
    const dataDir = path.join(await tempDir('mohobot-op-vol-'), 'data');
    const outside = await tempDir('mohobot-op-outside-');
    await fs.mkdir(path.join(dataDir, 'config'), { recursive: true });
    await fs.symlink(outside, path.join(dataDir, 'config', 'bots'));
    const write = await configTool().run(
      ['write', 'data/config/bots/main.local.yaml', b64('admin:\n  enabled: true\n')],
      env({ rootDir, dataDir }),
    );
    expect(write.ok).toBe(false);
    expect(write.output).toContain('符号链接');
    await expect(fs.access(path.join(outside, 'main.local.yaml'))).rejects.toThrow();

    // A symlinked file itself is refused too, for read and write.
    await fs.writeFile(path.join(outside, 'secret.yaml'), 'token: nope\n', 'utf8');
    await fs.symlink(path.join(outside, 'secret.yaml'), path.join(dataDir, 'config', 'global.local.yaml'));
    const read = await configTool().run(['read', 'data/config/global.local.yaml'], env({ rootDir, dataDir }));
    expect(read.ok).toBe(false);
    expect(read.output).not.toContain('nope');
  });
});
