import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  buildPluginValidatePayload,
  classifyPluginInstallSource,
  parsePluginMarketResponse,
} from '../src/views/extension/pluginInstallSource.mjs';

test('GitHub shorthand, page, tree and ssh forms classify as github install', () => {
  assert.deepEqual(classifyPluginInstallSource('owner/repo'), {
    kind: 'github',
    error: '',
    payload: { repository: 'owner/repo' },
  });
  assert.deepEqual(
    classifyPluginInstallSource('https://github.com/owner/repo.git').payload,
    { repository: 'owner/repo' },
  );
  assert.deepEqual(
    classifyPluginInstallSource('https://github.com/owner/repo/tree/dev')
      .payload,
    { repository: 'owner/repo', ref: 'dev' },
  );
  assert.deepEqual(
    classifyPluginInstallSource('git@github.com:owner/repo.git').payload,
    { repository: 'owner/repo' },
  );
});

test('https zip URLs classify as url install, including GitHub release assets', () => {
  assert.deepEqual(
    classifyPluginInstallSource('https://example.com/plugins/demo.zip'),
    {
      kind: 'url',
      error: '',
      payload: { url: 'https://example.com/plugins/demo.zip' },
    },
  );
  assert.equal(
    classifyPluginInstallSource(
      'https://github.com/owner/repo/releases/download/v1/demo.zip',
    ).kind,
    'url',
  );
});

test('other https repository URLs classify as git clone install', () => {
  assert.deepEqual(
    classifyPluginInstallSource('https://gitlab.com/owner/repo.git'),
    {
      kind: 'git',
      error: '',
      payload: { repository: 'https://gitlab.com/owner/repo.git' },
    },
  );
});

test('unsupported locators are rejected with a reason, not sent onward', () => {
  assert.equal(classifyPluginInstallSource('').error, 'empty');
  assert.equal(
    classifyPluginInstallSource('http://example.com/demo.zip').error,
    'https-required',
  );
  assert.equal(
    classifyPluginInstallSource('git@gitlab.com:owner/repo.git').error,
    'unsupported',
  );
  assert.equal(
    classifyPluginInstallSource('https://user:secret@example.com/demo.zip')
      .error,
    'credentials',
  );
  assert.equal(
    classifyPluginInstallSource('https://github.com/owner/repo/blob/main/x')
      .error,
    'unsupported',
  );
});

test('validate payload exists for zip-based sources only', () => {
  assert.deepEqual(buildPluginValidatePayload('owner/repo'), {
    repository: 'owner/repo',
  });
  assert.deepEqual(
    buildPluginValidatePayload('https://example.com/demo.zip'),
    { url: 'https://example.com/demo.zip' },
  );
  // No validate endpoint for git clone: install directly, error surfaces
  // from the install call itself.
  assert.equal(
    buildPluginValidatePayload('https://gitlab.com/owner/repo.git'),
    null,
  );
});

test('market response parsing keeps the backend empty-set reason', () => {
  const parsed = parsePluginMarketResponse({
    status: 'ok',
    message: 'MohoBot has no compatible plugin market: ...',
    data: [],
  });
  assert.deepEqual(parsed.items, []);
  assert.match(parsed.message, /no compatible plugin market/);

  const withItems = parsePluginMarketResponse({
    status: 'ok',
    data: { plugins: [{ name: 'demo' }, null, 'junk'] },
  });
  assert.deepEqual(withItems.items, [{ name: 'demo' }]);
  assert.equal(withItems.message, '');
});

test('extension page exposes market and URL install entries wired to the API', () => {
  const page = readFileSync(
    new URL('../src/views/ExtensionPage.vue', import.meta.url),
    'utf8',
  );
  assert.match(page, /value="market"/);
  assert.match(page, /PluginMarketTab/);
  assert.match(page, /<v-tab value="url">/);
  assert.match(page, /v-model="extension_url"/);

  const marketTab = readFileSync(
    new URL('../src/views/extension/PluginMarketTab.vue', import.meta.url),
    'utf8',
  );
  // Empty market shows the backend reason, not fabricated catalogue entries.
  assert.match(marketTab, /marketState\.message/);
  assert.match(marketTab, /openInstallDialog\('url'\)/);

  const logic = readFileSync(
    new URL('../src/views/extension/useExtensionPage.js', import.meta.url),
    'utf8',
  );
  assert.match(logic, /pluginApi\.market\(\)/);
  assert.match(logic, /pluginApi\.installGithub\(/);
  assert.match(logic, /pluginApi\.installGit\(/);
  assert.match(logic, /pluginApi\.installUrl\(/);
  // The backend refuses a non-empty proxy; install payloads must not send one.
  assert.doesNotMatch(logic, /proxy: selectedInstallDownloadUrl/);
});
