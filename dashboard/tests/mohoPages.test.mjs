import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  APP_NAME,
  formatVersionLabel,
  normalizeVersion,
  versionFromStatsPayload,
} from '../src/brand.mjs';
import {
  botTestOutcome,
  botTogglePlan,
  botWriteNote,
  buildBotCreateConfig,
  buildBotUpdateConfig,
  buildProviderConfig,
  buildProviderSourceConfig,
  effectiveNote,
  gatewayStatusLabel,
  isProviderDefault,
  normalizeBot,
  normalizeEnvPlaceholder,
  normalizeProvider,
  normalizeProviderSource,
  pageErrorMessage,
  providerClearDefaultPlan,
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

test('bot toggle: enable and disable both go to PATCH enabled, noop when unchanged', () => {
  assert.deepEqual(
    botTogglePlan({ id: 'a', enabled: false, running: false }, true),
    { kind: 'enable' },
  );
  assert.deepEqual(
    botTogglePlan({ id: 'a', enabled: true, running: true }, false),
    { kind: 'disable' },
  );
  // enabled 是配置真值：已启用但未加载（待热重载）时关开关是停用，不是 noop。
  assert.deepEqual(
    botTogglePlan({ id: 'a', enabled: true, running: false }, false),
    { kind: 'disable' },
  );
  assert.deepEqual(botTogglePlan({ id: 'a', enabled: true, running: true }, true), {
    kind: 'noop',
  });
  assert.deepEqual(botTogglePlan(null, true), { kind: 'noop' });
});

test('buildBotCreateConfig: discord config, ai only when filled, id validated like backend', () => {
  assert.deepEqual(
    buildBotCreateConfig({
      id: 'main-2',
      name: '主号',
      provider: 'deepseek',
      model: 'deepseek-chat',
      enabled: false,
    }),
    {
      id: 'main-2',
      name: '主号',
      type: 'discord',
      enabled: false,
      ai: { provider: 'deepseek', model: 'deepseek-chat' },
    },
  );
  // 名称留空退回 id；provider/model 留空不发 ai（用默认配置）。
  assert.deepEqual(buildBotCreateConfig({ id: 'x', name: ' ', provider: '', model: '' }), {
    id: 'x',
    name: 'x',
    type: 'discord',
    enabled: true,
  });
  assert.throws(() => buildBotCreateConfig({ id: '' }), /平台 ID/);
  assert.throws(() => buildBotCreateConfig({ id: '../evil' }), /平台 ID/);
  assert.throws(() => buildBotCreateConfig({ id: 'a..b' }), /平台 ID/);
  assert.throws(() => buildBotCreateConfig({ id: 'x.local' }), /平台 ID/);
  assert.throws(() => buildBotCreateConfig({ id: '-lead' }), /平台 ID/);
  // Discord token 直接填：进 discord_token，后端分流到 .env.local。
  assert.equal(
    buildBotCreateConfig({ id: 'x', discordToken: 'fake-discord-token-9876' }).discord_token,
    'fake-discord-token-9876',
  );
  assert.throws(
    () => buildBotCreateConfig({ id: 'x', discordToken: 'two words' }),
    /不能含空格/,
  );
});

test('buildBotUpdateConfig: patch omits blanks and id, empty patch rejected', () => {
  assert.deepEqual(
    buildBotUpdateConfig({ id: 'main', name: '新名', provider: '', model: 'm2', enabled: true }),
    { name: '新名', enabled: true, ai: { model: 'm2' } },
  );
  assert.throws(() => buildBotUpdateConfig({ name: '  ' }), /名称不能为空/);
  assert.throws(() => buildBotUpdateConfig({ provider: '', model: '' }), /没有可保存/);
  // 只改 token 也是合法保存；留空不发（保留原 token）。
  assert.deepEqual(buildBotUpdateConfig({ discordToken: 'fake-discord-token-9876' }), {
    discord_token: 'fake-discord-token-9876',
  });
});

test('botWriteNote surfaces backend note/hints verbatim, empty when absent', () => {
  const note = botWriteNote({
    note: 'config file written; hot-reload applies it',
    secret_env_hint: 'set DISCORD_TOKEN in the environment',
    runtime_error: 'set_enabled_failed',
    stripped_secret_fields: ['discord.token'],
  });
  assert.match(note, /hot-reload applies it/);
  assert.match(note, /DISCORD_TOKEN/);
  assert.match(note, /set_enabled_failed/);
  assert.match(note, /discord\.token/);
  assert.equal(botWriteNote({}), '');
  assert.equal(botWriteNote(null), '');
  const tokenNote = botWriteNote({
    discord_token: {
      masked: '••••••••9876',
      env_name: 'MOHO_BOT_MAIN_DISCORD_TOKEN',
      overridden_by_process_env: false,
    },
  });
  assert.match(tokenNote, /••••••••9876/);
  assert.match(tokenNote, /热重载/);
  assert.doesNotMatch(tokenNote, /fake-discord-token/);
});

test('normalizeBot keeps configured/config_file for write-capable rows', () => {
  const bot = normalizeBot({
    id: 'main',
    enabled: false,
    running: false,
    configured: true,
    config_file: 'data/config/bots/main.yaml',
  });
  assert.equal(bot.enabled, false);
  assert.equal(bot.configured, true);
  assert.equal(bot.configFile, 'data/config/bots/main.yaml');
  const withToken = normalizeBot({
    id: 'main',
    discord_token: {
      configured: true,
      masked: '••••••••9876',
      env_name: 'MOHO_BOT_MAIN_DISCORD_TOKEN',
      source: 'env-file',
    },
  });
  assert.equal(withToken.discordToken.masked, '••••••••9876');
  assert.equal(withToken.discordToken.configured, true);
});

test('gatewayStatusLabel distinguishes fallback/console/unconfigured', () => {
  assert.equal(gatewayStatusLabel({ connected: true, state: 'connected' }), '已连接');
  assert.equal(
    gatewayStatusLabel({ connected: false, state: 'console-fallback', fallback: true, fallbackReason: 'missing-discord-token' }),
    '未连接 · 控制台兜底（未配置 Discord token）',
  );
  assert.equal(gatewayStatusLabel({ connected: false, state: 'console' }), '控制台模式');
  assert.equal(gatewayStatusLabel({ connected: false, state: 'unconfigured', configured: false }), '未配置');
  assert.equal(gatewayStatusLabel({ connected: false, state: 'disconnected' }), '未连接');
  const bot = normalizeBot({
    id: 'main', running: true,
    gateway: { connected: false, state: 'console-fallback', configured: false, fallback: true, fallbackReason: 'missing-discord-token', platform: 'console', ping: -1 },
  });
  assert.equal(bot.gateway.connected, false);
  assert.equal(bot.gateway.state, 'console-fallback');
  assert.equal(bot.gateway.fallback, true);
  assert.equal(
    botTestOutcome({ success: false, connected: false, state: 'console-fallback', fallback: true, fallbackReason: 'missing-discord-token', error: 'x' }).label,
    '未连接 · 控制台兜底（未配置 Discord token）',
  );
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
  // 明文 key 直接填：进 key_plaintext，后端分流到 .env.local 只留占位。
  const filled = buildProviderSourceConfig({
    id: 'x',
    apiBase: 'https://e.com/v1',
    keyPlaintext: 'fake-provider-key-4321',
  });
  assert.equal(filled.key_plaintext, 'fake-provider-key-4321');
  assert.deepEqual(filled.key, []);
  assert.throws(
    () => buildProviderSourceConfig({ id: 'x', apiBase: 'https://e.com', keyPlaintext: '${AI_API_KEY}' }),
    /env 占位字段/,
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
  const masked = normalizeProviderSource({
    id: 'filled',
    api_base: 'https://e.com/v1',
    key: ['${MOHO_PROVIDER_FILLED_ABC123_API_KEY}'],
    key_masked: '••••••••4321',
    key_source: 'env',
    key_configured: true,
  });
  assert.equal(masked.keyMasked, '••••••••4321');
  assert.equal(masked.keySource, 'env');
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

test('provider default plans accept drawer raw rows and clear only the default', () => {
  // 聊天抽屉原始行形状（后端 schema providerView）。
  const raw = {
    id: 'openai/gpt-4o-mini',
    provider_type: 'chat_completion',
    type: 'openai_chat_completion',
    enable: true,
    is_default: false
  };
  assert.equal(isProviderDefault(raw), false);
  assert.deepEqual(providerDefaultPlan(raw), { kind: 'set' });
  assert.equal(providerDefaultPlan({ ...raw, is_default: true }).kind, 'noop');
  assert.equal(providerDefaultPlan({ ...raw, enable: false }).kind, 'blocked');
  assert.equal(
    providerDefaultPlan({ ...raw, managed_by: 'bot-config' }).kind,
    'blocked'
  );
  assert.equal(isProviderDefault({ isDefault: true }), true);
  assert.equal(isProviderDefault(null), false);

  assert.deepEqual(providerClearDefaultPlan({ ...raw, is_default: true }), {
    kind: 'clear'
  });
  assert.deepEqual(providerClearDefaultPlan({ id: raw.id, isDefault: true }), {
    kind: 'clear'
  });
  assert.equal(providerClearDefaultPlan(raw).kind, 'noop');
  assert.equal(providerClearDefaultPlan({}).kind, 'blocked');
  assert.equal(providerClearDefaultPlan(null).kind, 'blocked');
});

test('providerDefaultOutcome treats cleared default as unapplied until verified', () => {
  // 后端清除默认恒 applied=false（回退 bot/env 未实测）。
  const cleared = providerDefaultOutcome(
    {
      provider: null,
      default_provider_id: null,
      effective: {
        saved: true,
        applied: false,
        restart_required: false,
        detail: 'Default provider cleared or disabled; Not verified as applied yet.',
        default_provider_id: null
      }
    },
    null
  );
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.applied, false);
  assert.equal(cleared.defaultProviderId, '');
  assert.match(cleared.note, /Not verified/);

  const bareCleared = providerDefaultOutcome({}, null);
  assert.equal(bareCleared.cleared, true);
  assert.equal(bareCleared.applied, false);
  assert.match(bareCleared.note, /尚未确认回退/);

  const inferred = providerDefaultOutcome({ default_provider_id: null });
  assert.equal(inferred.cleared, true);
  const set = providerDefaultOutcome(
    { default_provider_id: 'openai/gpt-4o-mini' },
    'openai/gpt-4o-mini'
  );
  assert.equal(set.cleared, false);
});

test('drawer and entry page share the default-provider wiring', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const entry = read('../src/views/ProviderPage.vue');
  assert.match(entry, /清除默认/);
  assert.match(entry, /providerClearDefaultPlan/);
  assert.match(entry, /applyDefaultChange\(item, null\)/);
  assert.match(entry, /providerApi\.setDefault\(targetId\)/);

  const panel = read('../src/components/provider/ProviderModelsPanel.vue');
  assert.match(panel, /isProviderDefault\(entry\.provider\)/);
  assert.match(panel, /models\.defaultBadge/);
  assert.match(panel, /emit\('set-default-provider', entry\.provider\)/);

  const sources = read('../src/composables/useProviderSources.ts');
  assert.match(sources, /providerDefaultPlan\(provider\)/);
  assert.match(sources, /providerApi\.setDefault\(String\(provider\.id\)\)/);
  assert.match(sources, /providerDefaultOutcome\(/);
  assert.match(sources, /outcome\.applied/);

  const menu = read('../src/components/shared/ProviderSelectMenu.vue');
  assert.match(menu, /provider\.is_default/);
  assert.match(menu, /models\.defaultBadge/);
});
