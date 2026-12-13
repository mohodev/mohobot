import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { ChatToolRegistry, executeToolCall } from '../ai/tools.js';
import { SkillScriptExecutor, skillScriptChatTool } from './executor.js';
import { SkillsStore } from './store.js';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const SKILL_MD = '---\nname: demo-skill\ndescription: Helps with demos\n---\n# Demo\nRun scripts/run.py when asked.\n';

async function makeStore(): Promise<SkillsStore> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moho-skill-exec-'));
  tmpDirs.push(dir);
  const store = new SkillsStore(path.join(dir, 'skills'));
  await store.installFiles(new Map<string, Buffer>([
    ['SKILL.md', Buffer.from(SKILL_MD)],
    ['scripts/run.py', Buffer.from(
      'import json, os, sys\n'
      + 'print(json.dumps({"argv": sys.argv[1:], "stdin": sys.stdin.read(), '
      + '"cwd": os.getcwd(), "home": os.environ.get("HOME"), '
      + '"secret": os.environ.get("MOHO_TEST_SECRET"), '
      + '"skill": os.environ.get("MOHO_SKILL_NAME")}))\n',
    )],
    ['scripts/echo.js', Buffer.from('console.log(JSON.stringify(process.argv.slice(2)));\n')],
    ['scripts/hello.sh', Buffer.from('printf "sh:%s\\n" "$1"\n')],
    ['scripts/slow.py', Buffer.from('import time\ntime.sleep(30)\nprint("done")\n')],
    ['scripts/loud.py', Buffer.from('print("x" * 200000)\n')],
    ['scripts/fail.py', Buffer.from('import sys\nprint("out")\nprint("bad", file=sys.stderr)\nsys.exit(3)\n')],
    ['scripts/tool.ts', Buffer.from('console.log("ts")\n')],
    ['scripts/native', Buffer.from('#!/bin/sh\necho nope\n')],
    ['notes.py', Buffer.from('print("outside scripts dir")\n')],
  ]), { filename: 'demo.zip' });
  return store;
}

describe('SkillScriptExecutor permission gates', () => {
  it('refuses by default: per-skill scripts_enabled is off after install', async () => {
    const store = await makeStore();
    const view = await store.get('demo-skill');
    expect(view.scripts_enabled).toBe(false);
    expect(view.runtime.scripts_executed).toBe(false);
    expect(view.scripts.map((s) => s.path)).toContain('scripts/run.py');
    expect(view.scripts.find((s) => s.path === 'scripts/tool.ts')).toMatchObject({
      supported: false,
    });
    const executor = new SkillScriptExecutor(store);
    await expect(executor.run({ skill: 'demo-skill', script: 'scripts/run.py' }))
      .rejects.toMatchObject({ status: 403 });
  });

  it('refuses for a disabled skill even when scripts are enabled', async () => {
    const store = await makeStore();
    await store.update('demo-skill', { scripts_enabled: true, enabled: false });
    const executor = new SkillScriptExecutor(store);
    await expect(executor.run({ skill: 'demo-skill', script: 'scripts/run.py' }))
      .rejects.toMatchObject({ status: 403 });
  });

  it('rejects scripts outside scripts/, traversal, and unsupported forms with reasons', async () => {
    const store = await makeStore();
    await store.update('demo-skill', { scripts_enabled: true });
    const executor = new SkillScriptExecutor(store);
    await expect(executor.run({ skill: 'demo-skill', script: 'notes.py' }))
      .rejects.toMatchObject({ status: 400 });
    await expect(executor.run({ skill: 'demo-skill', script: 'scripts/../../etc/passwd' }))
      .rejects.toMatchObject({ status: 400 });
    await expect(executor.run({ skill: 'demo-skill', script: 'scripts/missing.py' }))
      .rejects.toMatchObject({ status: 404 });
    const ts = await executor.run({ skill: 'demo-skill', script: 'scripts/tool.ts' })
      .catch((e: Error) => e);
    expect(ts).toMatchObject({ status: 415 });
    expect((ts as Error).message).toContain('TypeScript');
    const native = await executor.run({ skill: 'demo-skill', script: 'scripts/native' })
      .catch((e: Error) => e);
    expect(native).toMatchObject({ status: 415 });
    expect((native as Error).message).toContain('extensionless');
  });

  it('replacing the pack or editing a script revokes scripts_enabled', async () => {
    const store = await makeStore();
    await store.update('demo-skill', { scripts_enabled: true });
    await store.writeTextFile('demo-skill', 'scripts/run.py', 'print("edited")\n');
    expect((await store.get('demo-skill')).scripts_enabled).toBe(false);

    await store.update('demo-skill', { scripts_enabled: true });
    await store.installFiles(new Map<string, Buffer>([
      ['SKILL.md', Buffer.from(SKILL_MD)],
      ['scripts/run.py', Buffer.from('print("v2")\n')],
    ]), { filename: 'demo.zip', overwrite: true });
    expect((await store.get('demo-skill')).scripts_enabled).toBe(false);
  });
});

describe('SkillScriptExecutor execution', () => {
  it('runs python with argv/stdin, cwd in the data dir, env allowlist only', async () => {
    const store = await makeStore();
    await store.update('demo-skill', { scripts_enabled: true });
    const executor = new SkillScriptExecutor(store, {
      env: { ...process.env, MOHO_TEST_SECRET: 'should-not-leak' },
    });
    const result = await executor.run({
      skill: 'demo-skill',
      script: 'scripts/run.py',
      args: ['hello', '; rm -rf /', '$(whoami)'],
      stdin: 'piped input',
    });
    expect(result.exit_code).toBe(0);
    expect(result.timed_out).toBe(false);
    expect(result.interpreter).toBe('python3');
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    // Args arrive literally: no shell ever interprets them.
    expect(parsed.argv).toEqual(['hello', '; rm -rf /', '$(whoami)']);
    expect(parsed.stdin).toBe('piped input');
    expect(parsed.secret).toBeNull();
    expect(parsed.skill).toBe('demo-skill');
    const workDir = store.scriptWorkDir('demo-skill');
    expect(parsed.cwd).toBe(fs.realpathSync(workDir));
    expect(parsed.home).toBe(workDir);
    expect(workDir.startsWith(path.dirname(store.root))).toBe(true);
  });

  it('runs node and sh scripts', async () => {
    const store = await makeStore();
    await store.update('demo-skill', { scripts_enabled: true });
    const executor = new SkillScriptExecutor(store);
    const js = await executor.run({ skill: 'demo-skill', script: 'scripts/echo.js', args: ['a b'] });
    expect(js.exit_code).toBe(0);
    expect(JSON.parse(js.stdout)).toEqual(['a b']);
    const sh = await executor.run({ skill: 'demo-skill', script: 'scripts/hello.sh', args: ['world;id'] });
    expect(sh.exit_code).toBe(0);
    expect(sh.stdout).toBe('sh:world;id\n');
  });

  it('times out and kills a long-running script', async () => {
    const store = await makeStore();
    await store.update('demo-skill', { scripts_enabled: true });
    const executor = new SkillScriptExecutor(store, { timeoutMs: 300 });
    const started = Date.now();
    const result = await executor.run({ skill: 'demo-skill', script: 'scripts/slow.py' });
    expect(result.timed_out).toBe(true);
    expect(result.stdout).not.toContain('done');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('caps output and reports nonzero exits instead of throwing', async () => {
    const store = await makeStore();
    await store.update('demo-skill', { scripts_enabled: true });
    const executor = new SkillScriptExecutor(store, { maxOutputBytes: 4096 });
    const loud = await executor.run({ skill: 'demo-skill', script: 'scripts/loud.py' });
    expect(loud.stdout_truncated).toBe(true);
    expect(Buffer.byteLength(loud.stdout)).toBeLessThanOrEqual(4096);
    const fail = await executor.run({ skill: 'demo-skill', script: 'scripts/fail.py' });
    expect(fail.exit_code).toBe(3);
    expect(fail.stdout).toContain('out');
    expect(fail.stderr).toContain('bad');
  });

  it('validates args/stdin shapes before spawning', async () => {
    const store = await makeStore();
    await store.update('demo-skill', { scripts_enabled: true });
    const executor = new SkillScriptExecutor(store);
    await expect(executor.run({
      skill: 'demo-skill', script: 'scripts/run.py', args: ['x'.repeat(5000)],
    })).rejects.toMatchObject({ status: 400 });
    await expect(executor.run({
      skill: 'demo-skill', script: 'scripts/run.py', stdin: 'x'.repeat(70_000),
    })).rejects.toMatchObject({ status: 400 });
  });
});

describe('run_skill_script chat tool (pipeline entry)', () => {
  it('executes through the tool registry and returns wrapped output', async () => {
    const store = await makeStore();
    await store.update('demo-skill', { scripts_enabled: true });
    const registry = new ChatToolRegistry();
    registry.register(skillScriptChatTool(new SkillScriptExecutor(store)));
    const out = await executeToolCall(
      registry,
      {
        id: 'call-1',
        name: 'run_skill_script',
        arguments: JSON.stringify({ skill: 'demo-skill', script: 'scripts/echo.js', args: ['hi'] }),
      },
      { botId: 'bot', channelId: 'chan', userId: 'user' },
    );
    expect(out).toContain('hi');
    expect(out).toContain('exit_code');
  });

  it('context block lists runnable scripts only when both gates are on', async () => {
    const store = await makeStore();
    const off = await store.contextBlock(4000);
    expect(off).toContain('not executed');
    expect(off).not.toContain('Runnable scripts');

    const configuredButSkillOff = await store.contextBlock(4000, { scriptsEnabled: true });
    expect(configuredButSkillOff).toContain('not enabled for this skill');
    expect(configuredButSkillOff).not.toContain('Runnable scripts');

    await store.update('demo-skill', { scripts_enabled: true });
    const on = await store.contextBlock(4000, { scriptsEnabled: true });
    expect(on).toContain('Runnable scripts (run_skill_script): scripts/echo.js');
    expect(on).toContain('scripts/run.py');
    expect(on).not.toContain('scripts/tool.ts');
  });
});
