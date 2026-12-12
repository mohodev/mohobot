import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './chat-views.js';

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

  beforeEach(async () => {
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
      snapshots: () => [{
        id: 'main', running: true,
        plugins: [{ id: 'demo-plugin', state: 'loaded', errors: 0 }],
      }],
    };
  }

  it('registers workbench + chat view snapshot as real, actions degraded', () => {
    const table = (routes as unknown as Rec[]).map(
      (r) => `${r.method} ${r.path} ${r.permission} ${r.risk} ${r.confirmation} ${r.status}`,
    ).sort();
    expect(table).toEqual([
      'GET /api/v1/chat/views/{view_id} chat.read read false real',
      'GET /api/v1/chat/views/{view_id}/actions/{interaction_id} chat.read read false degraded',
      'GET /api/v1/chat/workbench/views chat.read read false real',
      'GET /api/v1/chat/workbench/views/{plugin_name}/{view_name} chat.read read false real',
      'POST /api/v1/chat/views/{view_id}/actions chat.write impact true degraded',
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
      deps: { rootDir: root, dataDir: path.join(root, 'data'), snapshots: () => [] },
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

  it('chat view actions stay explicit degraded errors, never fake receipts', async () => {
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
    expect(action.body.data).toMatchObject({
      degraded: true, code: 'CHAT_VIEW_ACTION_UNAVAILABLE',
    });
    expect(action.body.error.code).toBe('CHAT_VIEW_ACTION_UNAVAILABLE');
    expect(action.body.snapshot).toEqual({ data: {}, revision });

    const conflict = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board' },
      body: { action_id: 'click', interaction_id: 'i2', expected_revision: revision + 1, data: {} },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.data.code).toBe('REVISION_CONFLICT');
    expect(conflict.body.snapshot).toEqual({ data: {}, revision });

    const unknown = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: 'view-1' },
      body: { action_id: 'click', interaction_id: 'i3', expected_revision: 1, data: {} },
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.data).toMatchObject({ degraded: true, code: 'VIEW_NOT_FOUND' });

    const badShape = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(), params: { view_id: 'page:demo-plugin:board' }, body: {},
    });
    expect(badShape.status).toBe(422);
    expect(badShape.body.data.code).toBe('INVALID_INPUT');

    const outcome = await call('GET', '/api/v1/chat/views/{view_id}/actions/{interaction_id}', {
      deps: deps(),
      params: { view_id: 'page:demo-plugin:board', interaction_id: 'i1' },
    });
    expect(outcome.status).toBe(409);
    expect(outcome.body.data).toMatchObject({
      degraded: true, code: 'CHAT_VIEW_ACTION_UNAVAILABLE',
    });

    const outcomeUnknown = await call('GET', '/api/v1/chat/views/{view_id}/actions/{interaction_id}', {
      deps: deps(), params: { view_id: 'view-1', interaction_id: 'i1' },
    });
    expect(outcomeUnknown.status).toBe(404);
    expect(outcomeUnknown.body.data.code).toBe('VIEW_NOT_FOUND');
  });
});
