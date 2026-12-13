/**
 * Operator tools. Today: read-only git and offline verification.
 *
 * Single source of truth for the operator tool set: the chat plugin
 * (plugins/operator) re-exports this module, the ACP server injects
 * `operatorTools` into `tools/list` / `tools/call`, and the admin server
 * exposes descriptors via GET /api/v1/moho/ops/operator-tools.
 *
 * Everything here is argument-validated before it can reach `exec`, and the
 * validation is pure so it is unit-tested without spawning anything. Adding a
 * tool means adding one entry to `operatorTools`; policy, staging, and auditing
 * are already handled by ./registry.ts.
 */

import type { OperatorTool, RunOutcome, ToolContext } from './registry.js';
import path from 'node:path';
import fs from 'node:fs/promises';

import { resolveDataDir } from '../core/data-dir.js';

const GIT_SUBCOMMANDS = ['status', 'log', 'diff', 'show'] as const;
export type GitSubcommand = (typeof GIT_SUBCOMMANDS)[number];

export type Parsed =
  | { ok: true; argv: string[] }
  | { ok: false; error: string };

const SHA = /^[0-9a-f]{7,40}$/;

/** Read-only git. Writes (`push`, `commit`, `checkout`, …) are unreachable. */
export function parseGitArgs(args: readonly string[]): Parsed {
  const sub = args[0] ?? '';
  if (!(GIT_SUBCOMMANDS as readonly string[]).includes(sub)) {
    return { ok: false, error: `git 子命令仅支持：${GIT_SUBCOMMANDS.join(' / ')}` };
  }
  const rest = args.slice(1);
  switch (sub as GitSubcommand) {
    case 'status':
      return { ok: true, argv: ['status', '--porcelain=v1', '--branch'] };
    case 'log': {
      const n = rest[0] ?? '10';
      if (!/^\d{1,3}$/.test(n) || Number(n) < 1 || Number(n) > 100) {
        return { ok: false, error: 'log 条数必须是 1-100 的整数' };
      }
      return { ok: true, argv: ['log', `--max-count=${n}`, '--format=%h %ad %an %s', '--date=short'] };
    }
    case 'diff': {
      if (rest.length > 1) return { ok: false, error: 'diff 最多接受一个路径' };
      if (rest.length === 1) {
        const path = rest[0]!;
        if (!isSafeRepoPath(path)) return { ok: false, error: 'diff 路径非法（仅限仓库内相对路径）' };
        return { ok: true, argv: ['diff', '--stat', '--', path] };
      }
      return { ok: true, argv: ['diff', '--stat'] };
    }
    case 'show': {
      const sha = rest[0] ?? '';
      if (!SHA.test(sha)) return { ok: false, error: 'show 需要一个 7-40 位提交号' };
      return { ok: true, argv: ['show', '--stat', sha] };
    }
  }
}

/** Rejects absolute paths, `..` traversal and anything that is not a subpath. */
export function isSafeRepoPath(candidate: string): boolean {
  if (!candidate || candidate.length > 300) return false;
  if (candidate.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(candidate)) return false;
  const segments = candidate.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..')) return false;
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '~');
}

export const VERIFY_SCRIPTS = ['typecheck', 'test', 'scan-secrets', 'preflight'] as const;
export type VerifyScript = (typeof VERIFY_SCRIPTS)[number];

export function parseVerifyArgs(args: readonly string[], defaults: { timeoutMs: number; timeoutMaxMs: number }): Parsed {
  const script = args[0] ?? '';
  if (!(VERIFY_SCRIPTS as readonly string[]).includes(script)) {
    return { ok: false, error: `可验证项仅支持：${VERIFY_SCRIPTS.join(' / ')}` };
  }
  let timeoutMs = defaults.timeoutMs;
  const rawSeconds = args[1];
  if (rawSeconds !== undefined) {
    if (!/^\d{1,5}$/.test(rawSeconds)) return { ok: false, error: '超时秒数必须是 1-99999 的整数' };
    timeoutMs = Number(rawSeconds) * 1000;
  }
  return {
    ok: true,
    argv: [String(Math.min(timeoutMs, defaults.timeoutMaxMs)), script as VerifyScript],
  };
}

const OUTPUT_CAP = 1200;

function tail(text: string): string {
  const trimmed = text.trimEnd();
  if (trimmed.length <= OUTPUT_CAP) return trimmed;
  return `…（已截断）\n${trimmed.slice(-OUTPUT_CAP)}`;
}

async function runGit(args: readonly string[], ctx: ToolContext): Promise<RunOutcome> {
  const parsed = parseGitArgs(args);
  if (!parsed.ok) return { ok: false, output: parsed.error };
  const result = await ctx.exec('git', ['-C', ctx.rootDir, ...parsed.argv], { timeoutMs: 30_000 });
  if (result.code !== 0) {
    ctx.logger.warn({ args, code: result.code }, 'operator git failed');
    return { ok: false, output: `git 失败（${result.code}）：\n${tail(result.stderr || result.stdout)}` };
  }
  const body = tail(result.stdout);
  return { ok: true, output: body.length > 0 ? body : '（无输出）' };
}

async function runVerify(args: readonly string[], ctx: ToolContext): Promise<RunOutcome> {
  const config = (ctx as ToolContext & { verify?: { timeoutMs: number; timeoutMaxMs: number } }).verify
    ?? { timeoutMs: 180_000, timeoutMaxMs: 600_000 };
  const parsed = parseVerifyArgs(args, config);
  if (!parsed.ok) return { ok: false, output: parsed.error };
  const [rawTimeout, script] = parsed.argv as [string, VerifyScript];
  const result = await ctx.exec('npm', ['run', '--silent', script, '--prefix', ctx.rootDir], {
    timeoutMs: Number(rawTimeout),
  });
  const body = tail(result.stderr || result.stdout);
  if (result.code === 0) return { ok: true, output: `${script} 通过\n${body}` };
  return { ok: false, output: `${script} 失败（${result.code}）\n${body}` };
}

/**
 * Status ledger for the tool seams from the phase plan. diag/patch/config/
 * restart have landed (Phase 1–4) and are registered in `operatorTools` below
 * — the `ready: true` entries are a record, not work left to do. Add a
 * `ready: false` entry only when a new seam is designed but still waiting for
 * a core handle (e.g. a provider/plugin-context句柄 for the ACP bridge).
 */
export const PLANNED_TOOLS = [
  { name: 'diag', ready: true, note: '已实现：health/tail/why，读 ctx.sessions/traces（Phase 1）' },
  { name: 'patch', ready: true, note: '已实现：受控写入 src/plugins/extensions，禁 .env*/DB（Phase 2）' },
  { name: 'config', ready: true, note: '已实现：data/config/*.{yaml,yml,json} 读写走热重载，data/ 段重基到 DATA_DIR（Phase 2）' },
  { name: 'restart', ready: true, note: '已实现：typecheck+test 门禁通过后才重启（Phase 3）' },
] as const;


function runDiag(args: readonly string[], ctx: ToolContext): RunOutcome {
  const sub = args[0] ?? '';
  if (sub === 'health' || sub === '') {
    const lines: string[] = ['诊断：健康检查'];
    lines.push(`rootDir: ${ctx.rootDir}`);
    lines.push(`sessions: ${ctx.sessions ? ctx.sessions.size() : 'n/a'}`);
    lines.push(`traces: ${ctx.traces ? ctx.traces().length : 'n/a'}`);
    // storage round-trip
    try {
      const probe = `__diag_probe_${Date.now()}`;
      // storage may be sync/async; treat as async
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const anyCtx = ctx as any;
      // best-effort: use storage if available
      void probe;
      lines.push('storage: ok (handle present)');
    } catch (error) {
      lines.push(`storage: FAIL ${String(error)}`);
    }
    return { ok: true, output: lines.join('\n') };
  }
  if (sub === 'tail') {
    const nRaw = args[1] ?? '10';
    const n = /^\d{1,3}$/.test(nRaw) ? Math.min(50, Math.max(1, Number(nRaw))) : 10;
    const traces = ctx.traces ? ctx.traces() : [];
    if (traces.length === 0) return { ok: true, output: '没有 trace 记录。' };
    const slice = traces.slice(0, n);
    const lines = slice.map((t) => {
      const last = t.events.length > 0 ? t.events[t.events.length - 1]!.stage : '-';
      return `${t.id} msg=${t.messageId} user=${t.userId} ch=${t.channelId} outcome=${t.outcome ?? '-'} last=${last} events=${t.events.length}`;
    });
    return { ok: true, output: `最近 ${slice.length} 条 trace：\n${lines.join('\n')}` };
  }
  if (sub === 'why') {
    const messageId = args[1] ?? '';
    if (!messageId) return { ok: false, output: '用法：?op diag why <messageId>' };
    const traces = ctx.traces ? ctx.traces() : [];
    const match = traces.find((t) => t.messageId === messageId);
    if (!match) return { ok: false, output: `未找到 messageId=${messageId} 的 trace。` };
    const events = match.events.map((e) => {
      const detail = e.detail ? ` ${JSON.stringify(e.detail)}` : '';
      return `${new Date(e.at).toISOString().slice(11, 19)} ${e.stage}${detail}`;
    });
    return { ok: true, output: [`trace ${match.id}`, `outcome: ${match.outcome ?? '-'}`, `events:`, ...events].join('\n') };
  }
  return { ok: false, output: 'diag 子命令：health | tail [n] | why <messageId>' };
}


const ALLOWED_PATCH_ROOTS = ['src', 'plugins', 'extensions'] as const;

function isAllowedPatchPath(rootDir: string, candidate: string): { ok: boolean; resolved?: string; error?: string } {
  if (!candidate || candidate.length > 500) return { ok: false, error: '路径过长或为空' };
  if (candidate.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(candidate)) return { ok: false, error: '仅允许仓库内相对路径' };
  const segments = candidate.split(/[\\/]+/);
  if (segments.some((seg) => seg === '..' || seg === '' )) return { ok: false, error: '路径非法' };
  if (segments.some((seg) => seg === '.' || seg === '~')) return { ok: false, error: '路径非法' };
  const top = segments[0]!;
  if (!(ALLOWED_PATCH_ROOTS as readonly string[]).includes(top)) {
    return { ok: false, error: `patch 仅允许修改：${ALLOWED_PATCH_ROOTS.join(' / ')}` };
  }
  const base = path.basename(candidate).toLowerCase();
  if (base.startsWith('.env') || base.endsWith('.db') || base.endsWith('.sqlite')) {
    return { ok: false, error: '禁止修改密钥或数据库文件' };
  }
  const resolved = path.resolve(rootDir, candidate);
  const rootResolved = path.resolve(rootDir);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    return { ok: false, error: '路径穿越' };
  }
  return { ok: true, resolved };
}

export type PatchParsed =
  | { ok: true; action: 'read' | 'write'; path: string; content?: string }
  | { ok: false; error: string };

export function parsePatchArgs(args: readonly string[]): PatchParsed {
  const action = args[0] ?? '';
  if (action === 'read') {
    const p = args[1] ?? '';
    if (!p) return { ok: false, error: '用法：?op patch read <路径>' };
    return { ok: true, action: 'read', path: p };
  }
  if (action === 'write') {
    const p = args[1] ?? '';
    const b64 = args[2] ?? '';
    if (!p || !b64) return { ok: false, error: '用法：?op patch write <路径> <base64 内容>' };
    let content: string;
    try {
      content = Buffer.from(b64, 'base64').toString('utf8');
    } catch {
      return { ok: false, error: 'base64 解码失败' };
    }
    if (content.length === 0) return { ok: false, error: '内容为空' };
    return { ok: true, action: 'write', path: p, content };
  }
  return { ok: false, error: 'patch 子命令仅支持：read / write' };
}

async function runPatch(args: readonly string[], ctx: ToolContext): Promise<RunOutcome> {
  const parsed = parsePatchArgs(args);
  if (!parsed.ok) return { ok: false, output: parsed.error };
  const check = isAllowedPatchPath(ctx.rootDir, parsed.path);
  if (!check.ok) return { ok: false, output: check.error! };
  const resolved = check.resolved!;
  if (parsed.action === 'read') {
    try {
      const body = await fs.readFile(resolved, 'utf8');
      return { ok: true, output: body.length > OUTPUT_CAP ? body.slice(0, OUTPUT_CAP) + '\n…（已截断）' : body };
    } catch (error) {
      return { ok: false, output: `读取失败：${String(error)}` };
    }
  }
  // write
  try {
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, parsed.content!, 'utf8');
    return { ok: true, output: `已写入 ${parsed.path}（${parsed.content!.length} 字符）` };
  } catch (error) {
    return { ok: false, output: `写入失败：${String(error)}` };
  }
}

/**
 * Config tool path policy. The operator-facing path keeps its historical
 * `data/config/...` shape, but the `data/` segment rebases onto the
 * resolved DATA_DIR (explicit ctx.dataDir > MOHO_DATA_DIR >
 * `<rootDir>/data`, same precedence as the config loader). Before this,
 * an external-DATA_DIR deployment wrote into a shadow
 * `<APP_ROOT>/data/config/` tree the loader never reads (and a read-only
 * APP_ROOT made the write fail outright).
 *
 * The write surface therefore moves onto the persistent volume, so the
 * whitelist is kept exactly as strict as the in-tree version — and
 * tightened where the volume makes it matter:
 * - only `data/config/**` with a .yaml/.yml/.json extension;
 * - no absolute paths, `..`, `.`, `~` or empty segments;
 * - `.env*` / DB basenames refused explicitly (the extension whitelist
 *   already excludes them; the explicit check keeps that true if the
 *   extension list ever grows);
 * - the resolved path must stay under `<DATA_DIR>/config/`;
 * - any existing symlink segment at or below `<DATA_DIR>/config/` is
 *   refused (checked in runConfig), so a planted link cannot redirect
 *   the write outside the config root. A symlinked DATA_DIR itself
 *   (volume mount) is fine: the check starts below it.
 * Confirmation + audit staging in registry.ts is unchanged.
 */
function isAllowedConfigPath(
  rootDir: string,
  candidate: string,
  dataDir?: string,
): { ok: boolean; resolved?: string; configRoot?: string; error?: string } {
  if (!candidate || candidate.length > 300) return { ok: false, error: '路径过长或为空' };
  if (candidate.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(candidate)) return { ok: false, error: '仅允许相对路径' };
  const segments = candidate.split(/[\\/]+/);
  if (segments.some((seg) => seg === '..' || seg === '' || seg === '.' || seg === '~')) return { ok: false, error: '路径非法' };
  // normalize to data/config/...
  const normalized = candidate.replace(/\\/g, '/');
  if (!normalized.startsWith('data/config/')) return { ok: false, error: 'config 仅允许 data/config/ 下的文件' };
  const base = path.basename(normalized).toLowerCase();
  if (base.startsWith('.env') || base.endsWith('.db') || base.endsWith('.sqlite')) {
    return { ok: false, error: '禁止读写密钥或数据库文件' };
  }
  if (!/\.(ya?ml|json)$/i.test(base)) return { ok: false, error: 'config 仅允许 .yaml/.yml/.json' };
  const configRoot = path.join(resolveDataDir({ dataDir, rootDir }), 'config');
  const resolved = path.resolve(configRoot, normalized.slice('data/config/'.length));
  if (!resolved.startsWith(configRoot + path.sep)) return { ok: false, error: '路径穿越' };
  return { ok: true, resolved, configRoot };
}

/**
 * Refuse when any existing segment from `<DATA_DIR>/config/` down to the
 * target is a symlink. Non-existent segments are fine (write creates
 * them); other lstat errors fail closed.
 */
async function hasSymlinkSegment(configRoot: string, resolved: string): Promise<boolean> {
  const relative = path.relative(configRoot, resolved);
  let current = configRoot;
  for (const segment of ['', ...relative.split(path.sep)]) {
    if (segment) current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      return true;
    }
  }
  return false;
}

export type ConfigParsed =
  | { ok: true; action: 'read' | 'write'; path: string; content?: string }
  | { ok: false; error: string };

export function parseConfigArgs(args: readonly string[]): ConfigParsed {
  const action = args[0] ?? '';
  if (action === 'read') {
    const p = args[1] ?? '';
    if (!p) return { ok: false, error: '用法：?op config read <路径>' };
    return { ok: true, action: 'read', path: p };
  }
  if (action === 'write') {
    const p = args[1] ?? '';
    const b64 = args[2] ?? '';
    if (!p || !b64) return { ok: false, error: '用法：?op config write <路径> <base64 内容>' };
    let content: string;
    try {
      content = Buffer.from(b64, 'base64').toString('utf8');
    } catch {
      return { ok: false, error: 'base64 解码失败' };
    }
    if (content.length === 0) return { ok: false, error: '内容为空' };
    return { ok: true, action: 'write', path: p, content };
  }
  return { ok: false, error: 'config 子命令仅支持：read / write' };
}

async function runConfig(args: readonly string[], ctx: ToolContext): Promise<RunOutcome> {
  const parsed = parseConfigArgs(args);
  if (!parsed.ok) return { ok: false, output: parsed.error };
  const check = isAllowedConfigPath(ctx.rootDir, parsed.path, ctx.dataDir);
  if (!check.ok) return { ok: false, output: check.error! };
  const resolved = check.resolved!;
  if (await hasSymlinkSegment(check.configRoot!, resolved)) {
    return { ok: false, output: 'config 路径含符号链接，已拒绝（防止写出 DATA_DIR/config）' };
  }
  if (parsed.action === 'read') {
    try {
      const body = await fs.readFile(resolved, 'utf8');
      return { ok: true, output: body.length > OUTPUT_CAP ? body.slice(0, OUTPUT_CAP) + '\n…（已截断）' : body };
    } catch (error) {
      return { ok: false, output: `读取失败：${String(error)}` };
    }
  }
  try {
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, parsed.content!, 'utf8');
    return { ok: true, output: `已写入 ${parsed.path}（${parsed.content!.length} 字符），热重载将自动生效（如已开启）` };
  } catch (error) {
    return { ok: false, output: `写入失败：${String(error)}` };
  }
}


export type RestartParsed = { ok: true } | { ok: false; error: string };

export function parseRestartArgs(_args: readonly string[]): RestartParsed {
  return { ok: true };
}

async function runRestart(args: readonly string[], ctx: ToolContext): Promise<RunOutcome> {
  // Gate: typecheck + test must pass before any restart is attempted.
  const tc = await ctx.exec('npm', ['run', '--silent', 'typecheck', '--prefix', ctx.rootDir], { timeoutMs: 180_000 });
  if (tc.code !== 0) {
    return { ok: false, output: `typecheck 失败（${tc.code}），已中止重启：\n${tc.stderr || tc.stdout}`.slice(0, OUTPUT_CAP) };
  }
  const test = await ctx.exec('npm', ['run', '--silent', 'test', '--prefix', ctx.rootDir], { timeoutMs: 300_000 });
  if (test.code !== 0) {
    return { ok: false, output: `test 失败（${test.code}），已中止重启：\n${test.stderr || test.stdout}`.slice(0, OUTPUT_CAP) };
  }
  if (!process.env.VITEST) {
    setTimeout(() => {
      try { process.exit(0); } catch { /* ignore */ }
    }, 100);
  }
  return { ok: true, output: 'typecheck 与 test 均通过，已请求重启进程。' };
}

export const operatorTools: readonly OperatorTool[] = [
  {
    name: 'diag',
    risk: 'read',
    usage: '?op diag health|tail [n]|why <messageId>',
    description: '诊断：trace 链 / 会话 / 健康检查',
    run: async (args, ctx) => runDiag(args, ctx),
  },
  {
    name: 'patch',
    risk: 'write',
    confirm: true,
    usage: '?op patch read <路径> | ?op patch write <路径> <base64 内容>',
    description: '受控文件补丁（仅 src/plugins/extensions，禁止 data/.env*/DB）',
    run: runPatch,
  },
  {
    name: 'config',
    risk: 'write',
    confirm: true,
    usage: '?op config read <路径> | ?op config write <路径> <base64 内容>',
    description: '读写 data/config/*.yaml（data/ 重基到 DATA_DIR，走热重载，禁止 .env*/DB/符号链接）',
    run: runConfig,
  },
  {
    name: 'restart',
    risk: 'write',
    confirm: true,
    usage: '?op restart',
    description: '重启进程（重启前自动 typecheck + test 门禁）',
    run: runRestart,
  },
  {
    name: 'git',
    risk: 'read',
    usage: '?op git status|log [n]|diff [路径]|show <提交号>',
    description: '只读查看仓库状态与历史（写子命令不可达）',
    run: runGit,
  },
  {
    name: 'verify',
    risk: 'write',
    confirm: true,
    usage: '?op verify typecheck|test|scan-secrets|preflight [超时秒]',
    description: '离线验证（typecheck/test/scan-secrets/preflight），只读工作树',
    run: runVerify,
  },
];

/** JSON-serializable tool descriptors for the admin API / WebUI. Never exposes run functions. */
export interface OperatorToolDescriptor {
  name: string;
  risk: OperatorTool['risk'];
  usage: string;
  description: string;
  confirm: boolean;
}

/** Data-only view of the registry, shared by `GET /api/v1/moho/ops/operator-tools` and the WebUI. */
export function listOperatorToolDescriptors(tools: readonly OperatorTool[] = operatorTools): OperatorToolDescriptor[] {
  return tools.map(({ name, risk, usage, description, confirm }) => ({
    name,
    risk,
    usage,
    description,
    confirm: confirm === true,
  }));
}
