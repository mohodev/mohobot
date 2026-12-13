// i18n 品牌守卫：用户可见文案不得把 MohoBot 写成 AstrBot。
// 仅允许 AstrBot 出现在说明兼容/不兼容/上游来源/插件声明的语境中：
// 插件市场不兼容说明、插件声明的 astrbot_version 要求、上游赞助商目录、
// 上游文档链接注释、About 许可来源。其余一律 MohoBot。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const dashboardRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const localesRoot = path.join(dashboardRoot, 'src/i18n/locales');
const LOCALES = ['zh-CN', 'en-US', 'ja-JP', 'ru-RU'];

// 允许保留 AstrBot 的键（相对 locale 根的路径），每处都是
// 兼容/不兼容/来源/插件声明语境，而非把本产品称作 AstrBot。
const ALLOWED = new Set([
  'features/extension.json/market/incompatibleTitle',
  'features/extension.json/market/incompatibleBody',
  'features/extension.json/dialogs/install/nodeOnlyNotice',
  'features/extension.json/dialogs/versionSupport/message',
  'features/extension.json/detail/info/astrbotVersion',
  'features/extension.json/card/status/astrbotVersion',
  'features/provider.json/providerSources/selector/sponsorInfoTitle',
  'features/provider.json/providerSources/selector/sponsorInfoBody',
  'features/about.json/stats/license',
  // AstrBot 备份包部分导入（兼容语境）
  'features/settings.json/system/backup/subtitle',
  'features/settings.json/backup/import/astrbot/title',
  'features/settings.json/backup/import/astrbot/message',
  // config-metadata 中指向 docs.astrbot.app 的上游文档链接注释
  'features/config-metadata.json/ai_group/agent_computer_use/hint',
  'features/config-metadata.json/ai_group/proactive_capability/hint',
  'features/config-metadata.json/ai_group/truncate_and_compress/hint',
]);

function* walkStrings(value, keyPath = '') {
  if (typeof value === 'string') {
    yield [keyPath, value];
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      yield* walkStrings(value[i], `${keyPath}[${i}]`);
    }
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      yield* walkStrings(child, keyPath ? `${keyPath}/${key}` : key);
    }
  }
}

function localeEntries(locale) {
  const entries = [];
  const walkDir = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walkDir(full);
      else if (name.endsWith('.json')) {
        const rel = path.relative(path.join(localesRoot, locale), full);
        const data = JSON.parse(fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, ''));
        for (const [keyPath, value] of walkStrings(data)) {
          entries.push([`${rel}/${keyPath}`, value]);
        }
      }
    }
  };
  walkDir(path.join(localesRoot, locale));
  return entries;
}

test('i18n: AstrBot only in compat/source/declared contexts, all locales', () => {
  for (const locale of LOCALES) {
    const offenders = localeEntries(locale)
      .filter(([, value]) => value.includes('AstrBot'))
      .map(([key]) => key)
      .filter((key) => !ALLOWED.has(key));
    assert.deepEqual(offenders, [], `${locale} has AstrBot brand residue: ${offenders.join(', ')}`);
  }
});

test('i18n: restart/update copy names MohoBot, not AstrBot', () => {
  for (const locale of LOCALES) {
    const byKey = new Map(localeEntries(locale));
    for (const key of [
      'core/common.json/restart/waiting',
      'core/header.json/updateDialog/title',
      'features/settings.json/system/restart/subtitle',
      'features/auth.json/versions/astrbotRuntime',
    ]) {
      assert.match(byKey.get(key) ?? '', /MohoBot/, `${locale} ${key}`);
      assert.doesNotMatch(byKey.get(key) ?? '', /AstrBot/, `${locale} ${key}`);
    }
  }
});

test('i18n: no fake default astrbot username', () => {
  for (const locale of LOCALES) {
    const byKey = new Map(localeEntries(locale));
    const text = byKey.get('core/header.json/accountDialog/form/defaultCredentials') ?? '';
    assert.doesNotMatch(text, /astrbot/i, `${locale} defaultCredentials`);
  }
});

test('extension version-support message names MohoBot as current version', () => {
  const source = fs.readFileSync(
    path.join(dashboardRoot, 'src/views/extension/useExtensionPage.js'),
    'utf8',
  );
  assert.doesNotMatch(source, /AstrBot \$\{currentVersion\} does not satisfy/);
  assert.match(source, /MohoBot \$\{currentVersion\} does not satisfy the plugin's declared astrbot_version range/);
});

test('i18n: internal keys containing AstrBot keep their names (consumer contract)', () => {
  for (const locale of LOCALES) {
    const byKey = new Map(localeEntries(locale));
    assert.ok(
      byKey.has('features/extension.json/titles/installedAstrBotPlugins'),
      `${locale} titles.installedAstrBotPlugins key must not be renamed`,
    );
  }
});
