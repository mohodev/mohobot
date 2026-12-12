import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './chat-views.js';
import { ViewActionService } from '../../../plugins/view-actions.js';

type Rec = Record<string, any>;

function route(method: string, pathName: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === pathName);
  if (!found) throw new Error(`route not registered: ${method} ${pathName}`);
  return found;
}

async function call(method: string, pathName: string, ctx: Rec): Promise<Rec> {
  return route(method, pathName).handler({ params: {}, query: new URLSearchParams(), body: {}, ...ctx });
}

describe('v1 chat views / workbench domain', () => {
  let root: string;
  let viewActions: ViewActionService;

  beforeEach(async () => {
    viewActions = new ViewActionService();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-v1-chat-views-'));
    // Bundled plugin with a static workbench page.
    const pluginDir = path.join(root, 'plugins', 'demo-plugin');
    await fs.mkdir(path.join(pluginDir, 'pages', 'board'), { recursive: true });
    await fs.writeFile(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({
        name: 'demo-plugin',
        display_name: 'Demo Plugin',
        description: 'demo desc',
        version: '1.2.3',
        pages: [{ name: 'board', title: 'Board Title' }],
      }),
    );
    await fs.writeFile(path.join(pluginDir, 'pages', 'board', 'index.html'), '<h1>board</h1>');
    // Plugin without pages must not appear in the catalog.
    const bareDir = path.join(root, 'plugins', 'bare-plugin');
    await fs.mkdir(bareDir, { recursive: true });
    await fs.writeFile(path.join(bareDir, 'plugin.json'), JSON.stringify({ name: 'bare-plugin' }));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function deps(): Rec {
    return {
      rootDir: root,
      dataDir: path.join(root, 'data'),
      viewActions,
      snapshots: () => [{
        id: 'main', running: true,
        plugins: [{ id: 'demo-plugin', state: 'loaded', errors: 0 }],
      }],
    };
  }

  it('registers workbench + chat view snapshot + actions as real', () => {
    const table = (routes as unknown as Rec[]).map(
      (r) => `${r.method} ${r.path} ${r.permission} ${r.risk} ${r.confirmation} ${r.status}`,
    ).sort();
    expect(table).toEqual([
      'GET /api/v1/chat/views/{view_id} chat.read read false real',
      'GET /api/v1/chat/views/{view_id}/actions/{interaction_id} chat.read read false real',
      'GET /api/v1/chat/workbench/views chat.read read false real',
      'GET /api/v1/chat/workbench/views/{plugin_name}/{view_name} chat.read read false real',
      'POST /api/v1/chat/views/{view_id}/actions chat.write impact true real',
    ]);
  });

  it('workbench list returns real static pages as a bare array', async () => {
    const res = await call('GET', '/api/v1/chat/workbench/views', { deps: deps() });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      expect.objectContaining({
        plugin_name: 'demo-plugin',
        display_name: 'Demo Plugin',
        name: 'board',
        title: 'Board Title',
        description: 'demo desc',
        activated: true,
      }),
    ]);
  });

  it('workbench list is a real empty array when no plugin ships pages', async () => {
    const emptyRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-v1-chat-views-empty-'));
    try {
      const res = await call('GET', '/api/v1/chat/workbench/views', {
        deps: { rootDir: emptyRoot, dataDir: path.join(emptyRoot, 'data'), snapshots: () => [] },
      });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    } finally {
      await fs.rm(emptyRoot, { recursive: true, force: true });
    }
  });

  it('workbench get returns plugin + token-scoped content_path', async () => {
    const res = await call('GET', '/api/v1/chat/workbench/views/{plugin_name}/{view_name}', {
      deps: deps(),
      params: { plugin_name: 'demo-plugin', view_name: 'board' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.plugin).toMatchObject({
      name: 'demo-plugin', display_name: 'Demo Plugin', activated: true,
    });
    expect(res.body.data.page.name).toBe('board');
    expect(res.body.data.page.content_path).toMatch(
      /^\/api\/v1\/plugins\/demo-plugin\/views\/board\/_t\/[^/]+\/index\.html$/,
    );
  });

  it('workbench get error paths: unknown plugin/view and traversal', async () => {
    const noPlugin = await call('GET', '/api/v1/chat/workbench/views/{plugin_name}/{view_name}', {
      deps: deps(), params: { plugin_name: 'nope', view_name: 'board' },
    });
    expect(noPlugin.status).toBe(404);

    const noView = await call('GET', '/api/v1/chat/workbench/views/{plugin_name}/{view_name}', {
      deps: deps(), params: { plugin_name: 'demo-plugin', view_name: 'missing' },
    });
    expect(noView.status).toBe(404);
    expect(noView.body.data.available).toEqual(['board']);

    const traversal = await call('GET', '/api/v1/chat/workbench/views/{plugin_name}/{view_name}', {
      deps: deps(), params: { plugin_name: '..', view_name: 'board' },
    });
    expect(traversal.status).toBe(400);
  });

  it('chat view snapshot serves the real declared static page', async () => {
    const res = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'page:demo-plugin:board' },
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.data).toMatchObject({
      id: 'page:demo-plugin:board',
      plugin_name: 'demo-plugin',
      name: 'board',
      title: 'Board Title',
      activated: true,
      html: '<h1>board</h1>',
      data: {},
      target: 'chat_message',
      view_metadata: { name: 'board', title: 'Board Title', description: 'demo desc' },
    });
    expect(typeof res.body.data.revision).toBe('number');
    expect(res.body.data.base_url).toMatch(
      /^\/api\/v1\/plugins\/demo-plugin\/views\/board\/_t\/[^/]+\/$/,
    );
    expect(res.body.data.context).toMatchObject({
      plugin_name: 'demo-plugin', pageName: 'board', activated: true,
    });
    // Security headers: plugin html must not execute in this origin.
    expect(res.headers).toMatchObject({
      'x-content-type-options': 'nosniff',
      'content-security-policy': 'sandbox allow-scripts',
      'cache-control': 'private, no-store',
    });
  });

  it('chat view revision is content-derived: stable, then changes with html', async () => {
    const first = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'page:demo-plugin:board' },
    });
    const again = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'page:demo-plugin:board' },
    });
    expect(again.body.data.revision).toBe(first.body.data.revision);
    await fs.writeFile(
      path.join(root, 'plugins', 'demo-plugin', 'pages', 'board', 'index.html'),
      '<h1>board v2</h1>',
    );
    const changed = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'page:demo-plugin:board' },
    });
    expect(changed.body.data.html).toBe('<h1>board v2</h1>');
    expect(changed.body.data.revision).not.toBe(first.body.data.revision);
  });

  it('chat view snapshot marks a not-loaded plugin explicitly', async () => {
    const res = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: { rootDir: root, dataDir: path.join(root, 'data'), snapshots: () => [], viewActions },
      params: { view_id: 'page:demo-plugin:board' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.activated).toBe(false);
    expect(res.body.data.context.activated).toBe(false);
    expect(res.body.data.html).toBe('<h1>board</h1>');
  });

  it('chat view snapshot error paths: instance id, unknown plugin, empty set, traversal', async () => {
    const instance = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'view-1' },
    });
    expect(instance.status).toBe(404);
    expect(instance.body.data).toMatchObject({ code: 'VIEW_NOT_FOUND' });
    expect(instance.body.data.html).toBeUndefined();

    const noPlugin = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'page:nope:board' },
    });
    expect(noPlugin.status).toBe(404);
    expect(noPlugin.body.data.code).toBe('PLUGIN_NOT_FOUND');

    // Plugin with no declared views: real empty set, stated explicitly.
    const emptySet = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'page:bare-plugin:board' },
    });
    expect(emptySet.status).toBe(404);
    expect(emptySet.body.data).toMatchObject({ code: 'VIEW_NOT_FOUND', available: [] });

    const missing = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'page:demo-plugin:missing' },
    });
    expect(missing.status).toBe(404);
    expect(missing.body.data.available).toEqual(['board']);

    for (const bad of ['page:..:board', 'page:demo-plugin:..', 'page:demo-plugin', 'page::board']) {
      const res = await call('GET', '/api/v1/chat/views/{view_id}', {
        deps: deps(), params: { view_id: bad },
      });
      expect(res.status).toBe(400);
      expect(res.body.data.code).toBe('INVALID_VIEW_ID');
    }
  });

  it('chat view action without a registered handler is an explicit 409, no fake receipt', async () => {
    const snapshot = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'page:demo-plugin:board' },
    });
    const revision = snapshot.body.data.revision;

    const action = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board' },
      body: { action_id: 'click', interaction_id: 'i1', expected_revision: revision, data: {} },
    });
    expect(action.status).toBe(409);
    expect(action.body.data).toMatchObject({ code: 'CHAT_VIEW_ACTION_UNAVAILABLE' });
    expect(action.body.data.degraded).toBeUndefined();
    expect(action.body.error.code).toBe('CHAT_VIEW_ACTION_UNAVAILABLE');
    expect(action.body.snapshot).toEqual({ data: {}, revision });

    const outcome = await call('GET', '/api/v1/chat/views/{view_id}/actions/{interaction_id}', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board', interaction_id: 'i1' },
    });
    expect(outcome.status).toBe(404);
    expect(outcome.body.data.code).toBe('ACTION_OUTCOME_NOT_FOUND');
  });

  it('chat view action executes the handler, advances revision, outcome reads back', async () => {
    viewActions.register('demo-plugin', {
      name: 'board',
      onAction: ({ state, data, principal }) => ({
        data: {
          count: (typeof state.count === 'number' ? state.count : 0)
            + (typeof data.by === 'number' ? data.by : 1),
          actor: principal?.id,
        },
      }),
    }, { owner: Symbol('test') });

    const snapshot = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'page:demo-plugin:board' },
    });
    const revision = snapshot.body.data.revision;

    const action = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board' },
      principal: { id: 'admin-1', role: 'admin', enabled: true },
      body: { action_id: 'inc', interaction_id: 'i1', expected_revision: revision, data: { by: 3 } },
    });
    expect(action.status).toBe(200);
    expect(action.body.status).toBe('ok');
    expect(action.body.error).toBeNull();
    expect(action.body.snapshot).toEqual({
      data: { count: 3, actor: 'admin-1' }, revision: revision + 1,
    });
    expect(action.body.data.snapshot).toEqual(action.body.snapshot);

    // Snapshot now reflects the materialized instance state.
    const after = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'page:demo-plugin:board' },
    });
    expect(after.body.data.data).toEqual({ count: 3, actor: 'admin-1' });
    expect(after.body.data.revision).toBe(revision + 1);

    // Replay of the same interaction returns the receipt, no re-execute.
    const replay = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board' },
      body: { action_id: 'inc', interaction_id: 'i1', expected_revision: revision, data: { by: 3 } },
    });
    expect(replay.status).toBe(200);
    expect(replay.body.snapshot.revision).toBe(revision + 1);

    // Stale revision conflicts with the current snapshot.
    const conflict = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board' },
      body: { action_id: 'inc', interaction_id: 'i2', expected_revision: revision, data: {} },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.data.code).toBe('REVISION_CONFLICT');
    expect(conflict.body.snapshot.revision).toBe(revision + 1);

    // Outcome read returns the recorded receipt.
    const outcome = await call('GET', '/api/v1/chat/views/{view_id}/actions/{interaction_id}', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board', interaction_id: 'i1' },
    });
    expect(outcome.status).toBe(200);
    expect(outcome.body.snapshot).toEqual({
      data: { count: 3, actor: 'admin-1' }, revision: revision + 1,
    });
    expect(outcome.body.error).toBeNull();
  });

  it('minted instance snapshot + action by instance id; unknown instance 404', async () => {
    viewActions.register('demo-plugin', {
      name: 'board',
      onAction: ({ state }) => ({
        data: { count: (typeof state.count === 'number' ? state.count : 0) + 1 },
      }),
    }, { owner: Symbol('test') });
    const instance = await viewActions.createInstance({
      pluginId: 'demo-plugin', viewName: 'board', data: { count: 10 },
      creator: 'u1', sessionId: 's1',
    });

    const snapshot = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: instance.id },
    });
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.data).toMatchObject({
      id: instance.id, plugin_name: 'demo-plugin', name: 'board',
      html: '<h1>board</h1>', data: { count: 10 }, revision: 1,
    });
    expect(snapshot.body.data.context).toMatchObject({ creator: 'u1', session_id: 's1' });

    const action = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: instance.id },
      body: { action_id: 'inc', interaction_id: 'i9', expected_revision: 1, data: {} },
    });
    expect(action.status).toBe(200);
    expect(action.body.snapshot).toEqual({ data: { count: 11 }, revision: 2 });

    const unknown = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: 'view-nope' },
      body: { action_id: 'inc', interaction_id: 'i10', expected_revision: 1, data: {} },
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.data.code).toBe('VIEW_NOT_FOUND');

    const outcomeUnknown = await call('GET', '/api/v1/chat/views/{view_id}/actions/{interaction_id}', {
      deps: deps(),
      params: { view_id: 'view-nope', interaction_id: 'i9' },
    });
    expect(outcomeUnknown.status).toBe(404);
    expect(outcomeUnknown.body.data.code).toBe('VIEW_NOT_FOUND');
  });

  it('handler failure returns an error receipt; shape and size are validated', async () => {
    viewActions.register('demo-plugin', {
      name: 'board',
      onAction: () => { throw new Error('kaboom'); },
    }, { owner: Symbol('test') });
    const snapshot = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'page:demo-plugin:board' },
    });
    const revision = snapshot.body.data.revision;

    const action = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board' },
      body: { action_id: 'click', interaction_id: 'i1', expected_revision: revision, data: {} },
    });
    expect(action.status).toBe(200);
    expect(action.body.error).toEqual({ code: 'VIEW_ACTION_FAILED', message: 'kaboom' });
    expect(action.body.snapshot).toEqual({ data: {}, revision });

    const outcome = await call('GET', '/api/v1/chat/views/{view_id}/actions/{interaction_id}', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board', interaction_id: 'i1' },
    });
    expect(outcome.status).toBe(200);
    expect(outcome.body.error.code).toBe('VIEW_ACTION_FAILED');

    const badShape = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(), params: { view_id: 'page:demo-plugin:board' }, body: {},
    });
    expect(badShape.status).toBe(422);
    expect(badShape.body.data.code).toBe('INVALID_INPUT');

    const badData = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board' },
      body: { action_id: 'x', interaction_id: 'i2', expected_revision: revision, data: [1] },
    });
    expect(badData.status).toBe(422);

    const tooLarge = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board' },
      body: {
        action_id: 'x', interaction_id: 'i3', expected_revision: revision,
        data: { blob: 'x'.repeat(70 * 1024) },
      },
    });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.data.code).toBe('DATA_TOO_LARGE');
  });
});
