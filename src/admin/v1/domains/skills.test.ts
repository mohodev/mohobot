import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Route metadata must stay literal for the generators; defineRoute is
// identity here so handlers can be invoked directly (same pattern as
// misc.test.ts).
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { buildZipArchive } from './plugin-install.js';
import { routes } from './skills.js';

type Rec = Record<string, any>;

function route(method: string, pathName: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === pathName);
  if (!found) throw new Error(`route not registered: ${method} ${pathName}`);
  return found;
}
async function call(method: string, pathName: string, ctx: Rec = {}): Promise<Rec> {
  return route(method, pathName).handler({
    params: {}, query: {}, body: {}, principal: { id: 'admin-1' }, ...ctx,
  });
}

const tmpDirs: string[] = [];
function makeDeps(): Rec {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moho-skills-domain-'));
  tmpDirs.push(rootDir);
  const dataDir = path.join(rootDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { dataDir, rootDir, opts: { dataDir, rootDir } };
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const SKILL_MD = '---\nname: demo-skill\ndescription: Helps with demos\n---\n# Demo\nbody\n';
function demoZip(): Buffer {
  return buildZipArchive([
    { name: 'SKILL.md', data: Buffer.from(SKILL_MD) },
    { name: 'references/guide.md', data: Buffer.from('# Guide\n') },
  ]);
}
function uploadBody(data: Buffer, filename = 'demo.zip', fields: Rec = {}): Rec {
  return { fields, files: [{ name: 'file', filename, contentType: 'application/zip', data }] };
}

describe('v1 skills route table', () => {
  it('registers all 24 frontend paths; all real (neo pipeline included)', () => {
    const keys = (routes as unknown as Rec[]).map((r) => `${r.method} ${r.path}`);
    expect(keys).toHaveLength(24);
    expect(new Set(keys).size).toBe(24);
    const real = (routes as unknown as Rec[]).filter((r) => r.status === 'real');
    const degraded = (routes as unknown as Rec[]).filter((r) => r.status === 'degraded');
    expect(real).toHaveLength(24);
    expect(degraded).toHaveLength(0);
    for (const r of routes as unknown as Rec[]) {
      expect(r.permission).toMatch(/^skills\.(read|write)$/);
      if (r.risk === 'impact' || r.risk === 'dangerous') expect(r.confirmation).toBe(true);
    }
    expect(route('DELETE', '/api/v1/skills/{skill_name}').risk).toBe('dangerous');
    expect(route('POST', '/api/v1/skills').transport).toBe('multipart');
    expect(route('GET', '/api/v1/skills/{skill_name}/archive').transport).toBe('binary');
  });
});

describe('v1 skills CRUD flow', () => {
  it('upload -> list -> files -> edit -> toggle -> archive -> delete', async () => {
    const deps = makeDeps();

    const empty = await call('GET', '/api/v1/skills', { deps });
    expect(empty.body.data).toEqual([]);

    const uploaded = await call('POST', '/api/v1/skills', { deps, body: uploadBody(demoZip()) });
    expect(uploaded.status).toBe(201);
    expect(uploaded.body.data.name).toBe('demo-skill');
    expect(uploaded.body.data.runtime.injection).toBe('opt-in');

    const duplicate = await call('POST', '/api/v1/skills', { deps, body: uploadBody(demoZip()) });
    expect(duplicate.status).toBe(409);
    const overwritten = await call('POST', '/api/v1/skills', {
      deps, body: uploadBody(demoZip(), 'demo.zip', { overwrite: 'true' }),
    });
    expect(overwritten.status).toBe(200);
    expect(overwritten.body.data.replaced).toBe(true);

    const listed = await call('GET', '/api/v1/skills', { deps });
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0]).toMatchObject({ name: 'demo-skill', active: true, source_type: 'local' });
    const filteredOut = await call('GET', '/api/v1/skills', { deps, query: { enabled: 'false' } });
    expect(filteredOut.body.data).toEqual([]);

    const files = await call('GET', '/api/v1/skills/files', {
      deps, query: { skill_name: 'demo-skill' },
    });
    expect(files.body.data.files.map((f: Rec) => f.path)).toContain('references/guide.md');

    const file = await call('GET', '/api/v1/skills/{skill_name}/files/{file_path}', {
      deps, params: { skill_name: 'demo-skill', file_path: 'references%2Fguide.md' },
    });
    expect(file.body.data.content).toBe('# Guide\n');

    const edited = await call('PUT', '/api/v1/skills/file', {
      deps,
      body: { skill_name: 'demo-skill', path: 'references/guide.md', content: '# Guide v2\n' },
    });
    expect(edited.status).toBe(200);
    const editedByPath = await call('PUT', '/api/v1/skills/{skill_name}/files/{file_path}', {
      deps,
      params: { skill_name: 'demo-skill', file_path: 'references/guide.md' },
      body: '# Guide v3\n',
    });
    expect(editedByPath.status).toBe(200);

    const toggled = await call('PATCH', '/api/v1/skills/by-name', {
      deps, body: { skill_name: 'demo-skill', enabled: false },
    });
    expect(toggled.body.data.enabled).toBe(false);
    expect(toggled.body.data.active).toBe(false);
    const toggledBack = await call('PATCH', '/api/v1/skills/{skill_name}', {
      deps, params: { skill_name: 'demo-skill' }, body: { enabled: true, display_name: 'Demo' },
    });
    expect(toggledBack.body.data.display_name).toBe('Demo');

    const archive = await call('GET', '/api/v1/skills/archive', {
      deps, query: { skill_name: 'demo-skill' },
    });
    expect(archive.status).toBe(200);
    expect(Buffer.isBuffer(archive.body)).toBe(true);
    expect(archive.headers['content-disposition']).toContain('demo-skill.zip');

    const deleted = await call('DELETE', '/api/v1/skills/by-name', {
      deps, query: { skill_name: 'demo-skill' },
    });
    expect(deleted.body.data.deleted).toBe(true);
    expect((await call('GET', '/api/v1/skills', { deps })).body.data).toEqual([]);
    const missing = await call('DELETE', '/api/v1/skills/{skill_name}', {
      deps, params: { skill_name: 'demo-skill' },
    });
    expect(missing.status).toBe(404);
  });

  it('batch upload reports per-file results without failing the batch', async () => {
    const deps = makeDeps();
    const other = buildZipArchive([
      { name: 'SKILL.md', data: Buffer.from('---\nname: other-skill\n---\nbody\n') },
    ]);
    const result = await call('POST', '/api/v1/skills/batch', {
      deps,
      body: {
        fields: {},
        files: [
          { name: 'files', filename: 'demo.zip', contentType: 'application/zip', data: demoZip() },
          { name: 'files', filename: 'bad.zip', contentType: 'application/zip', data: Buffer.from('nope') },
          { name: 'files', filename: 'other.zip', contentType: 'application/zip', data: other },
        ],
      },
    });
    expect(result.status).toBe(200);
    expect(result.body.data.installed).toBe(2);
    expect(result.body.data.failed).toBe(1);
    expect(result.body.data.results[1].ok).toBe(false);
    expect((await call('GET', '/api/v1/skills', { deps })).body.data).toHaveLength(2);
  });

  it('batch upload with every file failing is an error envelope with results', async () => {
    const deps = makeDeps();
    const result = await call('POST', '/api/v1/skills/batch', {
      deps,
      body: {
        fields: {},
        files: [
          { name: 'files', filename: 'bad.zip', contentType: 'application/zip', data: Buffer.from('nope') },
          { name: 'files', filename: 'note.txt', contentType: 'text/plain', data: Buffer.from('hi') },
        ],
      },
    });
    expect(result.status).toBe(400);
    expect(result.body.status).toBe('error');
    expect(result.body.message).toContain('no skill packs');
    expect(result.body.data).toMatchObject({ installed: 0, failed: 2, total: 2 });
    expect(result.body.data.results.every((r: Rec) => r.ok === false && r.error)).toBe(true);
  });

  it('rejects unsafe uploads and bad patches with explicit errors', async () => {
    const deps = makeDeps();
    const evil = buildZipArchive([
      { name: 'SKILL.md', data: Buffer.from(SKILL_MD) },
      { name: '../evil.md', data: Buffer.from('x') },
    ]);
    const rejected = await call('POST', '/api/v1/skills', { deps, body: uploadBody(evil, 'evil.zip') });
    expect(rejected.status).toBe(400);
    const noFile = await call('POST', '/api/v1/skills', { deps, body: { fields: {}, files: [] } });
    expect(noFile.status).toBe(400);
    const badPatch = await call('PATCH', '/api/v1/skills/by-name', {
      deps, body: { skill_name: 'demo-skill', enabled: 'maybe' },
    });
    expect(badPatch.status).toBe(400);
  });

  it('neo pipeline: evaluate -> candidates -> promote -> releases -> rollback -> sync -> delete', async () => {
    const deps = makeDeps();
    const empty = await call('GET', '/api/v1/skills/neo/candidates', { deps });
    expect(empty.body.data).toMatchObject({ items: [], total: 0 });

    const evaluated = await call('POST', '/api/v1/skills/neo/evaluate', {
      deps,
      body: { skill_md: '---\nname: neo-demo\ndescription: neo v1\n---\n# Neo\nbody text here\n' },
    });
    expect(evaluated.status).toBe(201);
    expect(evaluated.body.data.evaluation.valid).toBe(true);
    expect(evaluated.body.data.candidate.source).toBe('manual');
    const candidateId = evaluated.body.data.candidate.candidate_id;

    const bad = await call('POST', '/api/v1/skills/neo/evaluate', {
      deps, body: { skill_md: '# no frontmatter\nbody\n' },
    });
    expect(bad.body.data.evaluation.valid).toBe(false);
    expect(bad.body.data.candidate.status).toBe('rejected');
    const badPromote = await call('POST', '/api/v1/skills/neo/promote', {
      deps, body: { candidate_id: bad.body.data.candidate.candidate_id },
    });
    expect(badPromote.status).toBe(409);

    const payload = await call('GET', '/api/v1/skills/neo/payload', {
      deps, query: { payload_ref: `candidate:${candidateId}` },
    });
    expect(payload.body.data.skill_md).toContain('neo v1');
    const noRef = await call('GET', '/api/v1/skills/neo/payload', { deps });
    expect(noRef.status).toBe(400);

    const promoted = await call('POST', '/api/v1/skills/neo/promote', {
      deps, body: { candidate_id: candidateId },
    });
    expect(promoted.status).toBe(200);
    expect(promoted.body.data.release.stage).toBe('active');
    expect(promoted.body.data.skill.name).toBe('neo-demo');
    const releaseId = promoted.body.data.release.release_id;

    const releases = await call('GET', '/api/v1/skills/neo/releases', {
      deps, query: { skill_key: 'neo-demo', stage: 'active' },
    });
    expect(releases.body.data.total).toBe(1);

    const synced = await call('POST', '/api/v1/skills/neo/sync', { deps, body: { release_id: releaseId } });
    expect(synced.body.data).toMatchObject({ synced: true, drifted: false });
    const rescan = await call('POST', '/api/v1/skills/neo/sync', { deps, body: {} });
    expect(rescan.body.data).toMatchObject({ mode: 'rescan', remote_source: null });

    const rolled = await call('POST', '/api/v1/skills/neo/rollback', {
      deps, body: { release_id: releaseId },
    });
    expect(rolled.body.data.removed).toBe(true);
    expect((await call('GET', '/api/v1/skills', { deps })).body.data).toEqual([]);

    const deletedRelease = await call('POST', '/api/v1/skills/neo/releases/delete', {
      deps, body: { release_id: releaseId },
    });
    expect(deletedRelease.body.data.deleted).toBe(true);
    const deletedCandidate = await call('POST', '/api/v1/skills/neo/candidates/delete', {
      deps, body: { candidate_id: candidateId },
    });
    expect(deletedCandidate.body.data.deleted).toBe(true);
    const missing = await call('POST', '/api/v1/skills/neo/promote', { deps, body: {} });
    expect(missing.status).toBe(400);
  });
});

describe('v1 skills scripts_enabled gate', () => {
  it('defaults off and toggles via PATCH (per-skill script opt-in)', async () => {
    const deps = makeDeps();
    const uploaded = await call('POST', '/api/v1/skills', { deps, body: uploadBody(demoZip()) });
    expect(uploaded.body.data.scripts_enabled).toBe(false);
    expect(uploaded.body.data.runtime.scripts).toBe('opt-in');

    const enabled = await call('PATCH', '/api/v1/skills/by-name', {
      deps, body: { skill_name: 'demo-skill', scripts_enabled: true },
    });
    expect(enabled.status).toBe(200);
    expect(enabled.body.data.scripts_enabled).toBe(true);
    expect(enabled.body.data.runtime.scripts_executed).toBe(true);

    const bad = await call('PATCH', '/api/v1/skills/by-name', {
      deps, body: { skill_name: 'demo-skill', scripts_enabled: 'yes' },
    });
    expect(bad.status).toBe(400);
  });
});
