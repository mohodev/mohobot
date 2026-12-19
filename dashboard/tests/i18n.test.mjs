import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  collectKeys,
  detectLocale,
  LOCALES,
  MESSAGES,
  translate,
} from '../src/i18n/index.ts';

test('all four locales have identical key sets', () => {
  const reference = collectKeys(MESSAGES['zh-CN']);
  assert.ok(reference.length > 80, `expected a real catalog, got ${reference.length}`);
  for (const locale of LOCALES) {
    assert.deepEqual(collectKeys(MESSAGES[locale]), reference, locale);
  }
});

test('no empty translations', () => {
  for (const locale of LOCALES) {
    for (const key of collectKeys(MESSAGES[locale])) {
      const value = translate(locale, key);
      assert.ok(value && value !== key, `${locale} ${key}`);
    }
  }
});

test('translate interpolates and falls back', () => {
  assert.match(translate('zh-CN', 'common.confirmPrompt', { phrase: '确认' }), /确认/);
  assert.match(translate('en-US', 'common.confirmPrompt', { phrase: 'CONFIRM' }), /CONFIRM/);
  // Missing key surfaces as the key itself (visible, never blank).
  assert.equal(translate('zh-CN', 'nope.missing'), 'nope.missing');
});

test('locale detection: stored > legacy > navigator > zh-CN', () => {
  const storageOf = (entries) => ({
    getItem: (k) => entries[k] ?? null,
  });
  assert.equal(detectLocale(storageOf({ 'moa-locale': 'ja-JP' }), 'en-US'), 'ja-JP');
  assert.equal(
    detectLocale(storageOf({ 'astrbot-locale': 'ru-RU' }), 'en-US'),
    'ru-RU',
  );
  assert.equal(detectLocale(storageOf({}), 'en-GB'), 'en-US');
  assert.equal(detectLocale(storageOf({}), 'fr-FR'), 'zh-CN');
  assert.equal(detectLocale(null, null), 'zh-CN');
});
