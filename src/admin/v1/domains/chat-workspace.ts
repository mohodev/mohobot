/**
 * Project workspace files (`GET /api/v1/chat/projects/{project_id}/
 * workspace/files|file|file/download`, registered in chat.ts; this
 * module exports an empty `routes` array like chat-runs.ts).
 *
 * The dashboard WorkspaceFilesPanel is read-only: list one directory
 * level (`data.entries[]` of `{name,path,type,size,readable}`),
 * preview a text file (`data.content`), download a file (blob). There
 * is no write route in the AstrBot surface and no edit UI, so none is
 * invented here; files arrive by the operator/agent writing into the
 * managed directory below. Nothing here ever executes workspace
 * content.
 *
 * Managed roots, always under DATA_DIR (never a principal-chosen
 * host path):
 * - `workspace_type: 'project'` -> `<DATA_DIR>/chat/workspaces/projects/<project_id>/`
 * - `workspace_type: 'session'` -> `<DATA_DIR>/chat/workspaces/sessions/<session_id>/`
 *   (`session_id` query required; the session must belong to this
 *   project and principal, per the generated-client contract)
 * - `workspace_type: 'custom'`  -> the stored `workspace_path` is
 *   served only when it resolves inside
 *   `<DATA_DIR>/chat/workspaces/custom/<project_id>/` (its own
 *   project subtree, so a custom path can never point at another
 *   principal's project/session workspace); any other host path is
 *   an explicit 422, because honouring an arbitrary stored path
 *   would turn chat.read into a host file-read primitive (config,
 *   keys, other tenants' data). The directory is materialised
 *   (0700) on first access.
 *
 * Containment, mirroring the skills domain's file rules: relative
 * paths only (no absolute/drive/backslash/control chars, depth and
 * length caps, `.`/`..` segments rejected), every path component is
 * lstat-checked and symlinks are never followed or listed (including
 * a symlinked component of the managed root itself below DATA_DIR),
 * the resolved target must stay inside the resolved root, and files
 * are opened with O_NOFOLLOW and fstat-verified. Preview is a text
 * extension whitelist with a 512 KiB cap (skills editor parity);
 * download is capped at 32 MiB and always an attachment. Credential
 * shaped names (.env*, *.pem/*.key, id_rsa*, credentials*, .netrc,
 * .npmrc, anything under .git/.ssh/.gnupg) are neither listed nor
 * served, even inside a principal's own workspace: an agent tool may
 * have dropped secrets there that a read-scoped token must not leak.
 *
 * Ownership: the project (and session, when given) must belong to the
 * authenticated principal; foreign ids are the same 404 as missing
 * ones.
 */
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { resolveDataDir } from '../../../core/data-dir.js';
import type { V1Context, V1Route } from '../registry.js';
import {
  depsOf, err, ok, paramsOf, principalIdOf, queryOf, storeFor, str,
  type Result,
} from './chat-store.js';

/** Empty on purpose; see the module header (chat.ts owns registration). */
export const routes: V1Route[] = [];

export const WORKSPACE_PREVIEW_MAX_BYTES = 512 * 1024;
export const WORKSPACE_DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024;
const MAX_LIST_ENTRIES = 1000;
const MAX_PATH_LENGTH = 512;
const MAX_PATH_DEPTH = 16;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Previewable text types (skills editor whitelist, plus common code). */
const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.text', '.json', '.jsonl', '.yaml', '.yml',
  '.toml', '.ini', '.cfg', '.conf', '.csv', '.tsv', '.xml', '.html', '.htm',
  '.css', '.scss', '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue',
  '.sh', '.bash', '.zsh', '.log', '.rs', '.go', '.java', '.c', '.h', '.cpp',
  '.hpp', '.cs', '.rb', '.php', '.sql', '.svg',
]);
const TEXT_BASENAMES = new Set([
  'README', 'LICENSE', 'LICENCE', 'NOTICE', 'CHANGELOG', 'AUTHORS',
  'DOCKERFILE', 'MAKEFILE',
]);
const BLOCKED_SEGMENTS = new Set(['.git', '.ssh', '.gnupg']);

class WorkspaceError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'WorkspaceError';
    this.status = status;
  }
}
function reject(status: number, message: string): never {
  throw new WorkspaceError(status, message);
}

function isSensitiveName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === '.env' || lower.startsWith('.env.')
    || lower === '.netrc' || lower === '.npmrc'
    || lower.startsWith('id_rsa') || lower.startsWith('id_ed25519')
    || lower.startsWith('id_ecdsa') || lower.startsWith('id_dsa')
    || lower.startsWith('credentials')
    || /\.(pem|key|p12|pfx|keystore|jks)$/.test(lower);
}

function isTextPath(rel: string): boolean {
  const base = rel.split('/').at(-1) ?? '';
  if (TEXT_BASENAMES.has(base.toUpperCase())) return true;
  return TEXT_EXTENSIONS.has(path.posix.extname(base).toLowerCase());
}

/** Validate a workspace-relative path; returns its segments. */
function segmentsOf(raw: unknown, allowEmpty: boolean): string[] {
  if (typeof raw !== 'string') reject(400, 'path query parameter is required');
  const rel = (raw as string).replace(/\/+$/, '');
  if (!rel || rel === '.') {
    if (allowEmpty) return [];
    reject(400, 'path query parameter is required');
  }
  if (rel.length > MAX_PATH_LENGTH) reject(400, 'workspace path is too long');
  if (rel.includes('\\')) reject(400, 'workspace path must use "/" separators');
  if (/[\0-\x1f\x7f]/.test(rel)) reject(400, 'workspace path contains control characters');
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) {
    reject(400, 'workspace path must be relative');
  }
  const segments = rel.split('/');
  if (segments.length > MAX_PATH_DEPTH) reject(400, 'workspace path is too deep');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      reject(400, `workspace path traverses or is malformed: ${rel}`);
    }
    if (segment.length > 255) reject(400, 'workspace path segment is too long');
    if (BLOCKED_SEGMENTS.has(segment.toLowerCase())) {
      reject(403, `workspace path segment is not served: ${segment}`);
    }
  }
  if (isSensitiveName(segments.at(-1)!)) {
    reject(403, 'credential-shaped workspace files are not served');
  }
  return segments;
}

interface WorkspaceRoot {
  root: string;
  workspaceType: string;
  projectId: string;
  sessionId?: string;
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Materialise `root` under `dataDir`, refusing any symlinked or
 * non-directory component below DATA_DIR (DATA_DIR itself may be a
 * mount/symlink chosen by the operator and is not second-guessed).
 */
async function ensureManagedRoot(dataDir: string, root: string): Promise<string> {
  const rel = path.relative(dataDir, root);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    reject(422, 'workspace root is outside the managed data directory');
  }
  let current = dataDir;
  await fs.mkdir(current, { recursive: true });
  for (const segment of rel.split(path.sep)) {
    current = path.join(current, segment);
    const stat = await fs.lstat(current).catch(() => undefined);
    if (!stat) {
      await fs.mkdir(current, { mode: 0o700 });
    } else if (stat.isSymbolicLink()) {
      reject(403, 'workspace directory contains a symlink component and is not served');
    } else if (!stat.isDirectory()) {
      reject(409, 'workspace path exists and is not a directory');
    }
  }
  const [realRoot, realData] = await Promise.all([fs.realpath(root), fs.realpath(dataDir)]);
  if (!isInside(realData, realRoot)) {
    reject(403, 'workspace directory resolves outside the managed data directory');
  }
  return realRoot;
}

async function resolveWorkspace(ctx: V1Context): Promise<WorkspaceRoot> {
  const store = storeFor(ctx);
  const creator = principalIdOf(ctx) ?? 'guest';
  const projectId = str(paramsOf(ctx).project_id);
  const project = projectId ? store.getProject(projectId) : undefined;
  if (!project || project.creator !== creator) reject(404, 'project not found');

  const query = queryOf(ctx);
  const sessionId = str(query.session_id) || undefined;
  if (sessionId) {
    const session = store.getSession(sessionId);
    if (!session || session.creator !== creator || session.project_id !== project!.project_id) {
      reject(404, 'session not found');
    }
  }

  const deps = depsOf(ctx);
  const dataDir = resolveDataDir({
    dataDir: deps.dataDir ?? deps.opts?.dataDir,
    rootDir: deps.rootDir ?? deps.opts?.rootDir,
  });
  const base = path.join(dataDir, 'chat', 'workspaces');
  let root: string;
  if (project!.workspace_type === 'session') {
    if (!sessionId) {
      reject(400, 'session_id query parameter is required for a session workspace');
    }
    if (!SAFE_ID.test(sessionId!)) reject(404, 'session not found');
    root = path.join(base, 'sessions', sessionId!);
  } else if (project!.workspace_type === 'custom') {
    const raw = str(project!.workspace_path);
    if (!raw) reject(422, 'custom workspace has no workspace_path configured');
    root = path.resolve(raw);
    const ownCustomRoot = path.join(base, 'custom', project!.project_id);
    if (root !== ownCustomRoot && !isInside(ownCustomRoot, root)) {
      reject(422,
        'custom workspace_path is only served when it points inside this project\'s '
        + 'managed custom directory (<DATA_DIR>/chat/workspaces/custom/<project_id>); '
        + 'arbitrary host paths are not read');
    }
  } else {
    if (!SAFE_ID.test(project!.project_id)) reject(404, 'project not found');
    root = path.join(base, 'projects', project!.project_id);
  }
  const realRoot = await ensureManagedRoot(dataDir, root);
  return {
    root: realRoot,
    workspaceType: project!.workspace_type,
    projectId: project!.project_id,
    sessionId,
  };
}

/** lstat-walk `segments` under root; symlinks are never followed. */
async function walkTarget(
  root: string,
  segments: string[],
): Promise<{ abs: string; size: number; isDirectory: boolean; modifiedAt: string }> {
  let current = root;
  let stat = await fs.lstat(current);
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const next = await fs.lstat(current).catch(() => undefined);
    if (!next) reject(404, 'workspace path not found');
    if (next!.isSymbolicLink()) reject(403, 'workspace symlinks are not served');
    if (index < segments.length - 1 && !next!.isDirectory()) {
      reject(404, 'workspace path not found');
    }
    stat = next!;
  }
  const real = await fs.realpath(current);
  if (segments.length > 0 && !isInside(root, real)) {
    reject(403, 'workspace path resolves outside the workspace root');
  }
  return {
    abs: current,
    size: stat.size,
    isDirectory: stat.isDirectory(),
    modifiedAt: stat.mtime.toISOString(),
  };
}

async function openWorkspaceFile(abs: string, maxBytes: number) {
  const handle = await fs.open(abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) reject(400, 'workspace path is not a file');
    if (stat.size > maxBytes) {
      reject(413, `workspace file exceeds ${maxBytes} bytes`);
    }
    return { handle, size: stat.size };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

function guard(handler: (ctx: V1Context) => Promise<Result>) {
  return async (ctx: V1Context): Promise<Result> => {
    try {
      return await handler(ctx);
    } catch (error) {
      if (error instanceof WorkspaceError) return err(error.status, error.message);
      throw error;
    }
  };
}

/** GET .../workspace/files?path=&session_id= -- one directory level. */
export const listProjectWorkspaceFiles = guard(async (ctx) => {
  const workspace = await resolveWorkspace(ctx);
  const segments = segmentsOf(queryOf(ctx).path ?? '', true);
  const target = await walkTarget(workspace.root, segments);
  if (!target.isDirectory) return err(400, 'workspace path is not a directory');
  const allDirents = await fs.readdir(target.abs, { withFileTypes: true });
  const visible = allDirents.filter((dirent) => !dirent.isSymbolicLink()
    && !BLOCKED_SEGMENTS.has(dirent.name.toLowerCase())
    && !isSensitiveName(dirent.name)
    && (dirent.isDirectory() || dirent.isFile()));
  visible.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name < b.name ? -1 : 1;
  });
  const truncated = visible.length > MAX_LIST_ENTRIES;
  const entries: Array<Record<string, unknown>> = [];
  for (const dirent of visible.slice(0, MAX_LIST_ENTRIES)) {
    const rel = [...segments, dirent.name].join('/');
    const stat = await fs.lstat(path.join(target.abs, dirent.name)).catch(() => undefined);
    if (!stat || stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      entries.push({
        name: dirent.name, path: rel, type: 'directory', size: 0,
        readable: false, modified_at: stat.mtime.toISOString(),
      });
    } else if (stat.isFile()) {
      entries.push({
        name: dirent.name, path: rel, type: 'file', size: stat.size,
        readable: isTextPath(rel) && stat.size <= WORKSPACE_PREVIEW_MAX_BYTES,
        modified_at: stat.mtime.toISOString(),
      });
    }
  }
  return ok({
    entries,
    truncated,
    path: segments.join('/'),
    workspace_type: workspace.workspaceType,
    project_id: workspace.projectId,
    ...(workspace.sessionId ? { session_id: workspace.sessionId } : {}),
  });
});

/** GET .../workspace/file?path=&session_id= -- text preview. */
export const getProjectWorkspaceFile = guard(async (ctx) => {
  const workspace = await resolveWorkspace(ctx);
  const segments = segmentsOf(queryOf(ctx).path, false);
  const rel = segments.join('/');
  if (!isTextPath(rel)) {
    return err(415, `workspace file is not a previewable text type: ${rel}`);
  }
  const target = await walkTarget(workspace.root, segments);
  if (target.isDirectory) return err(400, 'workspace path is not a file');
  const { handle, size } = await openWorkspaceFile(target.abs, WORKSPACE_PREVIEW_MAX_BYTES);
  try {
    const data = await handle.readFile();
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      return err(415, `workspace file is not valid UTF-8 text: ${rel}`);
    }
    return ok({
      path: rel,
      name: segments.at(-1),
      content,
      size,
      modified_at: target.modifiedAt,
    });
  } finally {
    await handle.close().catch(() => {});
  }
});

/** GET .../workspace/file/download?path=&session_id= -- attachment. */
export const downloadProjectWorkspaceFile = guard(async (ctx) => {
  const workspace = await resolveWorkspace(ctx);
  const segments = segmentsOf(queryOf(ctx).path, false);
  const rel = segments.join('/');
  const target = await walkTarget(workspace.root, segments);
  if (target.isDirectory) return err(400, 'workspace path is not a file');
  const { handle, size } = await openWorkspaceFile(target.abs, WORKSPACE_DOWNLOAD_MAX_BYTES);
  const name = segments.at(-1)!;
  return {
    status: 200,
    body: handle.createReadStream(),
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(size),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'x-workspace-path': rel,
    },
  };
});
