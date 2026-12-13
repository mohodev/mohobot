import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

test('AiConfigPanel offers no unsupported agent runner selector', () => {
  const source = read('../src/components/config/AiConfigPanel.vue');
  for (const runner of ['dify', 'coze', 'dashscope', 'deerflow']) {
    assert.ok(!source.toLowerCase().includes(runner), runner);
  }
  assert.ok(!source.includes('runnerDialog'));
  assert.ok(!source.includes('changeRunner'));
  // Legacy stored unsupported runtime is surfaced, with a way back.
  assert.ok(source.includes('unsupportedRunner'));
  assert.ok(source.includes('resetUnsupportedRunner'));
});

test('AiConfigPanel hides tabs with no metadata-backed fields', () => {
  const source = read('../src/components/config/AiConfigPanel.vue');
  assert.ok(source.includes('visibleLocalTabs'));
  assert.ok(source.includes('visibleLocalTabs.length > 1'));
  assert.ok(source.includes('(localTabGroups.value[item.value] || []).length > 0'));
});

test('config wrapper hides sections with no items', () => {
  const source = read('../src/components/config/AstrBotCoreConfigWrapper.vue');
  assert.ok(source.includes("section.key === 'plugin_group'"));
  assert.ok(source.includes('Object.keys(meta?.items || {}).length > 0'));
});

test('Settings renders the network group and trusts backend restart flag', () => {
  const source = read('../src/views/Settings.vue');
  assert.ok(source.includes("group.key === 'network'"));
  assert.ok(!source.includes('trace_db_path'));
  assert.ok(!source.includes('trace_db_max_mb'));
  assert.ok(source.includes('restart_required === true'));
  assert.ok(source.includes('saveStoredOnly'));
});

test('persona form labels stored-only fields', () => {
  const form = read('../src/components/shared/PersonaForm.vue');
  assert.ok(form.includes('form.storedOnlyNotice'));
  const manager = read('../src/views/persona/PersonaManager.vue');
  assert.ok(manager.includes('form.storedOnlyNotice'));
  for (const locale of ['zh-CN', 'en-US', 'ja-JP', 'ru-RU']) {
    const persona = JSON.parse(
      read(`../src/i18n/locales/${locale}/features/persona.json`).replace(/^\uFEFF/, ''),
    );
    assert.ok(persona.form.storedOnlyNotice, locale);
    const config = JSON.parse(
      read(`../src/i18n/locales/${locale}/features/config.json`).replace(/^\uFEFF/, ''),
    );
    assert.deepEqual(Object.keys(config.aiSettings.runners), ['astrbot'], locale);
    assert.equal(config.aiSettings.runnerDialog, undefined, locale);
    const settings = JSON.parse(
      read(`../src/i18n/locales/${locale}/features/settings.json`).replace(/^\uFEFF/, ''),
    );
    assert.ok(settings.systemConfig.messages.saveStoredOnly, locale);
  }
});
