import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flattenRoutes, routeTable } from '../src/router/routeTable.mjs';

// Expected coverage: old dashboard MainRoutes/AuthRoutes/ChatBoxRoutes,
// item for item (FRONTEND_INVENTORY.md §2). Page bodies are stubs until
// P2-P8, but every route/redirect/404 must already resolve.
const EXPECTED_NAMED = {
  MainPage: '/',
  Welcome: '/welcome',
  Extensions: '/extension/plugins',
  ExtensionMcp: '/extension/mcp',
  ExtensionSkills: '/extension/skills',
  ExtensionComponents: '/extension/components',
  ExtensionDetails: '/extension/plugins/:pluginId',
  Platforms: '/platforms',
  Providers: '/providers',
  Configs: '/config',
  SessionManagement: '/session-management',
  Persona: '/persona',
  PersonaList: '/persona',
  PersonaWorld: '/persona/world',
  PersonaDevice: '/persona/device',
  PersonaAffinity: '/persona/affinity',
  PersonaMemory: '/persona/memory',
  PersonaJargon: '/persona/jargon',
  Data: '/data',
  DataStatistics: '/data/statistics',
  Conversation: '/data/conversations',
  Console: '/data/logs',
  DataSessions: '/data/sessions',
  DataTrace: '/data/trace',
  CronJobs: '/cron',
  MohoTasks: '/tasks',
  Subagents: '/subagents',
  MohoHub: '/moho',
  MohoBots: '/bots',
  MohoModels: '/models',
  NativeKnowledgeBase: '/knowledge-base',
  NativeKBList: '/knowledge-base',
  NativeKBDetail: '/knowledge-base/:kbId',
  NativeDocumentDetail: '/knowledge-base/:kbId/document/:docId',
  Chat: '/chat',
  ChatDetail: '/chat/:conversationId',
  Settings: '/settings',
  PluginView: '/plugin-view/:pluginId/:viewName',
  NotFound: '/:pathMatch(.*)*',
  Login: '/auth/login',
  Setup: '/auth/setup',
  ChatBox: '/chatbox',
  ChatBoxDetail: '/chatbox/:conversationId',
};

const EXPECTED_REDIRECT_PATHS = [
  '/main',
  '/extension',
  '/extension/:pluginId',
  '/normal',
  '/system',
  '/conversation',
  '/console',
  '/cron',
  '/world',
  '/device',
  '/affinity',
  '/memory',
  '/jargon',
  '/sessions',
  '/users',
  '/debug',
  '/health',
  '/persona',
  '/data',
];

test('route table covers every legacy named route', () => {
  const flat = flattenRoutes(routeTable);
  const byName = new Map(flat.filter((r) => r.name).map((r) => [r.name, r]));
  for (const [name, path] of Object.entries(EXPECTED_NAMED)) {
    assert.ok(byName.has(name), `missing route ${name}`);
    assert.equal(byName.get(name).path, path, name);
  }
  assert.equal(byName.size, Object.keys(EXPECTED_NAMED).length);
});

test('every legacy redirect is present', () => {
  const flat = flattenRoutes(routeTable);
  const redirectPaths = flat.filter((r) => r.redirect).map((r) => r.path);
  for (const path of EXPECTED_REDIRECT_PATHS) {
    assert.ok(redirectPaths.includes(path), `missing redirect ${path}`);
  }
});

test('stub pages carry a phase and title key; auth pages are real', () => {
  const flat = flattenRoutes(routeTable);
  for (const route of flat) {
    if (route.component === 'stub') {
      assert.match(route.phase, /^P[2-8]$/, route.path);
      assert.ok(route.titleKey, route.path);
    }
  }
  const byName = new Map(flat.filter((r) => r.name).map((r) => [r.name, r]));
  assert.equal(byName.get('Login').component, 'login');
  assert.equal(byName.get('Setup').component, 'setup');
  assert.equal(byName.get('NotFound').component, 'notFound');
});

test('main tree requires auth, auth tree does not', () => {
  const [main, auth] = routeTable;
  assert.equal(main.meta.requiresAuth, true);
  assert.equal(auth.meta.requiresAuth, false);
  // Catch-all stays last inside the main tree (inherits requiresAuth).
  const last = main.children.at(-1);
  assert.equal(last.name, 'NotFound');
});
