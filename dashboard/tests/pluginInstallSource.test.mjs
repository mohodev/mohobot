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

test('extension page exposes URL install entries wired to the API', () => {
  const page = readFileSync(
    new URL('../src/views/ExtensionPage.vue', import.meta.url),
    'utf8',
  );
  assert.match(page, /value="market"/);
  assert.match(page, /PluginMarketTab/);
  assert.match(page, /<v-tab value="url">/);
  assert.match(page, /v-model="extension_url"/);
  // Install dialog states up front that only Node plugins are supported.
  assert.match(page, /dialogs\.install\.nodeOnlyNotice/);

  const logic = readFileSync(
    new URL('../src/views/extension/useExtensionPage.js', import.meta.url),
    'utf8',
  );
  assert.match(logic, /pluginApi\.installGithub\(/);
  assert.match(logic, /pluginApi\.installGit\(/);
  assert.match(logic, /pluginApi\.installUrl\(/);
  // The backend refuses a non-empty proxy; install payloads must not send one.
  assert.doesNotMatch(logic, /proxy: selectedInstallDownloadUrl/);
});

test('market tab explains AstrBot Python incompatibility, no fake catalogue', () => {
  const marketTab = readFileSync(
    new URL('../src/views/extension/PluginMarketTab.vue', import.meta.url),
    'utf8',
  );
  // Honest explanation + pointers to the Node install paths that work.
  assert.match(marketTab, /market\.incompatibleTitle/);
  assert.match(marketTab, /market\.incompatibleBody/);
  assert.match(marketTab, /market\.incompatibleHint/);
  assert.match(marketTab, /openInstallDialog\('file'\)/);
  assert.match(marketTab, /openInstallDialog\('url'\)/);
  // No search/refresh/cards/install-from-market pretending the AstrBot
  // Python market is installable here, and no "empty for now" framing.
  assert.doesNotMatch(
    marketTab,
    /handleInstallPlugin|marketSearch|refreshPluginMarket|filteredMarketPlugins|marketState|emptyTitle|emptyHint/,
  );

  for (const locale of ['zh-CN', 'en-US', 'ja-JP', 'ru-RU']) {
    const messages = JSON.parse(
      readFileSync(
        new URL(
          `../src/i18n/locales/${locale}/features/extension.json`,
          import.meta.url,
        ),
        'utf8',
      ),
    );
    assert.match(messages.market.incompatibleTitle, /AstrBot/);
    assert.match(messages.market.incompatibleTitle, /MohoBot/);
    assert.match(messages.market.incompatibleBody, /Python/);
    assert.match(messages.market.incompatibleBody, /Node/);
    assert.match(messages.market.incompatibleBody, /plugin\.json/);
    assert.match(messages.dialogs.install.nodeOnlyNotice, /Python/);
    assert.match(messages.dialogs.install.nodeOnlyNotice, /Node/);
    assert.match(messages.messages.supportedFormats, /Node/);
    assert.equal(messages.market.emptyTitle, undefined);
    assert.equal(messages.market.emptyHint, undefined);
  }
});

test('Python plugin rejection reason stays visible in the install dialog', () => {
  const page = readFileSync(
    new URL('../src/views/ExtensionPage.vue', import.meta.url),
    'utf8',
  );
  // Persistent error alert bound to installError (both file and URL tabs),
  // plus the validate/repo pre-check alert for zip-based sources.
  assert.match(page, /v-if="installError"/);
  assert.match(page, /\{\{ installError \}\}/);
  assert.match(page, /installUrlValidation\.message/);

  const logic = readFileSync(
    new URL('../src/views/extension/useExtensionPage.js', import.meta.url),
    'utf8',
  );
  // Backend rejection message (e.g. AstrBot Python incompatibility from
  // manifest validation) is kept verbatim, not replaced by a generic one.
  assert.match(logic, /installError\.value = resData\.message/);
  assert.match(logic, /installError\.value = message/);
  assert.match(logic, /installError\.value = ""/);
});
