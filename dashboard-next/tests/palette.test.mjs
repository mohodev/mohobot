import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_SEED,
  generatePalette,
  loadStoredSeed,
  normalizeSeed,
  PALETTE_ROLES,
  storeSeed,
} from '../src/design/palette.ts';

// Expected values: SYSTEMUI_PARAMS.md §5.4 (seed #6750A4 tonalSpot).
test('default seed generates the documented light palette', () => {
  const light = generatePalette(DEFAULT_SEED, false);
  assert.equal(light['--moa-color-primary'], '#65558f');
  assert.equal(light['--moa-color-on-primary'], '#ffffff');
  assert.equal(light['--moa-color-primary-container'], '#e9ddff');
  assert.equal(light['--moa-color-on-primary-container'], '#4d3d75');
  assert.equal(light['--moa-color-secondary'], '#625b71');
  assert.equal(light['--moa-color-secondary-container'], '#e8def8');
  assert.equal(light['--moa-color-tertiary'], '#7e5260');
  assert.equal(light['--moa-color-tertiary-container'], '#ffd9e3');
  assert.equal(light['--moa-color-error'], '#ba1a1a');
  assert.equal(light['--moa-color-error-container'], '#ffdad6');
  assert.equal(light['--moa-color-surface'], '#fdf7ff');
  assert.equal(light['--moa-color-on-surface'], '#1d1b20');
  assert.equal(light['--moa-color-surface-container-lowest'], '#ffffff');
  assert.equal(light['--moa-color-surface-container-low'], '#f8f2fa');
  assert.equal(light['--moa-color-surface-container'], '#f2ecf4');
  assert.equal(light['--moa-color-surface-container-high'], '#ece6ee');
  assert.equal(light['--moa-color-surface-container-highest'], '#e6e0e9');
  assert.equal(light['--moa-color-outline'], '#7a757f');
  assert.equal(light['--moa-color-outline-variant'], '#cac4cf');
  assert.equal(light['--moa-color-inverse-surface'], '#322f35');
  assert.equal(light['--moa-color-inverse-primary'], '#cfbdfe');
});

test('default seed generates the documented dark palette', () => {
  const dark = generatePalette(DEFAULT_SEED, true);
  assert.equal(dark['--moa-color-primary'], '#cfbdfe');
  assert.equal(dark['--moa-color-on-primary'], '#36275d');
  assert.equal(dark['--moa-color-primary-container'], '#4d3d75');
  assert.equal(dark['--moa-color-on-primary-container'], '#e9ddff');
  assert.equal(dark['--moa-color-secondary'], '#cbc2db');
  assert.equal(dark['--moa-color-tertiary'], '#efb8c8');
  assert.equal(dark['--moa-color-error'], '#ffb4ab');
  assert.equal(dark['--moa-color-surface'], '#141218');
  assert.equal(dark['--moa-color-on-surface'], '#e6e0e9');
  assert.equal(dark['--moa-color-surface-container-lowest'], '#0f0d13');
  assert.equal(dark['--moa-color-surface-container-high'], '#2b292f');
  assert.equal(dark['--moa-color-surface-bright'], '#3b383e');
  assert.equal(dark['--moa-color-outline'], '#948f99');
});

test('every role is generated for both brightnesses', () => {
  for (const dark of [false, true]) {
    const palette = generatePalette('#1B6EF3', dark);
    assert.equal(Object.keys(palette).length, PALETTE_ROLES.length);
    for (const role of PALETTE_ROLES) {
      assert.match(palette[`--moa-color-${role}`], /^#[0-9a-f]{6}$/);
    }
  }
});

test('custom seed changes primary but keeps error static', () => {
  const blue = generatePalette('#1B6EF3', false);
  const purple = generatePalette(DEFAULT_SEED, false);
  assert.notEqual(blue['--moa-color-primary'], purple['--moa-color-primary']);
  assert.equal(blue['--moa-color-error'], purple['--moa-color-error']);
});

test('seed normalization and storage migration', () => {
  assert.equal(normalizeSeed('#abc'), '#AABBCC');
  assert.equal(normalizeSeed('6750a4'), '#6750A4');
  assert.equal(normalizeSeed('not-a-color'), null);
  assert.equal(normalizeSeed(undefined), null);
  // Invalid seed falls back to the default palette.
  assert.equal(
    generatePalette('nope', false)['--moa-color-primary'],
    generatePalette(DEFAULT_SEED, false)['--moa-color-primary'],
  );
  const store = new Map([['themePrimary', '#123456']]);
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  // Legacy themePrimary is read for migration…
  assert.equal(loadStoredSeed(storage), '#123456');
  // …and new writes go to moa-seed-color.
  assert.equal(storeSeed('#abcdef', storage), '#ABCDEF');
  assert.equal(store.get('moa-seed-color'), '#ABCDEF');
  assert.equal(loadStoredSeed(storage), '#ABCDEF');
});
