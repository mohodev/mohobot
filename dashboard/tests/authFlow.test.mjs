import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUTH_CHALLENGE_PATHS,
  LOGIN_ROUTE,
  POST_LOGIN_ROUTE,
  SETUP_ROUTE,
  SETUP_STATUS_PATH,
  accountUpdateOutcome,
  totpLoginOutcome,
  parseSetupStatus,
  safeReturnUrl,
  setupRedirectFor,
} from '../src/utils/authFlow.mjs';

const dashboardRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => readFileSync(join(dashboardRoot, rel), 'utf8');

function walkSources(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== 'generated') out.push(...walkSources(path));
    } else if (/\.(ts|vue|mjs)$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

test('setup-status uses the v1 endpoint and parses the envelope', () => {
  assert.equal(SETUP_STATUS_PATH, '/api/v1/auth/setup-status');
  assert.deepEqual(
    parseSetupStatus({
      status: 'ok',
      data: { initialized: false, setup_required: true, users: 0 },
    }),
    { initialized: false, setupRequired: true, users: 0 },
  );
  assert.deepEqual(
    parseSetupStatus({
      status: 'ok',
      data: { initialized: true, setup_required: false, users: 2 },
    }),
    { initialized: true, setupRequired: false, users: 2 },
  );
  // setup_required alone is enough; garbage stays unknown, never "false".
  assert.equal(parseSetupStatus({ data: { setup_required: true } }).initialized, false);
  assert.equal(parseSetupStatus(null).initialized, null);
  assert.equal(parseSetupStatus({ status: 'error' }).initialized, null);
  assert.equal(parseSetupStatus(undefined).setupRequired, null);
});

test('login/setup pages no longer call the legacy setup status endpoint', () => {
  for (const page of [
    'src/views/authentication/auth/LoginPage.vue',
    'src/views/authentication/auth/SetupPage.vue',
  ]) {
    const source = read(page);
    assert.ok(!source.includes('/api/setup/status'), `${page} still uses legacy endpoint`);
    assert.ok(source.includes('refreshSetupInitialized'), `${page} must use the v1-backed store check`);
  }
  const store = read('src/stores/auth.ts');
  assert.ok(store.includes('SETUP_STATUS_PATH'));
  assert.ok(!store.includes("'/api/setup/status'"));
  const http = read('src/api/http.ts');
  assert.ok(!http.includes("'/api/setup/status'"), 'http interceptor must not exempt the dead legacy path');
});

test('post-login landing route exists and matches the sidebar first entry', () => {
  assert.equal(POST_LOGIN_ROUTE, '/welcome');
  const mainRoutes = read('src/router/MainRoutes.ts');
  assert.ok(mainRoutes.includes(`path: '${POST_LOGIN_ROUTE}'`), 'landing route missing from MainRoutes');
  const sidebar = read('src/layouts/full/vertical-sidebar/sidebarItem.ts');
  const firstTo = sidebar.match(/to:\s*'([^']+)'/)?.[1];
  assert.equal(firstTo, POST_LOGIN_ROUTE, 'landing page must match sidebar first item');
  // The dead AstrBot-era target must not survive anywhere in dashboard src.
  for (const file of walkSources(join(dashboardRoot, 'src'))) {
    const source = readFileSync(file, 'utf8');
    assert.ok(
      !source.includes("'/dashboard/default'") &&
        !source.includes('"/dashboard/default"'),
      `${file} still redirects to /dashboard/default`,
    );
  }
  assert.ok(read('src/stores/auth.ts').includes('POST_LOGIN_ROUTE'));
  assert.ok(read('src/views/authentication/auth/LoginPage.vue').includes('POST_LOGIN_ROUTE'));
});

test('first-run setup gating: uninitialized goes to setup from anywhere', () => {
  assert.equal(setupRedirectFor('/welcome', false), SETUP_ROUTE);
  assert.equal(setupRedirectFor(LOGIN_ROUTE, false), SETUP_ROUTE);
  assert.equal(setupRedirectFor('/chat', false), SETUP_ROUTE);
  assert.equal(setupRedirectFor(SETUP_ROUTE, false), null);
  assert.equal(setupRedirectFor(SETUP_ROUTE, true), LOGIN_ROUTE);
  assert.equal(setupRedirectFor('/welcome', true), null);
  assert.equal(setupRedirectFor(LOGIN_ROUTE, true), null);
  // Unknown status never bounces the user.
  assert.equal(setupRedirectFor('/welcome', null), null);
  assert.equal(setupRedirectFor(SETUP_ROUTE, null), null);
  // The router guard is what enforces this for arbitrary pages.
  const router = read('src/router/index.ts');
  assert.ok(router.includes('setupRedirectFor'));
  assert.ok(router.includes('refreshSetupInitialized'));
});

test('safeReturnUrl only honors in-app non-auth paths', () => {
  assert.equal(safeReturnUrl('/chat/abc?x=1'), '/chat/abc?x=1');
  assert.equal(safeReturnUrl('/welcome'), '/welcome');
  assert.equal(safeReturnUrl(null), null);
  assert.equal(safeReturnUrl(''), null);
  assert.equal(safeReturnUrl('https://example.com'), null);
  assert.equal(safeReturnUrl('//example.com'), null);
  assert.equal(safeReturnUrl('/auth/login'), null);
  assert.equal(safeReturnUrl('/auth/setup?x=1'), null);
});

test('account update requires_relogin is detected from the envelope', () => {
  assert.deepEqual(
    accountUpdateOutcome({
      status: 'ok',
      data: { password_changed: true, username_changed: false, requires_relogin: true },
    }),
    { requiresRelogin: true, passwordChanged: true, usernameChanged: false },
  );
  assert.equal(accountUpdateOutcome({ status: 'ok', data: {} }).requiresRelogin, false);
  assert.equal(accountUpdateOutcome(null).requiresRelogin, false);
  // The account dialog must act on it: clear session + back to login with notice.
  const header = read('src/layouts/full/vertical-header/VerticalHeader.vue');
  assert.ok(header.includes('accountUpdateOutcome'));
  assert.ok(header.includes('forceRelogin'));
  const store = read('src/stores/auth.ts');
  assert.ok(store.includes('forceRelogin'));
  assert.ok(store.includes("reason: 'relogin'"));
  assert.ok(read('src/views/authentication/auth/LoginPage.vue').includes('reloginNotice'));
});

test('TOTP login outcome drives the second-factor stage', () => {
  const prompt = {
    status: 'error',
    message: 'totp_required',
    data: { totp_required: true, two_factor_required: true, supported: true, feature: 'totp' },
  };
  assert.deepEqual(totpLoginOutcome(prompt), { required: true, invalid: false });
  assert.deepEqual(totpLoginOutcome({ data: prompt }), { required: true, invalid: false });
  const invalid = {
    status: 'error',
    message: 'invalid totp code',
    data: { totp_required: true, totp_invalid: true },
  };
  assert.deepEqual(totpLoginOutcome(invalid), { required: true, invalid: true });
  assert.deepEqual(totpLoginOutcome({ status: 'ok', data: { token: 'x' } }),
    { required: false, invalid: false });
  assert.deepEqual(totpLoginOutcome(new Error('network down')),
    { required: false, invalid: false });
  assert.deepEqual(totpLoginOutcome(null), { required: false, invalid: false });
  // API layer: real v1 TOTP endpoints, no legacy fallback, no degraded stub.
  const v1 = read('src/api/v1.ts');
  assert.ok(!v1.includes('/api/auth/totp/'), 'legacy TOTP fallback must be gone');
  assert.ok(v1.includes('/api/v1/auth/totp/setup'));
  assert.ok(v1.includes('/api/v1/auth/totp/recovery'));
  assert.ok(!v1.includes('degradedTotpMessage'));
  // Login page + store wire the code stage; account dialog manages TOTP.
  const login = read('src/views/authentication/authForms/AuthLogin.vue');
  assert.ok(login.includes('totp_required'));
  assert.ok(login.includes('useRecovery'));
  const store = read('src/stores/auth.ts');
  assert.ok(store.includes('totpLoginOutcome'));
  const header = read('src/layouts/full/vertical-header/VerticalHeader.vue');
  assert.ok(header.includes('TotpSettings'));
  // Settings must not render the dead dashboard.totp.enable toggle
  // (TOTP is per-account opt-in in the account dialog).
  assert.ok(!read('src/views/Settings.vue').includes("'dashboard.totp.enable',"));
});

test('session storage keys and 401/logout handling stay consistent', () => {
  const http = read('src/api/http.ts');
  assert.ok(http.includes("MOHO_SESSION_KEY = 'moho-admin-session'"));
  assert.ok(http.includes('AUTH_CHALLENGE_PATHS'));
  assert.ok(AUTH_CHALLENGE_PATHS.includes('/api/v1/auth/logout'));
  assert.ok(AUTH_CHALLENGE_PATHS.includes(SETUP_STATUS_PATH));
  assert.ok(!AUTH_CHALLENGE_PATHS.includes('/api/setup/status'));
  // 401 outside auth challenges clears the same keys the store writes.
  assert.ok(http.includes('sessionStorage.removeItem(MOHO_SESSION_KEY)'));
  const store = read('src/stores/auth.ts');
  assert.ok(store.includes('sessionStorage.setItem(MOHO_SESSION_KEY'));
  // Logout talks to the server (with the captured token) before clearing local.
  const logoutBody = store.slice(store.indexOf('async logout()'));
  const serverCall = logoutBody.indexOf("'/api/v1/auth/logout'");
  const clearLocal = logoutBody.indexOf('this.clearLocalSession()');
  assert.ok(serverCall !== -1 && clearLocal !== -1 && serverCall < clearLocal);
});
