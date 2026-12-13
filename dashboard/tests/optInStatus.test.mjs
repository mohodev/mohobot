import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeOptIn,
  optInButtonDisabled,
  optInsFromVersion,
} from '../src/utils/optInStatus.mjs';

test('normalizeOptIn keeps backend state and rejects unknown shapes', () => {
  assert.deepEqual(
    normalizeOptIn(
      { env: 'MOHO_ALLOW_DASHBOARD_RESTART', enabled: false, how_to_enable: 'set it', behavior: 'sigterm' },
      'FALLBACK',
    ),
    {
      env: 'MOHO_ALLOW_DASHBOARD_RESTART',
      enabled: false,
      howToEnable: 'set it',
      behavior: 'sigterm',
    },
  );
  assert.equal(normalizeOptIn(null, 'X'), null);
  assert.equal(normalizeOptIn({ enabled: 'yes' }, 'X'), null);
  assert.equal(normalizeOptIn({}, 'X'), null);
});

test('optInsFromVersion reads restart/update and defaults env names', () => {
  const { restart, update } = optInsFromVersion({
    dashboard_restart: { enabled: true },
    dashboard_update: { enabled: false },
  });
  assert.equal(restart.env, 'MOHO_ALLOW_DASHBOARD_RESTART');
  assert.equal(restart.enabled, true);
  assert.equal(update.env, 'MOHO_ALLOW_DASHBOARD_UPDATE');
  assert.equal(update.enabled, false);
  assert.deepEqual(optInsFromVersion(undefined), { restart: null, update: null });
});

test('button disabled only when backend says opt-in is off (desktop exempt)', () => {
  assert.equal(optInButtonDisabled(null), false); // not loaded yet
  assert.equal(optInButtonDisabled({ enabled: true }), false);
  assert.equal(optInButtonDisabled({ enabled: false }), true);
  assert.equal(optInButtonDisabled({ enabled: false }, true), false);
});
