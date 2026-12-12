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

  it('registers workbench as real and chat view cards as degraded', () => {
    const table = (routes as unknown as Rec[]).map(
      (r) => `${r.method} ${r.path} ${r.permission} ${r.risk} ${r.confirmation} ${r.status}`,
    ).sort();
    expect(table).toEqual([
      'GET /api/v1/chat/views/{view_id} chat.read read false degraded',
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

  it('chat view card routes are explicit degraded errors, never fake snapshots', async () => {
    const get = await call('GET', '/api/v1/chat/views/{view_id}', {
      deps: deps(), params: { view_id: 'view-1' },
    });
    expect(get.status).toBe(409);
    expect(get.body.status).toBe('error');
    expect(get.body.data).toMatchObject({ degraded: true, code: 'CHAT_VIEW_UNAVAILABLE' });
    expect(get.body.data.html).toBeUndefined();

    const action = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(),
      params: { view_id: 'view-1' },
      body: { action_id: 'click', interaction_id: 'i1', expected_revision: 1, data: {} },
    });
    expect(action.status).toBe(409);
    expect(action.body.data.error.code).toBe('CHAT_VIEW_UNAVAILABLE');

    const badShape = await call('POST', '/api/v1/chat/views/{view_id}/actions', {
      deps: deps(), params: { view_id: 'view-1' }, body: {},
    });
    expect(badShape.status).toBe(422);

    const outcome = await call('GET', '/api/v1/chat/views/{view_id}/actions/{interaction_id}', {
      deps: deps(), params: { view_id: 'view-1', interaction_id: 'i1' },
    });
    expect(outcome.status).toBe(409);
    expect(outcome.body.data.degraded).toBe(true);
  });
});
