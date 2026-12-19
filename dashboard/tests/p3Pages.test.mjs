import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyBlacklistToggle,
  botTestOutcome,
  botWriteNoteParts,
  buildBotCreateConfig,
  buildBotUpdateConfig,
  buildFetchedModelConfig,
  buildMappingRows,
  buildProviderConfig,
  buildProviderSourceConfig,
  coerceSchemaNumber,
  configNamePlan,
  dictEntries,
  editorOverrideValues,
  flattenConfigMetadata,
  gatewayStatusKey,
  getPathValue,
  inCapabilityTab,
  normalizeBot,
  normalizeEnvPlaceholder,
  normalizeProvider,
  overrideDisplayKind,
  overrideFields,
  providerClearDefaultPlan,
  providerDefaultOutcome,
  providerDefaultPlan,
  schemaConditionMet,
  schemaFieldKind,
  schemaSelectOptions,
  setPathValue,
  templateListEntry,
  VENDOR_PRESETS,
} from '../src/utils/p3Pages.mjs';

test('bot normalize keeps enabled truth separate from running', () => {
  const bot = normalizeBot({
    id: 'main',
    enabled: false,
    running: true,
    gateway: { connected: true, ping: 42 },
    discord_token: { configured: true, masked: 'abc…xyz', env_name: 'MOHO_BOT_MAIN_DISCORD_TOKEN' },
  });
  assert.equal(bot.enabled, false);
  assert.equal(bot.running, true);
  assert.equal(bot.discordToken.masked, 'abc…xyz');
  assert.equal(normalizeBot({ id: 'x', running: true }).enabled, true);
  // persona binding: list/detail project persona_id (null = unbound),
  // bot yaml shape is personaId; both read into personaId.
  assert.equal(normalizeBot({ id: 'x', persona_id: 'luo' }).personaId, 'luo');
  assert.equal(normalizeBot({ id: 'x', personaId: 'luo' }).personaId, 'luo');
  assert.equal(normalizeBot({ id: 'x', persona_id: null }).personaId, '');
  assert.equal(normalizeBot({ id: 'x' }).personaId, '');
});

test('bot create/update config validation and secret handling', () => {
  assert.throws(() => buildBotCreateConfig({ id: '' }), (e) => e.code === 'botIdRequired');
  assert.throws(() => buildBotCreateConfig({ id: '../evil' }), (e) => e.code === 'botIdInvalid');
  assert.throws(
    () => buildBotCreateConfig({ id: 'a', discordToken: 'has space' }),
    (e) => e.code === 'secretWhitespace',
  );
  const created = buildBotCreateConfig({ id: 'a', provider: 'openai', discordToken: 'tok123' });
  assert.equal(created.discord_token, 'tok123');
  assert.deepEqual(created.ai, { provider: 'openai' });
  // edit: empty provider/model/token means "leave unchanged", not overwrite
  const patch = buildBotUpdateConfig({ name: 'A', enabled: true, provider: '', model: '', discordToken: '' });
  assert.deepEqual(patch, { name: 'A', enabled: true });
  // persona: create sends personaId only when bound; update sends it
  // whenever present ('' unbinds), and omits it when untouched (undefined).
  assert.equal(buildBotCreateConfig({ id: 'a', personaId: 'luo' }).personaId, 'luo');
  assert.equal('personaId' in buildBotCreateConfig({ id: 'a', personaId: '' }), false);
  assert.equal(buildBotUpdateConfig({ name: 'A', personaId: 'luo' }).personaId, 'luo');
  assert.equal(buildBotUpdateConfig({ name: 'A', personaId: '' }).personaId, '');
  assert.equal('personaId' in buildBotUpdateConfig({ name: 'A', personaId: undefined }), false);
});

test('gateway status never fakes a connection', () => {
  assert.equal(gatewayStatusKey({ connected: true }), 'connected');
  assert.equal(
    gatewayStatusKey({ state: 'console-fallback', fallbackReason: 'missing-discord-token' }),
    'consoleFallbackNoToken',
  );
  assert.equal(gatewayStatusKey({ configured: false }), 'unconfigured');
  assert.equal(botTestOutcome({ status: 'ok', ping: 12 }).detail, '12 ms');
  assert.equal(botTestOutcome({ state: 'console' }).ok, false);
});

test('bot write note surfaces cleanup honesty', () => {
  const parts = botWriteNoteParts({
    note: 'saved',
    cleanup: { requested: ['sessions'], performed: false, note: 'only config removed' },
  });
  assert.equal(parts.cleanup.performed, false);
  assert.deepEqual(parts.cleanup.requested, ['sessions']);
});

test('provider presets: 20 vendors, no keys', () => {
  assert.equal(VENDOR_PRESETS.length, 20);
  for (const preset of VENDOR_PRESETS) {
    assert.ok(preset.apiBase.startsWith('http'));
    assert.equal('key' in preset, false);
  }
});

test('capability tabs: decision rides with chat', () => {
  assert.equal(inCapabilityTab('decision', 'chat_completion'), true);
  assert.equal(inCapabilityTab('embedding', 'chat_completion'), false);
  assert.equal(inCapabilityTab('rerank', 'rerank'), true);
});

test('provider source config: env placeholder vs plaintext split', () => {
  assert.equal(normalizeEnvPlaceholder('env:AI_API_KEY'), '${AI_API_KEY}');
  assert.throws(() => normalizeEnvPlaceholder('sk-plaintext'), (e) => e.code === 'envPlaceholderInvalid');
  const config = buildProviderSourceConfig({
    id: 'ds',
    apiBase: 'https://api.deepseek.com/v1/',
    keyEnv: '${DS_KEY}',
    keyPlaintext: 'sk-123',
  });
  assert.equal(config.api_base, 'https://api.deepseek.com/v1');
  assert.deepEqual(config.key, ['${DS_KEY}']);
  assert.equal(config.key_plaintext, 'sk-123');
  assert.throws(
    () => buildProviderSourceConfig({ id: 'x', apiBase: 'ftp://x' }),
    (e) => e.code === 'apiBaseProtocol',
  );
});

test('provider config id derivation and embedding dimensions', () => {
  const config = buildProviderConfig({ model: 'text-embed', sourceId: 'ds', embeddingDimensions: 1024 });
  assert.equal(config.id, 'ds/text-embed');
  assert.equal(config.embedding_dimensions, 1024);
  const fetched = buildFetchedModelConfig('ds', 'm1', null);
  assert.deepEqual(fetched.modalities, ['text', 'image', 'audio', 'tool_use']);
});

test('default plan blocks bot-config / non-chat / disabled', () => {
  assert.equal(providerDefaultPlan({ id: 'a', managedBy: 'bot-config' }).code, 'defaultBotConfig');
  assert.equal(
    providerDefaultPlan({ id: 'a', providerType: 'embedding', enabled: true }).code,
    'defaultChatOnly',
  );
  assert.equal(
    providerDefaultPlan({ id: 'a', providerType: 'chat_completion', enabled: false }).code,
    'defaultDisabled',
  );
  assert.equal(
    providerDefaultPlan({ id: 'a', providerType: 'chat_completion', enabled: true }).kind,
    'set',
  );
  assert.equal(providerClearDefaultPlan({ id: 'a', isDefault: false }).kind, 'noop');
  const outcome = providerDefaultOutcome(
    { default_provider_id: null, effective: { applied: false, detail: 'not verified' } },
    null,
  );
  assert.equal(outcome.cleared, true);
  assert.equal(outcome.applied, false);
});

test('provider normalize: bot-config projection is not deletable', () => {
  const row = normalizeProvider({ id: 'x', managed_by: 'bot-config', is_default: true });
  assert.equal(row.deletable, false);
  assert.equal(row.isDefault, true);
});

test('schema metadata flatten: group order, empty groups dropped', () => {
  const groups = flattenConfigMetadata({
    ext_group: { name: 'ext_group.name', metadata: { t2i: { items: { t2i: { type: 'bool' } } } } },
    ai_group: { name: 'ai_group.name', metadata: { agent: { items: { 'provider_settings.enable': { type: 'bool' } } } } },
    empty_group: { name: 'x', metadata: { s: { items: {} } } },
    plugin_group: { name: 'plugin_group.name', metadata: { plugin: { items: { plugin_set: { type: 'list' } } } } },
  });
  assert.deepEqual(groups.map((g) => g.key), ['ai_group', 'plugin_group', 'ext_group']);
});

test('schema field kind dispatch covers every backend type', () => {
  assert.equal(schemaFieldKind({ type: 'bool' }), 'bool');
  assert.equal(schemaFieldKind({ type: 'int' }), 'number');
  assert.equal(schemaFieldKind({ type: 'float', slider: { min: 0, max: 1 } }), 'slider');
  assert.equal(schemaFieldKind({ type: 'string', options: ['a'] }), 'select');
  assert.equal(schemaFieldKind({ type: 'list', options: ['a'] }), 'multiSelect');
  assert.equal(
    schemaFieldKind({ type: 'list', options: ['a'], render_type: 'checkbox' }),
    'checkboxGroup',
  );
  assert.equal(schemaFieldKind({ type: 'list' }), 'list');
  assert.equal(schemaFieldKind({ type: 'dict' }), 'dict');
  assert.equal(schemaFieldKind({ type: 'object', items: {} }), 'object');
  assert.equal(schemaFieldKind({ type: 'template_list', config_template: {} }), 'templateList');
  assert.equal(schemaFieldKind({ type: 'text' }), 'textarea');
  assert.equal(schemaFieldKind({ type: 'file' }), 'file');
  assert.equal(schemaFieldKind({ type: 'string', editor_mode: true }), 'code');
  assert.equal(schemaFieldKind({ type: 'string', _special: 'select_provider' }), 'special:select_provider');
  assert.equal(schemaFieldKind({ type: 'mystery' }), 'string');
});

test('schema condition, coercion, options, template, dict', () => {
  const root = { agent: { runtime: 'astrbot' } };
  assert.equal(schemaConditionMet({ condition: { 'agent.runtime': 'astrbot' } }, root), true);
  assert.equal(schemaConditionMet({ condition: { 'agent.runtime': 'dify' } }, root), false);
  assert.equal(coerceSchemaNumber({ type: 'int', slider: { min: 0, max: 10 } }, '99.7'), 10);
  assert.equal(coerceSchemaNumber({ type: 'int', nullable: true }, ''), null);
  assert.deepEqual(schemaSelectOptions({ options: ['a', 'b'], labels: ['A'] }), [
    { value: 'a', label: 'A' },
    { value: 'b', label: 'b' },
  ]);
  assert.deepEqual(
    templateListEntry({ config_template: { name: { type: 'string', default: 'x' }, on: { type: 'bool' } } }),
    { name: 'x', on: false },
  );
  const entries = dictEntries({ template_schema: { temp: { type: 'float' } } }, { temp: 0.7, other: true });
  assert.equal(entries[0].meta.type, 'float');
  assert.equal(entries[1].meta.type, 'bool');
});

test('path get/set round trip', () => {
  const root = {};
  setPathValue(root, 'platform_settings.rate_limit.count', 5);
  assert.equal(getPathValue(root, 'platform_settings.rate_limit.count'), 5);
  assert.equal(getPathValue(root, 'missing.deep'), undefined);
});

test('mapping rows: bot routes and duplicates filtered, order kept', () => {
  const rows = buildMappingRows({
    sessions: [{ umo: 'discord:GroupMessage:1', rules: { config_overrides: { wake_prefix: ['/'] } } }],
    routes: {
      'discord:*:*': 'default',
      'discord:GroupMessage:1': 'other',
      'telegram:*:*': 'tg',
      'discord:GroupMessage:9*': 'wild',
    },
    profiles: [{ id: 'wild', name: 'Wild' }],
  });
  assert.deepEqual(rows.map((r) => r.target), ['discord:GroupMessage:1', 'discord:GroupMessage:9*']);
  assert.equal(rows[1].order, 3);
  assert.equal(rows[1].profile.name, 'Wild');
});

test('override fields and blacklist boolean transform', () => {
  const fields = overrideFields('astrbot');
  assert.ok(fields.some((f) => f.path === 'agent.config.model.provider_id'));
  const values = editorOverrideValues(
    { 'platform_settings.id_blacklist': ['discord:GroupMessage:42'] },
    'discord:GroupMessage:42',
  );
  assert.equal(values['platform_settings.id_blacklist'], false);
  assert.deepEqual(
    applyBlacklistToggle(['discord:GroupMessage:42', 'other'], 'discord:GroupMessage:42', true),
    ['other'],
  );
  assert.deepEqual(applyBlacklistToggle([], 'umo1', false), ['umo1']);
  assert.equal(overrideDisplayKind(['*'], 'plugin_set').kind, 'allPlugins');
  assert.equal(overrideDisplayKind(true, 'platform_settings.id_blacklist').kind, 'sessionEnabled');
});

test('config name plan: required and duplicate', () => {
  assert.equal(configNamePlan('  ', []).code, 'profileNameRequired');
  assert.equal(
    configNamePlan('work', [{ id: 'a', name: 'work' }]).code,
    'profileNameExists',
  );
  assert.equal(configNamePlan('work', [{ id: 'a', name: 'work' }], 'a').kind, 'ok');
});
