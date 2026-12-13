/**
 * AstrBot `/api/v1` updates / changelogs 域（诚实做真）。
 *
 * 做真原则：
 * - check 真读本地 package.json 版本 + git HEAD/branch/upstream/ahead-behind，
 *   并对 git config 里配置的 remote 做 `git ls-remote`（只传 remote 名，
 *   绝不接受请求参数里的 URL/remote，SSRF 面只剩运维自己配置的 remote）。
 *   has_update 只在有证据时给布尔值：本地 upstream 已 fetch 到 behind>0，
 *   或 remote tag 的 semver 大于当前版本，或 remote 分支头与本地 HEAD 一致
 *   （false）。remote 头与本地不同但方向不明（可能本地 ahead/分叉）时
 *   has_update=null + state=remote_differs，不编造。网络/无 remote/非 git
 *   checkout 都如实报 state，error 脱敏（剥 URL，remote URL 可能带凭据）。
 *   结果按 rootDir 缓存（成功 TTL 默认 600s，失败 60s），?refresh=1 绕过。
 * - releases 真读本地 git tag（无 tag 就是真空集并注明）；不冒充远程
 *   release 列表，远程信息走 check。
 * - changelogs 优先解析仓库 CHANGELOG 文件的版本段；无文件时用 git tag
 *   分段 commit 摘要，无 tag 时用最近 commit 摘要（version=unreleased），
 *   响应注明 source。查不到版本明确 404 并列出可用版本。
 * - progress 真查 scripts/update.ts 的锁目录 `.mohobot-update.lock/owner.json`
 *   与 pid 存活；update 脚本不发布百分比进度，progress=null 明说。
 *   无锁/任务 id 不匹配明确 404。
 * - apply（core/dashboard）路由标 `degraded`（默认部署只会拒绝，
 *   标 real 是注水；2026-12-13 诚实化）：默认拒绝（409 + 受控步骤）；仅当运维显式
 *   opt-in（MOHO_ALLOW_DASHBOARD_UPDATE=1，默认关）+ route
 *   dangerous/confirmation + body confirmed=true 时，才以 detached
 *   子进程启动同一条宿主护栏流程 scripts/update.ts（锁、脏树/分叉拒绝、
 *   已验证 SQLite 备份先行、ff-only、npm ci/setup/preflight/typecheck/
 *   test/build），绝不静默自更新、绝不自动重启：更新完进程仍跑旧代码，
 *   重启是另一个显式步骤（system/restart 或宿主）。handler 先做快速
 *   预检（部署形态/锁/脏树/ ahead·分叉）快速失败，脚本是最终权威并在
 *   fetch 后复检。任务记录落 `<dataDir>/update-task.json`、输出落
 *   `<dataDir>/logs/update-<ts>.log`，progress 合并锁与任务记录如实报
 *   running/completed/failed。Docker/Maritime 镜像内无 git 树与
 *   scripts/，apply 明示需重建镜像/平台重新部署。dashboard 与 core
 *   同一仓库同一流程（build 步骤重建 dashboard 资产）。
 * - pip/install 保持拒绝：MohoBot 是 Node 运行时，代码库无任何 Python
 *   消费者（插件是 JS/TS、依赖走 npm），装了也无人用；响应明示理由。
 *
 * 运维配置（env，非请求参数）：
 * - MOHO_UPDATE_CHECK=off|0|false 关闭远程检查（state=check_disabled）。
 * - MOHO_UPDATE_REMOTE=<name> 选择 git config 中已配置的 remote 名
 *   （默认取当前分支 upstream 的 remote，否则 origin）；名字不在
 *   `git remote` 列表里一律拒绝，不当 URL 用。
 * - MOHO_ALLOW_DASHBOARD_UPDATE=1|true|yes 显式开启 in-dashboard
 *   apply（默认关；只认这三个值，其余一律关）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* ------------------------------------------------------------------ types */

export interface UpdateGitResult { code: number; stdout: string; stderr: string }
export interface UpdateGitRunner {
  run(args: readonly string[], options: { cwd: string; timeoutMs: number }): Promise<UpdateGitResult>;
}
export interface UpdateSpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  logFile: string;
}
export interface UpdateSpawnHandle {
  pid: number;
  onExit(cb: (code: number | null) => void): void;
}
/** apply 子进程接缝：测试注入 mock，绝不真执行更新。 */
export type UpdateSpawner = (spec: UpdateSpawnSpec) => UpdateSpawnHandle;

export interface UpdatesDeps {
  runner?: UpdateGitRunner;
  now?: () => number;
  env?: Record<string, string | undefined>;
  cacheTtlMs?: number;
  remoteTimeoutMs?: number;
  pidAlive?: (pid: number) => boolean;
  spawnUpdate?: UpdateSpawner;
}

type Result = { status: number; body: unknown };
type Rec = Record<string, unknown>;

function ok(data: unknown, status = 200): Result {
  return { status, body: { status: 'ok', data } };
}
function err(status: number, message: string, data: Rec = {}): Result {
  return { status, body: { status: 'error', message, data } };
}

/* ------------------------------------------------------------- git runner */

const LOCAL_GIT_TIMEOUT_MS = 3_000;
const DEFAULT_REMOTE_TIMEOUT_MS = 8_000;
const DEFAULT_CACHE_TTL_MS = 600_000;
const FAILURE_CACHE_TTL_MS = 60_000;
const MAX_OUTPUT_BYTES = 1_048_576;

const defaultRunner: UpdateGitRunner = {
  run(args, options) {
    return new Promise((resolve) => {
      const child = spawn('git', [...args], {
        cwd: options.cwd,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let bytes = 0;
      const push = (sink: Buffer[]) => (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= MAX_OUTPUT_BYTES) sink.push(chunk);
      };
      child.stdout.on('data', push(stdout));
      child.stderr.on('data', push(stderr));
      const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs);
      timer.unref?.();
      child.on('error', (error: Error) => {
        clearTimeout(timer);
        resolve({ code: 127, stdout: '', stderr: error.message });
      });
      child.on('close', (code: number | null) => {
        clearTimeout(timer);
        resolve({
          code: code ?? -1,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
        });
      });
    });
  },
};

function runnerOf(deps: UpdatesDeps): UpdateGitRunner {
  return deps.runner ?? defaultRunner;
}
async function git(
  deps: UpdatesDeps, rootDir: string, args: readonly string[], timeoutMs = LOCAL_GIT_TIMEOUT_MS,
): Promise<UpdateGitResult> {
  try {
    return await runnerOf(deps).run(args, { cwd: rootDir, timeoutMs });
  } catch (error) {
    return { code: 127, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
  }
}

/** 剥掉 URL（remote URL 可能内嵌凭据），截断后才进响应。 */
export function sanitizeGitError(raw: string): string {
  const cleaned = raw
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[remote-url]')
    .replace(/\b[^\s/@]+@[^\s/:]+(?::\d+)?[:/]\S*/g, '[remote-url]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 300 ? `${cleaned.slice(0, 300)}…` : cleaned;
}

/* ---------------------------------------------------------------- version */

function readPackageVersion(file: string): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Rec;
    return typeof parsed['version'] === 'string' && parsed['version'] ? parsed['version'] : undefined;
  } catch {
    return undefined;
  }
}
export function localVersion(rootDir: string): string {
  const candidates = [
    path.join(rootDir, 'package.json'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'package.json'),
  ];
  for (const candidate of candidates) {
    const version = readPackageVersion(candidate);
    if (version) return version;
  }
  return '0.0.0-unknown';
}
function dashboardVersion(rootDir: string): string | null {
  return readPackageVersion(path.join(rootDir, 'dashboard', 'package.json')) ?? null;
}

/** 解析 v1.2.3 / 1.2.3-beta.1 为可比较元组；非 semver 返回 null。 */
export function parseSemver(raw: string): { core: [number, number, number]; pre: string } | null {
  const match = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ?? '',
  };
}
export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i]! !== pb.core[i]!) return pa.core[i]! < pb.core[i]! ? -1 : 1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

/* ------------------------------------------------------------------- check */

interface LocalGit {
  head: string;
  branch: string | null;
  upstream: string | null;
  upstreamHead: string | null;
  ahead: number | null;
  behind: number | null;
  dirty: boolean;
}

async function readLocalGit(deps: UpdatesDeps, rootDir: string): Promise<LocalGit | null> {
  const head = await git(deps, rootDir, ['rev-parse', 'HEAD']);
  const headSha = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40}$/i.test(headSha)) return null;
  const branchRes = await git(deps, rootDir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = branchRes.code === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;
  const upstreamRes = await git(deps, rootDir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const upstream = upstreamRes.code === 0 && upstreamRes.stdout.trim() ? upstreamRes.stdout.trim() : null;
  let upstreamHead: string | null = null;
  let ahead: number | null = null;
  let behind: number | null = null;
  if (upstream) {
    const uh = await git(deps, rootDir, ['rev-parse', '@{u}']);
    if (uh.code === 0 && /^[0-9a-f]{40}$/i.test(uh.stdout.trim())) upstreamHead = uh.stdout.trim();
    const graph = await git(deps, rootDir, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']);
    const parts = graph.stdout.trim().split(/\s+/).map(Number);
    if (graph.code === 0 && parts.length === 2 && parts.every((n) => Number.isSafeInteger(n))) {
      [ahead, behind] = parts as [number, number];
    }
  }
  const status = await git(deps, rootDir, ['status', '--porcelain', '--untracked-files=no']);
  return {
    head: headSha, branch, upstream, upstreamHead, ahead, behind,
    dirty: status.code === 0 && status.stdout.trim().length > 0,
  };
}

const CONTROLLED_FLOW = [
  'GET /api/v1/updates/check to see local vs remote state',
  'on the host: npm run check-update (local graph vs fetched upstream, no changes)',
  'on the host, authorized: npm run update (verified SQLite backup first, ff-only merge, npm ci/setup/preflight/typecheck/test/build; optional --restart-command / --health-url)',
  'verify the service health after restart; recovery point is printed on failure',
  'or opt in on the host: MOHO_ALLOW_DASHBOARD_UPDATE=1 enables POST /api/v1/updates/core|dashboard '
    + '(same guarded scripts/update.ts as a detached child, progress + log on disk; restart stays a separate explicit step)',
] as const;

interface CacheEntry { expiresAt: number; payload: Rec }
const checkCache = new Map<string, CacheEntry>();
export function clearUpdateCheckCache(): void {
  checkCache.clear();
}

export async function checkForUpdates(
  rootDir: string, deps: UpdatesDeps = {}, options: { refresh?: boolean } = {},
): Promise<Result> {
  const now = deps.now ?? Date.now;
  const ttlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const cacheKey = path.resolve(rootDir);
  const optIn = dashboardUpdateOptIn(deps.env ?? process.env);
  if (!options.refresh) {
    const hit = checkCache.get(cacheKey);
    if (hit && hit.expiresAt > now()) {
      return ok({ ...hit.payload, dashboard_update: optIn, cached: true });
    }
  }
  const payload = await runCheck(rootDir, deps, now);
  const failed = payload['state'] === 'check_failed';
  checkCache.set(cacheKey, {
    expiresAt: now() + (failed ? Math.min(ttlMs, FAILURE_CACHE_TTL_MS) : ttlMs),
    payload,
  });
  return ok({ ...payload, dashboard_update: optIn, cached: false });
}

async function runCheck(rootDir: string, deps: UpdatesDeps, now: () => number): Promise<Rec> {
  const env = deps.env ?? process.env;
  const base: Rec = {
    current_version: localVersion(rootDir),
    dashboard_version: dashboardVersion(rootDir),
    latest_version: null,
    has_update: null,
    checked: false,
    state: 'check_failed',
    degraded: false,
    git: null,
    remote: null,
    error: null,
    checked_at: new Date(now()).toISOString(),
    cache_ttl_seconds: Math.round((deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS) / 1000),
    update_flow: [...CONTROLLED_FLOW],
    note: '',
  };
  const local = await readLocalGit(deps, rootDir);
  if (!local) {
    return {
      ...base,
      state: 'not_a_git_checkout',
      note: 'rootDir is not a git checkout (or git is unavailable); only the local package version is known',
    };
  }
  base['git'] = {
    head: local.head,
    branch: local.branch,
    upstream: local.upstream,
    ahead: local.ahead,
    behind: local.behind,
    dirty: local.dirty,
  };
  const disabled = ['off', '0', 'false'].includes((env['MOHO_UPDATE_CHECK'] ?? '').trim().toLowerCase());
  if (disabled) {
    return {
      ...base,
      state: 'check_disabled',
      has_update: local.behind !== null ? local.behind > 0 : null,
      note: 'remote check disabled by MOHO_UPDATE_CHECK; has_update reflects the last fetched upstream only',
    };
  }
  // remote 名只来自 env 配置或 git config（upstream/origin），且必须在
  // `git remote` 列表里；请求参数永不参与，URL 永不回显。
  const remotesRes = await git(deps, rootDir, ['remote']);
  const remotes = remotesRes.code === 0
    ? remotesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  const configured = (env['MOHO_UPDATE_REMOTE'] ?? '').trim();
  const upstreamRemote = local.upstream?.split('/')[0] ?? '';
  const remoteName = configured || (remotes.includes(upstreamRemote) ? upstreamRemote : 'origin');
  if (!remotes.includes(remoteName)) {
    return {
      ...base,
      state: 'no_remote',
      has_update: local.behind !== null ? local.behind > 0 : null,
      error: configured
        ? `configured remote not found in git config: ${sanitizeGitError(configured)}`
        : 'no git remote configured',
      note: 'no configured remote to check against; has_update reflects the last fetched upstream only',
    };
  }
  const remoteBranch = local.upstream && upstreamRemote === remoteName
    ? local.upstream.slice(remoteName.length + 1)
    : local.branch;
  const lsRemote = await git(
    deps, rootDir, ['ls-remote', '--heads', '--tags', remoteName],
    deps.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS,
  );
  if (lsRemote.code !== 0) {
    return {
      ...base,
      state: 'check_failed',
      remote: { name: remoteName, branch: remoteBranch, head: null },
      error: sanitizeGitError(lsRemote.stderr || `git ls-remote exited ${lsRemote.code}`),
      note: 'remote check failed (network/credentials/timeout); has_update is unknown, not false',
    };
  }
  const refs = new Map<string, string>();
  for (const line of lsRemote.stdout.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-f]{40})\t(\S+)$/i);
    if (match) refs.set(match[2]!, match[1]!);
  }
  let latestVersion: string | null = null;
  for (const ref of refs.keys()) {
    if (!ref.startsWith('refs/tags/') || ref.endsWith('^{}')) continue;
    const tag = ref.slice('refs/tags/'.length);
    if (!parseSemver(tag)) continue;
    if (!latestVersion || (compareSemver(tag, latestVersion) ?? 0) > 0) {
      latestVersion = tag.replace(/^v/, '');
    }
  }
  const remoteHead = remoteBranch ? (refs.get(`refs/heads/${remoteBranch}`) ?? null) : null;
  const out: Rec = {
    ...base,
    checked: true,
    latest_version: latestVersion,
    remote: { name: remoteName, branch: remoteBranch, head: remoteHead },
  };
  const newerTag = latestVersion !== null
    && (compareSemver(latestVersion, String(base['current_version'])) ?? 0) > 0;
  if (newerTag || (local.behind !== null && local.behind > 0)) {
    return {
      ...out,
      state: 'update_available',
      has_update: true,
      note: newerTag
        ? `remote tag ${latestVersion} is newer than current ${String(base['current_version'])}`
        : `local branch is behind its fetched upstream by ${local.behind} commit(s)`,
    };
  }
  if (!remoteBranch || !remoteHead) {
    return {
      ...out,
      state: 'remote_branch_missing',
      note: remoteBranch
        ? `remote has no branch ${remoteBranch}; cannot tell whether an update exists`
        : 'detached HEAD with no upstream branch; cannot tell whether an update exists',
    };
  }
  if (remoteHead === local.head) {
    return { ...out, state: 'up_to_date', has_update: false, note: 'remote branch head matches local HEAD' };
  }
  if (local.upstreamHead && remoteHead === local.upstreamHead && local.behind === 0) {
    return {
      ...out,
      state: 'up_to_date',
      has_update: false,
      note: 'remote branch head matches the fetched upstream and local is not behind (local may be ahead)',
    };
  }
  return {
    ...out,
    state: 'remote_differs',
    note: 'remote branch head differs from local HEAD and the fetched upstream; '
      + 'direction (ahead/behind/diverged) cannot be proven without a fetch — '
      + 'run npm run check-update on the host after fetching',
  };
}

/* ---------------------------------------------------------------- releases */

interface TagInfo { tag: string; version: string; date: string | null; commit: string }

async function listLocalTags(deps: UpdatesDeps, rootDir: string): Promise<TagInfo[] | null> {
  const res = await git(deps, rootDir, [
    'tag', '--list', '--sort=-v:refname',
    '--format=%(refname:short)%09%(creatordate:iso-strict)%09%(objectname)',
  ]);
  if (res.code !== 0) return null;
  const tags: TagInfo[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [tag, date, commit] = line.split('\t');
    if (!tag || !commit) continue;
    tags.push({ tag, version: tag.replace(/^v/, ''), date: date || null, commit });
    if (tags.length >= 100) break;
  }
  return tags;
}

export async function listReleases(rootDir: string, deps: UpdatesDeps = {}): Promise<Result> {
  const current = localVersion(rootDir);
  const tags = await listLocalTags(deps, rootDir);
  if (tags === null) {
    return ok({
      items: [], releases: [], total: 0, current_version: current,
      source: 'none', degraded: false,
      note: 'not a git checkout (or git unavailable); no local release tags to list',
    });
  }
  const items = tags.map((t) => ({
    version: t.version, tag: t.tag, date: t.date, commit: t.commit,
    current: compareSemver(t.version, current) === 0,
  }));
  return ok({
    items, releases: items, total: items.length, current_version: current,
    source: 'git-tags', degraded: false,
    note: items.length
      ? 'local git tags only; remote state is reported by GET /api/v1/updates/check'
      : 'no git tags in this checkout; MohoBot does not publish a release list — '
        + 'remote state is reported by GET /api/v1/updates/check',
  });
}

/* -------------------------------------------------------------- changelogs */

export interface ChangelogEntry { version: string; date: string | null; content: string }

/** 解析 Keep-a-Changelog 式 `## [v]X.Y.Z(-pre) [ - date]` 版本段。 */
export function parseChangelog(raw: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  const lines = raw.split(/\r?\n/);
  let current: ChangelogEntry | null = null;
  const heading = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s*[-–—]\s*(\d{4}-\d{2}-\d{2}))?\s*$/;
  for (const line of lines) {
    const match = line.match(heading);
    if (match) {
      if (current) entries.push({ ...current, content: current.content.trim() });
      current = { version: match[1]!, date: match[2] ?? null, content: '' };
    } else if (current) {
      current.content += `${line}\n`;
    }
  }
  if (current) entries.push({ ...current, content: current.content.trim() });
  return entries;
}

const CHANGELOG_CANDIDATES = ['CHANGELOG.md', 'CHANGELOG', 'docs/CHANGELOG.md'] as const;
const MAX_CHANGELOG_BYTES = 65_536;

function readChangelogFile(rootDir: string): { name: string; entries: ChangelogEntry[] } | null {
  for (const name of CHANGELOG_CANDIDATES) {
    try {
      const raw = fs.readFileSync(path.join(rootDir, name), 'utf8');
      const entries = parseChangelog(raw);
      if (entries.length) return { name, entries };
    } catch { /* try next */ }
  }
  return null;
}

interface CommitSummary { sha: string; date: string; subject: string }

async function gitLog(
  deps: UpdatesDeps, rootDir: string, range: string | null, limit: number,
): Promise<CommitSummary[] | null> {
  const args = ['log', `--max-count=${limit}`, '--date=iso-strict', '--format=%H%x09%ad%x09%s'];
  if (range) args.push(range);
  const res = await git(deps, rootDir, args);
  if (res.code !== 0) return null;
  const commits: CommitSummary[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha, date, ...subject] = line.split('\t');
    if (!sha) continue;
    commits.push({ sha, date: date ?? '', subject: subject.join('\t') });
  }
  return commits;
}

const VERSION_PARAM = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

export async function listChangelogs(rootDir: string, deps: UpdatesDeps = {}): Promise<Result> {
  const file = readChangelogFile(rootDir);
  if (file) {
    return ok({
      versions: file.entries.map((e) => ({ version: e.version, date: e.date })),
      source: file.name, degraded: false,
      note: `parsed from ${file.name} in the checkout`,
    });
  }
  const tags = await listLocalTags(deps, rootDir);
  if (tags && tags.length) {
    return ok({
      versions: tags.slice(0, 20).map((t) => ({ version: t.version, tag: t.tag, date: t.date })),
      source: 'git-tags', degraded: false,
      note: 'no CHANGELOG file shipped; versions are local git tags, entries are commit summaries',
    });
  }
  const commits = await gitLog(deps, rootDir, null, 1);
  if (commits && commits.length) {
    return ok({
      versions: [{ version: 'unreleased', date: commits[0]!.date || null }],
      source: 'git-log', degraded: false,
      current_version: localVersion(rootDir),
      note: 'no CHANGELOG file and no git tags; entry is a summary of recent commits',
    });
  }
  return ok({
    versions: [], source: 'none', degraded: false,
    note: 'no CHANGELOG file and no git history available in this checkout',
  });
}

export async function getChangelog(
  rootDir: string, versionRaw: string, deps: UpdatesDeps = {},
): Promise<Result> {
  const version = versionRaw.trim().replace(/^v(?=\d)/, '');
  const file = readChangelogFile(rootDir);
  if (file) {
    const entry = file.entries.find((e) => e.version === version);
    if (!entry) {
      return err(404, `changelog not found: ${versionRaw}`, {
        available_versions: file.entries.map((e) => e.version).slice(0, 20),
        source: file.name,
      });
    }
    const truncated = entry.content.length > MAX_CHANGELOG_BYTES;
    return ok({
      version: entry.version, date: entry.date,
      content: truncated ? entry.content.slice(0, MAX_CHANGELOG_BYTES) : entry.content,
      truncated, source: file.name, degraded: false,
    });
  }
  if (!VERSION_PARAM.test(versionRaw.trim())) {
    return err(404, `changelog not found: ${versionRaw}`, { source: 'git-log' });
  }
  const tags = await listLocalTags(deps, rootDir);
  if (tags && tags.length) {
    const index = tags.findIndex((t) => t.version === version || t.tag === versionRaw.trim());
    if (index < 0) {
      return err(404, `changelog not found: ${versionRaw}`, {
        available_versions: tags.slice(0, 20).map((t) => t.version),
        source: 'git-tags',
      });
    }
    const tag = tags[index]!;
    const previous = tags[index + 1];
    const range = previous ? `${previous.tag}..${tag.tag}` : tag.tag;
    const commits = await gitLog(deps, rootDir, range, 100);
    if (!commits) return err(404, `changelog not found: ${versionRaw}`, { source: 'git-tags' });
    return ok({
      version: tag.version, tag: tag.tag, date: tag.date, commits,
      content: commits.map((c) => `- ${c.subject} (${c.sha.slice(0, 12)})`).join('\n'),
      source: 'git-tags', degraded: false,
      note: 'commit summaries between git tags; no CHANGELOG file shipped',
    });
  }
  if (version === 'unreleased') {
    const commits = await gitLog(deps, rootDir, null, 50);
    if (commits && commits.length) {
      return ok({
        version: 'unreleased', date: commits[0]!.date || null, commits,
        content: commits.map((c) => `- ${c.subject} (${c.sha.slice(0, 12)})`).join('\n'),
        current_version: localVersion(rootDir),
        source: 'git-log', degraded: false,
        note: 'summary of the most recent commits; no CHANGELOG file or git tags shipped',
      });
    }
  }
  return err(404, `changelog not found: ${versionRaw}`, {
    available_versions: ['unreleased'], source: 'git-log',
  });
}

/* ------------------------------------------------------- opt-in + task */

export const UPDATE_OPT_IN_ENV = 'MOHO_ALLOW_DASHBOARD_UPDATE';

export function optInEnabled(
  env: Record<string, string | undefined>, name: string,
): boolean {
  return ['1', 'true', 'yes'].includes((env[name] ?? '').trim().toLowerCase());
}

export interface OptInStatus {
  env: string;
  enabled: boolean;
  /** Exact host-side switch; the dashboard itself can never flip it. */
  how_to_enable: string;
  /** What actually happens once enabled (no fake availability). */
  behavior: string;
}

/**
 * UI-facing opt-in status: the dashboard renders current state + how to
 * enable + post-enable behavior from this, and disables the button while
 * off instead of letting the click bounce off a 409.
 */
export function optInStatus(
  env: Record<string, string | undefined>, name: string, behavior: string,
): OptInStatus {
  return {
    env: name,
    enabled: optInEnabled(env, name),
    how_to_enable: `set ${name}=1 in the host environment (process env or <DATA_DIR>/.env.local) and restart the runtime; `
      + 'the dashboard cannot enable it by itself (safe default: off)',
    behavior,
  };
}

export const UPDATE_OPT_IN_BEHAVIOR =
  'starts the guarded host update flow (scripts/update.ts) as a detached child: verified SQLite backup first, '
  + 'ff-only merge, npm ci/setup/preflight/typecheck/test/build; progress + log on disk, '
  + 'no percentage progress, and no automatic restart afterwards (restart is a separate explicit step)';

export function dashboardUpdateOptIn(
  env: Record<string, string | undefined> = process.env,
): OptInStatus {
  return optInStatus(env, UPDATE_OPT_IN_ENV, UPDATE_OPT_IN_BEHAVIOR);
}

interface UpdateTaskRecord {
  task_id: string;
  kind: 'core' | 'dashboard';
  pid: number;
  started_at: string;
  status: 'running' | 'completed' | 'failed';
  finished_at?: string;
  exit_code?: number | null;
  log_file: string;
  pre_head: string | null;
  restart_required?: boolean;
}

function taskRecordPath(dataDir: string): string {
  return path.join(dataDir, 'update-task.json');
}
function readTaskRecord(dataDir: string | undefined): UpdateTaskRecord | null {
  if (!dataDir) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(taskRecordPath(dataDir), 'utf8')) as Rec;
    if (typeof parsed['task_id'] !== 'string' || typeof parsed['pid'] !== 'number') return null;
    return parsed as unknown as UpdateTaskRecord;
  } catch {
    return null;
  }
}
function writeTaskRecord(dataDir: string, record: UpdateTaskRecord): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = taskRecordPath(dataDir);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/* ---------------------------------------------------------------- progress */

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function updateProgress(
  rootDir: string, taskIdRaw: string, deps: UpdatesDeps = {}, dataDir?: string,
): Result {
  const taskId = taskIdRaw.trim();
  const lockDir = path.join(rootDir, '.mohobot-update.lock');
  const record = readTaskRecord(dataDir);
  const recordMatches = record !== null
    && (taskId === 'current' || taskId === record.task_id || taskId === String(record.pid));
  let owner: Rec | null = null;
  try {
    owner = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8')) as Rec;
  } catch {
    owner = null;
  }
  if (!owner) {
    if (fs.existsSync(lockDir)) {
      // 锁在但 owner.json 读不出：不能断言无更新在跑，如实报 unknown。
      if (taskId !== 'current' && !recordMatches) {
        return err(404, `update task not found: ${taskId}`, { degraded: false });
      }
      return ok({
        task_id: recordMatches ? record!.task_id : 'current',
        status: 'unknown', pid: recordMatches ? record!.pid : null,
        started_at: recordMatches ? record!.started_at : null,
        progress: null, degraded: false,
        ...(recordMatches ? { kind: record!.kind, log_file: record!.log_file } : {}),
        note: '.mohobot-update.lock exists but owner.json is unreadable; '
          + 'verify on the host whether an updater is running before removing the lock',
      });
    }
    if (recordMatches) {
      const alive = (deps.pidAlive ?? defaultPidAlive)(record!.pid);
      const status = record!.status !== 'running'
        ? record!.status
        : alive ? 'running' : 'unknown';
      return ok({
        task_id: record!.task_id,
        kind: record!.kind,
        status,
        pid: record!.pid,
        started_at: record!.started_at,
        finished_at: record!.finished_at ?? null,
        exit_code: record!.exit_code ?? null,
        log_file: record!.log_file,
        pre_head: record!.pre_head,
        restart_required: record!.restart_required ?? (status === 'completed'),
        progress: null,
        degraded: false,
        note: status === 'completed'
          ? 'update finished; the running process still serves the old code until an explicit restart '
            + '(POST /api/v1/system/restart with its own opt-in, or restart on the host)'
          : status === 'failed'
            ? 'update failed; no automatic reset or restore was performed — '
              + 'read the log (recovery point, verified backup path) before any manual recovery'
            : status === 'running'
              ? 'updater process is alive; scripts/update.ts publishes no percentage progress — poll again or read the log'
              : 'task record says running but the updater pid is gone and no lock remains; '
                + 'the service may have restarted mid-update — read the log to see how far it got',
      });
    }
    return err(404, `update task not found: ${taskId} (no update is running; `
      + 'in-dashboard updates are disabled unless the host opts in, see the guarded flow)', {
      degraded: false, controlled_flow: [...CONTROLLED_FLOW],
    });
  }
  const pid = typeof owner['pid'] === 'number' ? owner['pid'] : null;
  if (taskId !== 'current' && (pid === null || taskId !== String(pid)) && !recordMatches) {
    return err(404, `update task not found: ${taskId}`, { degraded: false });
  }
  const alive = pid !== null && (deps.pidAlive ?? defaultPidAlive)(pid);
  return ok({
    task_id: pid !== null ? String(pid) : 'current',
    status: pid === null ? 'unknown' : alive ? 'running' : 'stale_lock',
    pid,
    started_at: typeof owner['startedAt'] === 'string' ? owner['startedAt'] : null,
    progress: null,
    degraded: false,
    ...(recordMatches
      ? { kind: record!.kind, log_file: record!.log_file, pre_head: record!.pre_head }
      : {}),
    note: 'scripts/update.ts publishes only its lock (pid + start time), no percentage progress; '
      + (pid !== null && !alive
        ? 'lock pid is not alive — verify no updater is running, then remove .mohobot-update.lock manually'
        : 'poll again or watch the host update output'),
  });
}

/* ------------------------------------------------------------------- apply */

/**
 * apply 默认受控拒绝（opt-in 关）：响应带明示步骤与开启方式，
 * route 保持 dangerous+confirmation。opt-in 开后走 applyUpdate。
 */
export function updateApplyRefusal(kind: 'core' | 'dashboard'): Result {
  return err(409,
    `degraded: in-dashboard ${kind} update is disabled (opt-in off); `
      + 'production updates use the guarded host flow',
    {
      degraded: true,
      kind,
      opt_in: dashboardUpdateOptIn(),
      controlled_flow: [...CONTROLLED_FLOW],
      check_endpoint: 'GET /api/v1/updates/check',
      progress_endpoint: 'GET /api/v1/updates/progress/{task_id}',
      note: kind === 'dashboard'
        ? 'dashboard assets are rebuilt by the host update flow (npm run build inside npm run update)'
        : 'the host update flow backs up SQLite (verified) before the ff-only merge and prints a recovery point on failure',
    });
}

const defaultSpawner: UpdateSpawner = (spec) => {
  fs.mkdirSync(path.dirname(spec.logFile), { recursive: true });
  const fd = fs.openSync(spec.logFile, 'a', 0o600);
  try {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      shell: false,
      detached: true,
      stdio: ['ignore', fd, fd],
      env: {
        ...Object.fromEntries(Object.entries(spec.env).filter(([, v]) => v !== undefined)),
        GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true',
      },
    });
    if (typeof child.pid !== 'number') throw new Error('failed to spawn updater');
    let firedCode: number | null | undefined;
    const callbacks: Array<(code: number | null) => void> = [];
    const fire = (code: number | null) => {
      if (firedCode !== undefined) return;
      firedCode = code;
      for (const cb of callbacks) cb(code);
    };
    child.once('exit', (code) => fire(code));
    child.once('error', () => fire(null));
    child.unref();
    return {
      pid: child.pid,
      onExit(cb) { if (firedCode !== undefined) cb(firedCode); else callbacks.push(cb); },
    };
  } finally {
    fs.closeSync(fd);
  }
};

/**
 * 受控 apply：opt-in（默认关）+ confirmed=true 后，快速预检
 * （锁/部署形态/脏树/ahead·分叉）通过才以 detached 子进程启动
 * scripts/update.ts。脚本在 fetch 后复检全部护栏（备份先行、
 * ff-only、ci/setup/preflight/typecheck/test/build），是最终权威；
 * 本函数不等待完成、不自动重启，进度经任务记录 + 锁查询。
 */
export async function applyUpdate(
  rootDir: string,
  dataDir: string,
  kind: 'core' | 'dashboard',
  body: Rec,
  deps: UpdatesDeps = {},
): Promise<Result> {
  const env = deps.env ?? process.env;
  if (!optInEnabled(env, UPDATE_OPT_IN_ENV)) return updateApplyRefusal(kind);
  if (body['confirmed'] !== true) {
    return err(400, 'confirmed=true is required to apply an update', {
      degraded: false, kind, opt_in: { env: UPDATE_OPT_IN_ENV, enabled: true },
    });
  }
  if (fs.existsSync(path.join(rootDir, '.mohobot-update.lock'))) {
    return err(409, 'an update is already running (lock present)', {
      degraded: false, kind,
      progress_endpoint: 'GET /api/v1/updates/progress/current',
    });
  }
  const updateScript = path.join(rootDir, 'scripts', 'update.ts');
  const tsxCli = path.join(rootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const local = await readLocalGit(deps, rootDir);
  if (!local || !fs.existsSync(updateScript) || !fs.existsSync(tsxCli)) {
    return err(409,
      'in-dashboard update is only possible in a git checkout deployment; '
        + 'this deployment has no git tree / update script (Docker or Maritime image) — '
        + 'rebuild the image or redeploy on the platform instead',
      {
        degraded: false, kind, deployment: 'image',
        opt_in: { env: UPDATE_OPT_IN_ENV, enabled: true },
        controlled_flow: [...CONTROLLED_FLOW],
      });
  }
  if (local.dirty) {
    return err(409,
      'tracked working tree or index changes must be committed or stashed first (dirty tree)',
      { degraded: false, kind, git: { head: local.head, branch: local.branch, dirty: true } });
  }
  if (!local.upstream || local.ahead === null || local.behind === null) {
    return err(409,
      'current branch has no upstream; cannot verify a fast-forward update path',
      { degraded: false, kind, git: { head: local.head, branch: local.branch, upstream: local.upstream } });
  }
  if (local.ahead > 0) {
    return err(409,
      local.behind > 0
        ? 'local and upstream histories have diverged; refusing automatic update (not fast-forward)'
        : 'local branch is ahead of upstream; review local commits on the host before updating',
      {
        degraded: false, kind,
        git: { head: local.head, branch: local.branch, upstream: local.upstream, ahead: local.ahead, behind: local.behind },
      });
  }
  const now = deps.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const logFile = path.join(
    dataDir, 'logs', `update-${startedAt.replace(/[:.]/g, '-')}.log`,
  );
  let handle: UpdateSpawnHandle;
  try {
    handle = (deps.spawnUpdate ?? defaultSpawner)({
      command: process.execPath,
      args: [tsxCli, updateScript, `--data-dir=${dataDir}`],
      cwd: rootDir,
      env: { ...process.env, ...env },
      logFile,
    });
  } catch (error) {
    return err(502,
      `failed to start updater: ${sanitizeGitError(error instanceof Error ? error.message : String(error))}`,
      { degraded: false, kind });
  }
  const record: UpdateTaskRecord = {
    task_id: String(handle.pid),
    kind,
    pid: handle.pid,
    started_at: startedAt,
    status: 'running',
    log_file: logFile,
    pre_head: local.head,
  };
  try {
    writeTaskRecord(dataDir, record);
  } catch {
    // 任务记录落盘失败不杀已启动的更新；progress 仍可读脚本的锁。
  }
  handle.onExit((code) => {
    try {
      const current = readTaskRecord(dataDir);
      if (!current || current.task_id !== record.task_id) return;
      writeTaskRecord(dataDir, {
        ...current,
        status: code === 0 ? 'completed' : 'failed',
        finished_at: new Date(now()).toISOString(),
        exit_code: code,
        restart_required: code === 0,
      });
    } catch { /* best effort; lock + log remain the fallback truth */ }
  });
  return ok({
    task_id: record.task_id,
    kind,
    status: 'running',
    pid: handle.pid,
    started_at: startedAt,
    pre_head: local.head,
    branch: local.branch,
    upstream: local.upstream,
    behind: local.behind,
    log_file: logFile,
    progress_endpoint: `/api/v1/updates/progress/${record.task_id}`,
    auto_restart: false,
    restart_required_after_update: true,
    degraded: false,
    note: 'guarded host flow started detached (verified SQLite backup first, ff-only merge, '
      + 'npm ci/setup/preflight/typecheck/test/build); this process keeps serving the old code — '
      + 'restart explicitly after completion, nothing restarts automatically',
  }, 202);
}

/* --------------------------------------------------------------------- pip */

/**
 * pip/install 保持拒绝并论证：MohoBot 是 Node 运行时，插件是 JS/TS、
 * 依赖走 npm，代码库无任何 Python 消费者，装包无人使用只添攻击面。
 */
export function pipInstallRefusal(): Result {
  return err(409,
    'degraded: MohoBot is a Node.js runtime; pip package installation is not supported',
    {
      degraded: true,
      reason: 'no_python_consumer',
      note: 'there is no Python runtime or consumer in MohoBot (plugins are JS/TS, '
        + 'dependencies install via npm); installing pip packages would change nothing '
        + 'the app can load',
      alternatives: [
        'plugin dependencies: declare them in the plugin package.json (npm)',
        'host tools: install Python packages on the host outside the dashboard',
      ],
    });
}
