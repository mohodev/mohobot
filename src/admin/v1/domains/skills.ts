/**
 * AstrBot `/api/v1/skills` domain — minimal real skills subsystem.
 *
 * Storage and safety live in `src/skills/store.ts`: packs land in
 * `<DATA_DIR>/skills/<name>/` (SKILL.md + bundled files), zip uploads reuse
 * the plugin-install validator (traversal/symlink/bomb caps), file reads are
 * text-whitelist only. Bundled scripts execute only through the chat
 * pipeline's run_skill_script tool when bot config `skills.scripts.enabled`
 * (default off) and the per-skill `scripts_enabled` flag set here via
 * PATCH (default off) are all on — see src/skills/executor.ts. Runtime
 * consumption is prompt injection of enabled skills' SKILL.md summaries,
 * gated by bot config `skills.enabled` (default on, inert until a skill
 * is installed + enabled) and wrapped
 * as untrusted data by the chat pipeline; every skill view states this in
 * its `runtime` field so the management plane never pretends otherwise.
 *
 * Route shapes follow the generated client (`dashboard/src/api/v1.ts`
 * skillApi + openapi-v1 types): list returns a bare array (persona pages
 * filter `active !== false`), by-name variants take the name from
 * query/body, batch upload reports per-file results. The Shipyard Neo
 * candidate/release pipeline is a minimal real local implementation
 * (`src/skills/neo.ts`): candidates are manually submitted (inline payload
 * on evaluate) or imported from a local inbox via sync rescan — never
 * auto-generated, and there is no remote Neo source; evaluate validates
 * structure/safety/diff, promote/rollback/sync operate on real stored
 * payloads through the skills store.
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import {
  resolveSkillsStore,
  SkillError,
  type SkillView,
  type SkillsStore,
} from '../../../skills/store.js';
import { neoStoreFor, type NeoSkillsStore } from '../../../skills/neo.js';

type Result = { status: number; body: unknown; headers?: Record<string, string> };
type Rec = Record<string, unknown>;

function ok(data: unknown, status = 200): Result {
  return { status, body: { status: 'ok', data } };
}
function err(status: number, message: string): Result {
  return { status, body: { status: 'error', message, data: {} } };
}
function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
function queryOf(ctx: V1Context): Rec {
  const q = (ctx as { query?: unknown }).query;
  if (q instanceof URLSearchParams) return Object.fromEntries(q.entries());
  return rec(q);
}
function bodyOf(ctx: V1Context): Rec {
  return rec((ctx as { body?: unknown }).body);
}
function paramsOf(ctx: V1Context): Rec {
  return rec((ctx as { params?: unknown }).params);
}
function storeOf(ctx: V1Context): SkillsStore {
  const deps = rec((ctx as { deps?: unknown }).deps);
  const opts = rec(deps['opts']);
  return resolveSkillsStore({
    dataDir: typeof deps['dataDir'] === 'string' ? deps['dataDir'] : undefined,
    rootDir: typeof deps['rootDir'] === 'string' ? deps['rootDir'] : undefined,
    opts: {
      dataDir: typeof opts['dataDir'] === 'string' ? opts['dataDir'] : undefined,
      rootDir: typeof opts['rootDir'] === 'string' ? opts['rootDir'] : undefined,
    },
  });
}

function guard(handler: (ctx: V1Context) => Promise<Result> | Result) {
  return async (ctx: V1Context): Promise<Result> => {
    try {
      return await handler(ctx);
    } catch (error) {
      if (error instanceof SkillError) return err(error.status, error.message);
      throw error;
    }
  };
}

interface MultipartFile {
  name: string;
  filename: string;
  contentType: string;
  data: Buffer;
}
function multipartFiles(ctx: V1Context): MultipartFile[] {
  const files = bodyOf(ctx)['files'];
  if (!Array.isArray(files)) return [];
  return files.map((file) => {
    const f = rec(file);
    return {
      name: str(f['name']),
      filename: str(f['filename']),
      contentType: str(f['contentType']),
      data: Buffer.isBuffer(f['data']) ? f['data'] : Buffer.from((f['data'] as Uint8Array | undefined) ?? []),
    };
  });
}
function multipartFields(ctx: V1Context): Rec {
  return rec(bodyOf(ctx)['fields']);
}
function boolField(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.toLowerCase() === 'true' || value === '1') return true;
    if (value.toLowerCase() === 'false' || value === '0') return false;
  }
  return undefined;
}

/* ------------------------------------------------------------------ list */

async function listSkills(ctx: V1Context): Promise<Result> {
  const query = queryOf(ctx);
  let skills = await storeOf(ctx).list();
  const enabled = boolField(query['enabled']);
  if (enabled !== undefined) skills = skills.filter((s) => s.enabled === enabled);
  const source = str(query['source']);
  if (source && source !== 'local') skills = [];
  return ok(skills);
}

/* ---------------------------------------------------------------- upload */

async function installOne(
  store: SkillsStore,
  file: MultipartFile,
  overwrite: boolean,
): Promise<{ skill: SkillView; replaced: boolean; warnings: string[] }> {
  const filename = file.filename || 'skill.zip';
  if (/\.zip$/i.test(filename)) return store.installZip(file.data, { filename, overwrite });
  if (/\.(md|markdown)$/i.test(filename)) return store.installMarkdown(file.data, { filename, overwrite });
  throw new SkillError(400, 'skill upload must be a .zip pack or a SKILL.md file');
}

async function uploadSkill(ctx: V1Context): Promise<Result> {
  const files = multipartFiles(ctx);
  if (files.length === 0) throw new SkillError(400, 'multipart file upload required (form field "file")');
  if (files.length > 1) throw new SkillError(400, 'upload exactly one skill pack (use /skills/batch for multiple)');
  const file = files.find((f) => f.name === 'file') ?? files[0]!;
  const overwrite = boolField(multipartFields(ctx)['overwrite']) ?? false;
  const { skill, replaced, warnings } = await installOne(storeOf(ctx), file, overwrite);
  return ok({ ...skill, installed: true, replaced, warnings }, replaced ? 200 : 201);
}

async function uploadSkillsBatch(ctx: V1Context): Promise<Result> {
  const files = multipartFiles(ctx);
  if (files.length === 0) throw new SkillError(400, 'multipart file upload required (form field "files")');
  if (files.length > 32) throw new SkillError(400, 'batch upload is limited to 32 skill packs');
  const overwrite = boolField(multipartFields(ctx)['overwrite']) ?? false;
  const store = storeOf(ctx);
  const results: Rec[] = [];
  let installed = 0;
  for (const file of files) {
    try {
      const { skill, replaced, warnings } = await installOne(store, file, overwrite);
      installed += 1;
      results.push({
        filename: file.filename || null, ok: true, name: skill.name,
        skill, replaced, warnings,
      });
    } catch (error) {
      results.push({
        filename: file.filename || null,
        ok: false,
        status: error instanceof SkillError ? error.status : 500,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const failed = results.length - installed;
  if (installed === 0) {
    // Nothing installed: an error envelope (with the per-file results in
    // data), not a 400 wrapped in an ok envelope with no message for the
    // frontend error path to display.
    return {
      status: 400,
      body: {
        status: 'error',
        message: 'no skill packs could be installed',
        data: { results, installed, failed, total: results.length },
      },
    };
  }
  return ok({ results, installed, failed, total: results.length });
}

/* ------------------------------------------------------- update / delete */

function patchOf(body: Rec): {
  enabled?: boolean; scripts_enabled?: boolean; display_name?: string; description?: string;
} {
  const patch: {
    enabled?: boolean; scripts_enabled?: boolean; display_name?: string; description?: string;
  } = {};
  const enabled = boolField(body['enabled']) ?? boolField(body['active']);
  if (enabled !== undefined) patch.enabled = enabled;
  else if ('enabled' in body || 'active' in body) throw new SkillError(400, 'enabled must be a boolean');
  const scriptsEnabled = boolField(body['scripts_enabled']);
  if (scriptsEnabled !== undefined) patch.scripts_enabled = scriptsEnabled;
  else if ('scripts_enabled' in body) throw new SkillError(400, 'scripts_enabled must be a boolean');
  if ('display_name' in body) {
    if (typeof body['display_name'] !== 'string') throw new SkillError(400, 'display_name must be a string');
    patch.display_name = body['display_name'].trim();
  }
  if ('description' in body) {
    if (typeof body['description'] !== 'string') throw new SkillError(400, 'description must be a string');
    patch.description = body['description'].trim();
  }
  if (Object.keys(patch).length === 0) {
    throw new SkillError(400, 'nothing to update: pass enabled, scripts_enabled, display_name and/or description');
  }
  return patch;
}

async function updateSkill(ctx: V1Context, name: string): Promise<Result> {
  if (!name) throw new SkillError(400, 'skill_name is required');
  const skill = await storeOf(ctx).update(name, patchOf(bodyOf(ctx)));
  return ok(skill);
}

async function deleteSkill(ctx: V1Context, name: string): Promise<Result> {
  if (!name) throw new SkillError(400, 'skill_name is required');
  return ok(await storeOf(ctx).remove(name));
}

/* ------------------------------------------------------------ files */

async function listSkillFiles(ctx: V1Context, name: string): Promise<Result> {
  if (!name) throw new SkillError(400, 'skill_name is required');
  const subpath = str(queryOf(ctx)['path']);
  const files = await storeOf(ctx).listFiles(name, subpath);
  return ok({ skill_name: name, path: subpath, files, items: files, total: files.length });
}

function decodeFilePath(raw: string): string {
  // file_path is documented as URL-encoded; the router already decoded the
  // segment once, so only decode again when an escape sequence remains.
  if (/%[0-9a-fA-F]{2}/.test(raw)) {
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

async function getSkillFile(ctx: V1Context, name: string, filePath: string): Promise<Result> {
  if (!name) throw new SkillError(400, 'skill_name is required');
  if (!filePath) throw new SkillError(400, 'path is required');
  const file = await storeOf(ctx).readTextFile(name, decodeFilePath(filePath));
  return ok({ skill_name: name, path: file.path, content: file.content, size: file.size });
}

async function updateSkillFile(ctx: V1Context, name: string, filePath: string): Promise<Result> {
  if (!name) throw new SkillError(400, 'skill_name is required');
  if (!filePath) throw new SkillError(400, 'path is required');
  const body = (ctx as { body?: unknown }).body;
  const content = typeof body === 'string' ? body : rec(body)['content'];
  if (typeof content !== 'string') throw new SkillError(400, 'content is required (string)');
  const result = await storeOf(ctx).writeTextFile(name, decodeFilePath(filePath), content);
  return ok({ skill_name: name, path: result.path, size: result.size, skill: result.skill });
}

async function downloadSkillArchive(ctx: V1Context, name: string): Promise<Result> {
  if (!name) throw new SkillError(400, 'skill_name is required');
  const zip = await storeOf(ctx).archive(name);
  return {
    status: 200,
    body: zip,
    headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${name}.zip"`,
      'content-length': String(zip.length),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    },
  };
}

/* ------------------------------------------------------- Shipyard Neo */

function neoOf(ctx: V1Context): NeoSkillsStore {
  return neoStoreFor(storeOf(ctx));
}

async function neoCandidates(ctx: V1Context): Promise<Result> {
  const query = queryOf(ctx);
  const items = await neoOf(ctx).listCandidates({
    skill_key: str(query['skill_key']) || undefined,
    status: str(query['status']) || undefined,
  });
  return ok({ items, total: items.length });
}

async function neoReleases(ctx: V1Context): Promise<Result> {
  const query = queryOf(ctx);
  const items = await neoOf(ctx).listReleases({
    skill_key: str(query['skill_key']) || undefined,
    stage: str(query['stage']) || undefined,
  });
  return ok({ items, total: items.length });
}

async function neoPayload(ctx: V1Context): Promise<Result> {
  const ref = str(queryOf(ctx)['payload_ref']);
  if (!ref) throw new SkillError(400, 'payload_ref is required');
  return ok(await neoOf(ctx).payload(ref));
}

function candidateIdOf(body: Rec): string {
  return str(body['candidate_id']) || str(body['id']);
}
function releaseIdOf(body: Rec): string {
  return str(body['release_id']) || str(body['id']);
}

async function neoEvaluate(ctx: V1Context): Promise<Result> {
  const body = bodyOf(ctx);
  const files = body['files'];
  const { candidate, evaluation, created } = await neoOf(ctx).submitAndEvaluate({
    candidate_id: candidateIdOf(body) || undefined,
    skill_key: str(body['skill_key']) || str(body['skill_name']) || str(body['name']) || undefined,
    skill_md: typeof body['skill_md'] === 'string'
      ? body['skill_md']
      : typeof body['content'] === 'string' ? body['content'] : undefined,
    files: (Array.isArray(files) || (files && typeof files === 'object'))
      ? files as never
      : undefined,
    source: body['source'] === 'import' ? 'import' : 'manual',
    note: str(body['note']) || undefined,
  });
  return ok({ candidate, evaluation, created }, created ? 201 : 200);
}

async function neoPromote(ctx: V1Context): Promise<Result> {
  const candidateId = candidateIdOf(bodyOf(ctx));
  if (!candidateId) throw new SkillError(400, 'candidate_id is required');
  return ok(await neoOf(ctx).promote(candidateId));
}

async function neoRollback(ctx: V1Context): Promise<Result> {
  const releaseId = releaseIdOf(bodyOf(ctx));
  if (!releaseId) throw new SkillError(400, 'release_id is required');
  return ok(await neoOf(ctx).rollback(releaseId));
}

async function neoSync(ctx: V1Context): Promise<Result> {
  // With release_id: sync installed pack to that release. Without: local
  // inbox rescan (no remote Neo source exists; result states this).
  return ok(await neoOf(ctx).sync(releaseIdOf(bodyOf(ctx)) || undefined));
}

async function neoDeleteCandidate(ctx: V1Context): Promise<Result> {
  const candidateId = candidateIdOf(bodyOf(ctx));
  if (!candidateId) throw new SkillError(400, 'candidate_id is required');
  return ok(await neoOf(ctx).deleteCandidate(candidateId));
}

async function neoDeleteRelease(ctx: V1Context): Promise<Result> {
  const releaseId = releaseIdOf(bodyOf(ctx));
  if (!releaseId) throw new SkillError(400, 'release_id is required');
  return ok(await neoOf(ctx).deleteRelease(releaseId));
}

/* ----------------------------------------------------------------- routes */

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/skills', action: 'v1.skills.list',
    permission: 'skills.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard(listSkills),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/skills', action: 'v1.skills.upload',
    permission: 'skills.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'multipart',
    handler: guard(uploadSkill),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/skills/batch', action: 'v1.skills.batch',
    permission: 'skills.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'multipart',
    handler: guard(uploadSkillsBatch),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/skills/by-name', action: 'v1.skills.by-name.update',
    permission: 'skills.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard((ctx) => updateSkill(ctx, str(bodyOf(ctx)['skill_name']) || str(bodyOf(ctx)['name']))),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/skills/by-name', action: 'v1.skills.by-name.delete',
    permission: 'skills.write', risk: 'dangerous', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard((ctx) => deleteSkill(ctx, str(queryOf(ctx)['skill_name']))),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/skills/archive', action: 'v1.skills.by-name.archive',
    permission: 'skills.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'binary',
    handler: guard((ctx) => downloadSkillArchive(ctx, str(queryOf(ctx)['skill_name']))),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/skills/files', action: 'v1.skills.by-name.files',
    permission: 'skills.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard((ctx) => listSkillFiles(ctx, str(queryOf(ctx)['skill_name']))),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/skills/file', action: 'v1.skills.by-name.file',
    permission: 'skills.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard((ctx) => getSkillFile(ctx, str(queryOf(ctx)['skill_name']), str(queryOf(ctx)['path']))),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/skills/file', action: 'v1.skills.by-name.file.update',
    permission: 'skills.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard((ctx) => updateSkillFile(ctx, str(bodyOf(ctx)['skill_name']), str(bodyOf(ctx)['path']))),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/skills/neo/candidates', action: 'v1.skills.neo.candidates',
    permission: 'skills.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard(neoCandidates),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/skills/neo/releases', action: 'v1.skills.neo.releases',
    permission: 'skills.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard(neoReleases),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/skills/neo/payload', action: 'v1.skills.neo.payload',
    permission: 'skills.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard(neoPayload),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/skills/neo/evaluate', action: 'v1.skills.neo.evaluate',
    permission: 'skills.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard(neoEvaluate),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/skills/neo/promote', action: 'v1.skills.neo.promote',
    permission: 'skills.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard(neoPromote),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/skills/neo/rollback', action: 'v1.skills.neo.rollback',
    permission: 'skills.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard(neoRollback),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/skills/neo/sync', action: 'v1.skills.neo.sync',
    permission: 'skills.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard(neoSync),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/skills/neo/candidates/delete', action: 'v1.skills.neo.candidates.delete',
    permission: 'skills.write', risk: 'dangerous', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard(neoDeleteCandidate),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/skills/neo/releases/delete', action: 'v1.skills.neo.releases.delete',
    permission: 'skills.write', risk: 'dangerous', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard(neoDeleteRelease),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/skills/{skill_name}', action: 'v1.skills.update',
    permission: 'skills.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard((ctx) => updateSkill(ctx, str(paramsOf(ctx)['skill_name']))),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/skills/{skill_name}', action: 'v1.skills.delete',
    permission: 'skills.write', risk: 'dangerous', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard((ctx) => deleteSkill(ctx, str(paramsOf(ctx)['skill_name']))),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/skills/{skill_name}/archive', action: 'v1.skills.archive',
    permission: 'skills.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'binary',
    handler: guard((ctx) => downloadSkillArchive(ctx, str(paramsOf(ctx)['skill_name']))),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/skills/{skill_name}/files', action: 'v1.skills.files',
    permission: 'skills.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard((ctx) => listSkillFiles(ctx, str(paramsOf(ctx)['skill_name']))),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/skills/{skill_name}/files/{file_path}', action: 'v1.skills.file',
    permission: 'skills.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard((ctx) => getSkillFile(ctx, str(paramsOf(ctx)['skill_name']), str(paramsOf(ctx)['file_path']))),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/skills/{skill_name}/files/{file_path}', action: 'v1.skills.file.update',
    permission: 'skills.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: guard((ctx) => updateSkillFile(ctx, str(paramsOf(ctx)['skill_name']), str(paramsOf(ctx)['file_path']))),
  }),
];
