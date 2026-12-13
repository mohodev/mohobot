import { mkdtemp, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

import { routes, REDACTED_KEY, type ProvidersDomainDeps } from './providers.js';
import type { V1Context } from '../registry.js';

type Row = Record<string, unknown>;

async function makeRoot(seed?: Row): Promise<string> {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'moho-providers-'));
  if (seed) {
    await mkdir(path.join(rootDir, 'data'), { recursive: true });
    await writeFile(path.join(rootDir, 'data', 'config.json'), JSON.stringify(seed, null, 2), 'utf8');
  }
  return rootDir;
}

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; json: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const { status, json } = handler(String(url), init);
    return { status, ok: status >= 200 && status < 300, json: async () => json };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function makeDeps(rootDir: string, extra: Partial<ProvidersDomainDeps> = {}): { providersDomain: ProvidersDomainDeps } {
  return {
    providersDomain: {
      rootDir,
      applyVerifyTimeoutMs: 0,
      env: { TEST_AI_KEY: 'env-secret-value' },
      providerControl: {
        list: () => [
          {
            botId: 'main',
            provider: 'openai-compatible',
            model: 'gpt-4o-mini',
            baseUrlConfigured: true,
            apiKeyConfigured: true,
            taskRoutes: {},
          },
        ],
        probe: async (botId: string) => ({ botId, ok: true, checkedAt: Date.now() }),
      },
      ...extra,
    },
  };
}

async function call(
  deps: unknown,
  method: string,
  routePath: string,
  input: { params?: Row; query?: Row; body?: Row } = {},
): Promise<Row> {
  const route = routes.find((r) => r.method === method && r.path === routePath);
  if (!route) throw new Error(`route not registered: ${method} ${routePath}`);
  const ctx = {
    deps,
    params: input.params ?? {},
    query: input.query ?? {},
    body: input.body ?? {},
    principal: { id: 'tester' },
    headers: {},
  } as unknown as V1Context;
  return (await route.handler(ctx)) as Row;
}

async function readConfig(rootDir: string): Promise<Row> {
  return JSON.parse(await readFile(path.join(rootDir, 'data', 'config.json'), 'utf8')) as Row;
}

const seedConfig = (): Row => ({
  mohobot: { admin: { port: 3210 } },
  provider: [
    {
      id: 'openai/gpt-4o-mini',
      enable: true,
      provider_source_id: 'openai',
      model: 'gpt-4o-mini',
      modalities: ['text', 'image', 'tool_use'],
      custom_extra_body: {},
      max_context_tokens: 128000,
    },
    {
      id: 'openai/text-embedding-3-small',
      enable: true,
      provider_source_id: 'openai',
      model: 'text-embedding-3-small',
      provider_type: 'embedding',
      type: 'openai_embedding',
    },
  ],
  provider_sources: [
    {
      id: 'openai',
      type: 'openai_chat_completion',
      provider_type: 'chat_completion',
      provider: 'openai-compatible',
      api_base: 'https://api.openai.com/v1',
      key: ['${TEST_AI_KEY}'],
      enable: true,
    },
  ],
  provider_settings: { default_provider_id: 'openai/gpt-4o-mini' },
});

describe('providers domain routes registration', () => {
  it('registers all generated-client providers/provider-sources paths with confirmation on writes', () => {
    const keys = routes.map((r) => `${r.method} ${r.path}`);
    for (const expected of [
      'GET /api/v1/providers/schema',
      'GET /api/v1/providers',
      'POST /api/v1/providers',
      'GET /api/v1/providers/by-id',
      'PUT /api/v1/providers/by-id',
      'DELETE /api/v1/providers/by-id',
      'PATCH /api/v1/providers/enabled',
      'POST /api/v1/providers/enabled',
      'PUT /api/v1/providers/default',
      'POST /api/v1/providers/test',
      'POST /api/v1/providers/embedding-dimension',
      'GET /api/v1/providers/embedding-dimension',
      'GET /api/v1/providers/{provider_id}',
      'PUT /api/v1/providers/{provider_id}',
      'DELETE /api/v1/providers/{provider_id}',
      'PATCH /api/v1/providers/{provider_id}/enabled',
      'POST /api/v1/providers/{provider_id}/test',
      'POST /api/v1/providers/{provider_id}/embedding-dimension',
      'GET /api/v1/provider-sources',
      'POST /api/v1/provider-sources',
      'GET /api/v1/provider-sources/by-id',
      'PUT /api/v1/provider-sources/by-id',
      'DELETE /api/v1/provider-sources/by-id',
      'GET /api/v1/provider-sources/models',
      'GET /api/v1/provider-sources/providers',
      'POST /api/v1/provider-sources/providers',
      'GET /api/v1/provider-sources/{source_id}',
      'PUT /api/v1/provider-sources/{source_id}',
      'DELETE /api/v1/provider-sources/{source_id}',
      'GET /api/v1/provider-sources/{source_id}/models',
      'GET /api/v1/provider-sources/{source_id}/providers',
      'POST /api/v1/provider-sources/{source_id}/providers',
    ]) {
      expect(keys).toContain(expected);
    }
    for (const route of routes) {
      if (route.path.endsWith('/test') || route.path.endsWith('/embedding-dimension')) {
        // Probe actions (incl. the GET dimension probe) never confirm.
        expect(route.permission).toBe('providers.probe');
        expect(route.confirmation).toBe(false);
      } else if (route.method === 'GET') {
        expect(route.permission).toBe('providers.read');
        expect(route.confirmation).toBe(false);
      } else if (false) {
        expect(route.permission).toBe('providers.probe');
      } else {
        expect(route.permission).toBe('providers.write');
        expect(route.confirmation).toBe(true);
      }
      if (route.method === 'DELETE') expect(route.risk).toBe('dangerous');
    }
  });
});

describe('providers domain reads', () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await makeRoot(seedConfig());
  });

  it('schema returns real templates/items plus current providers and sources', async () => {
    const data = await call(makeDeps(rootDir), 'GET', '/api/v1/providers/schema');
    const schema = data['config_schema'] as Row;
    const provider = schema['provider'] as Row;
    const templates = provider['config_template'] as Row;
    expect(templates['openai-compatible']).toMatchObject({ provider_type: 'chat_completion', key: ['${AI_API_KEY}'] });
    expect((provider['items'] as Row)['key']).toMatchObject({ type: 'list' });
    expect(data['providers']).toHaveLength(2);
    expect(data['provider_sources']).toHaveLength(1);
    expect(JSON.stringify(data)).not.toContain('env-secret-value');
  });

  it('list/by-id filter by capability, enabled and source; merged merges source fields redacted', async () => {
    const deps = makeDeps(rootDir);
    const chat = await call(deps, 'GET', '/api/v1/providers', { query: { capability: 'chat' } });
    expect((chat['providers'] as Row[]).map((p) => p['id'])).toEqual(['openai/gpt-4o-mini']);
    const embedding = await call(deps, 'GET', '/api/v1/providers', { query: { capability: 'embedding', source_id: 'openai' } });
    expect((embedding['providers'] as Row[])).toHaveLength(1);
    const byId = await call(deps, 'GET', '/api/v1/providers/by-id', {
      query: { provider_id: 'openai/gpt-4o-mini', merged: 'true' },
    });
    expect(byId['provider']).toMatchObject({
      id: 'openai/gpt-4o-mini',
      is_default: true,
      api_base: 'https://api.openai.com/v1',
      key: ['${TEST_AI_KEY}'],
      key_env: 'TEST_AI_KEY',
    });
    await expect(call(deps, 'GET', '/api/v1/providers/by-id', { query: { provider_id: 'nope' } })).rejects.toMatchObject({ status: 404 });
  });

  it('sources list/by-id and providers-by-source return AstrBot shapes', async () => {
    const deps = makeDeps(rootDir);
    const sources = await call(deps, 'GET', '/api/v1/provider-sources');
    expect(sources['provider_sources']).toMatchObject([{ id: 'openai', key_configured: true, key_env: 'TEST_AI_KEY' }]);
    const byId = await call(deps, 'GET', '/api/v1/provider-sources/{source_id}', { params: { source_id: 'openai' } });
    expect(byId['source']).toMatchObject({ id: 'openai', api_base: 'https://api.openai.com/v1' });
    const under = await call(deps, 'GET', '/api/v1/provider-sources/providers', { query: { source_id: 'openai' } });
    expect(under['providers']).toHaveLength(2);
    await expect(call(deps, 'GET', '/api/v1/provider-sources/by-id', { query: { source_id: 'ghost' } })).rejects.toMatchObject({ status: 404 });
  });

  it('falls back to bot-config projection when config.json has no providers', async () => {
    const emptyRoot = await makeRoot();
    const deps = makeDeps(emptyRoot);
    const list = await call(deps, 'GET', '/api/v1/providers');
    expect(list['providers']).toMatchObject([{ id: 'main', model: 'gpt-4o-mini', managed_by: 'bot-config' }]);
    const sources = await call(deps, 'GET', '/api/v1/provider-sources');
    expect(sources['provider_sources']).toMatchObject([{ id: 'bot:main', key_configured: true }]);
    expect(JSON.stringify(list)).not.toContain('env-secret-value');
  });

  it('redacts legacy plaintext keys in reads', async () => {
    const legacy = seedConfig();
    (legacy['provider_sources'] as Row[])[0]!['key'] = ['sk-legacy-plaintext'];
    const legacyRoot = await makeRoot(legacy);
    const data = await call(makeDeps(legacyRoot), 'GET', '/api/v1/provider-sources');
    expect(JSON.stringify(data)).not.toContain('sk-legacy-plaintext');
    expect(data['provider_sources']).toMatchObject([{ key: [REDACTED_KEY], key_configured: true }]);
  });
});

describe('providers domain writes', () => {
  it('creates source + provider in source, persists to config.json, publishes, and reads back', async () => {
    const rootDir = await makeRoot({ mohobot: { keep: true } });
    const published: Row[] = [];
    let revision = 0;
    const deps = makeDeps(rootDir, {
      configPublication: {
        get: async () => ({ snapshot: { state: { desiredRevision: revision } } }),
        publish: async (input) => {
          published.push(input);
          revision += 1;
          return { ok: true, snapshot: { state: { desiredRevision: revision } } };
        },
      },
    });
    const source = await call(deps, 'POST', '/api/v1/provider-sources', {
      body: {
        config: {
          id: 'deepseek',
          type: 'openai_chat_completion',
          provider_type: 'chat_completion',
          provider: 'openai-compatible',
          api_base: 'https://api.deepseek.com/v1/',
          key: ['env:TEST_AI_KEY'],
          enable: true,
        },
      },
    });
    expect(source['source']).toMatchObject({ id: 'deepseek', api_base: 'https://api.deepseek.com/v1', key: ['${TEST_AI_KEY}'] });
    expect(source['publication']).toMatchObject({ ok: true, scope: 'providers' });
    expect(source['effective']).toMatchObject({ applies: 'on-selection' });

    const provider = await call(deps, 'POST', '/api/v1/provider-sources/providers', {
      body: { source_id: 'deepseek', config: { model: 'deepseek-chat', enable: true, modalities: ['text'] } },
    });
    expect(provider['provider']).toMatchObject({ id: 'deepseek/deepseek-chat', provider_source_id: 'deepseek' });

    const onDisk = await readConfig(rootDir);
    expect(onDisk['mohobot']).toEqual({ keep: true });
    expect(JSON.stringify(onDisk)).not.toContain('env-secret-value');
    expect((onDisk['provider_sources'] as Row[])[0]).toMatchObject({ key: ['${TEST_AI_KEY}'] });
    expect(published).toHaveLength(2);
    expect(JSON.stringify(published)).not.toContain('env-secret-value');

    const back = await call(deps, 'GET', '/api/v1/providers/by-id', { query: { provider_id: 'deepseek/deepseek-chat' } });
    expect(back['provider']).toMatchObject({ model: 'deepseek-chat' });
  });

  it('diverts dashboard plaintext keys to .env.local and only ever returns a mask', async () => {
    const rootDir = await makeRoot(seedConfig());
    const deps = makeDeps(rootDir);
    const fakeKey = 'fake-provider-key-4321';
    const created = await call(deps, 'POST', '/api/v1/provider-sources', {
      body: { config: { id: 'filled', api_base: 'https://example.com/v1', key: [fakeKey] } },
    });
    // Response: mask + env name, never plaintext.
    expect(JSON.stringify(created)).not.toContain(fakeKey);
    expect(created['secret']).toMatchObject({
      masked: '••••••••4321',
      stored_in: '<DATA_DIR>/.env.local',
      overridden_by_process_env: false,
    });
    const envName = (created['secret'] as Row)['env_name'] as string;
    expect(envName).toMatch(/^MOHO_PROVIDER_FILLED_[0-9A-F]{6}_API_KEY$/);
    expect(created['source']).toMatchObject({
      id: 'filled',
      key: [`\${${envName}}`],
      key_masked: '••••••••4321',
      key_source: 'env',
      key_configured: true,
    });
    // config.json holds only the placeholder; .env.local (0600) holds the key.
    const onDisk = await readConfig(rootDir);
    expect(JSON.stringify(onDisk)).not.toContain(fakeKey);
    const envText = await readFile(path.join(rootDir, 'data', '.env.local'), 'utf8');
    expect(envText).toContain(`${envName}=${fakeKey}`);
    expect((await stat(path.join(rootDir, 'data', '.env.local'))).mode & 0o777).toBe(0o600);
    // List view: masked, no plaintext anywhere.
    const list = await call(deps, 'GET', '/api/v1/provider-sources');
    expect(JSON.stringify(list)).not.toContain(fakeKey);
    const filled = (list['provider_sources'] as Row[]).find((e) => e['id'] === 'filled');
    expect(filled).toMatchObject({ key_masked: '••••••••4321', key_env: envName });
    // Editing with a new key rotates the same env var.
    const rotated = await call(deps, 'PUT', '/api/v1/provider-sources/by-id', {
      body: { source_id: 'filled', config: { id: 'filled', api_base: 'https://example.com/v1', key_plaintext: 'fake-provider-key-8765' } },
    });
    expect(rotated['secret']).toMatchObject({ env_name: envName, masked: '••••••••8765' });
    expect(await readFile(path.join(rootDir, 'data', '.env.local'), 'utf8')).not.toContain(fakeKey);
    // Clearing removes the env entry and the placeholder.
    const cleared = await call(deps, 'PUT', '/api/v1/provider-sources/by-id', {
      body: { source_id: 'filled', config: { id: 'filled', api_base: 'https://example.com/v1', clear_key: true } },
    });
    expect(cleared['secret']).toMatchObject({ env_name: envName, masked: null });
    expect(await readFile(path.join(rootDir, 'data', '.env.local'), 'utf8')).not.toContain(`${envName}=`);
  });

  it('rolls the env write back when the companion config mutation fails', async () => {
    const rootDir = await makeRoot(seedConfig());
    const deps = makeDeps(rootDir);
    // Duplicate source id -> 409; the plaintext must not be stored.
    await expect(
      call(deps, 'POST', '/api/v1/provider-sources', {
        body: { config: { id: 'openai', api_base: 'https://example.com/v1', key: ['fake-provider-key-4321'] } },
      }),
    ).rejects.toMatchObject({ status: 409 });
    const envText = await readFile(path.join(rootDir, 'data', '.env.local'), 'utf8').catch(() => '');
    expect(envText).not.toContain('fake-provider-key-4321');
    // Paste errors are 400 and store nothing.
    await expect(
      call(deps, 'POST', '/api/v1/provider-sources', {
        body: { config: { id: 'bad', api_base: 'https://example.com/v1', key: ['two words'] } },
      }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('whitespace') });
  });

  it('fills the existing placeholder env var and warns when it is shared / overridden', async () => {
    const rootDir = await makeRoot(seedConfig());
    const deps = makeDeps(rootDir); // env: TEST_AI_KEY already set in process overlay
    const updated = await call(deps, 'PUT', '/api/v1/provider-sources/by-id', {
      body: {
        source_id: 'openai',
        config: { id: 'openai', api_base: 'https://api.openai.com/v1', key_plaintext: 'fake-provider-key-4321' },
      },
    });
    expect(updated['secret']).toMatchObject({
      env_name: 'TEST_AI_KEY',
      masked: '••••••••4321',
      overridden_by_process_env: true,
      applies: 'restart-required-process-env-override',
    });
    expect(JSON.stringify(updated)).not.toContain('fake-provider-key-4321');
    expect(JSON.stringify(updated)).not.toContain('env-secret-value');
  });

  it('adapts compatible vendors/types and refuses native protocols with a way out', async () => {
    const rootDir = await makeRoot({ mohobot: { keep: true } });
    const deps = makeDeps(rootDir);
    // Vendor name + compatible endpoint: adapted, not 422.
    const vendor = await call(deps, 'POST', '/api/v1/provider-sources', {
      body: { config: { id: 'ds', provider: 'deepseek', api_base: 'https://api.deepseek.com/v1', key: ['${TEST_AI_KEY}'] } },
    });
    expect(vendor['source']).toMatchObject({ provider: 'openai-compatible', adapted_from: 'deepseek' });
    expect((vendor['adaptation_notes'] as string[]).join(' ')).toContain('deepseek');
    // Anthropic legacy type: adapted to its OpenAI-compatible endpoint.
    const claude = await call(deps, 'POST', '/api/v1/provider-sources', {
      body: { config: { id: 'claude', type: 'anthropic_chat_completion', api_base: 'https://api.anthropic.com', key: ['${TEST_AI_KEY}'] } },
    });
    expect(claude['source']).toMatchObject({
      provider: 'openai-compatible',
      type: 'openai_chat_completion',
      api_base: 'https://api.anthropic.com/v1',
      adapted_from: 'anthropic_chat_completion',
    });
    // Gemini native base: 422 naming the compatible endpoint to use.
    await expect(
      call(deps, 'POST', '/api/v1/provider-sources', {
        body: { config: { id: 'gem', type: 'googlegenai_chat_completion', api_base: 'https://generativelanguage.googleapis.com/v1beta', key: ['${TEST_AI_KEY}'] } },
      }),
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining('v1beta/openai/') });
    // ...but the compatible endpoint is accepted.
    const gem = await call(deps, 'POST', '/api/v1/provider-sources', {
      body: { config: { id: 'gem', type: 'googlegenai_chat_completion', api_base: 'https://generativelanguage.googleapis.com/v1beta/openai/', key: ['${TEST_AI_KEY}'] } },
    });
    expect(gem['source']).toMatchObject({ provider: 'openai-compatible' });
    // Native protocol: explicit reason + alternative, supported list included.
    await expect(
      call(deps, 'POST', '/api/v1/provider-sources', {
        body: { config: { id: 'bed', type: 'bedrock_chat_completion', api_base: 'https://bedrock-runtime.example.com', key: ['${TEST_AI_KEY}'] } },
      }),
    ).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('SigV4'),
    });
    await expect(
      call(deps, 'POST', '/api/v1/provider-sources', {
        body: { config: { id: 'bed', type: 'bedrock_chat_completion', api_base: 'https://bedrock-runtime.example.com', key: ['${TEST_AI_KEY}'] } },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining('openai_chat_completion') });
    await expect(
      call(deps, 'POST', '/api/v1/providers', { body: { config: { id: 'x/y', model: 'y', provider_source_id: 'ghost' } } }),
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining('does not exist') });
  });

  it('updates, toggles enabled, renames source with reference rewrite, deletes provider and source', async () => {
    const rootDir = await makeRoot(seedConfig());
    const deps = makeDeps(rootDir);

    const updated = await call(deps, 'PUT', '/api/v1/providers/by-id', {
      body: { provider_id: 'openai/gpt-4o-mini', config: { id: 'openai/gpt-4o-mini', model: 'gpt-4o', provider_source_id: 'openai', enable: true } },
    });
    expect(updated['provider']).toMatchObject({ model: 'gpt-4o' });
    // No publication/runtime switch is simulated here, so applied must
    // stay false (pending) instead of claiming hot-reload success.
    expect(updated['effective']).toMatchObject({
      saved: true, applied: false, restart_required: false, applies: 'hot-reload-pending',
    });

    const toggled = await call(deps, 'PATCH', '/api/v1/providers/enabled', {
      body: { provider_id: 'openai/text-embedding-3-small', enabled: false },
    });
    expect(toggled['provider']).toMatchObject({ enable: false, enabled: false });

    // Legacy POST alias shares the real handler (was unsupported 409):
    // same persisted toggle and saved/applied reporting as PATCH.
    const postRoute = routes.find((r) => r.method === 'POST' && r.path === '/api/v1/providers/enabled')!;
    expect(postRoute).toMatchObject({ status: 'real', risk: 'impact', confirmation: true });
    const toggledBack = await call(deps, 'POST', '/api/v1/providers/enabled', {
      body: { provider_id: 'openai/text-embedding-3-small', enabled: true },
    });
    expect(toggledBack['provider']).toMatchObject({ enable: true, enabled: true });
    expect(toggledBack['effective']).toMatchObject({ saved: true });

    const renamed = await call(deps, 'PUT', '/api/v1/provider-sources/by-id', {
      body: {
        source_id: 'openai',
        config: { id: 'openai-main', api_base: 'https://api.openai.com/v1', key: [REDACTED_KEY], enable: true },
      },
    });
    expect(renamed['source']).toMatchObject({ id: 'openai-main', key: ['${TEST_AI_KEY}'] });
    let onDisk = await readConfig(rootDir);
    expect((onDisk['provider'] as Row[]).every((p) => p['provider_source_id'] === 'openai-main')).toBe(true);

    const deletedProvider = await call(deps, 'DELETE', '/api/v1/providers/by-id', {
      query: { provider_id: 'openai/gpt-4o-mini' },
    });
    expect(deletedProvider).toMatchObject({ deleted: true, cleared_default_provider_id: true });
    onDisk = await readConfig(rootDir);
    expect((onDisk['provider_settings'] as Row)['default_provider_id']).toBeUndefined();

    const deletedSource = await call(deps, 'DELETE', '/api/v1/provider-sources/{source_id}', {
      params: { source_id: 'openai-main' },
    });
    expect(deletedSource).toMatchObject({ deleted: true, deleted_provider_ids: ['openai/text-embedding-3-small'] });
    onDisk = await readConfig(rootDir);
    expect(onDisk['provider']).toEqual([]);
    expect(onDisk['provider_sources']).toEqual([]);
    expect(onDisk['mohobot']).toEqual({ admin: { port: 3210 } });
  });

  it('duplicate create is a real 409 and missing update/delete are 404', async () => {
    const rootDir = await makeRoot(seedConfig());
    const deps = makeDeps(rootDir);
    await expect(
      call(deps, 'POST', '/api/v1/provider-sources', {
        body: { config: { id: 'openai', api_base: 'https://api.openai.com/v1', key: ['${TEST_AI_KEY}'] } },
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      call(deps, 'PUT', '/api/v1/providers/{provider_id}', { params: { provider_id: 'ghost' }, body: { config: { model: 'm' } } }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      call(deps, 'DELETE', '/api/v1/providers/{provider_id}', { params: { provider_id: 'ghost' } }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('materializes bot-projected provider on enabled toggle; delete explains bot-config ownership', async () => {
    const rootDir = await makeRoot();
    const deps = makeDeps(rootDir);
    const toggled = await call(deps, 'PATCH', '/api/v1/providers/{provider_id}/enabled', {
      params: { provider_id: 'main' },
      body: { enabled: false },
    });
    expect(toggled).toMatchObject({ materialized_from: 'bot-config' });
    const onDisk = await readConfig(rootDir);
    expect(onDisk['provider']).toMatchObject([{ id: 'main', enable: false }]);

    const freshRoot = await makeRoot();
    await expect(
      call(makeDeps(freshRoot), 'DELETE', '/api/v1/providers/by-id', { query: { provider_id: 'main' } }),
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining('bot config') });
  });
});

describe('providers domain probe / models / embedding', () => {
  it('test probe really calls /models with env-resolved key and reports ok', async () => {
    const rootDir = await makeRoot(seedConfig());
    const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, json: { data: [{ id: 'gpt-4o-mini' }] } }));
    const data = await call(makeDeps(rootDir, { fetchImpl }), 'POST', '/api/v1/providers/test', {
      body: { provider_id: 'openai/gpt-4o-mini' },
    });
    expect(data).toMatchObject({ id: 'openai/gpt-4o-mini', status: 'ok', error: null, model: 'gpt-4o-mini' });
    expect(calls[0]?.url).toBe('https://api.openai.com/v1/models');
    expect((calls[0]?.init.headers as Row)['authorization']).toBe('Bearer env-secret-value');
  });

  it('probe error paths return frontend shape with explicit error, never fake ok', async () => {
    const rootDir = await makeRoot(seedConfig());
    const httpFail = fakeFetch(() => ({ status: 401, json: {} }));
    const data = await call(makeDeps(rootDir, { fetchImpl: httpFail.fetchImpl }), 'POST', '/api/v1/providers/{provider_id}/test', {
      params: { provider_id: 'openai/gpt-4o-mini' },
    });
    expect(data).toMatchObject({ status: 'error', error: expect.stringContaining('HTTP 401') });

    const noEnv = await call(
      makeDeps(rootDir, { env: {}, fetchImpl: httpFail.fetchImpl }),
      'POST',
      '/api/v1/providers/test',
      { body: { provider_id: 'openai/gpt-4o-mini' } },
    );
    expect(noEnv).toMatchObject({ status: 'error', error: expect.stringContaining('TEST_AI_KEY is not set') });

    await expect(
      call(makeDeps(rootDir), 'POST', '/api/v1/providers/test', { body: { provider_id: 'ghost' } }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('source models lists real model ids and fails explicitly on HTTP error', async () => {
    const rootDir = await makeRoot(seedConfig());
    const ok = fakeFetch(() => ({ status: 200, json: { data: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] } }));
    const data = await call(makeDeps(rootDir, { fetchImpl: ok.fetchImpl }), 'GET', '/api/v1/provider-sources/models', {
      query: { source_id: 'openai' },
    });
    expect(data['models']).toEqual(['gpt-4o', 'gpt-4o-mini']);

    const fail = fakeFetch(() => ({ status: 500, json: {} }));
    await expect(
      call(makeDeps(rootDir, { fetchImpl: fail.fetchImpl }), 'GET', '/api/v1/provider-sources/{source_id}/models', {
        params: { source_id: 'openai' },
      }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it('embedding dimension measures a real vector and degrades explicitly when unmeasurable', async () => {
    const rootDir = await makeRoot(seedConfig());
    const ok = fakeFetch(() => ({ status: 200, json: { data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] } }));
    const data = await call(makeDeps(rootDir, { fetchImpl: ok.fetchImpl }), 'POST', '/api/v1/providers/embedding-dimension', {
      body: { provider_id: 'openai/text-embedding-3-small' },
    });
    expect(data).toMatchObject({ embedding_dimensions: 4, model: 'text-embedding-3-small' });
    expect(ok.calls[0]?.url).toBe('https://api.openai.com/v1/embeddings');

    const bad = fakeFetch(() => ({ status: 200, json: { data: [] } }));
    await expect(
      call(makeDeps(rootDir, { fetchImpl: bad.fetchImpl }), 'POST', '/api/v1/providers/embedding-dimension', {
        body: { provider_id: 'openai/text-embedding-3-small' },
      }),
    ).rejects.toMatchObject({ status: 502, message: expect.stringContaining('did not contain') });

    await expect(
      call(makeDeps(rootDir, { env: {} }), 'POST', '/api/v1/providers/embedding-dimension', {
        body: { provider_id: 'openai/text-embedding-3-small' },
      }),
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining('degraded') });

    // GET variant is a real probe too (was a legacy degraded stub
    // returning embedding_dimensions: 0 without calling anything).
    const getOk = fakeFetch(() => ({ status: 200, json: { data: [{ embedding: [0.1, 0.2, 0.3] }] } }));
    const getData = await call(makeDeps(rootDir, { fetchImpl: getOk.fetchImpl }), 'GET', '/api/v1/providers/embedding-dimension', {
      query: { provider_id: 'openai/text-embedding-3-small' },
    });
    expect(getData).toMatchObject({ embedding_dimensions: 3, provider_id: 'openai/text-embedding-3-small' });
    expect(getOk.calls[0]?.url).toBe('https://api.openai.com/v1/embeddings');
    await expect(
      call(makeDeps(rootDir), 'GET', '/api/v1/providers/embedding-dimension'),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('provider_id required') });
  });
});

describe('providers domain hot-apply selection', () => {
  const twoProviderSeed = (): Row => ({
    provider: [
      { id: 'openai/gpt-4o-mini', enable: true, provider_source_id: 'openai', model: 'gpt-4o-mini' },
      { id: 'deepseek/deepseek-chat', enable: true, provider_source_id: 'deepseek', model: 'deepseek-chat' },
      { id: 'broken/model', enable: true, provider_source_id: 'broken', model: 'broken-model' },
      { id: 'whisper/whisper-1', enable: true, provider_source_id: 'openai', model: 'whisper-1', provider_type: 'speech_to_text' },
    ],
    provider_sources: [
      { id: 'openai', enable: true, api_base: 'https://api.openai.com/v1', key: ['${TEST_AI_KEY}'], provider_type: 'chat_completion' },
      { id: 'deepseek', enable: true, api_base: 'https://api.deepseek.com/v1', key: ['${TEST_AI_KEY}'], provider_type: 'chat_completion' },
      { id: 'broken', enable: true, api_base: 'https://broken.example.com/v1', key: ['${MISSING_KEY}'], provider_type: 'chat_completion' },
    ],
    provider_settings: { default_provider_id: 'openai/gpt-4o-mini' },
  });

  function runtimeDeps(rootDir: string, opts: { publishSwitches?: boolean } = {}) {
    // Simulated runtime: providerControl reflects the live bot config;
    // publication activation (loader reload + bot restart) is what moves it.
    const runtime = { model: 'gpt-4o-mini' };
    let revision = 0;
    const deps = makeDeps(rootDir, {
      providerControl: {
        list: () => [{
          botId: 'main', provider: 'openai-compatible', model: runtime.model,
          baseUrlConfigured: true, apiKeyConfigured: true, taskRoutes: {},
        }],
        probe: async (botId: string) => ({ botId, ok: true, checkedAt: Date.now() }),
      },
      configPublication: {
        get: async () => ({ snapshot: { state: { desiredRevision: revision } } }),
        publish: async (input: Row) => {
          revision += 1;
          if (opts.publishSwitches) {
            const payload = input['payload'] as Row;
            const settings = payload['provider_settings'] as Row;
            const providers = payload['provider'] as Row[];
            const selected = providers.find((entry) => entry['id'] === settings['default_provider_id']);
            if (selected) runtime.model = String(selected['model']);
          }
          return { ok: true, snapshot: { state: { desiredRevision: revision } } };
        },
      },
    });
    return { deps, runtime };
  }

  it('set-default hot-applies: saved + verified applied, no restart required', async () => {
    const rootDir = await makeRoot(twoProviderSeed());
    const { deps, runtime } = runtimeDeps(rootDir, { publishSwitches: true });
    const data = await call(deps, 'PUT', '/api/v1/providers/default', {
      body: { provider_id: 'deepseek/deepseek-chat' },
    });
    expect(data['provider']).toMatchObject({ id: 'deepseek/deepseek-chat', is_default: true });
    expect(data['effective']).toMatchObject({
      saved: true, applied: true, restart_required: false, applies: 'hot-reload',
      default_provider_id: 'deepseek/deepseek-chat', model: 'deepseek-chat',
    });
    expect(runtime.model).toBe('deepseek-chat');
    const onDisk = await readConfig(rootDir);
    expect((onDisk['provider_settings'] as Row)['default_provider_id']).toBe('deepseek/deepseek-chat');
    expect(JSON.stringify(data)).not.toContain('env-secret-value');
  });

  it('set-default provider_id null clears the default (live-test Y regression)', async () => {
    const rootDir = await makeRoot(twoProviderSeed());
    const { deps } = runtimeDeps(rootDir, { publishSwitches: true });
    const data = await call(deps, 'PUT', '/api/v1/providers/default', {
      body: { provider_id: null },
    });
    expect(data['provider']).toBeNull();
    expect(data['default_provider_id']).toBeNull();
    const onDisk = await readConfig(rootDir);
    expect((onDisk['provider_settings'] as Row)['default_provider_id']).toBeUndefined();
  });

  it('set-default with unset key env is rejected before saving; old provider keeps running', async () => {
    const rootDir = await makeRoot(twoProviderSeed());
    const { deps, runtime } = runtimeDeps(rootDir, { publishSwitches: true });
    await expect(
      call(deps, 'PUT', '/api/v1/providers/default', { body: { provider_id: 'broken/model' } }),
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining('MISSING_KEY is not set') });
    const onDisk = await readConfig(rootDir);
    expect((onDisk['provider_settings'] as Row)['default_provider_id']).toBe('openai/gpt-4o-mini');
    expect(runtime.model).toBe('gpt-4o-mini');
  });

  it('set-default rejects non-chat and unknown providers without saving', async () => {
    const rootDir = await makeRoot(twoProviderSeed());
    const { deps } = runtimeDeps(rootDir, { publishSwitches: true });
    await expect(
      call(deps, 'PUT', '/api/v1/providers/default', { body: { provider_id: 'whisper/whisper-1' } }),
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining('not chat_completion') });
    await expect(
      call(deps, 'PUT', '/api/v1/providers/default', { body: { provider_id: 'ghost/model' } }),
    ).rejects.toMatchObject({ status: 404 });
    const onDisk = await readConfig(rootDir);
    expect((onDisk['provider_settings'] as Row)['default_provider_id']).toBe('openai/gpt-4o-mini');
  });

  it('published but runtime did not switch: applied false + restart_required true', async () => {
    const rootDir = await makeRoot(twoProviderSeed());
    const { deps, runtime } = runtimeDeps(rootDir, { publishSwitches: false });
    const data = await call(deps, 'PUT', '/api/v1/providers/default', {
      body: { provider_id: 'deepseek/deepseek-chat' },
    });
    expect(data['effective']).toMatchObject({
      saved: true, applied: false, restart_required: true, applies: 'hot-reload-pending',
    });
    expect(runtime.model).toBe('gpt-4o-mini');
  });

  it('is_default on create selects and validates; broken default source update is blocked', async () => {
    const rootDir = await makeRoot(twoProviderSeed());
    const { deps, runtime } = runtimeDeps(rootDir, { publishSwitches: true });
    const created = await call(deps, 'POST', '/api/v1/providers', {
      body: {
        config: { id: 'deepseek/deepseek-reasoner', model: 'deepseek-reasoner', provider_source_id: 'deepseek', enable: true },
        is_default: true,
      },
    });
    expect(created['provider']).toMatchObject({ is_default: true });
    expect(created['effective']).toMatchObject({ applied: true, model: 'deepseek-reasoner' });
    expect(runtime.model).toBe('deepseek-reasoner');
    // Rewriting the default source key to an unset env must not reach disk.
    await expect(
      call(deps, 'PUT', '/api/v1/provider-sources/by-id', {
        body: { source_id: 'deepseek', config: { id: 'deepseek', api_base: 'https://api.deepseek.com/v1', key: ['${MISSING_KEY}'], enable: true } },
      }),
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining('nothing saved') });
    const onDisk = await readConfig(rootDir);
    const source = (onDisk['provider_sources'] as Row[]).find((entry) => entry['id'] === 'deepseek');
    expect(source?.['key']).toEqual(['${TEST_AI_KEY}']);
    expect(runtime.model).toBe('deepseek-reasoner');
  });

  it('non-chat types report runtime support truthfully; stt/tts/decision probe for real', async () => {
    const seed = twoProviderSeed();
    (seed['provider'] as Row[]).push(
      { id: 'tts/voice', enable: true, provider_source_id: 'openai', model: 'tts-1', provider_type: 'text_to_speech' },
      { id: 'decide/one', enable: true, provider_source_id: 'openai', model: 'decide-1', provider_type: 'decision' },
      { id: 'rerank/bge', enable: true, provider_source_id: 'deepseek', model: 'bge', provider_type: 'rerank' },
      { id: 'openai/text-embedding-3-small', enable: true, provider_source_id: 'openai', model: 'text-embedding-3-small', provider_type: 'embedding', type: 'openai_embedding' },
    );
    const rootDir = await makeRoot(seed);
    const { fetchImpl, calls } = fakeFetch((url) =>
      url.endsWith('/systemone')
        ? { status: 200, json: { model: 'decide-1', answers: { probe: { type: 'noul', noul: 0.9 } } } }
        : { status: 200, json: { data: [] } },
    );
    const deps = makeDeps(rootDir, { fetchImpl });
    const list = await call(deps, 'GET', '/api/v1/providers');
    const byId = new Map((list['providers'] as Row[]).map((entry) => [entry['id'], entry]));
    expect(byId.get('whisper/whisper-1')).toMatchObject({ runtime_support: 'runtime' });
    expect(String(byId.get('whisper/whisper-1')?.['runtime_support_detail'])).toContain('transcriptions');
    expect(byId.get('rerank/bge')).toMatchObject({ runtime_support: 'runtime' });
    expect(byId.get('openai/text-embedding-3-small')).toMatchObject({ runtime_support: 'runtime' });
    expect(String(byId.get('openai/text-embedding-3-small')?.['runtime_support_detail'])).toContain('knowledge');
    expect(byId.get('tts/voice')).toMatchObject({ runtime_support: 'runtime' });
    expect(String(byId.get('tts/voice')?.['runtime_support_detail'])).toContain('/api/v1/chat/tts');
    expect(byId.get('decide/one')).toMatchObject({ runtime_support: 'runtime' });
    expect(String(byId.get('decide/one')?.['runtime_support_detail'])).toContain('useDecisionProvider');

    const sttProbe = await call(deps, 'POST', '/api/v1/providers/test', { body: { provider_id: 'whisper/whisper-1' } });
    expect(sttProbe).toMatchObject({ status: 'ok' });
    const ttsProbe = await call(deps, 'POST', '/api/v1/providers/test', { body: { provider_id: 'tts/voice' } });
    expect(ttsProbe).toMatchObject({ status: 'ok' });
    const decisionProbe = await call(deps, 'POST', '/api/v1/providers/test', { body: { provider_id: 'decide/one' } });
    expect(decisionProbe).toMatchObject({ status: 'ok', error: null });
    const decisionCall = calls.find((c) => c.url.endsWith('/systemone'));
    expect(decisionCall?.url).toBe('https://api.openai.com/v1/systemone');
    const decisionBody = JSON.parse(String(decisionCall?.init.body)) as Row;
    expect(decisionBody['model']).toBe('decide-1');
    expect(Object.keys(decisionBody['questions'] as Row)).toEqual(['probe']);
    expect((decisionCall?.init.headers as Record<string, string>)['authorization']).toBe('Bearer env-secret-value');
    expect(JSON.stringify(decisionProbe)).not.toContain('env-secret-value');
  });
});
