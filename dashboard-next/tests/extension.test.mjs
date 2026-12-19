import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  BRIDGE_CHANNELS,
  bridgeThemeColors,
  buildBridgeApiPath,
  buildValidatePayload,
  checkVersionSupport,
  classifyInstallSource,
  compareVersions,
  filenameFromContentDisposition,
  groupPluginComponents,
  isBridgeChannel,
  mergeSkillPatch,
  normalizeBridgeEndpoint,
  normalizeSkills,
  parseMarketResponse,
  parseSseBlock,
  readPinnedPlugins,
  skillMatches,
  writePinnedPlugins,
} from '../src/views/extension/extensionLogic.mjs';
import { flattenRoutes, routeTable } from '../src/router/routeTable.mjs';

test('install source classification follows the backend contract', () => {
  assert.deepEqual(classifyInstallSource('owner/repo'), {
    kind: 'github',
    error: '',
    payload: { repository: 'owner/repo' },
  });
  assert.deepEqual(classifyInstallSource('git@github.com:owner/repo.git').payload, {
    repository: 'owner/repo',
  });
  assert.deepEqual(
    classifyInstallSource('https://github.com/owner/repo/tree/v1.2').payload,
    { repository: 'owner/repo', ref: 'v1.2' },
  );
  assert.equal(
    classifyInstallSource('https://example.com/plugin.zip').kind,
    'url',
  );
  assert.equal(
    classifyInstallSource('https://git.example.com/team/plugin.git').kind,
    'git',
  );
  assert.equal(classifyInstallSource('http://example.com/plugin.zip').error, 'https-required');
  assert.equal(
    classifyInstallSource('https://user:pass@example.com/plugin.zip').error,
    'credentials',
  );
  assert.equal(classifyInstallSource('https://github.com/owner/repo/releases').kind, null);
  assert.equal(classifyInstallSource('not a locator').kind, null);
  assert.equal(classifyInstallSource('').error, 'empty');
});

test('validate payload only exists for zip-based sources', () => {
  assert.deepEqual(buildValidatePayload('owner/repo'), { repository: 'owner/repo' });
  assert.deepEqual(buildValidatePayload('https://example.com/p.zip'), {
    url: 'https://example.com/p.zip',
  });
  assert.equal(buildValidatePayload('https://git.example.com/p.git'), null);
});

test('market response parsing keeps the backend message', () => {
  assert.deepEqual(parseMarketResponse({ data: [], message: 'no market' }), {
    items: [],
    message: 'no market',
  });
  assert.equal(
    parseMarketResponse({ data: { plugins: [{ name: 'a' }, null] } }).items.length,
    1,
  );
});

test('version compare and PEP440-style ranges', () => {
  assert.equal(compareVersions('1.2.0', '1.10.0'), -1);
  assert.equal(compareVersions('v2.0', '2.0.0'), 0);
  assert.equal(checkVersionSupport('>=1.0,<2.0', '1.5').supported, true);
  assert.equal(checkVersionSupport('>=2.0', '1.5').reason, 'out-of-range');
  assert.equal(checkVersionSupport('~=1.4.2', '1.4.9').supported, true);
  assert.equal(checkVersionSupport('~=1.4.2', '1.5.0').supported, false);
  assert.equal(checkVersionSupport('banana', '1.0').reason, 'invalid-spec');
  assert.equal(checkVersionSupport('', '1.0').checked, false);
});

test('skill normalization tolerates a missing scripts switch', () => {
  const [skill] = normalizeSkills([{ name: 'a', active: true }]);
  assert.equal(skill.enabled, true);
  assert.equal(skill.scripts_supported, false);
  assert.equal(skill.scripts_enabled, false);

  const [withScripts] = normalizeSkills({
    skills: [{ name: 'b', enabled: false, scripts_enabled: true }],
  });
  assert.equal(withScripts.scripts_supported, true);
  assert.equal(withScripts.scripts_enabled, true);

  assert.equal(skillMatches(skill, 'A'), true);
  assert.equal(skillMatches(skill, 'zzz'), false);
});

test('skill patch merge keeps optimistic scripts value when omitted', () => {
  const merged = mergeSkillPatch(
    { name: 'a', enabled: true },
    { name: 'a', enabled: true },
    { scripts_enabled: true },
  );
  assert.equal(merged.scripts_enabled, true);
  assert.equal(merged.scripts_supported, true);
});

test('pinned plugins migrate the legacy key and write both', () => {
  const store = new Map([['astrbot.pinnedExtensions', JSON.stringify(['x', 'y', 'x'])]]);
  const storage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
  };
  assert.deepEqual(readPinnedPlugins(storage), ['x', 'y']);
  writePinnedPlugins(['y'], storage);
  assert.equal(store.get('moa-pinned-extensions'), '["y"]');
  assert.equal(store.get('astrbot.pinnedExtensions'), '["y"]');
});

test('plugin components group by type with legacy handler labels', () => {
  const groups = groupPluginComponents({
    handlers: [
      { handler_name: 'cmd1', type: '指令' },
      { handler_name: 'tool1', event_type_h: '函数工具' },
      { handler_name: 'listen1', type: '事件监听器' },
    ],
  });
  assert.deepEqual(
    groups.map((group) => group.key),
    ['command', 'llm_tool', 'listener'],
  );
  const fromObject = groupPluginComponents({
    components: { page: [{ name: 'main' }], command: [{ name: 'hi' }] },
  });
  assert.deepEqual(
    fromObject.map((group) => group.key),
    ['page', 'command'],
  );
});

test('bridge channels keep legacy + moa dual compat', () => {
  assert.deepEqual(BRIDGE_CHANNELS, ['astrbot-plugin-page', 'moa-plugin-page']);
  assert.equal(isBridgeChannel('astrbot-plugin-page'), true);
  assert.equal(isBridgeChannel('moa-plugin-page'), true);
  assert.equal(isBridgeChannel('other'), false);
});

test('bridge endpoint validation rejects escapes', () => {
  assert.equal(normalizeBridgeEndpoint('/status'), 'status');
  assert.equal(normalizeBridgeEndpoint('a b/c'), 'a%20b/c');
  assert.throws(() => normalizeBridgeEndpoint('../secret'));
  assert.throws(() => normalizeBridgeEndpoint('https://evil.example/x'));
  assert.throws(() => normalizeBridgeEndpoint('a?b=1'));
  assert.throws(() => normalizeBridgeEndpoint(''));
  assert.equal(
    buildBridgeApiPath('my plugin', 'status'),
    '/api/v1/plugins/extensions/my%20plugin/status',
  );
});

test('SSE block parsing handles event/data/id and comments', () => {
  const parsed = parseSseBlock(': ping\nevent: update\nid: 42\ndata: {"a":\ndata: 1}');
  assert.equal(parsed.eventType, 'update');
  assert.equal(parsed.lastEventId, '42');
  assert.equal(parsed.data, '{"a":\n1}');
  assert.equal(parsed.hasData, true);
  assert.equal(parseSseBlock(': only a comment').hasData, false);
});

test('bridge theme colors map moa tokens with legacy aliases', () => {
  const vars = {
    '--moa-color-primary': '#6750a4',
    '--moa-color-on-surface': '#1d1b20',
    '--moa-color-surface': '#fef7ff',
    '--moa-color-surface-container-high': '#ece6f0',
  };
  const colors = bridgeThemeColors((name) => vars[name] || '');
  assert.equal(colors.primary, '#6750a4');
  assert.equal(colors.text, '#1d1b20');
  assert.equal(colors.background, '#fef7ff');
  assert.equal(colors.surfaceContainerHigh, '#ece6f0');
});

test('content-disposition filename parsing', () => {
  assert.equal(
    filenameFromContentDisposition('attachment; filename="a b.txt"'),
    'a b.txt',
  );
  assert.equal(
    filenameFromContentDisposition("attachment; filename*=UTF-8''%E4%B8%AD.txt"),
    '中.txt',
  );
  assert.equal(filenameFromContentDisposition(''), 'download.bin');
});

test('guest bridge SDK exposes legacy + moa globals and CSS vars', () => {
  const sdk = readFileSync(
    new URL('../public/plugin_page_bridge.js', import.meta.url),
    'utf8',
  );
  for (const name of [
    'AstrBotPluginView',
    'AstrBotPluginPage',
    'MoaPluginView',
    'MoaPluginPage',
    'astrbot-plugin-page',
    'moa-plugin-page',
    '--astrbot-color-',
    '--moa-color-',
    'apiGet',
    'apiPost',
    'uploadFile',
    'downloadFile',
    'subscribeSSE',
    'subscribeSse',
  ]) {
    assert.ok(sdk.includes(name), `SDK missing ${name}`);
  }
});

test('P4 routes are real components, not stubs', () => {
  const flat = flattenRoutes(routeTable);
  const byName = new Map(flat.filter((r) => r.name).map((r) => [r.name, r]));
  assert.equal(byName.get('Extensions').component, 'extensionPlugins');
  assert.equal(byName.get('ExtensionMcp').component, 'extensionMcp');
  assert.equal(byName.get('ExtensionSkills').component, 'extensionSkills');
  assert.equal(byName.get('ExtensionComponents').component, 'extensionComponents');
  assert.equal(byName.get('ExtensionDetails').component, 'extensionPluginDetail');
  assert.equal(byName.get('PluginView').component, 'pluginView');
  const workspace = flat.find((r) => r.path === '/extension');
  assert.equal(workspace.component, 'extensionWorkspace');
});
