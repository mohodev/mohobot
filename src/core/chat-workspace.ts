/**
 * Chat project workspace files: the single source of truth for the
 * managed workspace roots and their containment rules, shared by the
 * read-only dashboard surface (admin/v1/domains/chat-workspace.ts)
 * and the agent file tools (ai/workspace-tools.ts). Path logic must
 * never be copied between the two: a write the read surface would
 * refuse to serve (or vice versa) is a containment bug.
 *
 * Managed roots, always under DATA_DIR (never a principal-chosen
 * host path):
 * - `workspace_type: 'project'` -> `<DATA_DIR>/chat/workspaces/projects/<project_id>/`
 * - `workspace_type: 'session'` -> `<DATA_DIR>/chat/workspaces/sessions/<session_id>/`
 * - `workspace_type: 'custom'`  -> the stored `workspace_path` is
 *   honoured only when it resolves inside
 *   `<DATA_DIR>/chat/workspaces/custom/<project_id>/` (its own
 *   project subtree, so a custom path can never point at another
 *   principal's project/session workspace); any other host path is
 *   an explicit 422, because honouring an arbitrary stored path
 *   would turn chat into a host file read/write primitive (config,
 *   keys, other tenants' data). The directory is materialised
 *   (0700) on first access.
 *
 * Containment, mirroring the skills domain's file rules: relative
 * paths only (no absolute/drive/backslash/control chars, depth and
 * length caps, `.`/`..` segments rejected), every path component is
 * lstat-checked and symlinks are never followed (including a
 * symlinked component of the managed root itself below DATA_DIR),
 * the resolved target must stay inside the resolved root, and files
 * are opened with O_NOFOLLOW and fstat-verified. Preview/read is a
 * text extension whitelist with a 512 KiB cap (skills editor
 * parity); download is capped at 32 MiB; a tool write is capped at
 * the preview cap so anything the agent writes stays previewable.
 * Credential-shaped names (.env*, *.pem/*.key, id_rsa*,
 * credentials*, .netrc, .npmrc, anything under .git/.ssh/.gnupg)
 * are neither listed, served, nor written, even inside a
 * principal's own workspace.
 *
 * Ownership is NOT decided here: callers must already have verified
 * the project (and session) belong to the acting principal before
 * resolving a root.
 */
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export const WORKSPACE_PREVIEW_MAX_BYTES = 512 * 1024;
export const WORKSPACE_DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024;
export const WORKSPACE_WRITE_MAX_BYTES = 512 * 1024;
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

export class WorkspaceError extends Error {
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

export function isSensitiveWorkspaceName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === '.env' || lower.startsWith('.env.')
    || lower === '.netrc' || lower === '.npmrc'
    || lower.startsWith('id_rsa') || lower.startsWith('id_ed25519')
    || lower.startsWith('id_ecdsa') || lower.startsWith('id_dsa')
    || lower.startsWith('credentials')
    || /\.(pem|key|p12|pfx|keystore|jks)$/.test(lower);
}

export function isWorkspaceTextPath(rel: string): boolean {
  const base = rel.split('/').at(-1) ?? '';
  if (TEXT_BASENAMES.has(base.toUpperCase())) return true;
  return TEXT_EXTENSIONS.has(path.posix.extname(base).toLowerCase());
}

/** Validate a workspace-relative path; returns its segments. */
export function workspaceSegments(raw: unknown, allowEmpty: boolean): string[] {
  if (typeof raw !== 'string') reject(400, 'workspace path is required');
  const rel = (raw as string).replace(/\/+$/, '');
  if (!rel || rel === '.') {
    if (allowEmpty) return [];
    reject(400, 'workspace path is required');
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
  if (isSensitiveWorkspaceName(segments.at(-1)!)) {
    reject(403, 'credential-shaped workspace files are not served');
  }
  return segments;
}

export interface ChatWorkspaceProject {
  project_id: string;
  workspace_type: string;
  workspace_path?: string | null;
}

export interface ResolvedChatWorkspace {
  /** Real (symlink-resolved) managed root. Internal only: never shown to the model or the dashboard. */
  root: string;
  workspaceType: string;
  projectId: string;
  sessionId?: string;
  /** DATA_DIR-relative logical path, safe to display (e.g. `chat/workspaces/projects/<id>`). */
  logicalPath: string;
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Compute (but do not materialise) the managed root for a project.
 * Throws WorkspaceError with the read surface's statuses: 400 when a
 * session workspace has no session, 404 for unsafe ids, 422 for a
 * custom path outside its own managed subtree.
 */
export function workspaceRootFor(
  dataDir: string,
  project: ChatWorkspaceProject,
  sessionId?: string,
): Omit<ResolvedChatWorkspace, 'root'> & { root: string } {
  const base = path.join(dataDir, 'chat', 'workspaces');
  let root: string;
  if (project.workspace_type === 'session') {
    if (!sessionId) {
      reject(400, 'session_id is required for a session workspace');
    }
    if (!SAFE_ID.test(sessionId!)) reject(404, 'session not found');
    root = path.join(base, 'sessions', sessionId!);
  } else if (project.workspace_type === 'custom') {
    const raw = typeof project.workspace_path === 'string'
      ? project.workspace_path.trim() : '';
    if (!raw) reject(422, 'custom workspace has no workspace_path configured');
    root = path.resolve(raw);
    const ownCustomRoot = path.join(base, 'custom', project.project_id);
    if (root !== ownCustomRoot && !isInside(ownCustomRoot, root)) {
      reject(422,
        'custom workspace_path is only served when it points inside this project\'s '
        + 'managed custom directory (<DATA_DIR>/chat/workspaces/custom/<project_id>); '
        + 'arbitrary host paths are not read');
    }
  } else {
    if (!SAFE_ID.test(project.project_id)) reject(404, 'project not found');
    root = path.join(base, 'projects', project.project_id);
  }
  return {
    root,
    workspaceType: project.workspace_type,
    projectId: project.project_id,
    sessionId,
    logicalPath: path.relative(dataDir, root).split(path.sep).join('/'),
  };
}

/**
 * Project-level logical path for display (`resolved_workspace_path`).
 * Null for session workspaces (the root is per-session, so a
 * project-level path would be a lie) and for custom paths the
 * managed-tree rule refuses. Never an absolute host path: the
 * dashboard only renders it as a label, and the host layout of
 * DATA_DIR is not the principal's business.
 */
export function logicalWorkspacePath(
  dataDir: string,
  project: ChatWorkspaceProject,
): string | null {
  if (project.workspace_type === 'session') return null;
  try {
    return workspaceRootFor(dataDir, project).logicalPath;
  } catch {
    return null;
  }
}

/**
 * Materialise `root` under `dataDir`, refusing any symlinked or
 * non-directory component below DATA_DIR (DATA_DIR itself may be a
 * mount/symlink chosen by the operator and is not second-guessed).
 */
export async function ensureManagedWorkspaceRoot(
  dataDir: string,
  root: string,
): Promise<string> {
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

/** Resolve + materialise the managed root; the one entry point both surfaces use. */
export async function resolveChatWorkspace(input: {
  dataDir: string;
  project: ChatWorkspaceProject;
  sessionId?: string;
}): Promise<ResolvedChatWorkspace> {
  const computed = workspaceRootFor(input.dataDir, input.project, input.sessionId);
  const root = await ensureManagedWorkspaceRoot(input.dataDir, computed.root);
  return { ...computed, root };
}

/** lstat-walk `segments` under root; symlinks are never followed. */
export async function walkWorkspaceTarget(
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

export async function openWorkspaceFile(abs: string, maxBytes: number) {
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

export interface WorkspaceEntry {
  name: string;
  path: string;
  type: 'directory' | 'file';
  size: number;
  readable: boolean;
  modified_at: string;
}

/** One directory level; symlinks and credential-shaped names are invisible. */
export async function listWorkspaceDirectory(
  root: string,
  rawPath: unknown,
): Promise<{ entries: WorkspaceEntry[]; truncated: boolean; path: string }> {
  const segments = workspaceSegments(rawPath ?? '', true);
  const target = await walkWorkspaceTarget(root, segments);
  if (!target.isDirectory) reject(400, 'workspace path is not a directory');
  const allDirents = await fs.readdir(target.abs, { withFileTypes: true });
  const visible = allDirents.filter((dirent) => !dirent.isSymbolicLink()
    && !BLOCKED_SEGMENTS.has(dirent.name.toLowerCase())
    && !isSensitiveWorkspaceName(dirent.name)
    && (dirent.isDirectory() || dirent.isFile()));
  visible.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name < b.name ? -1 : 1;
  });
  const truncated = visible.length > MAX_LIST_ENTRIES;
  const entries: WorkspaceEntry[] = [];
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
        readable: isWorkspaceTextPath(rel) && stat.size <= WORKSPACE_PREVIEW_MAX_BYTES,
        modified_at: stat.mtime.toISOString(),
      });
    }
  }
  return { entries, truncated, path: segments.join('/') };
}

/** Text preview/read with the read surface's whitelist and cap. */
export async function readWorkspaceTextFile(
  root: string,
  rawPath: unknown,
): Promise<{ path: string; name: string; content: string; size: number; modified_at: string }> {
  const segments = workspaceSegments(rawPath, false);
  const rel = segments.join('/');
  if (!isWorkspaceTextPath(rel)) {
    reject(415, `workspace file is not a previewable text type: ${rel}`);
  }
  const target = await walkWorkspaceTarget(root, segments);
  if (target.isDirectory) reject(400, 'workspace path is not a file');
  const { handle, size } = await openWorkspaceFile(target.abs, WORKSPACE_PREVIEW_MAX_BYTES);
  try {
    const data = await handle.readFile();
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      reject(415, `workspace file is not valid UTF-8 text: ${rel}`);
    }
    return {
      path: rel,
      name: segments.at(-1)!,
      content: content!,
      size,
      modified_at: target.modifiedAt,
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Write (create or replace) one text file inside the workspace.
 * Same guardrails as the read surface: relative path only, no
 * traversal/symlink/credential-shaped names, byte cap. Parent
 * directories are created 0700 component-by-component with an
 * lstat check each, so a planted symlink cannot redirect the write
 * outside the root; the file itself is opened O_NOFOLLOW.
 */
export async function writeWorkspaceFile(
  root: string,
  rawPath: unknown,
  content: string,
): Promise<{ path: string; size: number }> {
  const segments = workspaceSegments(rawPath, false);
  const rel = segments.join('/');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > WORKSPACE_WRITE_MAX_BYTES) {
    reject(413, `workspace file exceeds ${WORKSPACE_WRITE_MAX_BYTES} bytes`);
  }
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    let stat = await fs.lstat(current).catch(() => undefined);
    if (!stat) {
      await fs.mkdir(current, { mode: 0o700 }).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      stat = await fs.lstat(current).catch(() => undefined);
    }
    if (!stat) reject(409, 'workspace path exists and is not a directory');
    if (stat!.isSymbolicLink()) reject(403, 'workspace symlinks are not served');
    if (!stat!.isDirectory()) reject(409, 'workspace path exists and is not a directory');
  }
  const realParent = await fs.realpath(current);
  if (realParent !== root && !isInside(root, realParent)) {
    reject(403, 'workspace path resolves outside the workspace root');
  }
  const abs = path.join(current, segments.at(-1)!);
  const existing = await fs.lstat(abs).catch(() => undefined);
  if (existing?.isSymbolicLink()) reject(403, 'workspace symlinks are not served');
  if (existing && !existing.isFile()) reject(400, 'workspace path is not a file');
  const handle = await fs.open(
    abs,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC
      | (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) reject(400, 'workspace path is not a file');
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close().catch(() => {});
  }
  return { path: rel, size: bytes };
}
