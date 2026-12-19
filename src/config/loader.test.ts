/**
 * ConfigLoader behaviour: defaults, inheritance, env precedence, fault tolerance.
 */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EventBus } from '../core/event.js';
import { createNullLogger, type Logger } from '../core/logger.js';
import { ConfigLoader, mergeEnvLayer, parseEnvFile } from './loader.js';

const logger = createNullLogger();

const ENV_KEYS = [
  'LOG_LEVEL',
  'DISCORD_TOKEN',
  'AI_API_KEY',
  'AI_BASE_URL',
  'AI_MODEL',
  'MOHO_ADAPTER',
  'MOHO_STORAGE_PATH',
  'MOHO_BOT_MAIN_DISCORD_TOKEN',
  'MOHO_BOT_MAIN_AI_MODEL',
  'MOHO_BOT_MAIN_AI_API_KEY',
  'MOHO_BOT_MAIN_AI_BASE_URL',
  'VISION_SECRET',
  'OCR_SECRET',
  'NVIDIA_API_KEY',
  'NVIDIA_NIM_API_KEY',
  'MOHO_TEST_PROVIDER_KEY',
  'MOHO_TEST_MISSING_KEY',
];

let rootDir = '';
let savedEnv: Record<string, string | undefined> = {};

async function writeGlobal(body: string): Promise<void> {
  await mkdir(path.join(rootDir, 'data', 'config'), { recursive: true });
  await writeFile(path.join(rootDir, 'data', 'config', 'global.yaml'), body, 'utf8');
}

async function writeBot(name: string, body: string): Promise<void> {
  await mkdir(path.join(rootDir, 'data', 'config', 'bots'), { recursive: true });
  await writeFile(path.join(rootDir, 'data', 'config', 'bots', name), body, 'utf8');
}

function newLoader(events?: EventBus): ConfigLoader {
  return events ? new ConfigLoader({ rootDir, logger, events }) : new ConfigLoader({ rootDir, logger });
}

beforeEach(async () => {
  rootDir = await mkdtemp(path.join(os.tmpdir(), 'mohobot-config-'));
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(rootDir, { recursive: true, force: true });
});

describe('parseEnvFile', () => {
  it('handles comments, quotes and inline comments', () => {
    const parsed = parseEnvFile(
      ['# a comment', '', 'AI_MODEL=deepseek-chat', 'QUOTED="hello world"', "SINGLE='x y'", 'ADAPTER=console   # trailing'].join('\n'),
    );
    expect(parsed).toEqual({
      AI_MODEL: 'deepseek-chat',
      QUOTED: 'hello world',
      SINGLE: 'x y',
      ADAPTER: 'console',
    });
  });

  it('never lets a blank duplicate erase an earlier value', () => {
    const parsed = parseEnvFile(['MOHO_ADMIN_TOKEN=preset-token', 'MOHO_ADMIN_TOKEN=', 'AI_MODEL=', 'AI_MODEL=late-model'].join('\n'));
    expect(parsed).toEqual({ MOHO_ADMIN_TOKEN: 'preset-token', AI_MODEL: 'late-model' });
  });

  it('mergeEnvLayer: blank values never overwrite a real value', () => {
    const target: Record<string, string | undefined> = { MOHO_ADMIN_TOKEN: 'preset-token', EMPTY: '' };
    mergeEnvLayer(target, { MOHO_ADMIN_TOKEN: '', AI_MODEL: '  ', NEW_KEY: 'value' });
    expect(target['MOHO_ADMIN_TOKEN']).toBe('preset-token');
    expect(target['NEW_KEY']).toBe('value');
    mergeEnvLayer(target, { MOHO_ADMIN_TOKEN: 'rotated-token' });
    expect(target['MOHO_ADMIN_TOKEN']).toBe('rotated-token');
  });
});

describe('ConfigLoader', () => {
  it('fills in schema defaults and derives the bot id from the filename', async () => {
    await writeGlobal('logLevel: debug\n');
    await writeBot('main.yaml', 'name: Main\n');

    const cfg = await newLoader().load();

    expect(cfg.global.logLevel).toBe('debug');
    expect(cfg.global.storage.driver).toBe('sqlite');
    expect(cfg.global.supervisor.autoRestart).toBe(true);
    expect(cfg.bots).toHaveLength(1);

    const bot = cfg.bots[0];
    expect(bot?.id).toBe('main');
    expect(bot?.name).toBe('Main');
    expect(bot?.enabled).toBe(true);
    expect(bot?.adapter).toBe('discord');
    expect(bot?.ai.model).toBe('gpt-4o-mini');
    expect(bot?.ai.baseUrl).toBe('https://api.openai.com/v1');
    expect(bot?.session.maxMessages).toBe(20);
    expect(bot?.session.scope).toBe('user');
    expect(bot?.discord.maxReplyLength).toBe(1900);
    expect(cfg.rootDir).toBe(path.resolve(rootDir));
  });

  it('resolves an opt-in administrator bot allowlist', async () => {
    await writeBot('main.yaml', ['name: 墨染荷韵', 'admin:', '  enabled: true', '  userIds:', '    - "123"', ''].join('\n'));
    const cfg = await newLoader().load();
    expect(cfg.bots[0]?.admin).toEqual({ enabled: true, userIds: ['123'], roleNames: ['Bot 管理'], guildIds: [] });
  });

  it('keeps legacy tracked-only fixtures working unchanged', async () => {
    await writeGlobal(['version: 1', 'logLevel: debug', 'session:', '  maxMessages: 7', ''].join('\n'));
    await writeBot('legacy.yaml', ['name: Legacy', 'session:', '  scope: channel', ''].join('\n'));
    const cfg = await newLoader().load();
    expect(cfg.global.version).toBe(1);
    expect(cfg.global.session.maxMessages).toBe(7);
    expect(cfg.bots[0]).toMatchObject({ id: 'legacy', name: 'Legacy' });
    expect(cfg.bots[0]).not.toHaveProperty('version');
    expect(cfg.bots[0]?.session.scope).toBe('channel');
  });

  it('maps legacy multi-provider fields into options with new options winning', async () => {
    await writeGlobal(['ai:','  profiles:','    old: { baseUrl: https://old.example, model: old }','  defaultProfile: old','  budget: { rpm: 5 }','  options:','    defaultProfile: newer','    budget: { concurrency: 2 }',''].join('\n'));
    const ai = (await newLoader().load()).global.ai;
    expect(ai.options).toMatchObject({ profiles:{old:{model:'old'}}, defaultProfile:'newer', budget:{rpm:5,concurrency:2} });
  });

  it('uses canonical NVIDIA_NIM_API_KEY before NVIDIA_API_KEY alias', async () => {
    await writeGlobal('ai:\n  apiKey: yaml\n');
    process.env['NVIDIA_API_KEY']='alias'; process.env['NVIDIA_NIM_API_KEY']='canonical';
    expect((await newLoader().load()).global.ai.apiKey).toBe('canonical');
  });

  it('reloads an isolated env snapshot without mutating process.env', async () => {
    await writeGlobal('logLevel: info\n');
    await writeFile(path.join(rootDir, '.env.local'), 'AI_MODEL=file-one\nSNAPSHOT_ONLY=present\nMOHO_ADMIN_TOKEN=local-admin-token\nMOHO_ADMIN_PORT=4321\n');
    const loader = newLoader();
    const first=await loader.load();expect(first.global.ai.model).toBe('file-one');expect(first.global.admin).toMatchObject({token:'local-admin-token',port:4321});
    expect(process.env['SNAPSHOT_ONLY']).toBeUndefined();
    await writeFile(path.join(rootDir, '.env.local'), 'AI_MODEL=file-two\n');
    expect((await loader.reload()).global.ai.model).toBe('file-two');
    expect(process.env['SNAPSHOT_ONLY']).toBeUndefined();
    await rm(path.join(rootDir, '.env.local'));
    expect((await loader.reload()).global.ai.model).not.toBe('file-two');
  });

  it('empty env values never shadow the preset admin token or model', async () => {
    await writeGlobal('logLevel: info\n');
    await writeBot('main.yaml', 'name: Main\n');
    await writeFile(path.join(rootDir, '.env'), 'MOHO_ADMIN_TOKEN=preset-admin-token\nAI_MODEL=file-model\n');
    await mkdir(path.join(rootDir, 'data'), { recursive: true });
    // Blank .env.local entries and blank process-env variables (as a
    // container runtime may inject) must not erase the preset values:
    // an erased master token would reopen unauthenticated setup.
    await writeFile(path.join(rootDir, 'data', '.env.local'), 'MOHO_ADMIN_TOKEN=\nAI_MODEL=\n');
    const prevToken = process.env['MOHO_ADMIN_TOKEN'];
    process.env['MOHO_ADMIN_TOKEN'] = '';
    process.env['AI_MODEL'] = '   ';
    try {
      const cfg = await newLoader().load();
      expect(cfg.global.admin.token).toBe('preset-admin-token');
      expect(cfg.global.ai.model).toBe('file-model');
    } finally {
      if (prevToken === undefined) delete process.env['MOHO_ADMIN_TOKEN'];
      else process.env['MOHO_ADMIN_TOKEN'] = prevToken;
    }
  });

  it('deep-merges global, bot and provider local overrides without creating duplicate bots', async () => {
    await mkdir(path.join(rootDir, 'data'), { recursive: true });
    await writeGlobal(['logLevel: info', 'session:', '  maxMessages: 5', '  ttlSeconds: 60', 'ai:', '  options:', '    budget:', '      rpm: 10', '      concurrency: 2', ''].join('\n'));
    await writeFile(path.join(rootDir, 'data', 'config', 'global.local.yaml'), ['session:', '  maxMessages: 9', 'ai:', '  options:', '    budget:', '      concurrency: 4', 'futureGlobal:', '  enabled: true', ''].join('\n'));
    await writeFile(path.join(rootDir, 'data', 'provider.yaml'), ['provider: openai-compatible', 'model: tracked-model', 'options:', '  headers:', '    x-one: tracked', '    x-two: tracked', ''].join('\n'));
    await writeFile(path.join(rootDir, 'data', 'provider.local.yaml'), ['model: local-provider-model', 'options:', '  headers:', '    x-two: local', ''].join('\n'));
    await writeBot('main.yaml', ['name: Main', 'ai:', '  options:', '    budget:', '      rpm: 20', 'session:', '  scope: user', ''].join('\n'));
    await writeBot('main.local.yaml', ['name: Local Main', 'ai:', '  options:', '    budget:', '      concurrency: 4', 'session:', '  threadContext: inherit-parent', 'futureBotField: true', ''].join('\n'));

    const cfg = await newLoader().load();
    expect(cfg.bots).toHaveLength(1);
    expect(cfg.bots[0]?.id).toBe('main');
    expect(cfg.bots[0]?.name).toBe('Local Main');
    expect(cfg.bots[0]?.session).toMatchObject({ maxMessages: 9, ttlSeconds: 60, scope: 'user', threadContext: 'inherit-parent' });
    expect(cfg.bots[0]?.ai.model).toBe('local-provider-model');
    expect(cfg.bots[0]?.ai.options).toMatchObject({ budget: { rpm: 20, concurrency: 4 } });
  });

  it('deep-merges tracked and local provider options', async () => {
    await writeGlobal('logLevel: info\n');
    await mkdir(path.join(rootDir, 'data'), { recursive: true });
    await writeFile(path.join(rootDir, 'data', 'provider.yaml'), ['options:', '  headers:', '    x-one: tracked', '    x-two: tracked', ''].join('\n'));
    await writeFile(path.join(rootDir, 'data', 'provider.local.yaml'), ['options:', '  headers:', '    x-two: local', ''].join('\n'));
    await writeBot('main.yaml', 'name: Main\n');
    const cfg = await newLoader().load();
    expect(cfg.global.ai.options).toEqual({ headers: { 'x-one': 'tracked', 'x-two': 'local' } });
  });

  it('keeps environment precedence above all local YAML overrides', async () => {
    await writeGlobal(['ai:', '  model: tracked', ''].join('\n'));
    await writeFile(path.join(rootDir, 'data', 'config', 'global.local.yaml'), ['logLevel: debug', 'ai:', '  model: local-global', ''].join('\n'));
    await writeBot('main.yaml', ['ai:', '  model: tracked-bot', ''].join('\n'));
    await writeBot('main.local.yaml', ['ai:', '  model: local-bot', ''].join('\n'));
    process.env['LOG_LEVEL'] = 'error';
    process.env['AI_MODEL'] = 'global-env';
    process.env['MOHO_BOT_MAIN_AI_MODEL'] = 'bot-env';
    const cfg = await newLoader().load();
    expect(cfg.global.logLevel).toBe('error');
    expect(cfg.global.ai.model).toBe('global-env');
    expect(cfg.bots[0]?.ai.model).toBe('bot-env');
  });

  it('uses only the enabled default provider selected by private data/config.json', async () => {
    await writeGlobal('logLevel: info\n');
    await writeBot('main.yaml', 'name: Main\n');
    await mkdir(path.join(rootDir, 'data'), { recursive: true });
    await writeFile(path.join(rootDir, 'data', 'config.json'), JSON.stringify({
      config_version: 2,
      platform_settings: { rate_limit: { time: 60, count: 30, strategy: 'stall' } },
      provider_sources: [
        { id: 'siliconflow', provider: 'siliconflow', enable: true, api_base: 'https://api.siliconflow.cn/v1', key: ['data-config-secret'], timeout: 120 },
        { id: 'disabled', provider: 'openai-compatible', enable: false, api_base: 'https://disabled.example/v1', key: ['disabled-secret'] },
      ],
      provider: [
        { id: 'siliconflow/selected', enable: true, provider_source_id: 'siliconflow', model: 'Qwen/Qwen3-8B' },
        { id: 'siliconflow/other', enable: true, provider_source_id: 'siliconflow', model: 'deepseek-ai/DeepSeek-V4-Flash' },
      ],
      provider_settings: { default_provider_id: 'siliconflow/selected', fallback_chat_models: ['siliconflow/other'], request_max_retries: 5 },
      mohobot: { discord: { token: 'data-config-discord-token' }, admin: { token: 'data-config-admin-token', host: '127.0.0.1', port: 4321 } },
    }), 'utf8');
    process.env['AI_MODEL'] = 'env-must-not-win';
    const cfg = await newLoader().load();
    expect(cfg.bots[0]?.ai).toMatchObject({ provider: 'openai-compatible', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'data-config-secret', model: 'Qwen/Qwen3-8B', timeoutMs: 120_000, retries: 5 });
    expect(cfg.bots[0]?.ai.options).toMatchObject({ dataConfig: { providerId: 'siliconflow/selected', sourceId: 'siliconflow' } });
    expect(cfg.global.admin).toMatchObject({ token: 'data-config-admin-token', host: '127.0.0.1', port: 4321 });
    expect(cfg.bots[0]?.discord.token).toBe('data-config-discord-token');
  });

  it('selects the Kilo free reasoning model without any local token ceiling', async () => {
    await writeGlobal('logLevel: info\n'); await writeBot('main.yaml', 'name: Main\n'); await mkdir(path.join(rootDir, 'data'), { recursive: true });
    await writeFile(path.join(rootDir, 'data', 'config.json'), JSON.stringify({ provider_sources: [{ id: 'kilo', provider: 'kilo', enable: true, api_base: 'https://api.kilo.ai/api/gateway/v1', key: ['kilo-key'] }], provider: [{ id: 'kilo/hy3', enable: true, provider_source_id: 'kilo', model: 'tencent/hy3:free' }], provider_settings: { default_provider_id: 'kilo/hy3' } }), 'utf8');
    const cfg = await newLoader().load();
    expect(cfg.bots[0]?.ai).toMatchObject({ provider: 'kilo', model: 'tencent/hy3:free' });
    expect(cfg.bots[0]?.ai).not.toHaveProperty('maxTokens');
  });

  it('projects a dashboard duck default provider onto the duck plugin', async () => {
    await writeGlobal('logLevel: info\n'); await writeBot('main.yaml', 'name: Main\n'); await mkdir(path.join(rootDir, 'data'), { recursive: true });
    await writeFile(path.join(rootDir, 'data', 'config.json'), JSON.stringify({ provider_sources: [{ id: 'duck', provider: 'duck', enable: true, api_base: 'https://duck.ai', key: ['duck-placeholder'] }], provider: [{ id: 'duck/luna', enable: true, provider_source_id: 'duck', model: 'gpt-6-luna' }], provider_settings: { default_provider_id: 'duck/luna' } }), 'utf8');
    const cfg = await newLoader().load();
    expect(cfg.bots[0]?.ai).toMatchObject({ provider: 'duck', model: 'gpt-6-luna', baseUrl: 'https://duck.ai' });
  });

  it('lets global.yaml override data/provider.yaml defaults', async () => {
    await mkdir(path.join(rootDir, 'data'), { recursive: true });
    await writeFile(
      path.join(rootDir, 'data', 'provider.yaml'),
      ['provider: kilo', 'model: tencent/hy3:free', 'maxTokens: 2048', 'temperature: 0.1', 'options:', '  budget:', '    maxTokens:', '      reply: 2048', ''].join('\n'),
      'utf8',
    );
    await writeGlobal(['ai:', '  model: global-model', '  temperature: 0.7', ''].join('\n'));
    await writeBot('main.yaml', 'name: Main\n');

    const cfg = await newLoader().load();
    expect(cfg.global.ai.provider).toBe('kilo');
    expect(cfg.global.ai.model).toBe('global-model');
    expect(cfg.global.ai.temperature).toBe(0.7);
    expect(cfg.global.ai.options).toMatchObject({ budget: { maxTokens: { reply: 2048 } } });
  });

  it('keeps media disabled by default and resolves inherited per-bot providers from env key names', async () => {
    await writeGlobal(['media:','  enabled: true','  hostAllowlist: [cdn.discordapp.com]','  vision:','    enabled: true','    model: global-vision','    apiKeyEnv: VISION_SECRET','  ocr:','    enabled: true','    apiKeyEnv: OCR_SECRET',''].join('\n'));
    await writeBot('main.yaml',['media:','  vision:','    model: bot-vision',''].join('\n'));
    process.env['VISION_SECRET']='vision-secret-value';
    const cfg=await newLoader().load(); const media=cfg.bots[0]!.media;
    expect(media.enabled).toBe(true); expect(media.hostAllowlist).toEqual(['cdn.discordapp.com']);
    expect(media.vision).toMatchObject({enabled:true,model:'bot-vision',apiKey:'vision-secret-value',apiKeyEnv:'VISION_SECRET'});
    expect(media.ocr.enabled).toBe(false); expect(media.ocr.apiKey).toBe('');
    delete process.env['VISION_SECRET'];
    const zero=await newLoader().load(); expect(zero.bots[0]!.media.vision.enabled).toBe(false);
  });

  it('keeps synthesized zero-config media disabled',async()=>{await writeGlobal('logLevel: info\n');const cfg=await newLoader().load();expect(cfg.bots[0]?.media.enabled).toBe(false);expect(cfg.bots[0]?.media.hostAllowlist).toEqual(['cdn.discordapp.com','media.discordapp.net']);expect(cfg.bots[0]?.media.vision.enabled).toBe(false);});

  it('lets a bot override inherited global ai/session values', async () => {
    await writeGlobal(
      ['ai:', '  model: global-model', '  temperature: 0.2', 'session:', '  maxMessages: 5', '  ttlSeconds: 60', ''].join('\n'),
    );
    await writeBot('main.yaml', ['ai:', '  model: bot-model', 'session:', '  maxMessages: 9', ''].join('\n'));

    const cfg = await newLoader().load();
    const bot = cfg.bots[0];

    expect(bot?.ai.model).toBe('bot-model');
    expect(bot?.ai.temperature).toBe(0.2);
    expect(bot?.session.maxMessages).toBe(9);
    expect(bot?.session.ttlSeconds).toBe(60);
    expect(cfg.global.ai.model).toBe('global-model');
  });

  it('defaults context summaries on and deep-merges per-bot overrides over global ones', async () => {
    await writeGlobal(['session:', '  contextSummary:', '    trimAtRounds: 30', '    maxSummaryChars: 900', ''].join('\n'));
    await writeBot('main.yaml', ['session:', '  contextSummary:', '    trimAtRounds: 12', ''].join('\n'));
    await writeBot('quiet.yaml', ['session:', '  contextSummary:', '    enabled: false', ''].join('\n'));
    await writeBot('plain.yaml', ['name: Plain', ''].join('\n'));

    const cfg = await newLoader().load();
    const byId = (id: string) => cfg.bots.find((b) => b.id === id)?.session.contextSummary;

    expect(cfg.global.session.contextSummary).toMatchObject({ enabled: true, trimAtRounds: 30, maxSummaryChars: 900, trimRemoveRounds: 15 });
    // Bot tweaks one knob: it wins, the global knob it did not touch survives.
    expect(byId('main')).toMatchObject({ enabled: true, trimAtRounds: 12, maxSummaryChars: 900 });
    // Bot opts out without clobbering the inherited tuning.
    expect(byId('quiet')).toMatchObject({ enabled: false, trimAtRounds: 30, maxSummaryChars: 900 });
    // No override: pure global.
    expect(byId('plain')).toMatchObject({ enabled: true, trimAtRounds: 30 });
  });

  it('keeps a global opt-out when a bot only tunes another summary knob', async () => {
    await writeGlobal(['session:', '  contextSummary:', '    enabled: false', ''].join('\n'));
    await writeBot('main.yaml', ['session:', '  contextSummary:', '    trimAtRounds: 8', ''].join('\n'));
    const cfg = await newLoader().load();
    expect(cfg.bots[0]?.session.contextSummary).toMatchObject({ enabled: false, trimAtRounds: 8 });
  });

  it('gives env vars precedence over yaml, and per-bot env over global env', async () => {
    await writeGlobal(['logLevel: info', 'ai:', '  model: yaml-model', ''].join('\n'));
    await writeBot('main.yaml', ['ai:', '  model: bot-yaml-model', ''].join('\n'));

    process.env['LOG_LEVEL'] = 'warn';
    process.env['AI_MODEL'] = 'env-model';
    process.env['AI_API_KEY'] = 'env-api-key-1234567890';
    process.env['DISCORD_TOKEN'] = 'env-discord-token-1234567890';
    process.env['MOHO_ADAPTER'] = 'console';
    process.env['MOHO_STORAGE_PATH'] = '/tmp/moho-env.db';

    let cfg = await newLoader().load();
    let bot = cfg.bots[0];

    expect(cfg.global.logLevel).toBe('warn');
    expect(cfg.global.storage.path).toBe('/tmp/moho-env.db');
    expect(bot?.ai.model).toBe('env-model');
    expect(bot?.ai.apiKey).toBe('env-api-key-1234567890');
    expect(bot?.discord.token).toBe('env-discord-token-1234567890');
    expect(bot?.adapter).toBe('console');

    process.env['MOHO_BOT_MAIN_AI_MODEL'] = 'bot-env-model';
    process.env['MOHO_BOT_MAIN_DISCORD_TOKEN'] = 'bot-env-token-1234567890';

    cfg = await newLoader().load();
    bot = cfg.bots[0];
    expect(bot?.ai.model).toBe('bot-env-model');
    expect(bot?.discord.token).toBe('bot-env-token-1234567890');
  });

  it('reads a .env file without clobbering real environment variables', async () => {
    await writeGlobal('logLevel: info\n');
    await writeBot('main.yaml', 'name: Main\n');
    await writeFile(
      path.join(rootDir, '.env'),
      ['# secrets', 'AI_MODEL=dotenv-model', 'AI_API_KEY="dotenv-key-1234567890"', 'LOG_LEVEL=error'].join('\n'),
      'utf8',
    );

    process.env['LOG_LEVEL'] = 'trace';

    const cfg = await newLoader().load();
    expect(cfg.bots[0]?.ai.model).toBe('dotenv-model');
    expect(cfg.bots[0]?.ai.apiKey).toBe('dotenv-key-1234567890');
    // Real env wins over the .env file.
    expect(cfg.global.logLevel).toBe('trace');
  });

  it('skips invalid bot files but still loads their valid siblings', async () => {
    await writeGlobal('logLevel: info\n');
    await writeBot('main.yaml', 'name: Main\n');
    await writeBot('bad-schema.yaml', 'enabled: notabool\n');
    await writeBot('bad-syntax.yaml', 'name: [unterminated\n');
    await writeBot('ignored.txt', 'not a yaml file\n');

    const cfg = await newLoader().load();

    expect(cfg.bots.map((b) => b.id)).toEqual(['main']);
  });

  it('synthesizes a default "main" bot when no bot files exist', async () => {
    await writeGlobal('logLevel: info\n');

    const cfg = await newLoader().load();

    expect(cfg.bots).toHaveLength(1);
    expect(cfg.bots[0]?.id).toBe('main');
    expect(cfg.bots[0]?.name).toBe('moa');
    expect(cfg.bots[0]?.ai.model).toBe('gpt-4o-mini');
  });

  it('falls back to defaults when global.yaml is missing entirely', async () => {
    const cfg = await newLoader().load();
    expect(cfg.global.logLevel).toBe('info');
    expect(cfg.bots[0]?.id).toBe('main');
  });

  it('reload() keeps the previous good config when global.yaml is corrupted', async () => {
    await writeGlobal(['logLevel: debug', 'ai:', '  model: good-model', ''].join('\n'));
    await writeBot('main.yaml', 'name: Main\n');

    const failures: Array<{ path: string; error: string }> = [];
    const reloads: Array<{ path: string }> = [];
    const events = new EventBus();
    events.on('config:reload:failed', (p) => void failures.push(p));
    events.on('config:reload', (p) => void reloads.push(p));

    const loader = newLoader(events);
    const good = await loader.load();
    expect(good.global.logLevel).toBe('debug');

    // A healthy reload emits config:reload.
    const again = await loader.reload();
    expect(again.global.ai.model).toBe('good-model');
    expect(reloads).toHaveLength(1);
    expect(failures).toHaveLength(0);

    await writeGlobal('logLevel: [corrupted\n');

    const afterCorruption = await loader.reload();

    expect(afterCorruption.global.logLevel).toBe('debug');
    expect(afterCorruption.global.ai.model).toBe('good-model');
    expect(afterCorruption).toBe(loader.current());
    expect(reloads).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.path).toContain('global.yaml');

    // And it recovers once the file is fixed again.
    await writeGlobal('logLevel: error\n');
    const recovered = await loader.reload();
    expect(recovered.global.logLevel).toBe('error');
    expect(reloads).toHaveLength(2);
  });

  it('accepts secrets in yaml and current() tracks the last good config', async () => {
    await writeGlobal('logLevel: info\n');
    await writeBot('main.yaml', ['discord:', '  token: yaml-token-1234567890', 'ai:', '  apiKey: yaml-key-1234567890', ''].join('\n'));

    const loader = newLoader();
    expect(loader.current()).toBeUndefined();

    const cfg = await loader.load();
    expect(cfg.bots[0]?.discord.token).toBe('yaml-token-1234567890');
    expect(cfg.bots[0]?.ai.apiKey).toBe('yaml-key-1234567890');
    expect(loader.current()).toBe(cfg);
  });
});

describe('data/ relocation', () => {
  it('loads config and env exclusively from data/', async () => {
    await writeGlobal('logLevel: warn\n');
    await writeBot('main.yaml', 'name: Volume Bot\n');
    await writeFile(path.join(rootDir, 'data', '.env'), 'AI_MODEL=base-model\n');
    await writeFile(path.join(rootDir, 'data', '.env.local'), 'AI_MODEL=local-model\n');
    const loader = newLoader();
    const cfg = await loader.load();
    expect(loader.configDir).toBe(path.join(rootDir, 'data', 'config'));
    expect(cfg.global.logLevel).toBe('warn');
    expect(cfg.bots[0]?.name).toBe('Volume Bot');
    expect(cfg.bots[0]?.ai.model).toBe('local-model');
  });

  it('lets data/ env files override a pre-relocation root copy', async () => {
    await writeGlobal('logLevel: info\n');
    await writeBot('main.yaml', 'name: Main\n');
    await writeFile(path.join(rootDir, '.env.local'), 'AI_MODEL=root-model\n');
    await writeFile(path.join(rootDir, 'data', '.env.local'), 'AI_MODEL=data-model\n');
    expect((await newLoader().load()).bots[0]?.ai.model).toBe('data-model');
  });

  it('still reads a pre-relocation config/ tree when data/config is absent', async () => {
    await mkdir(path.join(rootDir, 'config', 'bots'), { recursive: true });
    await writeFile(path.join(rootDir, 'config', 'global.yaml'), 'logLevel: error\n');
    await writeFile(path.join(rootDir, 'config', 'bots', 'legacy.yaml'), 'id: legacy\nname: Legacy\n');
    const loader = newLoader();
    const cfg = await loader.load();
    expect(loader.configDir).toBe(path.join(rootDir, 'config'));
    expect(cfg.global.logLevel).toBe('error');
    expect(cfg.bots[0]?.id).toBe('legacy');
  });

  it('prefers data/config over a leftover legacy tree', async () => {
    await writeGlobal('logLevel: warn\n');
    await mkdir(path.join(rootDir, 'config'), { recursive: true });
    await writeFile(path.join(rootDir, 'config', 'global.yaml'), 'logLevel: error\n');
    const loader = newLoader();
    expect(loader.configDir).toBe(path.join(rootDir, 'data', 'config'));
    expect((await loader.load()).global.logLevel).toBe('warn');
  });
});

describe('data/config.json projection', () => {
  interface LogEntry { level: string; obj: unknown; msg?: string }
  function capturingLogger(): { logger: Logger; entries: LogEntry[] } {
    const entries: LogEntry[] = [];
    const record = (level: string) => (obj: unknown, msg?: string) => { entries.push({ level, obj, msg }); };
    const logger: Logger = {
      trace: record('trace'), debug: record('debug'), info: record('info'),
      warn: record('warn'), error: record('error'), fatal: record('fatal'),
      child: () => logger,
    };
    return { logger, entries };
  }

  async function writeDataConfig(body: unknown): Promise<string> {
    await mkdir(path.join(rootDir, 'data'), { recursive: true });
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    await writeFile(path.join(rootDir, 'data', 'config.json'), text, 'utf8');
    return text;
  }

  it('resolves a ${ENV} source key and deep-merges the projection over global/local/bot routing', async () => {
    await writeGlobal([
      'ai:',
      '  model: global-model',
      '  temperature: 0.3',
      '  stream: true',
      '  options:',
      '    defaultProfile: main-profile',
      '    profiles:',
      '      main-profile: { baseUrl: https://profiles.example/v1, model: profile-model }',
      '      backup: { baseUrl: https://backup.example/v1, model: backup-model }',
      '    taskRoutes:',
      '      summary: backup',
      '    budget: { rpm: 10, concurrency: 2 }',
      '',
    ].join('\n'));
    // system-config writes global.local.yaml; its routing must survive too.
    await writeFile(path.join(rootDir, 'data', 'config', 'global.local.yaml'), [
      'ai:',
      '  options:',
      '    budget: { concurrency: 4 }',
      '',
    ].join('\n'));
    await writeBot('main.yaml', [
      'name: Main',
      'ai:',
      '  temperature: 0.6',
      '  options:',
      '    budget: { rpm: 20 }',
      '    botOnly: keep-me',
      '',
    ].join('\n'));
    await writeDataConfig({
      provider_sources: [
        { id: 'vendor', provider: 'vendor', enable: true, api_base: 'https://vendor.example/v1', key: ['${MOHO_TEST_PROVIDER_KEY}'], timeout: 30 },
      ],
      provider: [{ id: 'vendor/selected', enable: true, provider_source_id: 'vendor', model: 'selected-model' }],
      provider_settings: { default_provider_id: 'vendor/selected', request_max_retries: 3 },
    });
    process.env['MOHO_TEST_PROVIDER_KEY'] = 'env-resolved-key';
    process.env['AI_MODEL'] = 'env-must-not-win';
    process.env['AI_API_KEY'] = 'env-must-not-win-key';

    const cfg = await newLoader().load();
    const bot = cfg.bots[0]!;
    // Declared fields win; the placeholder resolves from the env snapshot.
    expect(bot.ai).toMatchObject({
      provider: 'openai-compatible',
      baseUrl: 'https://vendor.example/v1',
      apiKey: 'env-resolved-key',
      model: 'selected-model',
      timeoutMs: 30_000,
      retries: 3,
    });
    // Undeclared fields keep global/bot values (stream is not reset).
    expect(bot.ai.stream).toBe(true);
    expect(bot.ai.temperature).toBe(0.6);
    // Multi-provider routing from global + local + bot is not flattened.
    expect(bot.ai.options).toMatchObject({
      defaultProfile: 'main-profile',
      profiles: {
        'main-profile': { model: 'profile-model' },
        backup: { model: 'backup-model' },
      },
      taskRoutes: { summary: 'backup' },
      budget: { rpm: 20, concurrency: 4 },
      botOnly: 'keep-me',
      dataConfig: { providerId: 'vendor/selected', sourceId: 'vendor' },
    });
    // Global ai carries the same merged projection, not the pre-projection one.
    expect(cfg.global.ai.model).toBe('selected-model');
    expect(cfg.global.ai.apiKey).toBe('env-resolved-key');
    expect(cfg.global.ai.temperature).toBe(0.3);
    expect(cfg.global.ai.options).toMatchObject({
      defaultProfile: 'main-profile',
      taskRoutes: { summary: 'backup' },
      budget: { rpm: 10, concurrency: 4 },
    });
  });

  it('resolves an env:ENV_NAME provider api_key and only overrides declared stream/provider', async () => {
    await writeGlobal(['ai:', '  provider: kilo', '  model: global-model', '  stream: true', ''].join('\n'));
    await writeBot('main.yaml', 'name: Main\n');
    await writeDataConfig({
      provider_sources: [{ id: 'vendor', enable: true, api_base: 'https://vendor.example/v1' }],
      provider: [{ id: 'vendor/selected', enable: true, provider_source_id: 'vendor', model: 'selected-model', api_key: 'env:MOHO_TEST_PROVIDER_KEY' }],
      provider_settings: { default_provider_id: 'vendor/selected', streaming_response: false },
    });
    process.env['MOHO_TEST_PROVIDER_KEY'] = 'env-ref-key';

    const bot = (await newLoader().load()).bots[0]!;
    expect(bot.ai.apiKey).toBe('env-ref-key');
    expect(bot.ai.model).toBe('selected-model');
    // streaming_response is explicitly declared, so it wins...
    expect(bot.ai.stream).toBe(false);
    // ...but the source declares no provider, so the global one survives.
    expect(bot.ai.provider).toBe('kilo');
  });

  it('resolves a ${ENV} source api_key string', async () => {
    await writeGlobal('logLevel: info\n');
    await writeBot('main.yaml', 'name: Main\n');
    await writeDataConfig({
      provider_sources: [{ id: 'vendor', provider: 'vendor', enable: true, api_base: 'https://vendor.example/v1', api_key: '${MOHO_TEST_PROVIDER_KEY}' }],
      provider: [{ id: 'vendor/selected', enable: true, provider_source_id: 'vendor', model: 'selected-model' }],
      provider_settings: { default_provider_id: 'vendor/selected' },
    });
    process.env['MOHO_TEST_PROVIDER_KEY'] = 'source-api-key-env';

    const bot = (await newLoader().load()).bots[0]!;
    expect(bot.ai.apiKey).toBe('source-api-key-env');
    expect(bot.ai.model).toBe('selected-model');
  });

  it('drops the projection with an error log when the key env var is unset', async () => {
    await writeGlobal([
      'ai:',
      '  model: global-model',
      '  options:',
      '    profiles:',
      '      backup: { baseUrl: https://backup.example/v1, model: backup-model }',
      '',
    ].join('\n'));
    await writeBot('main.yaml', 'name: Main\n');
    await writeDataConfig({
      provider_sources: [{ id: 'vendor', provider: 'vendor', enable: true, api_base: 'https://vendor.example/v1', key: ['${MOHO_TEST_MISSING_KEY}'] }],
      provider: [{ id: 'vendor/selected', enable: true, provider_source_id: 'vendor', model: 'selected-model' }],
      provider_settings: { default_provider_id: 'vendor/selected' },
    });
    process.env['AI_API_KEY'] = 'fallback-env-key';
    const { logger, entries } = capturingLogger();

    const cfg = await new ConfigLoader({ rootDir, logger }).load();
    const bot = cfg.bots[0]!;
    // Never the placeholder literal, never a mixed baseUrl/model: the whole
    // projection is dropped and global/env config applies.
    expect(bot.ai.model).toBe('global-model');
    expect(bot.ai.apiKey).toBe('fallback-env-key');
    expect(bot.ai.baseUrl).not.toBe('https://vendor.example/v1');
    expect(bot.ai.options).toMatchObject({ profiles: { backup: { model: 'backup-model' } } });
    const failure = entries.find((entry) => entry.level === 'error' && entry.msg?.includes('unset environment'));
    expect(failure).toBeDefined();
    expect(failure?.obj).toMatchObject({ missingEnv: ['MOHO_TEST_MISSING_KEY'] });
  });

  it('keeps a historical plaintext key working, warns to migrate, and leaves the file unchanged', async () => {
    await writeGlobal('logLevel: info\n');
    await writeBot('main.yaml', 'name: Main\n');
    const original = await writeDataConfig({
      provider_sources: [{ id: 'vendor', provider: 'vendor', enable: true, api_base: 'https://vendor.example/v1', key: ['historical-plaintext-key'] }],
      provider: [{ id: 'vendor/selected', enable: true, provider_source_id: 'vendor', model: 'selected-model' }],
      provider_settings: { default_provider_id: 'vendor/selected' },
    });
    const { logger, entries } = capturingLogger();

    const bot = (await new ConfigLoader({ rootDir, logger }).load()).bots[0]!;
    expect(bot.ai.apiKey).toBe('historical-plaintext-key');
    const warning = entries.find((entry) => entry.level === 'warn' && entry.msg?.includes('plaintext API key'));
    expect(warning).toBeDefined();
    expect(warning?.msg).toContain('${ENV_NAME}');
    expect(await readFile(path.join(rootDir, 'data', 'config.json'), 'utf8')).toBe(original);
  });

  it('ignores a non-chat provider selected as default instead of projecting it as chat', async () => {
    await writeGlobal('ai:\n  model: global-model\n');
    await writeBot('main.yaml', 'name: Main\n');
    await writeDataConfig({
      provider_sources: [{ id: 'vendor', enable: true, api_base: 'https://vendor.example/v1', key: ['historical-plaintext-key'] }],
      provider: [{ id: 'vendor/whisper', enable: true, provider_source_id: 'vendor', model: 'whisper-1', provider_type: 'speech_to_text' }],
      provider_settings: { default_provider_id: 'vendor/whisper' },
    });
    const { logger, entries } = capturingLogger();
    const bot = (await new ConfigLoader({ rootDir, logger }).load()).bots[0]!;
    expect(bot.ai.model).toBe('global-model');
    const warning = entries.find((entry) => entry.level === 'warn' && entry.msg?.includes('not a chat_completion'));
    expect(warning).toBeDefined();
  });
});

describe('personaId binding', () => {
  interface LogEntry { level: string; obj: unknown; msg?: string }
  function capturingLogger(): { logger: Logger; entries: LogEntry[] } {
    const entries: LogEntry[] = [];
    const record = (level: string) => (obj: unknown, msg?: string) => { entries.push({ level, obj, msg }); };
    const logger: Logger = {
      trace: record('trace'), debug: record('debug'), info: record('info'),
      warn: record('warn'), error: record('error'), fatal: record('fatal'),
      child: () => logger,
    };
    return { logger, entries };
  }

  async function writePersona(name: string, body: string): Promise<void> {
    await mkdir(path.join(rootDir, 'data', 'characters'), { recursive: true });
    await writeFile(path.join(rootDir, 'data', 'characters', name), body, 'utf8');
  }

  const revisionOf = (body: string) => createHash('sha256').update(body).digest('hex').slice(0, 12);

  it('binds <dataDir>/characters/<id>.md as systemPrompt, strips the title, and stamps personaRevision', async () => {
    await writePersona('alice.md', '# 爱丽丝\n\n\n你是爱丽丝。\n说话简短。\n');
    await writeBot('main.yaml', 'name: Main\npersonaId: alice\nsystemPrompt: inline prompt\n');

    const loader = newLoader();
    const bot = (await loader.load()).bots[0]!;
    expect(bot.personaId).toBe('alice');
    expect(bot.systemPrompt).toBe('你是爱丽丝。\n说话简短。');
    expect(bot.personaRevision).toBe(revisionOf('你是爱丽丝。\n说话简短。'));

    // Editing the persona body changes the revision on reload (session fencing).
    await writePersona('alice.md', '# 爱丽丝\n\n你是爱丽丝，改版。\n');
    const reloaded = (await loader.reload()).bots[0]!;
    expect(reloaded.systemPrompt).toBe('你是爱丽丝，改版。');
    expect(reloaded.personaRevision).toBe(revisionOf('你是爱丽丝，改版。'));
    expect(reloaded.personaRevision).not.toBe(bot.personaRevision);
  });

  it('persona wins over systemPromptFile and inline; .txt is used when no .md exists', async () => {
    await writePersona('bob.txt', '# Bob\n\npersona body\n');
    await mkdir(path.join(rootDir, 'data', 'prompts'), { recursive: true });
    await writeFile(path.join(rootDir, 'data', 'prompts', 'file-prompt.md'), 'file prompt\n', 'utf8');
    await writeBot('main.yaml', [
      'name: Main',
      'personaId: bob',
      'systemPrompt: inline prompt',
      'systemPromptFile: data/prompts/file-prompt.md',
      '',
    ].join('\n'));

    const bot = (await newLoader().load()).bots[0]!;
    expect(bot.systemPrompt).toBe('persona body');
    expect(bot.personaRevision).toBe(revisionOf('persona body'));
  });

  it('missing persona file warns and falls back to systemPromptFile, keeping personaId without a revision', async () => {
    await mkdir(path.join(rootDir, 'data', 'prompts'), { recursive: true });
    await writeFile(path.join(rootDir, 'data', 'prompts', 'file-prompt.md'), 'file prompt\n', 'utf8');
    await writeBot('main.yaml', [
      'name: Main',
      'personaId: ghost',
      'systemPrompt: inline prompt',
      'systemPromptFile: data/prompts/file-prompt.md',
      '',
    ].join('\n'));
    const { logger, entries } = capturingLogger();

    const bot = (await new ConfigLoader({ rootDir, logger }).load()).bots[0]!;
    expect(bot.personaId).toBe('ghost');
    expect(bot.systemPrompt).toBe('file prompt');
    expect(bot.personaRevision).toBeUndefined();
    const warning = entries.find((entry) => entry.level === 'warn' && entry.msg?.includes('persona file missing'));
    expect(warning).toBeDefined();
    expect(warning?.obj).toMatchObject({ bot: 'main', personaId: 'ghost' });
  });

  it('strips only a leading "# 标题" line: no-title, ## heading, CRLF and in-body # lines survive', async () => {
    await writePersona('plain.md', 'no title here\n# not a title, it is body\n');
    await writePersona('sub.md', '## 二级标题\n\nbody\n');
    await writePersona('crlf.md', '# 标题\r\n\r\ncrlf body\r\n');
    await writeBot('a.yaml', 'id: a\npersonaId: plain\n');
    await writeBot('b.yaml', 'id: b\npersonaId: sub\n');
    await writeBot('c.yaml', 'id: c\npersonaId: crlf\n');

    const bots = (await newLoader().load()).bots;
    expect(bots.find((bot) => bot.id === 'a')?.systemPrompt).toBe('no title here\n# not a title, it is body');
    expect(bots.find((bot) => bot.id === 'b')?.systemPrompt).toBe('## 二级标题\n\nbody');
    expect(bots.find((bot) => bot.id === 'c')?.systemPrompt).toBe('crlf body');
  });

  it('rejects path-traversal personaIds and falls back to the inline prompt', async () => {
    await mkdir(path.join(rootDir, 'data'), { recursive: true });
    await writeFile(path.join(rootDir, 'data', 'secret.md'), '# Secret\n\nmust not load\n', 'utf8');
    await writeBot('main.yaml', 'name: Main\npersonaId: "../secret"\nsystemPrompt: inline prompt\n');
    const { logger, entries } = capturingLogger();

    const bot = (await new ConfigLoader({ rootDir, logger }).load()).bots[0]!;
    expect(bot.systemPrompt).toBe('inline prompt');
    expect(bot.personaRevision).toBeUndefined();
    expect(entries.some((entry) => entry.level === 'warn' && entry.msg?.includes('not a bare persona id'))).toBe(true);
  });

  it('unbound bots carry no personaId/personaRevision and keep the inline prompt', async () => {
    await writeBot('main.yaml', 'name: Main\nsystemPrompt: inline prompt\n');
    const bot = (await newLoader().load()).bots[0]!;
    expect(bot.personaId).toBeUndefined();
    expect(bot.personaRevision).toBeUndefined();
    expect(bot.systemPrompt).toBe('inline prompt');
  });
});
