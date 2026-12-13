/**
 * Skill script execution (opt-in, per-skill, trusted-code model).
 *
 * Permission model — every gate must pass before anything spawns:
 *   1. bot config `skills.enabled` (default off) — context injection gate;
 *   2. bot config `skills.scripts.enabled` (default off) — the
 *      `run_skill_script` chat tool is only registered when both are on,
 *      and chat tools themselves need `ai.tools.enabled` (default off);
 *   3. per-skill `scripts_enabled` in the pack sidecar (default off,
 *      including hand-placed packs with no sidecar), set by an admin via
 *      PATCH /api/v1/skills; installing/replacing a pack or editing a
 *      script file resets it to off, so trust never carries over to
 *      changed code;
 *   4. the skill itself must be `enabled`, and the target must be a
 *      regular, symlink-free file under the pack's `scripts/` directory
 *      with a supported interpreter (see `classifySkillScript`).
 *
 * Trust model (stated plainly, not a sandbox): an enabled script is
 * trusted code running as the bot process user. The guardrails below
 * bound accidents and model/user-supplied input, they do not contain a
 * malicious script:
 *   - no shell: `spawn(..., { shell: false })` with an argv array, so
 *     model-supplied args/stdin can never inject shell syntax (a `.sh`
 *     script's own content is the trusted code being run);
 *   - cwd is a per-skill work directory inside the data dir
 *     (`<DATA_DIR>/skill-work/<name>/`), never the pack dir or repo;
 *   - environment is an allowlist (PATH/locale/TZ + MOHO_SKILL_* +
 *     HOME/TMPDIR pinned to the work dir); bot secrets in the process
 *     environment are not inherited;
 *   - hard timeout (config `skills.scripts.timeoutMs`, default 30s)
 *     kills the whole process group (SIGTERM, then SIGKILL after 2s);
 *   - stdout/stderr are each capped (default 64 KiB, truncation flagged);
 *   - at most 4 scripts run concurrently per bot; excess calls fail
 *     fast with 429 instead of queueing unboundedly.
 * Anyone who can get the model to call the tool can invoke an enabled
 * script with arbitrary argv/stdin — only enable scripts that are safe
 * under that assumption. The commands/tools governance policy can also
 * disable `builtin:run_skill_script` or raise it to admin-only.
 *
 * Unsupported forms fail explicitly (415) with the reason: TypeScript
 * (no TS runtime is guaranteed — ship compiled .js), Ruby/Perl/PHP/
 * PowerShell/batch, extensionless shebang files and native binaries.
 * A missing interpreter (e.g. no python3 on PATH) fails with 500 naming
 * the interpreter; nothing is faked.
 *
 * Results return through the chat tool pipeline, which wraps tool
 * output as untrusted data before the model sees it.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { ChatTool } from '../ai/tools.js';
import {
  classifySkillScript,
  SkillError,
  type SkillsStore,
} from './store.js';

export const SKILL_SCRIPT_DEFAULT_TIMEOUT_MS = 30_000;
export const SKILL_SCRIPT_MAX_TIMEOUT_MS = 120_000;
export const SKILL_SCRIPT_DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
export const SKILL_SCRIPT_MAX_ARGS = 32;
export const SKILL_SCRIPT_MAX_ARG_CHARS = 4096;
export const SKILL_SCRIPT_MAX_STDIN_BYTES = 64 * 1024;
export const SKILL_SCRIPT_MAX_CONCURRENT = 4;

const KILL_GRACE_MS = 2_000;
/** Process-env keys a script may inherit; everything else is dropped. */
const ENV_ALLOWLIST = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SystemRoot', 'windir'] as const;

export interface SkillScriptRunInput {
  skill: string;
  /** Pack-relative path, must live under `scripts/`. */
  script: string;
  args?: string[];
  stdin?: string;
}

export interface SkillScriptRunResult {
  skill: string;
  script: string;
  interpreter: string;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  duration_ms: number;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
}

export interface SkillScriptExecutorOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxConcurrent?: number;
  /** Source environment for the allowlist (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** Interpreter overrides, mainly for tests. */
  interpreters?: Partial<Record<'python3' | 'node' | 'sh' | 'bash', string>>;
}

function validateInput(input: SkillScriptRunInput): { args: string[]; stdin: string } {
  if (!input || typeof input.skill !== 'string' || !input.skill.trim()) {
    throw new SkillError(400, 'skill is required');
  }
  if (typeof input.script !== 'string' || !input.script.trim()) {
    throw new SkillError(400, 'script is required (pack-relative path under scripts/)');
  }
  const args = input.args ?? [];
  if (!Array.isArray(args) || args.length > SKILL_SCRIPT_MAX_ARGS) {
    throw new SkillError(400, `args must be an array of at most ${SKILL_SCRIPT_MAX_ARGS} strings`);
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length > SKILL_SCRIPT_MAX_ARG_CHARS || arg.includes('\0')) {
      throw new SkillError(400, `each arg must be a string of at most ${SKILL_SCRIPT_MAX_ARG_CHARS} chars without NUL bytes`);
    }
  }
  const stdin = input.stdin ?? '';
  if (typeof stdin !== 'string' || Buffer.byteLength(stdin, 'utf8') > SKILL_SCRIPT_MAX_STDIN_BYTES) {
    throw new SkillError(400, `stdin must be a string of at most ${SKILL_SCRIPT_MAX_STDIN_BYTES} bytes`);
  }
  return { args, stdin };
}

export class SkillScriptExecutor {
  readonly #store: SkillsStore;
  readonly #timeoutMs: number;
  readonly #maxOutputBytes: number;
  readonly #maxConcurrent: number;
  readonly #env: NodeJS.ProcessEnv;
  readonly #interpreters: SkillScriptExecutorOptions['interpreters'];
  #running = 0;

  constructor(store: SkillsStore, opts: SkillScriptExecutorOptions = {}) {
    this.#store = store;
    this.#timeoutMs = Math.max(100, Math.min(opts.timeoutMs ?? SKILL_SCRIPT_DEFAULT_TIMEOUT_MS, SKILL_SCRIPT_MAX_TIMEOUT_MS));
    this.#maxOutputBytes = Math.max(1024, opts.maxOutputBytes ?? SKILL_SCRIPT_DEFAULT_MAX_OUTPUT_BYTES);
    this.#maxConcurrent = Math.max(1, opts.maxConcurrent ?? SKILL_SCRIPT_MAX_CONCURRENT);
    this.#env = opts.env ?? process.env;
    this.#interpreters = opts.interpreters;
  }

  get running(): number {
    return this.#running;
  }

  async run(input: SkillScriptRunInput): Promise<SkillScriptRunResult> {
    const { args, stdin } = validateInput(input);
    const target = await this.#store.scriptTarget(input.skill.trim(), input.script.trim());
    if (!target.enabled) {
      throw new SkillError(403, `skill '${target.name}' is disabled; scripts do not run for disabled skills`);
    }
    if (!target.scriptsEnabled) {
      throw new SkillError(
        403,
        `script execution is not enabled for skill '${target.name}' `
        + '(an admin must set scripts_enabled=true for this skill, and the bot config skills.scripts.enabled must be on)',
      );
    }
    const info = classifySkillScript(target.rel);
    if (!info.supported || !info.interpreter) {
      throw new SkillError(415, `unsupported skill script ${target.rel}: ${info.unsupported_reason ?? 'no interpreter'}`);
    }
    if (this.#running >= this.#maxConcurrent) {
      throw new SkillError(429, `too many skill scripts running (max ${this.#maxConcurrent}); retry shortly`);
    }

    const workDir = await this.#prepareWorkDir(target.name);
    const interpreter = this.#resolveInterpreter(info.interpreter);
    const argv = info.interpreter === 'python3'
      ? ['-B', target.abs, ...args]
      : [target.abs, ...args];
    const env = this.#buildEnv(target.name, target.dir, workDir);

    this.#running += 1;
    try {
      return await this.#spawn(target.name, target.rel, info.interpreter, interpreter, argv, workDir, env, stdin);
    } finally {
      this.#running -= 1;
    }
  }

  #resolveInterpreter(kind: 'python3' | 'node' | 'sh' | 'bash'): string {
    const override = this.#interpreters?.[kind];
    if (override) return override;
    if (kind === 'node') return process.execPath;
    if (kind === 'sh') return '/bin/sh';
    if (kind === 'bash') return '/bin/bash';
    return 'python3';
  }

  async #prepareWorkDir(name: string): Promise<string> {
    const workDir = this.#store.scriptWorkDir(name);
    await fs.mkdir(path.join(workDir, '.tmp'), { recursive: true, mode: 0o755 });
    for (const dir of [path.dirname(workDir), workDir]) {
      const stat = await fs.lstat(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new SkillError(500, 'skill work directory is not a real directory');
      }
    }
    return workDir;
  }

  #buildEnv(name: string, skillDir: string, workDir: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ENV_ALLOWLIST) {
      const value = this.#env[key];
      if (value !== undefined) env[key] = value;
    }
    env.HOME = workDir;
    env.TMPDIR = path.join(workDir, '.tmp');
    env.TEMP = env.TMPDIR;
    env.TMP = env.TMPDIR;
    env.TERM = 'dumb';
    env.NO_COLOR = '1';
    env.PYTHONDONTWRITEBYTECODE = '1';
    env.MOHO_SKILL_NAME = name;
    env.MOHO_SKILL_DIR = skillDir;
    env.MOHO_SKILL_WORK_DIR = workDir;
    return env;
  }

  #spawn(
    skill: string,
    script: string,
    interpreterKind: string,
    command: string,
    argv: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    stdin: string,
  ): Promise<SkillScriptRunResult> {
    const started = Date.now();
    const cap = this.#maxOutputBytes;
    return new Promise((resolve, reject) => {
      const child = spawn(command, argv, {
        cwd,
        env,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let timedOut = false;
      let settled = false;

      const collect = (current: Buffer<ArrayBufferLike>, chunk: Buffer): { next: Buffer<ArrayBufferLike>; truncated: boolean } => {
        if (current.length >= cap) return { next: current, truncated: true };
        const room = cap - current.length;
        return chunk.length <= room
          ? { next: Buffer.concat([current, chunk]), truncated: false }
          : { next: Buffer.concat([current, chunk.subarray(0, room)]), truncated: true };
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        const out = collect(stdout, chunk);
        stdout = out.next;
        stdoutTruncated = stdoutTruncated || out.truncated;
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        const out = collect(stderr, chunk);
        stderr = out.next;
        stderrTruncated = stderrTruncated || out.truncated;
      });

      const killTree = (signal: NodeJS.Signals) => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch {
          try { child.kill(signal); } catch { /* already gone */ }
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killTree('SIGTERM');
        setTimeout(() => killTree('SIGKILL'), KILL_GRACE_MS).unref();
      }, this.#timeoutMs);
      timer.unref();

      child.on('error', (error: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error.code === 'ENOENT') {
          reject(new SkillError(500, `skill script interpreter not available: ${interpreterKind} (${command})`));
        } else {
          reject(new SkillError(500, `failed to start skill script: ${error.message}`));
        }
      });
      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          skill,
          script,
          interpreter: interpreterKind,
          exit_code: code,
          signal: signal ?? null,
          timed_out: timedOut,
          duration_ms: Date.now() - started,
          stdout: stdout.toString('utf8'),
          stderr: stderr.toString('utf8'),
          stdout_truncated: stdoutTruncated,
          stderr_truncated: stderrTruncated,
        });
      });

      child.stdin?.on('error', () => undefined); // EPIPE when script exits early
      child.stdin?.end(stdin);
    });
  }
}

/**
 * The chat-pipeline tool. Registered only when bot config
 * `skills.enabled && skills.scripts.enabled`; per-skill opt-in and all
 * other gates are enforced again inside the executor on every call.
 * Tool output is wrapped as untrusted data by executeToolCall.
 */
export function skillScriptChatTool(executor: SkillScriptExecutor): ChatTool {
  return {
    policyKey: 'builtin:run_skill_script',
    definition: {
      type: 'function',
      function: {
        name: 'run_skill_script',
        description:
          'Run a script bundled in an installed skill pack (scripts/ directory). '
          + 'Only works for skills an admin explicitly enabled script execution for; '
          + 'supported: .py (python3), .js/.mjs/.cjs (node), .sh/.bash. '
          + 'Args are passed as argv without a shell. Returns exit code and capped stdout/stderr.',
        parameters: {
          type: 'object',
          properties: {
            skill: { type: 'string', description: 'Installed skill name' },
            script: { type: 'string', description: 'Pack-relative script path, e.g. scripts/run.py' },
            args: {
              type: 'array',
              items: { type: 'string' },
              description: 'Command-line arguments (argv, no shell interpretation)',
            },
            stdin: { type: 'string', description: 'Optional text fed to the script on stdin' },
          },
          required: ['skill', 'script'],
        },
      },
    },
    handler: async (args) => {
      const rawArgs = args['args'];
      return executor.run({
        skill: typeof args['skill'] === 'string' ? args['skill'] : '',
        script: typeof args['script'] === 'string' ? args['script'] : '',
        args: Array.isArray(rawArgs) ? (rawArgs as string[]) : undefined,
        stdin: typeof args['stdin'] === 'string' ? args['stdin'] : undefined,
      });
    },
  };
}
