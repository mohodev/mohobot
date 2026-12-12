/**
 * Project workspace files (`GET /api/v1/chat/projects/{project_id}/
 * workspace/files|file|file/download`, registered in chat.ts; this
 * module exports an empty `routes` array like chat-runs.ts).
 *
 * The dashboard WorkspaceFilesPanel is read-only: list one directory
 * level (`data.entries[]` of `{name,path,type,size,readable}`),
 * preview a text file (`data.content`), download a file (blob).
 * There is no write route in the AstrBot surface and no edit UI, so
 * none is invented here; files arrive from the agent file tools
 * (ai/workspace-tools.ts), which write into the same managed root
 * through the same core module. Nothing here ever executes
 * workspace content.
 *
 * All path/containment logic lives in core/chat-workspace.ts and is
 * shared verbatim with the write side; this module only adds
 * ownership (the project, and session when given, must belong to
 * the authenticated principal; foreign ids are the same 404 as
 * missing ones) and HTTP shaping.
 */
import { resolveDataDir } from '../../../core/data-dir.js';
import {
  WORKSPACE_DOWNLOAD_MAX_BYTES, WorkspaceError, listWorkspaceDirectory,
  openWorkspaceFile, readWorkspaceTextFile, resolveChatWorkspace,
  walkWorkspaceTarget, workspaceSegments,
  type ResolvedChatWorkspace,
} from '../../../core/chat-workspace.js';
import type { V1Context, V1Route } from '../registry.js';
import {
  depsOf, err, ok, paramsOf, principalIdOf, queryOf, storeFor, str,
  type Result,
} from './chat-store.js';

/** Empty on purpose; see the module header (chat.ts owns registration). */
export const routes: V1Route[] = [];

export {
  WORKSPACE_PREVIEW_MAX_BYTES, WORKSPACE_DOWNLOAD_MAX_BYTES,
} from '../../../core/chat-workspace.js';

async function resolveWorkspace(ctx: V1Context): Promise<ResolvedChatWorkspace> {
  const store = storeFor(ctx);
  const creator = principalIdOf(ctx) ?? 'guest';
  const projectId = str(paramsOf(ctx).project_id);
  const project = projectId ? store.getProject(projectId) : undefined;
  if (!project || project.creator !== creator) {
    throw new WorkspaceError(404, 'project not found');
  }

  const sessionId = str(queryOf(ctx).session_id) || undefined;
  if (sessionId) {
    const session = store.getSession(sessionId);
    if (!session || session.creator !== creator || session.project_id !== project!.project_id) {
      throw new WorkspaceError(404, 'session not found');
    }
  }

  const deps = depsOf(ctx);
  const dataDir = resolveDataDir({
    dataDir: deps.dataDir ?? deps.opts?.dataDir,
    rootDir: deps.rootDir ?? deps.opts?.rootDir,
  });
  return resolveChatWorkspace({ dataDir, project: project!, sessionId });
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
  const listed = await listWorkspaceDirectory(workspace.root, queryOf(ctx).path ?? '');
  return ok({
    entries: listed.entries,
    truncated: listed.truncated,
    path: listed.path,
    workspace_type: workspace.workspaceType,
    project_id: workspace.projectId,
    ...(workspace.sessionId ? { session_id: workspace.sessionId } : {}),
  });
});

/** GET .../workspace/file?path=&session_id= -- text preview. */
export const getProjectWorkspaceFile = guard(async (ctx) => {
  const workspace = await resolveWorkspace(ctx);
  return ok(await readWorkspaceTextFile(workspace.root, queryOf(ctx).path));
});

/** GET .../workspace/file/download?path=&session_id= -- attachment. */
export const downloadProjectWorkspaceFile = guard(async (ctx) => {
  const workspace = await resolveWorkspace(ctx);
  const segments = workspaceSegments(queryOf(ctx).path, false);
  const rel = segments.join('/');
  const target = await walkWorkspaceTarget(workspace.root, segments);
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
