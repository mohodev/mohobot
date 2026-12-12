import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  PROVIDER_RUNTIME_SUPPORT,
  ProviderSelectionError,
  loadConfiguredProviders,
  resolveCapabilityEndpoint,
  resolveChatSelection,
  storeFromRoot,
  validateDefaultProjection,
  type ConfiguredProvidersStore,
} from './configured-providers.js';

function makeStore(env: Record<string, string | undefined> = { TEST_KEY: 'secret-value' }): ConfiguredProvidersStore {
  return storeFromRoot(
    {
      provider: [
        { id: 'openai/gpt-4o-mini', enable: true, provider_source_id: 'openai', model: 'gpt-4o-mini' },
        { id: 'deepseek/deepseek-chat', enable: true, provider_source_id: 'deepseek', model: 'deepseek-chat' },
        { id: 'deepseek/gpt-4o-mini', enable: true, provider_source_id: 'deepseek', model: 'gpt-4o-mini' },
        { id: 'off/model', enable: false, provider_source_id: 'openai', model: 'off-model' },
        { id: 'whisper/whisper-1', enable: true, provider_source_id: 'openai', model: 'whisper-1', provider_type: 'speech_to_text' },
        { id: 'rerank/bge', enable: true, provider_source_id: 'deepseek', model: 'bge-reranker', provider_type: 'rerank' },
      ],
      provider_sources: [
        { id: 'openai', enable: true, api_base: 'https://api.openai.com/v1', key: ['${TEST_KEY}'], provider_type: 'chat_completion' },
        { id: 'deepseek', enable: true, api_base: 'https://api.deepseek.com/v1/', key: ['env:TEST_KEY'], provider_type: 'chat_completion' },
      ],
      provider_settings: { default_provider_id: 'openai/gpt-4o-mini' },
    },
    true,
    env,
    '/root',
    '/root/data',
  );
}

describe('configured providers resolution', () => {
  it('validates the default projection and resolves env placeholder keys', () => {
    const endpoint = validateDefaultProjection(makeStore());
    expect(endpoint).toMatchObject({
      providerId: 'openai/gpt-4o-mini',
      apiBase: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      keyEnv: 'TEST_KEY',
    });
    expect(endpoint.apiKey).toBe('secret-value');
  });

  it('rejects a default whose key env is unset, naming the env var only', () => {
    expect(() => validateDefaultProjection(makeStore({}))).toThrowError(ProviderSelectionError);
    expect(() => validateDefaultProjection(makeStore({}))).toThrowError(/TEST_KEY is not set/);
  });

  it('rejects a non-chat default', () => {
    const store = makeStore();
    store.settings['default_provider_id'] = 'whisper/whisper-1';
    expect(() => validateDefaultProjection(store)).toThrowError(/not chat_completion/);
  });

  it('resolves per-request selection by entry id, source id + model, and model', () => {
    const store = makeStore();
    expect(resolveChatSelection(store, { selectedProvider: 'deepseek/deepseek-chat' }))
      .toMatchObject({ apiBase: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
    // Model override on the selected entry endpoint (AstrBot picker semantics).
    expect(resolveChatSelection(store, { selectedProvider: 'deepseek/deepseek-chat', selectedModel: 'deepseek-reasoner' }))
      .toMatchObject({ apiBase: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner' });
    expect(resolveChatSelection(store, { selectedProvider: 'deepseek', selectedModel: 'deepseek-chat' }))
      .toMatchObject({ providerId: 'deepseek/deepseek-chat', model: 'deepseek-chat' });
    // Ambiguous model across endpoints: the default wins.
    expect(resolveChatSelection(store, { selectedModel: 'gpt-4o-mini' }))
      .toMatchObject({ providerId: 'openai/gpt-4o-mini' });
    expect(resolveChatSelection(store, { selectedModel: 'deepseek-chat' }))
      .toMatchObject({ providerId: 'deepseek/deepseek-chat' });
  });

  it('rejects unmappable selections explicitly instead of falling back', () => {
    const store = makeStore();
    expect(() => resolveChatSelection(store, { selectedProvider: 'ghost/model' }))
      .toThrowError(/not a configured provider/);
    expect(() => resolveChatSelection(store, { selectedProvider: 'off/model' }))
      .toThrowError(/disabled/);
    expect(() => resolveChatSelection(store, { selectedProvider: 'whisper/whisper-1' }))
      .toThrowError(/not chat_completion/);
    expect(() => resolveChatSelection(store, { selectedProvider: 'deepseek' }))
      .toThrowError(/selected_model is required/);
    expect(() => resolveChatSelection(store, { selectedModel: 'no-such-model' }))
      .toThrowError(/does not match/);
    expect(() => resolveChatSelection(makeStore({}), { selectedProvider: 'openai/gpt-4o-mini' }))
      .toThrowError(/TEST_KEY is not set/);
  });

  it('resolves capability endpoints (stt/rerank) and rejects wrong types', () => {
    const store = makeStore();
    expect(resolveCapabilityEndpoint(store, 'speech_to_text'))
      .toMatchObject({ providerId: 'whisper/whisper-1', model: 'whisper-1' });
    expect(resolveCapabilityEndpoint(store, 'rerank', 'rerank/bge'))
      .toMatchObject({ model: 'bge-reranker' });
    expect(() => resolveCapabilityEndpoint(store, 'speech_to_text', 'openai/gpt-4o-mini'))
      .toThrowError(/not speech_to_text/);
    expect(() => resolveCapabilityEndpoint(store, 'text_to_speech'))
      .toThrowError(/no enabled text_to_speech provider/);
  });

  it('loads config.json and DATA_DIR/.env layers like the loader', async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), 'moho-configured-'));
    await mkdir(path.join(rootDir, 'data'), { recursive: true });
    await writeFile(
      path.join(rootDir, 'data', 'config.json'),
      JSON.stringify({
        provider: [{ id: 'a/m', enable: true, provider_source_id: 'a', model: 'm' }],
        provider_sources: [{ id: 'a', enable: true, api_base: 'https://example.com/v1', key: ['${FROM_DOTENV}'] }],
        provider_settings: { default_provider_id: 'a/m' },
      }),
      'utf8',
    );
    await writeFile(path.join(rootDir, 'data', '.env.local'), 'FROM_DOTENV=dotenv-secret\n', 'utf8');
    const store = await loadConfiguredProviders({ rootDir, env: {} });
    expect(store.existed).toBe(true);
    expect(validateDefaultProjection(store).apiKey).toBe('dotenv-secret');
  });
});

describe('decision provider resolution', () => {
  it('reports decision as runtime with the opt-in consumer named', () => {
    expect(PROVIDER_RUNTIME_SUPPORT['decision']?.support).toBe('runtime');
    expect(PROVIDER_RUNTIME_SUPPORT['decision']?.detail).toContain('useDecisionProvider');
  });

  it('resolves legacy type, total_timeout, max_concurrency and sanitized custom_headers', () => {
    const store = storeFromRoot(
      {
        provider: [
          {
            id: 'decide/jev', enable: true, provider_source_id: 'typesafe', model: 'jev-latest',
            type: 'system_one_decision', provider_type: 'decision',
            total_timeout: 3, max_concurrency: 2,
            custom_headers: { 'x-team': 'moho', authorization: 'Bearer nope', 'bad name': 'x' },
          },
        ],
        provider_sources: [
          {
            id: 'typesafe', enable: true, api_base: 'https://api.typesafe.ai/v1',
            key: ['${TEST_KEY}'], type: 'system_one_decision', timeout: 30,
          },
        ],
        provider_settings: { default_decision_provider_id: 'decide/jev' },
      },
      true,
      { TEST_KEY: 'secret-value' },
      '/root',
      '/root/data',
    );
    const endpoint = resolveCapabilityEndpoint(store, 'decision');
    expect(endpoint).toMatchObject({
      providerId: 'decide/jev',
      providerType: 'decision',
      legacyType: 'system_one_decision',
      model: 'jev-latest',
      timeoutMs: 3000,
      maxConcurrency: 2,
      customHeaders: { 'x-team': 'moho' },
    });
  });

  it('fails explicitly when no decision provider is configured', () => {
    expect(() => resolveCapabilityEndpoint(makeStore(), 'decision'))
      .toThrowError(/no enabled decision provider is configured/);
  });
});
