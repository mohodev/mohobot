import test from 'node:test';
import assert from 'node:assert/strict';

import {
  APP_NAME,
  formatVersionLabel,
  normalizeVersion,
  versionFromStatsPayload,
} from '../src/brand.mjs';
import {
  botTestOutcome,
  botTogglePlan,
  botUnsupportedMessage,
  buildProviderConfig,
  buildProviderSourceConfig,
  effectiveNote,
  normalizeBot,
  normalizeEnvPlaceholder,
  normalizeProvider,
  normalizeProviderSource,
  pageErrorMessage,
  providerDefaultOutcome,
  providerDefaultPlan,
  providerTestOutcome,
  REDACTED_KEY,
} from '../src/utils/mohoPages.mjs';

test('brand is MohoBot and version comes from stats payload', () => {
  assert.equal(APP_NAME, 'MohoBot');
  assert.deepEqual(
    versionFromStatsPayload({
      status: 'ok',
      data: { version: 'v1.0.0', dashboard_version: '0.1.0' },
    }),
    { version: '1.0.0', dashboardVersion: '0.1.0' },
  );
  assert.deepEqual(versionFromStatsPayload({ version: '2.0.0' }), {
    version: '2.0.0',
    dashboardVersion: '',
  });
  assert.equal(normalizeVersion(''), '');
  assert.equal(formatVersionLabel('1.0.0'), 'v1.0.0');
  assert.equal(formatVersionLabel(''), '');
});

test('normalizeBot maps v1 bot shape with gateway defaults', () => {
  const bot = normalizeBot({
    id: 'main',
    type: 'discord',
    running: true,
    gateway: { connected: true, ping: 42 },
  });
  assert.equal(bot.name, 'main');
  assert.equal(bot.enabled, true);
  assert.equal(bot.gateway.ping, 42);
  assert.equal(bot.gateway.reconnects, 0);
  assert.deepEqual(bot.plugins, []);
});

test('bot toggle: enable stopped is real, disable running is explicit unsupported', () => {
  assert.deepEqual(botTogglePlan({ id: 'a', running: false }, true), { kind: 'enable' });
  const plan = botTogglePlan({ id: 'a', running: true }, false);
  assert.equal(plan.kind, 'unsupported-disable');
  assert.match(plan.message, /停用单个/);
  assert.deepEqual(botTogglePlan({ id: 'a', running: true }, true), { kind: 'noop' });
  assert.match(botUnsupportedMessage('create'), /配置文件/);
  assert.match(botUnsupportedMessage('delete'), /配置文件/);
});

test('bot/provider test outcomes never fake ok', () => {
  assert.equal(botTestOutcome({ success: true, ping: 10 }).ok, true);
  assert.equal(botTestOutcome({ success: false, error: 'gateway is not connected' }).ok, false);
  assert.equal(providerTestOutcome({ status: 'ok' }).label, '通过');
  const failed = providerTestOutcome({ status: 'error', error: 'HTTP 401' });
  assert.equal(failed.ok, false);
  assert.equal(failed.detail, 'HTTP 401');
});

test('env placeholder: only ${NAME} / env:NAME, plaintext rejected', () => {
  assert.equal(normalizeEnvPlaceholder('${AI_API_KEY}'), '${AI_API_KEY}');
  assert.equal(normalizeEnvPlaceholder('env:AI_API_KEY'), '${AI_API_KEY}');
  assert.equal(normalizeEnvPlaceholder(''), '');
  assert.equal(normalizeEnvPlaceholder(REDACTED_KEY), REDACTED_KEY);
  assert.throws(() => normalizeEnvPlaceholder('sk-plaintext'), /环境变量占位/);
  assert.throws(() => normalizeEnvPlaceholder('${lower}'), /环境变量占位/);
});

test('buildProviderSourceConfig validates and normalizes', () => {
  assert.deepEqual(
    buildProviderSourceConfig({
      id: 'deepseek',
      apiBase: 'https://api.deepseek.com/v1/',
      keyEnv: 'env:DEEPSEEK_KEY',
      enabled: true,
    }),
    {
      id: 'deepseek',
      type: 'openai_chat_completion',
      provider_type: 'chat_completion',
      provider: 'openai-compatible',
      api_base: 'https://api.deepseek.com/v1',
      key: ['${DEEPSEEK_KEY}'],
      enable: true,
    },
  );
  assert.throws(
    () => buildProviderSourceConfig({ id: 'x', apiBase: 'https://e.com', keyEnv: 'sk-1' }),
    /环境变量占位/,
  );
  assert.throws(() => buildProviderSourceConfig({ apiBase: 'https://e.com' }), /模型商 ID/);
  assert.throws(
    () => buildProviderSourceConfig({ id: 'x', apiBase: 'ftp://e.com' }),
    /http/,
  );
});

test('buildProviderConfig derives id from source and model', () => {
  const config = buildProviderConfig({
    sourceId: 'openai',
    model: 'gpt-4o-mini',
    modalities: 'text, image',
    maxContextTokens: '128000',
  });
  assert.equal(config.id, 'openai/gpt-4o-mini');
  assert.deepEqual(config.modalities, ['text', 'image']);
  assert.equal(config.max_context_tokens, 128000);
  assert.throws(() => buildProviderConfig({ model: 'm' }), /模型 ID/);
});

test('normalizeProvider merges source fields and marks bot-config undeletable', () => {
  const source = normalizeProviderSource({
    id: 'openai',
    api_base: 'https://api.openai.com/v1',
    key: ['${AI_API_KEY}'],
    key_configured: true,
    enable: true,
  });
  assert.equal(source.keyEnv, 'AI_API_KEY');
  const provider = normalizeProvider(
    {
      id: 'openai/gpt-4o-mini',
      model: 'gpt-4o-mini',
      provider_source_id: 'openai',
      enable: false,
      is_default: true,
    },
    { openai: source },
  );
  assert.equal(provider.apiBase, 'https://api.openai.com/v1');
  assert.equal(provider.keyEnv, 'AI_API_KEY');
  assert.equal(provider.enabled, false);
  assert.equal(provider.deletable, true);

  const projected = normalizeProvider({
    id: 'main',
    model: 'gpt-4o-mini',
    managed_by: 'bot-config',
    api_key_configured: true,
  });
  assert.equal(projected.deletable, false);
  assert.equal(projected.keyConfigured, true);
});

test('effectiveNote and pageErrorMessage surface backend truth', () => {
  assert.match(effectiveNote({ effective: { applies: 'hot-reload' } }), /热重载/);
  assert.match(effectiveNote({ materialized_from: 'bot-config' }), /物化/);
  assert.equal(effectiveNote({}), '');
  assert.equal(
    pageErrorMessage({ response: { data: { message: 'provider already exists' } } }, '失败'),
    'provider already exists',
  );
  assert.equal(pageErrorMessage(new Error('boom'), '失败'), 'boom');
  assert.equal(pageErrorMessage(null, '失败'), '失败');
});

test('providerDefaultPlan only sets enabled managed chat providers', () => {
  const chat = {
    id: 'openai/gpt-4o-mini',
    providerType: 'chat_completion',
    enabled: true,
    isDefault: false,
    managedBy: 'config',
  };
  assert.deepEqual(providerDefaultPlan(chat), { kind: 'set' });
  assert.equal(providerDefaultPlan({ ...chat, isDefault: true }).kind, 'noop');
  const projected = providerDefaultPlan({ ...chat, managedBy: 'bot-config' });
  assert.equal(projected.kind, 'blocked');
  assert.match(projected.message, /机器人配置投影/);
  const embedding = providerDefaultPlan({ ...chat, providerType: 'embedding' });
  assert.equal(embedding.kind, 'blocked');
  assert.match(embedding.message, /chat_completion/);
  const disabled = providerDefaultPlan({ ...chat, enabled: false });
  assert.equal(disabled.kind, 'blocked');
  assert.match(disabled.message, /先启用/);
  assert.equal(providerDefaultPlan({}).kind, 'blocked');
  assert.equal(providerDefaultPlan(null).kind, 'blocked');
});

test('providerDefaultOutcome never claims applied without backend proof', () => {
  const applied = providerDefaultOutcome({
    default_provider_id: 'openai/gpt-4o-mini',
    effective: {
      saved: true,
      applied: true,
      restart_required: false,
      detail: 'Verified: runtime bot config now uses model "gpt-4o-mini"',
      default_provider_id: 'openai/gpt-4o-mini',
    },
  });
  assert.equal(applied.applied, true);
  assert.equal(applied.restartRequired, false);
  assert.equal(applied.defaultProviderId, 'openai/gpt-4o-mini');
  assert.match(applied.note, /Verified/);

  const pending = providerDefaultOutcome({
    default_provider_id: 'openai/gpt-4o-mini',
    effective: {
      saved: true,
      applied: false,
      restart_required: true,
      detail: 'Saved and published, but the runtime bot config did not switch',
    },
  });
  assert.equal(pending.saved, true);
  assert.equal(pending.applied, false);
  assert.equal(pending.restartRequired, true);
  assert.match(pending.note, /did not switch/);

  const bare = providerDefaultOutcome({});
  assert.equal(bare.applied, false);
  assert.match(bare.note, /尚未确认切换/);
});
