import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SECTION_HASHES,
  backupRenameError,
  configFieldI18nKey,
  formatBytes,
  formatDateTime,
  getConfigValue,
  maskSecret,
  normalizeApiKeyScopes,
  normalizeOptIn,
  optInButtonDisabled,
  optInsFromVersion,
  readChatNavigationInSidebar,
  sectionFromHash,
  serverClockPreview,
  setConfigValue,
  splitStoredOnlyHint,
  writeChatNavigationInSidebar,
} from '../src/views/settings/settingsLib.mjs';

test('legacy hashes land on the right sections', () => {
  assert.equal(sectionFromHash('#system-config'), 'general');
  assert.equal(sectionFromHash('#access'), 'access');
  assert.equal(sectionFromHash('#settings-appearance'), 'appearance');
  assert.equal(sectionFromHash('#settings-security'), 'security');
  assert.equal(sectionFromHash('#settings-maintenance'), 'maintenance');
  assert.equal(sectionFromHash('#settings-resources'), 'resources');
  // Old standalone OpenAPI section folded into Access.
  assert.equal(sectionFromHash('#settings-openapi'), 'access');
  assert.equal(sectionFromHash(''), 'general');
  assert.equal(sectionFromHash('#nonsense'), 'general');
  for (const [section, hash] of Object.entries(SECTION_HASHES)) {
    assert.equal(sectionFromHash(hash), section);
  }
});

test('opt-in status: unknown is null, never silently on/off', () => {
  assert.equal(normalizeOptIn(null, 'ENV'), null);
  assert.equal(normalizeOptIn({ enabled: 'yes' }, 'ENV'), null);
  assert.deepEqual(
    normalizeOptIn({ enabled: false, behavior: 'b' }, 'ENV'),
    { env: 'ENV', enabled: false, howToEnable: '', behavior: 'b' },
  );
  const { restart, update } = optInsFromVersion({
    dashboard_restart: { env: 'R', enabled: true },
  });
  assert.equal(restart.enabled, true);
  assert.equal(update, null);
  assert.equal(optInButtonDisabled(null), false);
  assert.equal(optInButtonDisabled({ enabled: false }), true);
  assert.equal(optInButtonDisabled({ enabled: false }, true), false);
  assert.equal(optInButtonDisabled({ enabled: true }), false);
});

test('dotted config get/set does not mutate the input', () => {
  const config = { dashboard: { ssl: { enable: false } }, log_level: 'info' };
  assert.equal(getConfigValue(config, 'dashboard.ssl.enable'), false);
  assert.equal(getConfigValue(config, 'dashboard.missing.deep'), undefined);
  const next = setConfigValue(config, 'dashboard.ssl.enable', true);
  assert.equal(getConfigValue(next, 'dashboard.ssl.enable'), true);
  assert.equal(getConfigValue(config, 'dashboard.ssl.enable'), false);
  const created = setConfigValue({}, 'a.b.c', 1);
  assert.deepEqual(created, { a: { b: { c: 1 } } });
});

test('config field i18n keys and stored-only hint split', () => {
  assert.equal(configFieldI18nKey('timezone'), 'timezone');
  assert.equal(configFieldI18nKey('callback_api_base'), 'callbackApiBase');
  assert.equal(
    configFieldI18nKey('dashboard.auth_rate_limit.max_burst'),
    'dashboardAuthRateLimitMaxBurst',
  );
  assert.deepEqual(
    splitStoredOnlyHint('仅保存，未生效 (stored only, not applied): 说明'),
    { storedOnly: true, rest: '说明' },
  );
  assert.deepEqual(splitStoredOnlyHint('普通说明'), {
    storedOnly: false,
    rest: '普通说明',
  });
  assert.deepEqual(splitStoredOnlyHint(undefined), { storedOnly: false, rest: '' });
});

test('api key scope normalization rules', () => {
  // Selecting config pulls in bot+provider, canonical order.
  assert.deepEqual(normalizeApiKeyScopes(['config'], []), [
    'bot',
    'provider',
    'config',
  ]);
  // Removing an included scope while config is on drops config.
  assert.deepEqual(
    normalizeApiKeyScopes(['provider', 'config'], ['bot', 'provider', 'config']),
    ['provider'],
  );
  // Child scopes never survive without the parent.
  assert.deepEqual(normalizeApiKeyScopes(['chat:admin'], ['chat', 'chat:admin']), []);
  assert.deepEqual(normalizeApiKeyScopes(['chat', 'chat:admin'], []), [
    'chat',
    'chat:admin',
  ]);
  // Dedup + order.
  assert.deepEqual(normalizeApiKeyScopes(['file', 'bot', 'bot'], []), ['bot', 'file']);
});

test('chat navigation preference round-trips in the shared record', () => {
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  assert.equal(readChatNavigationInSidebar(storage, 'alice'), false);
  writeChatNavigationInSidebar(storage, 'alice', true);
  assert.equal(readChatNavigationInSidebar(storage, 'alice'), true);
  assert.equal(readChatNavigationInSidebar(storage, 'bob'), false);
  // Existing sibling preferences are preserved.
  const root = JSON.parse(store.get('astrbot.chat.preferences'));
  root.users.alice.global.configId = 'default';
  store.set('astrbot.chat.preferences', JSON.stringify(root));
  writeChatNavigationInSidebar(storage, 'alice', false);
  const after = JSON.parse(store.get('astrbot.chat.preferences'));
  assert.equal(after.users.alice.global.configId, 'default');
  assert.equal(after.users.alice.global.navigationInSidebar, false);
  // Corrupt record reads as off instead of throwing.
  store.set('astrbot.chat.preferences', '{broken');
  assert.equal(readChatNavigationInSidebar(storage, 'alice'), false);
});

test('secret masking never returns the full value', () => {
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('short'), '••••••••');
  const masked = maskSecret('sk-1234567890abcdef');
  assert.ok(!masked.includes('1234567890'));
  assert.ok(masked.startsWith('sk-1'));
});

test('formatting helpers', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatDateTime(null), '—');
  assert.equal(formatDateTime('not-a-date'), '—');
  assert.notEqual(formatDateTime(1700000000), '—');
  assert.equal(backupRenameError(''), 'renameRequired');
  assert.equal(backupRenameError('a/b'), 'renameInvalidChars');
  assert.equal(backupRenameError('a..b'), 'renameInvalidChars');
  assert.equal(backupRenameError('backup-2026'), null);
});

test('server clock preview', () => {
  const preview = serverClockPreview(Date.UTC(2026, 0, 2, 3, 4), 480, 0);
  assert.equal(preview.offsetLabel, 'UTC+8');
  assert.equal(preview.localTime, '2026/01/02 11:04');
  assert.equal(serverClockPreview(NaN, 0, 0), null);
});
