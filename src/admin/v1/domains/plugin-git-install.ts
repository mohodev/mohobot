/**
 * Controlled git-clone plugin install (`POST /api/v1/plugins/install/git`).
 *
 * Security model — a clone is arbitrary-code landing plus an SSRF and
 * credential-leak surface, so every layer is fail-closed:
 * - Locator: https URL only (ssh/git/file/ext::/scp-style refused), no
 *   embedded credentials, default port only, no query/fragment, no
 *   localhost/.local/.internal names. `proxy` and `download_url` are
 *   refused rather than ignored (zip URL install is the other route).
 * - SSRF: every DNS answer must be public (`isPublicIp`, same guard as
 *   remote zip install) before cloning and again after; the validated
 *   addresses are pinned into git via `http.curloptResolve` so libcurl
 *   connects to exactly those addresses (Host/SNI/cert still use the
 *   hostname). Redirects are disabled (`http.followRedirects=false`):
 *   a redirect target would bypass the pin, so the canonical repository
 *   URL is required. On a git too old to honour curloptResolve the
 *   pre/post DNS validation still applies.
 * - Git execution: `execFile` argument array, never a shell. Config is
 *   isolated (no system/global config, empty HOME, no credential
 *   helper/askpass/netrc, no proxy env), protocols are allow-listed to
 *   https, hooks point at /dev/null, fsmonitor off, submodules never
 *   recurse, LFS smudge is `cat` (pointer files land as-is), shallow
 *   single-branch clone, overall timeout, and the staging tree size is
 *   monitored while cloning and re-checked after (over-cap trees are
 *   deleted, never landed). A missing git binary is an explicit 503.
 * - Landing: the checkout (minus `.git`) goes through the exact zip
 *   pipeline rules via `readPluginTree` + `installPluginTree` —
 *   manifest validation, entry/per-file/total limits, symlink and
 *   traversal rejection, bundled/installed/loaded conflicts, staging +
 *   atomic rename into `plugins-installed`, receipt with source URL,
 *   ref and commit. Nothing from the repository is executed (no hooks,
 *   no install scripts, no npm install).
 * - Disabled by default: the caller persists a deny-list entry for the
 *   plugin id *before* landing (and rolls it back if landing fails), so
 *   neither a restart nor reload loads the plugin until an operator
 *   explicitly enables it.
 *
 * Test seams (`deps.pluginGitInstall`) are host-injected only — lookup,
 * git runner/binary, timeout and clone cap. There is no request-field
 * switch to relax any check; `allowLocalSource` on the internal clone
 * helper exists for local-fixture tests and is never set by the route.
 */
import { execFile } from 'node:child_process';
import { promises as dns } from 'node:dns';
import fs from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { isPublicIp, type ResolvedAddress } from '../../../knowledge/import.js';
import {
  inspectPluginTree,
  installPluginTree,
  installRootOf,
  pluginInstallLimitsOf,
  readPluginTree,
  InstallError,
  type PluginInstallDeps,
} from './plugin-install.js';

type Result = { status: number; body: unknown };
type Rec = Record<string, unknown>;

function err(status: number, message: string, data: unknown = {}): Result {
  return { status, body: { status: 'error', message, data } };
}
function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export class GitInstallError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface GitRunOptions {
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}
export type GitRunner = (
  args: string[],
  options: GitRunOptions,
) => Promise<{ stdout: string; stderr: string }>;

/** Host-injected seams (tests / deployment tuning); never request data. */
export interface PluginGitInstallSeams {
  lookup?: (hostname: string) => Promise<ResolvedAddress[]>;
  runGit?: GitRunner;
  gitBinary?: string;
  timeoutMs?: number;
  maxCloneBytes?: number;
}

export interface GitInstallDeps extends PluginInstallDeps {
  pluginGitInstall?: PluginGitInstallSeams;
  opts?: PluginInstallDeps['opts'] & { pluginGitInstall?: PluginGitInstallSeams };
}

const DEFAULT_TIMEOUT_MS = 120_000;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** Branch/tag whitelist: also the parameter-injection guard for `--branch`. */
export function validateGitRef(ref: string): string {
  if (
    ref.length > 200
    || !REF_RE.test(ref)
    || ref.includes('..')
    || ref.includes('//')
    || ref.includes('@{')
    || ref.endsWith('/')
    || ref.endsWith('.')
    || ref.endsWith('.lock')
    || ref === 'HEAD'
  ) {
    throw new GitInstallError(400, `invalid git ref (branch or tag name expected): ${ref}`);
  }
  return ref;
}

export interface GitInstallRequest {
  url: URL;
  ref?: string;
}

/** Parse + validate the request body into one https repository URL + ref. */
export function parseGitInstallRequest(body: Rec): GitInstallRequest {
  if (str(body['proxy'])) {
    throw new GitInstallError(400, 'proxy is not supported for plugin git install; the repository is cloned directly over https');
  }
  if (str(body['download_url'])) {
    throw new GitInstallError(400, 'download_url is not a git locator; use POST /api/v1/plugins/install/url for a zip archive URL');
  }
  const method = str(body['install_method']);
  if (method && method !== 'git') {
    throw new GitInstallError(400, `install_method ${method} does not belong on the git install route`);
  }
  const locators = [str(body['repository']), str(body['url']), str(body['git_url'])].filter(Boolean);
  if (locators.length === 0) {
    throw new GitInstallError(400, 'repository (https git URL) is required');
  }
  if (new Set(locators).size > 1) {
    throw new GitInstallError(400, 'repository, url, and git_url disagree; pass exactly one git locator');
  }
  const raw = locators[0]!;
  if (/[\s\\]/.test(raw) || /[\0-\x1f\x7f]/.test(raw)) {
    throw new GitInstallError(400, `invalid git repository url: ${raw}`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new GitInstallError(
      400,
      `invalid git repository url: ${raw} (expected an https:// repository URL; `
      + 'ssh, git://, file://, ext::, and scp-style locators are refused)',
    );
  }
  if (url.protocol !== 'https:') {
    throw new GitInstallError(400, `git repository url must use https (got ${url.protocol}); ssh, git, file, and other schemes are refused`);
  }
  if (url.username || url.password) {
    throw new GitInstallError(400, 'git repository url must not contain credentials');
  }
  if (!url.hostname) throw new GitInstallError(400, 'git repository url has no host');
  if (url.port && url.port !== '443') {
    throw new GitInstallError(400, `git repository url port is not allowed: ${url.port} (default 443 only)`);
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname.endsWith('.local')
    || hostname.endsWith('.internal')
    || hostname.endsWith('.home.arpa')
  ) {
    throw new GitInstallError(400, `git repository host is not allowed: ${hostname}`);
  }
  if (url.search || url.hash) {
    throw new GitInstallError(400, 'git repository url must not contain a query string or fragment');
  }
  if (!url.pathname || url.pathname === '/') {
    throw new GitInstallError(400, 'git repository url has no repository path');
  }
  const refs = [str(body['ref']), str(body['branch']), str(body['tag'])].filter(Boolean);
  if (new Set(refs).size > 1) {
    throw new GitInstallError(400, 'ref, branch, and tag disagree; pass exactly one');
  }
  return { url, ...(refs[0] ? { ref: validateGitRef(refs[0]) } : {}) };
}

/** Resolve a hostname and require *every* answer to be a public address. */
async function validatedPublicAddresses(
  url: URL,
  lookup: (hostname: string) => Promise<ResolvedAddress[]>,
): Promise<ResolvedAddress[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: ResolvedAddress[];
  if (isIP(hostname)) {
    addresses = [{ address: hostname, family: isIP(hostname) }];
  } else {
    try {
      addresses = await lookup(hostname);
    } catch (error) {
      throw new GitInstallError(502, `cannot resolve git repository host ${hostname}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (addresses.length === 0) {
    throw new GitInstallError(502, `cannot resolve git repository host ${hostname}: no addresses`);
  }
  for (const { address } of addresses) {
    if (!isPublicIp(address)) {
      throw new GitInstallError(400, `git repository host ${hostname} resolves to a non-public address (${address}); refusing to clone`);
    }
  }
  return addresses;
}

export interface GitCloneArgsOptions {
  source: string;
  destDir: string;
  ref?: string;
  /** Hostname to IP-pin via http.curloptResolve (skipped for IP literals). */
  hostname?: string;
  pinnedAddresses?: ResolvedAddress[];
  /** Internal test fixtures only; the route never sets this. */
  allowLocalSource?: boolean;
}

/** The exact argument array handed to git (exported for audit/tests). */
export function buildGitCloneArgs(options: GitCloneArgsOptions): string[] {
  const args = [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.askPass=',
    '-c', 'credential.helper=',
    '-c', 'protocol.allow=never',
    '-c', 'protocol.https.allow=always',
    ...(options.allowLocalSource ? ['-c', 'protocol.file.allow=always'] : []),
    '-c', 'http.followRedirects=false',
    '-c', 'http.proxy=',
    '-c', 'http.sslVerify=true',
    '-c', 'http.lowSpeedLimit=1024',
    '-c', 'http.lowSpeedTime=30',
    '-c', 'filter.lfs.smudge=cat',
    '-c', 'filter.lfs.clean=cat',
    '-c', 'filter.lfs.required=false',
    '-c', 'submodule.recurse=false',
    '-c', 'fetch.recurseSubmodules=false',
    '-c', 'advice.detachedHead=false',
  ];
  if (options.hostname && !isIP(options.hostname) && options.pinnedAddresses?.length) {
    const addresses = options.pinnedAddresses.map((a) => a.address).join(',');
    args.push('-c', `http.curloptResolve=${options.hostname}:443:${addresses}`);
  }
  args.push(
    'clone',
    '--depth', '1',
    '--single-branch',
    '--no-tags',
    '--no-recurse-submodules',
    '--template=',
    ...(options.ref ? ['--branch', options.ref] : []),
    '--',
    options.source,
    options.destDir,
  );
  return args;
}

/** Scrubbed environment: no inherited git/proxy/credential state leaks in. */
function gitEnv(homeDir: string, allowLocalSource: boolean): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    HOME: homeDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_ALLOW_PROTOCOL: allowLocalSource ? 'https:file' : 'https',
    LC_ALL: 'C',
  };
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'TEMP', 'TMP']) {
      if (process.env[key]) env[key] = process.env[key]!;
    }
  }
  return env;
}

function sanitizeGitOutput(text: string): string {
  return text
    .replace(/https:\/\/[^@\s/]+@/g, 'https://')
    .replace(/[\0-\x08\x0b-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 500);
}

/** Default runner: execFile, no shell, hard timeout, bounded output. */
function execFileGitRunner(gitBinary: string): GitRunner {
  return (args, options) => new Promise((resolve, reject) => {
    execFile(
      gitBinary,
      args,
      {
        env: options.env,
        timeout: options.timeoutMs,
        signal: options.signal,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          reject(new GitInstallError(
            503,
            `git executable not found (${gitBinary}); install git on the host or use `
            + 'POST /api/v1/plugins/install/github or /install/url instead',
          ));
          return;
        }
        if ((error as { killed?: boolean }).killed || code === 'ABORT_ERR') {
          reject(new GitInstallError(504, `git clone timed out after ${options.timeoutMs}ms`));
          return;
        }
        const detail = sanitizeGitOutput(String(stderr)) || error.message;
        reject(new GitInstallError(502, `git failed: ${detail}`));
      },
    );
  });
}

/** Recursive size with early exit past the cap; races (ENOENT) are ignored. */
async function directorySize(dir: string, cap: number): Promise<number> {
  let total = 0;
  let entriesSeen = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      try {
        const stat = await fs.lstat(target);
        if (stat.isDirectory() && !stat.isSymbolicLink()) stack.push(target);
        else total += stat.size;
      } catch { /* entry vanished mid-clone */ }
      if (total > cap) return total;
      // A plugin tree is capped at 512 files; a clone staging far more
      // entries than that (plus .git internals) can never land, and
      // walking it repeatedly would itself be a CPU sink.
      entriesSeen += 1;
      if (entriesSeen > 5000) return cap + 1;
    }
  }
  return total;
}

export interface CloneGitRepositoryOptions {
  source: string;
  destDir: string;
  homeDir: string;
  ref?: string;
  hostname?: string;
  pinnedAddresses?: ResolvedAddress[];
  timeoutMs: number;
  maxCloneBytes: number;
  gitBinary?: string;
  runGit?: GitRunner;
  /** Local file:// fixture source; internal tests only, never the route. */
  allowLocalSource?: boolean;
}

/**
 * Shallow-clone `source` into `destDir` under the isolation/limit rules
 * above, then verify the recorded origin and HEAD commit. Throws
 * GitInstallError; the caller owns staging cleanup either way.
 */
export async function cloneGitRepository(
  options: CloneGitRepositoryOptions,
): Promise<{ commit: string }> {
  if (options.ref) validateGitRef(options.ref);
  if (!options.allowLocalSource) {
    // Defence in depth: even a direct caller cannot clone non-https.
    parseGitInstallRequest({ repository: options.source });
  }
  const runGit = options.runGit ?? execFileGitRunner(options.gitBinary ?? 'git');
  const env = gitEnv(options.homeDir, Boolean(options.allowLocalSource));
  const args = buildGitCloneArgs(options);

  const controller = new AbortController();
  let oversize = false;
  let settled = false;
  let wakeMonitor: () => void = () => undefined;
  const clonePromise = runGit(args, { env, timeoutMs: options.timeoutMs, signal: controller.signal })
    .finally(() => { settled = true; wakeMonitor(); });
  const monitor = (async () => {
    while (!settled) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 200);
        timer.unref?.();
        wakeMonitor = () => { clearTimeout(timer); resolve(); };
      });
      if (settled) break;
      if ((await directorySize(options.destDir, options.maxCloneBytes)) > options.maxCloneBytes) {
        oversize = true;
        controller.abort(new Error('clone size cap exceeded'));
        break;
      }
    }
  })();
  try {
    await Promise.race([
      clonePromise,
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new GitInstallError(504, `git clone timed out after ${options.timeoutMs}ms`)),
          options.timeoutMs + 1000,
        );
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    if (oversize) {
      throw new GitInstallError(413, `git clone exceeds the size cap (${options.maxCloneBytes} bytes); refusing to install`);
    }
    if (error instanceof GitInstallError) {
      // Staging paths are host details; keep them out of the response.
      throw new GitInstallError(
        error.status,
        error.message.split(options.destDir).join('<staging>').split(options.homeDir).join('<staging>'),
      );
    }
    throw error;
  } finally {
    settled = true;
    await monitor.catch(() => undefined);
  }
  if ((await directorySize(options.destDir, options.maxCloneBytes)) > options.maxCloneBytes) {
    throw new GitInstallError(413, `git clone exceeds the size cap (${options.maxCloneBytes} bytes); refusing to install`);
  }

  const gitDir = await fs.lstat(path.join(options.destDir, '.git')).catch(() => undefined);
  if (!gitDir?.isDirectory() || gitDir.isSymbolicLink()) {
    throw new GitInstallError(502, 'git clone did not produce a repository checkout');
  }
  const verify = async (verifyArgs: string[]): Promise<string> => {
    const { stdout } = await runGit(
      ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', options.destDir, ...verifyArgs],
      { env, timeoutMs: Math.min(options.timeoutMs, 30_000) },
    );
    return stdout.trim();
  };
  const origin = await verify(['remote', 'get-url', 'origin']);
  if (origin !== options.source) {
    throw new GitInstallError(502, 'git clone origin does not match the requested repository; refusing to install');
  }
  const commit = await verify(['rev-parse', 'HEAD']);
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) {
    throw new GitInstallError(502, 'git clone HEAD is not a valid commit; refusing to install');
  }
  return { commit };
}

export interface GitInstallHooks {
  /**
   * Persist disabled-by-default state for the plugin id before landing;
   * resolves to a rollback used when landing then fails.
   */
  ensureDisabled: (pluginId: string) => Promise<() => Promise<void>>;
}

/**
 * Full git install: validate, SSRF-check, clone to staging under the
 * install root (dot-directory, invisible to the loader scan), validate
 * the tree, persist deny, land disabled. Envelope matches plugins domain.
 */
export async function installPluginFromGit(
  deps: GitInstallDeps,
  body: Rec,
  hooks: GitInstallHooks,
): Promise<Result> {
  const seams = deps.pluginGitInstall ?? deps.opts?.pluginGitInstall ?? {};
  const lookup = seams.lookup ?? (async (hostname: string) => {
    const rows = await dns.lookup(hostname, { all: true, verbatim: true });
    return rows.map((row) => ({ address: row.address, family: row.family }));
  });
  const limits = pluginInstallLimitsOf(deps);
  const timeoutMs = Math.min(Math.max(seams.timeoutMs ?? DEFAULT_TIMEOUT_MS, 100), 300_000);
  const maxCloneBytes = seams.maxCloneBytes ?? (limits.maxTotalBytes + limits.maxArchiveBytes);

  let request: GitInstallRequest;
  let addresses: ResolvedAddress[];
  try {
    request = parseGitInstallRequest(body);
    addresses = await validatedPublicAddresses(request.url, lookup);
  } catch (error) {
    if (error instanceof GitInstallError) return err(error.status, error.message);
    throw error;
  }
  const { url, ref } = request;
  const sourceUrl = `${url.origin}${url.pathname}`;

  const installRoot = installRootOf(deps);
  await fs.mkdir(installRoot, { recursive: true, mode: 0o755 });
  const rootStat = await fs.lstat(installRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return err(500, 'plugin install directory is not a real directory');
  }
  const stagingRoot = await fs.mkdtemp(path.join(installRoot, '.git-clone-'));
  try {
    const destDir = path.join(stagingRoot, 'repo');
    const homeDir = path.join(stagingRoot, 'home');
    await fs.mkdir(homeDir, { mode: 0o755 });
    const { commit } = await cloneGitRepository({
      source: url.href,
      destDir,
      homeDir,
      ref,
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      pinnedAddresses: addresses,
      timeoutMs,
      maxCloneBytes,
      gitBinary: seams.gitBinary,
      runGit: seams.runGit,
    });
    // Clone-after recheck: DNS must still answer only public addresses.
    await validatedPublicAddresses(url, lookup);

    const files = await readPluginTree(destDir, limits);
    const inspected = await inspectPluginTree(deps, files);
    if (inspected.status !== 200) return inspected;
    const info = rec(rec(inspected.body)['data']);
    const pluginId = str(info['plugin_id']);
    if (info['bundled_conflict'] === true) {
      return err(409, `plugin id '${pluginId}' conflicts with a bundled plugin; install never overwrites bundled plugins`);
    }
    if (info['already_installed'] === true) {
      return err(409, `plugin '${pluginId}' is already installed; update it with a newer-version package `
        + '(POST /api/v1/plugins/{plugin_id}/update with a zip URL, or re-upload with update=true), '
        + 'or remove it first');
    }
    if (info['loaded'] === true) {
      return err(409, `plugin id '${pluginId}' is already loaded; install never replaces a loaded plugin`);
    }

    let rollback: () => Promise<void>;
    try {
      rollback = await hooks.ensureDisabled(pluginId);
    } catch (error) {
      const status = error && typeof error === 'object' && 'status' in error
        ? Number((error as { status: unknown }).status) || 502
        : 502;
      return err(status, `failed to persist disabled-by-default state for plugin '${pluginId}': `
        + `${error instanceof Error ? error.message : String(error)}; nothing was installed`);
    }
    try {
      const result = await installPluginTree(deps, files, {
        installMethod: 'git',
        sourceUrl,
        disabledByDefault: true,
        receiptExtra: { git_ref: ref ?? null, git_commit: commit },
        responseExtra: { source_url: sourceUrl, git_ref: ref ?? null, git_commit: commit },
      });
      if (result.status >= 400) await rollback().catch(() => undefined);
      return result;
    } catch (error) {
      await rollback().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    if (error instanceof GitInstallError || error instanceof InstallError) {
      return err(error.status, error.message);
    }
    throw error;
  } finally {
    await fs.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}
