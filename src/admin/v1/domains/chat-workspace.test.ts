import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './chat.js';
import { ChatStore } from './chat-store.js';

type Rec = Record<string, any>;

let rootDir: string;
let dataDir: string;
let store: ChatStore;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-chat-workspace-test-'));
  dataDir = path.join(rootDir, 'state');
  store = new ChatStore({ rootDir });
});
afterEach(() => {
  store.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function route(routePath: string): Rec {
  const found = (routes as unknown as Rec[])
    .find((r) => r.method === 'GET' && r.path === routePath);
  if (!found) throw new Error(`route not registered: GET ${routePath}`);
  return found;
}
async function call(routePath: string, ctx: Rec = {}): Promise<Rec> {
  return route(routePath).handler({
    deps: { chatStore: store, dataDir },
    params: {}, query: {}, body: {}, principal: { id: 'alice' }, headers: {},
    signal: new AbortController().signal,
    ...ctx,
  });
}
const FILES = '/api/v1/chat/projects/{project_id}/workspace/files';
const FILE = '/api/v1/chat/projects/{project_id}/workspace/file';
const DOWNLOAD = '/api/v1/chat/projects/{project_id}/workspace/file/download';

function projectRoot(projectId: string): string {
  return path.join(dataDir, 'chat', 'workspaces', 'projects', projectId);
}
async function list(projectId: string, query: Rec = {}, ctx: Rec = {}): Promise<Rec> {
  return call(FILES, { params: { project_id: projectId }, query, ...ctx });
}

describe('project workspace files', () => {
  it('materialises the managed directory and lists/previews/downloads real files', async () => {
    const project = store.createProject('alice', { title: 'P', workspaceType: 'project' });
    const empty = await list(project.project_id);
    expect(empty.status).toBe(200);
    expect(empty.body.data.entries).toEqual([]);
    expect(fs.statSync(projectRoot(project.project_id)).isDirectory()).toBe(true);

    const root = projectRoot(project.project_id);
    fs.mkdirSync(path.join(root, 'notes'));
    fs.writeFileSync(path.join(root, 'notes', 'a.md'), '# hello\n');
    fs.writeFileSync(path.join(root, 'notes', 'b.bin'), Buffer.from([0, 1, 2, 255]));
    fs.writeFileSync(path.join(root, 'top.txt'), 'top');

    const listed = await list(project.project_id);
    expect(listed.body.data.entries.map((e: Rec) => [e.name, e.type, e.readable])).toEqual([
      ['notes', 'directory', false],
      ['top.txt', 'file', true],
    ]);
    const nested = await list(project.project_id, { path: 'notes' });
    expect(nested.body.data.entries.map((e: Rec) => [e.path, e.readable])).toEqual([
      ['notes/a.md', true],
      ['notes/b.bin', false],
    ]);

    const preview = await call(FILE, {
      params: { project_id: project.project_id }, query: { path: 'notes/a.md' },
    });
    expect(preview.status).toBe(200);
    expect(preview.body.data).toMatchObject({ path: 'notes/a.md', content: '# hello\n' });

    const download = await call(DOWNLOAD, {
      params: { project_id: project.project_id }, query: { path: 'notes/b.bin' },
    });
    expect(download.status).toBe(200);
    expect(download.headers['content-disposition']).toContain('attachment');
    const chunks: Buffer[] = [];
    for await (const chunk of download.body as AsyncIterable<Buffer>) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([0, 1, 2, 255]));
  });

  it('rejects traversal, absolute paths, symlinks and credential-shaped files', async () => {
    const project = store.createProject('alice', { title: 'P', workspaceType: 'project' });
    await list(project.project_id);
    const root = projectRoot(project.project_id);
    const outside = path.join(rootDir, 'outside-secret.txt');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(root, 'link.txt'));
    fs.mkdirSync(path.join(rootDir, 'outside-dir'));
    fs.writeFileSync(path.join(rootDir, 'outside-dir', 's.txt'), 'secret');
    fs.symlinkSync(path.join(rootDir, 'outside-dir'), path.join(root, 'dirlink'));
    fs.writeFileSync(path.join(root, '.env'), 'TOKEN=x');
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'config'), 'url = https://x');
    fs.writeFileSync(path.join(root, 'ok.txt'), 'ok');

    const get = (p: string) => call(FILE, {
      params: { project_id: project.project_id }, query: { path: p },
    });
    expect((await get('../outside-secret.txt')).status).toBe(400);
    expect((await get('notes/../../outside-secret.txt')).status).toBe(400);
    expect((await get('/etc/passwd')).status).toBe(400);
    expect((await get('link.txt')).status).toBe(403);
    expect((await get('dirlink/s.txt')).status).toBe(403);
    expect((await get('.env')).status).toBe(403);
    expect((await get('.git/config')).status).toBe(403);
    expect((await get('missing.txt')).status).toBe(404);
    expect((await get('ok.txt')).status).toBe(200);

    const downloadEnv = await call(DOWNLOAD, {
      params: { project_id: project.project_id }, query: { path: '.env' },
    });
    expect(downloadEnv.status).toBe(403);

    const listed = await list(project.project_id);
    expect(listed.body.data.entries.map((e: Rec) => e.name)).toEqual(['ok.txt']);
  });

  it('enforces preview whitelist and size caps', async () => {
    const project = store.createProject('alice', { title: 'P', workspaceType: 'project' });
    await list(project.project_id);
    const root = projectRoot(project.project_id);
    fs.writeFileSync(path.join(root, 'a.bin'), 'x');
    fs.writeFileSync(path.join(root, 'big.txt'), Buffer.alloc(512 * 1024 + 1, 97));
    const huge = path.join(root, 'huge.bin');
    fs.writeFileSync(huge, '');
    fs.truncateSync(huge, 32 * 1024 * 1024 + 1);

    const get = (p: string) => call(FILE, {
      params: { project_id: project.project_id }, query: { path: p },
    });
    expect((await get('a.bin')).status).toBe(415);
    expect((await get('big.txt')).status).toBe(413);
    const download = await call(DOWNLOAD, {
      params: { project_id: project.project_id }, query: { path: 'huge.bin' },
    });
    expect(download.status).toBe(413);
    const listed = await list(project.project_id);
    const big = listed.body.data.entries.find((e: Rec) => e.name === 'big.txt');
    expect(big.readable).toBe(false);
  });

  it('scopes to the owning principal; foreign project is 404', async () => {
    const project = store.createProject('alice', { title: 'P', workspaceType: 'project' });
    const asBob = await list(project.project_id, {}, { principal: { id: 'bob' } });
    expect(asBob.status).toBe(404);
    expect((await list('missing')).status).toBe(404);
  });

  it('session workspace requires a session belonging to the project', async () => {
    const project = store.createProject('alice', { title: 'S', workspaceType: 'session' });
    expect((await list(project.project_id)).status).toBe(400);
    const session = store.createSession({ creator: 'alice' });
    // Not yet attached to the project.
    expect((await list(project.project_id, { session_id: session.session_id })).status).toBe(404);
    store.setSessionProject(session.session_id, project.project_id);
    const listed = await list(project.project_id, { session_id: session.session_id });
    expect(listed.status).toBe(200);
    expect(listed.body.data).toMatchObject({
      workspace_type: 'session', session_id: session.session_id,
    });
    const sessionRoot = path.join(
      dataDir, 'chat', 'workspaces', 'sessions', session.session_id,
    );
    expect(fs.statSync(sessionRoot).isDirectory()).toBe(true);
    fs.writeFileSync(path.join(sessionRoot, 'note.txt'), 'session note');
    const preview = await call(FILE, {
      params: { project_id: project.project_id },
      query: { path: 'note.txt', session_id: session.session_id },
    });
    expect(preview.body.data.content).toBe('session note');
  });

  it('custom workspace_path outside the managed tree is an explicit 422, inside works', async () => {
    const outsideDir = path.join(rootDir, 'elsewhere');
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'x.txt'), 'x');
    const outside = store.createProject('alice', {
      title: 'C', workspaceType: 'custom', workspacePath: outsideDir,
    });
    const refused = await list(outside.project_id);
    expect(refused.status).toBe(422);
    expect(refused.body.message).toContain('managed');

    const inside = store.createProject('alice', {
      title: 'C2', workspaceType: 'custom', workspacePath: '/placeholder',
    });
    const insideDir = path.join(
      dataDir, 'chat', 'workspaces', 'custom', inside.project_id,
    );
    fs.mkdirSync(insideDir, { recursive: true });
    fs.writeFileSync(path.join(insideDir, 'y.txt'), 'y');
    store.updateProject(inside.project_id, { workspacePath: insideDir });
    // Pointing a custom path at another project's managed root is
    // refused even though it is inside the managed tree.
    const other = store.createProject('alice', { title: 'P', workspaceType: 'project' });
    const cross = store.createProject('alice', {
      title: 'C3', workspaceType: 'custom',
      workspacePath: path.join(dataDir, 'chat', 'workspaces', 'projects', other.project_id),
    });
    expect((await list(cross.project_id)).status).toBe(422);
    const listed = await list(inside.project_id);
    expect(listed.status).toBe(200);
    expect(listed.body.data.entries.map((e: Rec) => e.name)).toEqual(['y.txt']);
  });

  it('refuses a symlinked component of the managed root', async () => {
    const project = store.createProject('alice', { title: 'P', workspaceType: 'project' });
    const state2 = path.join(rootDir, 'state2');
    const target = path.join(rootDir, 'link-target');
    fs.mkdirSync(target);
    fs.mkdirSync(path.join(state2, 'chat', 'workspaces'), { recursive: true });
    fs.symlinkSync(target, path.join(state2, 'chat', 'workspaces', 'projects'));
    const res = await call(FILES, {
      deps: { chatStore: store, dataDir: state2 },
      params: { project_id: project.project_id },
    });
    expect(res.status).toBe(403);
  });

  it('registers no workspace write route', () => {
    const writes = (routes as unknown as Rec[]).filter(
      (r) => r.path.includes('/workspace') && r.method !== 'GET',
    );
    expect(writes).toEqual([]);
  });
});


describe('workspace cwd wiring (agent write -> read panel)', () => {
  async function send(sessionId: string, runner: Rec, ctx: Rec = {}): Promise<Rec[]> {
    const found = (routes as unknown as Rec[])
      .find((r) => r.method === 'POST' && r.path === '/api/v1/chat');
    const res = await found!.handler({
      deps: { chatStore: store, dataDir, chatRunner: runner },
      params: {}, query: {},
      body: { session_id: sessionId, message: [{ type: 'plain', text: 'write a file' }] },
      principal: { id: 'alice' }, headers: {},
      signal: new AbortController().signal,
      ...ctx,
    });
    expect(res.status).toBe(200);
    const events: Rec[] = [];
    for await (const event of res.body as AsyncIterable<Rec>) events.push(event);
    return events;
  }

  it('run in a project session writes via the tool and the panel lists it', async () => {
    const { ChatToolRegistry, executeToolCall } = await import('../../../ai/tools.js');
    const { workspaceChatTools } = await import('../../../ai/workspace-tools.js');
    const project = store.createProject('alice', { title: 'P', workspaceType: 'project' });
    const session = store.createSession({ creator: 'alice' });
    store.setSessionProject(session.session_id, project.project_id);

    const seen: Rec[] = [];
    const runner = async (input: Rec) => {
      seen.push(input);
      const registry = new ChatToolRegistry();
      for (const tool of workspaceChatTools()) registry.register(tool);
      const out = await executeToolCall(registry, {
        id: 'c1', name: 'workspace_write_file',
        arguments: JSON.stringify({ path: 'notes/agent.md', content: '# agent\n' }),
      }, {
        botId: 'b1', channelId: `webchat:${session.session_id}`,
        userId: 'webchat:alice', workspace: input.workspace,
      });
      expect(JSON.parse(JSON.parse(out).text)).toMatchObject({ ok: true, path: 'notes/agent.md' });
      input.emit({ type: 'plain', data: 'written' });
      return { text: 'written' };
    };
    const events = await send(session.session_id, runner);
    expect(events.map((e) => e.type)).toContain('complete');
    expect(seen[0]!.workspace).toMatchObject({
      projectId: project.project_id,
      workspaceType: 'project',
      logicalPath: `chat/workspaces/projects/${project.project_id}`,
    });

    const listed = await list(project.project_id, { path: 'notes' });
    expect(listed.body.data.entries.map((e: Rec) => [e.path, e.readable]))
      .toEqual([['notes/agent.md', true]]);
    const preview = await call(FILE, {
      params: { project_id: project.project_id }, query: { path: 'notes/agent.md' },
    });
    expect(preview.body.data.content).toBe('# agent\n');
  });

  it('session workspace roots the run at the session directory', async () => {
    const project = store.createProject('alice', { title: 'S', workspaceType: 'session' });
    const session = store.createSession({ creator: 'alice' });
    store.setSessionProject(session.session_id, project.project_id);
    const seen: Rec[] = [];
    await send(session.session_id, async (input: Rec) => {
      seen.push(input);
      input.emit({ type: 'plain', data: 'ok' });
      return { text: 'ok' };
    });
    expect(seen[0]!.workspace.logicalPath)
      .toBe(`chat/workspaces/sessions/${session.session_id}`);
  });

  it('no project, foreign project and refused custom path run without a workspace', async () => {
    const seen: Rec[] = [];
    const runner = async (input: Rec) => {
      seen.push(input);
      input.emit({ type: 'plain', data: 'ok' });
      return { text: 'ok' };
    };

    const plain = store.createSession({ creator: 'alice' });
    await send(plain.session_id, runner);
    expect(seen.at(-1)!.workspace).toBeUndefined();

    const foreign = store.createProject('bob', { title: 'B', workspaceType: 'project' });
    const attached = store.createSession({ creator: 'alice' });
    store.setSessionProject(attached.session_id, foreign.project_id);
    const events = await send(attached.session_id, runner);
    expect(events.map((e) => e.type)).toContain('complete');
    expect(seen.at(-1)!.workspace).toBeUndefined();

    const custom = store.createProject('alice', {
      title: 'C', workspaceType: 'custom', workspacePath: rootDir,
    });
    const customSession = store.createSession({ creator: 'alice' });
    store.setSessionProject(customSession.session_id, custom.project_id);
    await send(customSession.session_id, runner);
    expect(seen.at(-1)!.workspace).toBeUndefined();
  });

  it('resolved_workspace_path is the logical managed path, never a host path', async () => {
    const project = store.createProject('alice', { title: 'P', workspaceType: 'project' });
    const sessionProject = store.createProject('alice', { title: 'S', workspaceType: 'session' });
    const customOutside = store.createProject('alice', {
      title: 'C', workspaceType: 'custom', workspacePath: rootDir,
    });
    const listed = await call('/api/v1/chat/projects');
    const byId = new Map<string, Rec>(listed.body.data.map((p: Rec) => [p.project_id, p]));
    expect(byId.get(project.project_id)!.resolved_workspace_path)
      .toBe(`chat/workspaces/projects/${project.project_id}`);
    expect(byId.get(sessionProject.project_id)!.resolved_workspace_path).toBeNull();
    expect(byId.get(customOutside.project_id)!.resolved_workspace_path).toBeNull();
    expect(JSON.stringify(listed.body.data)).not.toContain(dataDir);
  });
});
