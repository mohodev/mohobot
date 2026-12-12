import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOGIN_ROUTE,
  POST_LOGIN_ROUTE,
  SETUP_ROUTE,
  attemptMasterTokenCopy,
  hasPendingMasterToken,
  masterTokenGateBlocks,
} from '../src/utils/authFlow.mjs';

const dashboardRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => readFileSync(join(dashboardRoot, rel), 'utf8');

const PANEL = 'src/views/authentication/authForms/AuthSetupMasterToken.vue';
const SETUP_PAGE = 'src/views/authentication/auth/SetupPage.vue';
const STORE = 'src/stores/auth.ts';
const ROUTER = 'src/router/index.ts';

test('pending master token is detected only for a non-empty string', () => {
  assert.equal(hasPendingMasterToken('moho_secret'), true);
  assert.equal(hasPendingMasterToken(''), false);
  assert.equal(hasPendingMasterToken(null), false);
  assert.equal(hasPendingMasterToken(undefined), false);
  assert.equal(hasPendingMasterToken(42), false);
});

test('master token gate blocks leaving setup until acknowledged', () => {
  // Pending token: every destination except the setup page itself blocks,
  // including the landing page and login.
  assert.equal(masterTokenGateBlocks(POST_LOGIN_ROUTE, 'moho_secret'), true);
  assert.equal(masterTokenGateBlocks(LOGIN_ROUTE, 'moho_secret'), true);
  assert.equal(masterTokenGateBlocks('/chat', 'moho_secret'), true);
  assert.equal(masterTokenGateBlocks(SETUP_ROUTE, 'moho_secret'), false);
  // No pending token (login flow, or after acknowledge/discard): no block.
  assert.equal(masterTokenGateBlocks(POST_LOGIN_ROUTE, ''), false);
  assert.equal(masterTokenGateBlocks(LOGIN_ROUTE, null), false);
  assert.equal(masterTokenGateBlocks(SETUP_ROUTE, ''), false);
  // The router guard enforces the gate before the first-run redirect, so
  // an initialized deployment cannot bounce the panel to login either.
  const router = read(ROUTER);
  const gate = router.indexOf('masterTokenGateBlocks(to.path, auth.masterToken)');
  const setupRedirect = router.indexOf('setupRedirectFor(');
  assert.ok(gate !== -1 && setupRedirect !== -1 && gate < setupRedirect);
  assert.ok(router.includes('return next(false)'));
});

test('copy succeeds via the clipboard writer and degrades to manual', async () => {
  const seen = [];
  assert.equal(
    await attemptMasterTokenCopy('moho_secret', async (text) => {
      seen.push(text);
      return true;
    }),
    'copied',
  );
  assert.deepEqual(seen, ['moho_secret']);
  // Writer resolving false (clipboard helper fallback failed) -> manual.
  assert.equal(
    await attemptMasterTokenCopy('moho_secret', async () => false),
    'manual',
  );
  // Writer rejecting (clipboard API denied / non-secure context) -> manual.
  assert.equal(
    await attemptMasterTokenCopy('moho_secret', async () => {
      throw new Error('denied');
    }),
    'manual',
  );
  // No writer at all -> manual, and an empty token never reaches a writer.
  assert.equal(await attemptMasterTokenCopy('moho_secret', null), 'manual');
  let called = false;
  assert.equal(
    await attemptMasterTokenCopy('', async () => {
      called = true;
      return true;
    }),
    'manual',
  );
  assert.equal(called, false);
});

test('master token stays in memory only: never stored, never in the URL', () => {
  const store = read(STORE);
  // No storage write may carry the master token (session token/user only).
  assert.ok(
    !/(localStorage|sessionStorage)\.setItem\([^)]*masterToken/.test(store),
    'masterToken must not be written to web storage',
  );
  assert.ok(!/MASTER_TOKEN.*(KEY|STORAGE)/.test(store));
  const panel = read(PANEL);
  assert.ok(!panel.includes('localStorage'), 'panel must not persist the token');
  assert.ok(!panel.includes('sessionStorage'), 'panel must not persist the token');
  // Token must not travel in a route/query/hash.
  for (const [name, source] of [
    ['store', store],
    ['panel', panel],
    ['router', read(ROUTER)],
    ['setup page', read(SETUP_PAGE)],
  ]) {
    assert.ok(
      !/masterToken[^\n]*(query|fullPath|location\.href|location\.hash)/.test(source),
      `${name} must not put masterToken in the URL`,
    );
    assert.ok(!source.includes('?masterToken'), `${name} must not put masterToken in the URL`);
  }
  // In-memory state is cleared on acknowledge, discard and session clear.
  assert.ok(store.includes('acknowledgeMasterToken()'));
  assert.ok(store.includes('discardMasterToken()'));
  const clearBody = store.slice(store.indexOf('clearLocalSession()'));
  assert.ok(clearBody.includes("this.masterToken = '';"));
  // Leaving the panel drops the token; refresh/close warns first.
  assert.ok(panel.includes('onBeforeUnmount'));
  assert.ok(panel.includes('authStore.discardMasterToken()'));
  assert.ok(panel.includes("'beforeunload'"));
});

test('setup defers navigation until the token is acknowledged', () => {
  const store = read(STORE);
  const finish = store.slice(
    store.indexOf('async finishAuthenticatedSession'),
    store.indexOf('navigateAfterAuth() {'),
  );
  // Token is captured in memory before session storage is touched, so a
  // storage failure cannot swallow the one-time display.
  const capture = finish.indexOf('this.masterToken =');
  const storage = finish.indexOf('sessionStorage.setItem');
  assert.ok(capture !== -1 && storage !== -1 && capture < storage);
  // With a pending token, finish returns without navigating; the landing
  // navigation is deferred to acknowledge (which clears, then navigates).
  const gate = finish.indexOf('hasPendingMasterToken(this.masterToken)');
  const navigate = finish.indexOf('this.navigateAfterAuth()');
  assert.ok(gate !== -1 && navigate !== -1 && gate < navigate);
  assert.ok(finish.includes('setupInitialized = true'), 'hot-swap cache must stay');
  const acknowledge = store.slice(
    store.indexOf('acknowledgeMasterToken() {'),
    store.indexOf('discardMasterToken() {'),
  );
  const clear = acknowledge.indexOf("this.masterToken = '';");
  const go = acknowledge.indexOf('this.navigateAfterAuth()');
  assert.ok(clear !== -1 && go !== -1 && clear < go);
  // Landing target still honors returnUrl and defaults to /welcome.
  const nav = store.slice(store.indexOf('navigateAfterAuth() {'));
  assert.ok(nav.includes('safeReturnUrl(this.returnUrl) ?? POST_LOGIN_ROUTE'));
});

test('setup page swaps the form for the one-time token panel', () => {
  const page = read(SETUP_PAGE);
  assert.ok(page.includes('AuthSetupMasterToken'));
  assert.ok(page.includes('hasPendingMasterToken(authStore.masterToken)'));
  assert.ok(page.includes('<AuthSetupMasterToken v-if="showMasterToken" />'));
  assert.ok(page.includes('<AuthSetup v-else />'));
  // Mounting with a pending token must not bounce to login (initialized).
  const mounted = page.slice(page.indexOf('onMounted'));
  const pendingCheck = mounted.indexOf('if (showMasterToken.value)');
  const redirectCheck = mounted.indexOf('setupRedirectFor(');
  assert.ok(pendingCheck !== -1 && redirectCheck !== -1 && pendingCheck < redirectCheck);
  // Panel: readonly selectable field, copy with manual fallback, and a
  // save-confirmation checkbox gating the continue button.
  const panel = read(PANEL);
  assert.ok(panel.includes(':value="authStore.masterToken"'));
  assert.ok(panel.includes('readonly'));
  assert.ok(panel.includes('attemptMasterTokenCopy'));
  assert.ok(panel.includes('copyToClipboard'));
  assert.ok(panel.includes("copyState.value === 'manual'"));
  assert.ok(panel.includes('selectToken()'), 'copy failure selects for manual copy');
  assert.ok(panel.includes('v-checkbox'));
  assert.ok(panel.includes(':disabled="!acknowledged || confirming"'));
  assert.ok(panel.includes('authStore.acknowledgeMasterToken()'));
  for (const key of [
    'setup.masterToken.warning',
    'setup.masterToken.label',
    'setup.masterToken.copy',
    'setup.masterToken.copied',
    'setup.masterToken.copyFailed',
    'setup.masterToken.resetHint',
    'setup.masterToken.acknowledge',
    'setup.masterToken.continue',
  ]) {
    assert.ok(panel.includes(`t('${key}')`), `panel missing i18n ${key}`);
  }
  assert.ok(page.includes("t('setup.masterToken.title')"));
  assert.ok(page.includes("t('setup.masterToken.subtitle')"));
});

test('master token copy is translated in every locale', () => {
  const locales = ['zh-CN', 'en-US', 'ja-JP', 'ru-RU'];
  const keys = [
    'title',
    'subtitle',
    'warning',
    'label',
    'copy',
    'copied',
    'copyFailed',
    'resetHint',
    'acknowledge',
    'continue',
  ];
  for (const locale of locales) {
    const auth = JSON.parse(read(`src/i18n/locales/${locale}/features/auth.json`));
    const masterToken = auth.setup?.masterToken;
    assert.ok(masterToken, `${locale} missing setup.masterToken`);
    assert.deepEqual(Object.keys(masterToken).sort(), [...keys].sort(), locale);
    for (const key of keys) {
      assert.equal(typeof masterToken[key], 'string', `${locale}.${key}`);
      assert.ok(masterToken[key].length > 0, `${locale}.${key} empty`);
    }
    // Reset path via server config is explained in every language.
    assert.ok(masterToken.resetHint.includes('MOHO_ADMIN_TOKEN'), locale);
    assert.ok(masterToken.resetHint.includes('.env.local'), locale);
  }
});
