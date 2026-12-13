import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('every /api/v1/moho route has a dashboard caller (docs/MOHO_WEBUI.md)', () => {
  const backend = fs.readFileSync(path.join(root, 'src/admin/v1/domains/moho.ts'), 'utf8');
  const routes = [...backend.matchAll(/method: '(\w+)', path: '([^']+)'/g)]
    .map((m) => [m[1], m[2]]);
  assert.equal(routes.length, 75);
  // Exact method+path check against the moho v1 client: template-literal
  // calls (`/api/v1/moho/bots/${enc(...)}/gateway`) normalize to {param}.
  const client = fs.readFileSync(path.join(root, 'dashboard/src/api/moho-v1.ts'), 'utf8');
  const called = new Set();
  for (const m of client.matchAll(/call\(\s*'(\w+)',\s*(?:'([^']+)'|`([^`]+)`)/g)) {
    const p = (m[2] ?? m[3]).replace(/\$\{[^}]+\}/g, '{param}');
    called.add(`${m[1]} ${p}`);
  }
  const missing = routes.filter(([method, p]) =>
    !called.has(`${method} ${p.replace(/\{[^}]+\}/g, '{param}')}`));
  assert.deepEqual(missing, []);
});

test('MohoBot hub is routed and in the sidebar MohoBot group', () => {
  const routes = fs.readFileSync(path.join(root, 'dashboard/src/router/MainRoutes.ts'), 'utf8');
  assert.match(routes, /name: 'MohoHub',\s+path: '\/moho'/);
  const sidebar = fs.readFileSync(
    path.join(root, 'dashboard/src/layouts/full/vertical-sidebar/sidebarItem.ts'), 'utf8');
  assert.match(sidebar, /groups\.moho/);
  assert.match(sidebar, /to: '\/moho'/);
  assert.match(sidebar, /to: '\/bots'/);
  assert.match(sidebar, /to: '\/models'/);
});

test('feature toggles cover the default-off moho features', () => {
  const page = fs.readFileSync(
    path.join(root, 'dashboard/src/views/moho/hub/FeatureToggles.vue'), 'utf8');
  for (const key of ['emotion', 'songs', 'messagePlanner', 'useDecisionProvider',
    'proactiveParticipation', 'talkGovernor', 'jargonMemory', 'personaAb',
    'presence', 'adminPersona', 'knowledge', 'skills', 'media']) {
    assert.ok(page.includes(`key: '${key}'`), key);
  }
});
