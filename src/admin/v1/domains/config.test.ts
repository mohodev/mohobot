import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  ConfigDomainStore,
  configHandlers,
  configRouteDescriptors,
  mergeSystemConfig,
  profileStoredOnlyFields,
  resolveConfigStore,
  SYSTEM_STORED_ONLY_FIELDS,
  type ConfigHandlerContext,
  type ConfigKv,
} from './config-store.js';
import { resolveTraceStore } from './trace-store.js';

/** In-memory stand-in with the same structural shape as the SQLite Storage KV. */
class FakeKv implements ConfigKv {
  readonly rows = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    const value = this.rows.get(key);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }
  async save<T>(key: string, value: T): Promise<void> {
    this.rows.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<void> {
    this.rows.delete(key);
  }
  async query<T>(filter: { prefix?: string }): Promise<Array<{ key: string; value: T }>> {
    return [...this.rows.entries()]
      .filter(([key]) => !filter.prefix || key.startsWith(filter.prefix))
      .map(([key, value]) => ({ key, value: structuredClone(value) as T }));
  }
}

function ctx(store: ConfigDomainStore, params: Record<string, string> = {}, body?: unknown): ConfigHandlerContext {
  return { store, params, body, principal: { id: 'admin-1', role: 'admin' } };
}

function dataOf(result: { body: unknown }): Record<string, any> {
  const body = result.body as { status: string; data: Record<string, any> };
  expect(body.status).toBe('ok');
  return body.data;
}

const multiProviderGlobal = () => ({
  logLevel: 'info',
  admin: { host: '127.0.0.1', port: 3210, token: 'super-secret-token' },
  ai: {
    provider: 'openai-compatible',
    model: 'gpt-4o-mini',
    temperature: 0.8,
    apiKey: 'sk-secret',
    options: {
      defaultProfile: 'main',
      profiles: {
        main: { baseUrl: 'https://a.example/v1', model: 'model-a', apiKey: 'sk-a' },
        cheap: { baseUrl: 'https://b.example/v1', model: 'model-b' },
      },
      taskRoutes: { reply: { primary: 'main', fallback: 'cheap' }, summary: { primary: 'cheap' } },
      budget: { rpm: 30, reserveRpm: 5, maxConcurrent: 4 },
    },
  },
});

describe('config route table', () => {
  it('registers exactly the frontend config-profiles + system-config paths', () => {
    const table = configRouteDescriptors.map((r) => `${r.method} ${r.path}`).sort();
    expect(table).toEqual([
      'DELETE /api/v1/config-profiles/{config_id}',
      'GET /api/v1/config-profiles',
      'GET /api/v1/config-profiles/schema',
      'GET /api/v1/config-profiles/{config_id}',
      'GET /api/v1/system-config',
      'GET /api/v1/system-config/runtime',
      'GET /api/v1/system-config/schema',
      'PATCH /api/v1/config-profiles/{config_id}',
      'POST /api/v1/config-profiles',
      'PUT /api/v1/config-profiles/{config_id}',
      'PUT /api/v1/system-config',
    ]);
  });

  it('reads need config.read without confirmation; writes need config.write + confirmation + impact risk', () => {
    for (const route of configRouteDescriptors) {
      expect(route.auth).toBe('session');
      expect(route.status).toBe('real');
      expect(route.transport).toBe('json');
      if (route.method === 'GET') {
        expect(route.permission).toBe('config.read');
        expect(route.risk).toBe('read');
        expect(route.confirmation).toBe(false);
      } else {
        expect(route.permission).toBe('config.write');
        expect(route.risk).toBe('impact');
        expect(route.confirmation).toBe(true);
      }
    }
  });
});

describe('config-profiles handlers', () => {
  it('runs the full CRUD chain in AstrBot shapes', async () => {
    let seq = 0;
    const store = new ConfigDomainStore(new FakeKv(), { newId: () => `profile-${++seq}`, now: () => 1000 + seq });

    const schema = dataOf(await configHandlers.profileSchema(ctx(store)));
    expect(schema.config.provider_settings.enable).toBe(true);
    expect(schema.metadata.ai_group.metadata.agent.items['provider_settings.enable'].type).toBe('bool');
    expect(schema.metadata.platform_group).toBeDefined();
    expect(schema.metadata.plugin_group).toBeDefined();
    // ext_group t2i 项：开关 + 阈值进档案默认值，模板项走
    // ConfigItemRenderer 的 t2i_template 特殊渲染（/api/v1/t2i/templates）。
    expect(schema.config.t2i).toBe(false);
    expect(schema.config.t2i_word_threshold).toBe(100);
    const t2iItems = schema.metadata.ext_group.metadata.t2i.items;
    expect(t2iItems.t2i.type).toBe('bool');
    expect(t2iItems.t2i.description).toBe('ext_group.t2i.t2i.description');
    expect(t2iItems.t2i_word_threshold.type).toBe('int');
    expect(t2iItems.t2i_template._special).toBe('t2i_template');

    const initial = dataOf(await configHandlers.listProfiles(ctx(store)));
    expect(initial.info_list).toHaveLength(1);
    expect(initial.info_list[0]).toMatchObject({ id: 'default', name: 'default' });

    const created = await configHandlers.createProfile(ctx(store, {}, { name: 'work' }));
    expect(created.status).toBe(201);
    const confId = dataOf(created).conf_id as string;
    expect(confId).toBe('profile-1');

    const listed = dataOf(await configHandlers.listProfiles(ctx(store)));
    expect(listed.info_list.map((p: any) => p.id)).toEqual(['default', 'profile-1']);
    expect(listed.info_list[1].name).toBe('work');

    const got = dataOf(await configHandlers.getProfile(ctx(store, { config_id: confId })));
    expect(got.config.provider_settings.default_provider_id).toBe('');
    expect(got.metadata.ai_group).toBeDefined();

    const replacement = { provider_settings: { enable: false, default_provider_id: 'p1' }, custom_key: { nested: [1, 2] } };
    const updated = dataOf(await configHandlers.updateProfile(ctx(store, { config_id: confId }, replacement)));
    expect(updated.config).toEqual(replacement);
    const regot = dataOf(await configHandlers.getProfile(ctx(store, { config_id: confId })));
    expect(regot.config).toEqual(replacement);

    const renamed = dataOf(await configHandlers.renameProfile(ctx(store, { config_id: confId }, { name: 'play' })));
    expect(renamed.name).toBe('play');

    const deleted = dataOf(await configHandlers.deleteProfile(ctx(store, { config_id: confId })));
    expect(deleted.deleted).toBe(true);
    await expect(configHandlers.getProfile(ctx(store, { config_id: confId }))).rejects.toMatchObject({ status: 404 });
    expect(dataOf(await configHandlers.listProfiles(ctx(store))).info_list).toHaveLength(1);
  });

  it('creates from a copied config and rejects duplicate names / bad bodies / deleting default', async () => {
    const store = new ConfigDomainStore(new FakeKv());
    const source = dataOf(await configHandlers.getProfile(ctx(store, { config_id: 'default' })));
    const copy = dataOf(await configHandlers.createProfile(ctx(store, {}, { name: 'copy', config: source.config })));
    expect(copy.conf_id).toBeTruthy();
    await expect(configHandlers.createProfile(ctx(store, {}, { name: 'copy' }))).rejects.toMatchObject({ status: 409 });
    await expect(configHandlers.createProfile(ctx(store, {}, { name: 'x', config: 'nope' }))).rejects.toMatchObject({ status: 400 });
    await expect(configHandlers.renameProfile(ctx(store, { config_id: copy.conf_id }, { name: '  ' }))).rejects.toMatchObject({ status: 400 });
    await expect(configHandlers.renameProfile(ctx(store, { config_id: copy.conf_id }, { name: 'default' }))).rejects.toMatchObject({ status: 409 });
    await expect(configHandlers.deleteProfile(ctx(store, { config_id: 'default' }))).rejects.toMatchObject({ status: 409 });
    await expect(configHandlers.deleteProfile(ctx(store, { config_id: 'missing' }))).rejects.toMatchObject({ status: 404 });
    await expect(configHandlers.updateProfile(ctx(store, { config_id: 'default' }, [1]))).rejects.toMatchObject({ status: 400 });
  });

  it('persists default-profile edits instead of resynthesizing them', async () => {
    const kv = new FakeKv();
    const store = new ConfigDomainStore(kv);
    await configHandlers.updateProfile(ctx(store, { config_id: 'default' }, { provider_settings: { enable: true, default_provider_id: 'chosen' } }));
    const fresh = new ConfigDomainStore(kv);
    const got = dataOf(await configHandlers.getProfile(ctx(fresh, { config_id: 'default' })));
    expect(got.config.provider_settings.default_provider_id).toBe('chosen');
  });

  it('rejects unsupported agent runtimes instead of storing a fake success', async () => {
    const store = new ConfigDomainStore(new FakeKv());
    for (const runtime of ['dify', 'coze', 'dashscope', 'deerflow']) {
      await expect(configHandlers.createProfile(ctx(store, {}, {
        name: runtime, config: { agent: { runtime, config: {} } },
      }))).rejects.toMatchObject({ status: 409 });
      await expect(configHandlers.updateProfile(ctx(store, { config_id: 'default' }, {
        agent: { runtime },
      }))).rejects.toMatchObject({ status: 409 });
    }
    // The built-in runtime (and no agent section at all) still save.
    const okSaved = dataOf(await configHandlers.updateProfile(ctx(store, { config_id: 'default' }, {
      agent: { runtime: 'astrbot' },
    })));
    expect(okSaved.config.agent.runtime).toBe('astrbot');
    expect(okSaved.stored_only_fields).not.toContain('agent.runtime');
  });

  it('flags legacy stored unsupported runtime and consumer-less fields on read', async () => {
    const kv = new FakeKv();
    await kv.save('v1-config:profile:legacy', {
      id: 'legacy', name: 'legacy', createdAt: 1, updatedAt: 1,
      config: {
        agent: { runtime: 'dify', config: { dify_api_key: 'x' } },
        provider_settings: { enable: true, default_provider_id: 'p1', request_max_retries: 3 },
        persona: { persona_id: 'alice' },
      },
    });
    const store = new ConfigDomainStore(kv);
    const got = dataOf(await configHandlers.getProfile(ctx(store, { config_id: 'legacy' })));
    expect(got.supported_agent_runtimes).toEqual(['astrbot']);
    expect(got.stored_only_fields).toContain('agent.runtime');
    expect(got.stored_only_fields).toContain('agent.config');
    expect(got.stored_only_fields).toContain('provider_settings.default_provider_id');
    expect(got.stored_only_fields).toContain('provider_settings.request_max_retries');
    expect(got.stored_only_fields).toContain('persona');
    expect(got.stored_only_fields).not.toContain('provider_settings.enable');
  });

  it('profile metadata labels stored-only fields and ext group only carries t2i', async () => {
    const store = new ConfigDomainStore(new FakeKv());
    const schema = dataOf(await configHandlers.profileSchema(ctx(store)));
    expect(schema.metadata.ext_group.metadata.t2i.items.t2i.type).toBe('bool');
    const aiItems = schema.metadata.ai_group.metadata.ai.items;
    for (const key of [
      'provider_settings.default_provider_id',
      'provider_settings.request_max_retries',
      'provider_settings.streaming_response',
    ]) {
      expect(aiItems[key].hint, key).toContain('仅保存，未生效');
    }
    expect(schema.stored_only_fields).toEqual(expect.arrayContaining([
      'provider_settings.default_provider_id', 'provider', 'provider_sources',
    ]));
    expect(profileStoredOnlyFields({ plugin_set: [] })).toEqual([]);
  });
});

describe('system-config handlers', () => {
  it('returns AstrBot shape with metadata items Settings.vue groups on', async () => {
    const store = new ConfigDomainStore(new FakeKv(), { readGlobalConfig: multiProviderGlobal });
    const schema = dataOf(await configHandlers.systemSchema(ctx(store)));
    expect(schema.config.dashboard.ssl.enable).toBe(false);
    expect(schema.metadata.system_group.metadata.system.items.timezone.type).toBe('string');

    const got = dataOf(await configHandlers.getSystem(ctx(store)));
    expect(got.config.log_level).toBe('info');
    expect(got.config.mohobot.ai.model).toBe('gpt-4o-mini');
    expect(typeof got.server_utc_time).toBe('string');
    expect(typeof got.server_utc_offset_minutes).toBe('number');
    const items = got.metadata.system_group.metadata.system.items;
    for (const key of [
      'timezone', 'callback_api_base', 'http_proxy', 'no_proxy', 'pip_install_arg',
      'dashboard.trust_proxy_headers', 'dashboard.ssl.enable', 'dashboard.auth_rate_limit.max_burst',
      'dashboard.totp.enable', 'log_level', 'log_file_enable', 'trace_enable', 'temp_dir_max_size',
    ]) {
      expect(items[key], key).toBeDefined();
    }
    // Secrets never leave the store.
    expect(JSON.stringify(got)).not.toContain('super-secret-token');
    expect(JSON.stringify(got)).not.toContain('sk-secret');
    expect(JSON.stringify(got)).not.toContain('sk-a');
  });

  it('merge regression: partial updates never flatten multi-provider routing', async () => {
    const store = new ConfigDomainStore(new FakeKv(), { readGlobalConfig: multiProviderGlobal });

    // AstrBot Settings autosave shape: only the rendered section changes.
    const first = dataOf(await configHandlers.updateSystem(ctx(store, {}, { log_level: 'debug', timezone: 'Asia/Shanghai' })));
    expect(first.config.log_level).toBe('debug');
    expect(first.config.mohobot.logLevel).toBe('debug');
    expect(Object.keys(first.config.mohobot.ai.options.profiles)).toEqual(['main', 'cheap']);
    expect(first.config.mohobot.ai.options.taskRoutes.reply).toEqual({ primary: 'main', fallback: 'cheap' });
    expect(first.config.mohobot.ai.options.budget).toEqual({ rpm: 30, reserveRpm: 5, maxConcurrent: 4 });
    expect(first.config.mohobot.ai.options.defaultProfile).toBe('main');

    // A nested mohobot patch merges instead of replacing sibling fields.
    const second = dataOf(await configHandlers.updateSystem(ctx(store, {}, { mohobot: { ai: { temperature: 0.2 } } })));
    expect(second.config.mohobot.ai.temperature).toBe(0.2);
    expect(second.config.mohobot.ai.model).toBe('gpt-4o-mini');
    expect(Object.keys(second.config.mohobot.ai.options.profiles)).toEqual(['main', 'cheap']);
    expect(second.config.timezone).toBe('Asia/Shanghai');

    // Patching one provider profile keeps the other and the untouched fields.
    const third = dataOf(await configHandlers.updateSystem(ctx(store, {}, {
      mohobot: { ai: { options: { profiles: { main: { model: 'model-a2' } } } } },
    })));
    expect(third.config.mohobot.ai.options.profiles.main).toEqual({ baseUrl: 'https://a.example/v1', model: 'model-a2' });
    expect(third.config.mohobot.ai.options.profiles.cheap.model).toBe('model-b');
    expect(third.config.mohobot.ai.options.taskRoutes.summary.primary).toBe('cheap');

    // And the merged state is what a later read returns.
    const reread = dataOf(await configHandlers.getSystem(ctx(store)));
    expect(reread.config.mohobot.ai.options.profiles.main.model).toBe('model-a2');
    expect(reread.config.log_level).toBe('debug');
  });

  it('mergeSystemConfig keeps absent keys and replaces arrays/scalars', () => {
    const merged = mergeSystemConfig(
      { a: { profiles: { x: 1, y: 2 }, list: [1, 2] }, keep: true },
      { a: { list: [3] } },
    );
    expect(merged).toEqual({ a: { profiles: { x: 1, y: 2 }, list: [3] }, keep: true });
  });

  it('rejects invalid log_level and invalid mohobot global config', async () => {
    const store = new ConfigDomainStore(new FakeKv(), { readGlobalConfig: multiProviderGlobal });
    await expect(configHandlers.updateSystem(ctx(store, {}, { log_level: 'shouty' }))).rejects.toMatchObject({ status: 400 });
    await expect(configHandlers.updateSystem(ctx(store, {}, { mohobot: { admin: { port: 99999 } } }))).rejects.toMatchObject({ status: 400 });
    await expect(configHandlers.updateSystem(ctx(store, {}, 'nope'))).rejects.toMatchObject({ status: 400 });
  });

  it('runtime reports applied vs stored-only fields', async () => {
    const store = new ConfigDomainStore(new FakeKv(), { readGlobalConfig: multiProviderGlobal });
    const runtime = dataOf(await configHandlers.systemRuntime(ctx(store)));
    expect(runtime.config.log_level).toBe('info');
    expect(runtime.runtime.profile_count).toBe(1);
    expect(runtime.runtime.applied_via).toBe('sqlite-overlay-only');
    expect(runtime.runtime.stored_only_fields).toContain('dashboard.*');
    expect(runtime.runtime.restart_required).toBe(true);
  });

  it('system metadata labels every stored-only field; applied fields are not labelled', async () => {
    const store = new ConfigDomainStore(new FakeKv(), { readGlobalConfig: multiProviderGlobal });
    const got = dataOf(await configHandlers.getSystem(ctx(store)));
    const items = got.metadata.system_group.metadata.system.items;
    for (const field of SYSTEM_STORED_ONLY_FIELDS) {
      expect(items[field], field).toBeDefined();
      expect(items[field].hint, field).toContain('仅保存，未生效');
    }
    for (const field of ['log_level', 'trace_enable', 'trace_retention_days']) {
      expect(items[field].hint ?? '', field).not.toContain('仅保存，未生效');
    }
    expect(got.stored_only_fields).toEqual([...SYSTEM_STORED_ONLY_FIELDS]);
  });

  it('stored-only-only system save does not claim a restart will apply it', async () => {
    const store = new ConfigDomainStore(new FakeKv(), { readGlobalConfig: multiProviderGlobal });
    const saved = dataOf(await configHandlers.updateSystem(ctx(store, {}, {
      timezone: 'Asia/Shanghai',
      http_proxy: 'http://127.0.0.1:7890',
      dashboard: { ssl: { enable: true } },
    })));
    expect(saved.restart_required).toBe(false);
    expect(saved.applied.restartRequired).toBe(false);
    expect(saved.stored_only_fields).toEqual(expect.arrayContaining([
      'timezone', 'http_proxy', 'dashboard.ssl.enable',
    ]));
    // A real consumer field changing does require restart/hot-reload.
    const applied = dataOf(await configHandlers.updateSystem(ctx(store, {}, { log_level: 'debug' })));
    expect(applied.restart_required).toBe(true);
    expect(applied.stored_only_fields).toEqual([]);
    // Autosave of the identical full config changes nothing.
    const noop = dataOf(await configHandlers.updateSystem(ctx(store, {}, applied.config)));
    expect(noop.restart_required).toBe(false);
    expect(noop.stored_only_fields).toEqual([]);
  });

  it('publishes through the existing publication adapter without secrets or proxy credentials', async () => {
    const published: Array<{ input: Record<string, any>; principal: unknown }> = [];
    const store = new ConfigDomainStore(new FakeKv(), {
      readGlobalConfig: multiProviderGlobal,
      publication: {
        async get() { return { snapshot: { state: { desiredRevision: 7 } } }; },
        async publish(input, principal) { published.push({ input, principal }); return { ok: true }; },
      },
    });
    const result = dataOf(await configHandlers.updateSystem(ctx(store, {}, { http_proxy: 'http://user:pass@proxy.example:8080' })));
    expect(result.applied.publication).toBe(true);
    expect(published).toHaveLength(1);
    expect(published[0]!.input.expectedRevision).toBe(7);
    expect(published[0]!.input.scope).toBe('global');
    expect(JSON.stringify(published[0]!.input.payload)).not.toContain('pass@proxy');
    expect(JSON.stringify(published[0]!.input.payload)).not.toContain('super-secret-token');
    expect(published[0]!.input.payload.global.ai.options.profiles.cheap.model).toBe('model-b');
  });
});

describe('system-config file write-back', () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it('writes merged global.local.yaml, leaves global.yaml untouched, preserves routing fields', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-config-domain-'));
    const dir = path.join(root, 'data', 'config');
    await fs.mkdir(dir, { recursive: true });
    const globalYaml = [
      'logLevel: info',
      'ai:',
      '  model: model-a',
      '  options:',
      '    defaultProfile: main',
      '    profiles:',
      '      main: { baseUrl: "https://a.example/v1", model: model-a }',
      '      cheap: { baseUrl: "https://b.example/v1", model: model-b }',
      '    taskRoutes:',
      '      reply: { primary: main, fallback: cheap }',
      '    budget: { rpm: 30, reserveRpm: 5, maxConcurrent: 4 }',
      '',
    ].join('\n');
    await fs.writeFile(path.join(dir, 'global.yaml'), globalYaml);

    const kv = new FakeKv();
    const store = new ConfigDomainStore(kv, { rootDir: root });
    const result = dataOf(await configHandlers.updateSystem(ctx(store, {}, { log_level: 'warn' })));
    expect(result.applied.globalLocalYaml).toBe(true);
    expect(await fs.readFile(path.join(dir, 'global.yaml'), 'utf8')).toBe(globalYaml);

    const local = parseYaml(await fs.readFile(path.join(dir, 'global.local.yaml'), 'utf8')) as any;
    expect(local.logLevel).toBe('warn');
    expect(Object.keys(local.ai.options.profiles)).toEqual(['main', 'cheap']);
    expect(local.ai.options.taskRoutes.reply.fallback).toBe('cheap');
    expect(local.ai.options.budget.rpm).toBe(30);

    // A fresh store over the same root+KV reads the merged state back.
    const fresh = new ConfigDomainStore(kv, { rootDir: root });
    const reread = dataOf(await configHandlers.getSystem(ctx(fresh)));
    expect(reread.config.log_level).toBe('warn');
    expect(reread.config.mohobot.ai.options.profiles.cheap.model).toBe('model-b');
  });
});

describe('system-config trace fields (trace settings authority)', () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
    root = undefined;
  });
  async function freshRoot(): Promise<string> {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-config-trace-'));
    return root;
  }

  it('defaults align with trace settings; removed fields are gone', async () => {
    const store = new ConfigDomainStore(new FakeKv());
    const schema = dataOf(await configHandlers.systemSchema(ctx(store)));
    // Recording defaults ON in the trace store; the config view must
    // not claim otherwise (it used to default trace_enable=false).
    expect(schema.config.trace_enable).toBe(true);
    expect(schema.config.trace_retention_days).toBe(30);
    expect(schema.config).not.toHaveProperty('trace_db_path');
    expect(schema.config).not.toHaveProperty('trace_db_max_mb');
    const items = schema.metadata.system_group.metadata.system.items;
    expect(items.trace_enable).toBeDefined();
    expect(items.trace_retention_days).toBeDefined();
    expect(items.trace_db_path).toBeUndefined();
    expect(items.trace_db_max_mb).toBeUndefined();
  });

  it('reads report trace defaults without creating trace.db', async () => {
    const dir = await freshRoot();
    const store = new ConfigDomainStore(new FakeKv(), { rootDir: dir });
    const got = dataOf(await configHandlers.getSystem(ctx(store)));
    expect(got.config.trace_enable).toBe(true);
    expect(got.config.trace_retention_days).toBe(30);
    await expect(fs.stat(path.join(dir, 'data', 'trace'))).rejects.toThrow();
  });

  it('explicit trace patch writes through to the trace store; settings endpoint wins on read', async () => {
    const dir = await freshRoot();
    const dataDir = path.join(dir, 'data');
    const store = new ConfigDomainStore(new FakeKv(), { rootDir: dir });
    const result = dataOf(await configHandlers.updateSystem(ctx(store, {}, {
      trace_enable: false,
      trace_retention_days: 7,
      // Stale-client leftovers migrate silently.
      trace_db_path: 'data/trace.db',
      trace_db_max_mb: 100,
    })));
    expect(result.applied.traceSettings).toBe(true);
    expect(result.config.trace_enable).toBe(false);
    expect(result.config.trace_retention_days).toBe(7);
    expect(result.config).not.toHaveProperty('trace_db_path');
    expect(result.config).not.toHaveProperty('trace_db_max_mb');

    const trace = resolveTraceStore({ dataDir });
    expect(trace.getSettings()).toMatchObject({ enabled: false, retention_days: 7 });
    expect(trace.record({ source: 'chat', status: 'ok', startedAt: Date.now() })).toBeNull();

    // Change via the authoritative settings surface: the next config
    // read reflects it, not the stored snapshot (false/7).
    trace.updateSettings({ enabled: true, retention_days: 14 });
    const reread = dataOf(await configHandlers.getSystem(ctx(store)));
    expect(reread.config.trace_enable).toBe(true);
    expect(reread.config.trace_retention_days).toBe(14);
  });

  it('legacy stored overlay migrates: dead fields stripped, false superseded by real setting', async () => {
    const dir = await freshRoot();
    const dataDir = path.join(dir, 'data');
    resolveTraceStore({ dataDir }).updateSettings({ enabled: true, retention_days: 30 });
    const kv = new FakeKv();
    await kv.save('v1-config:system', {
      trace_enable: false, trace_db_path: 'data/trace.db', trace_db_max_mb: 100,
    });
    const store = new ConfigDomainStore(kv, { rootDir: dir });
    const got = dataOf(await configHandlers.getSystem(ctx(store)));
    // The stored false never took effect; recording is on and says so.
    expect(got.config.trace_enable).toBe(true);
    expect(got.config).not.toHaveProperty('trace_db_path');
    expect(got.config).not.toHaveProperty('trace_db_max_mb');
  });

  it('validates trace fields and reports overlay-only mode honestly', async () => {
    const dir = await freshRoot();
    const store = new ConfigDomainStore(new FakeKv(), { rootDir: dir });
    await expect(configHandlers.updateSystem(ctx(store, {}, { trace_enable: 'yes' })))
      .rejects.toMatchObject({ status: 400 });
    await expect(configHandlers.updateSystem(ctx(store, {}, { trace_retention_days: 0 })))
      .rejects.toMatchObject({ status: 400 });
    await expect(configHandlers.updateSystem(ctx(store, {}, { trace_retention_days: 1.5 })))
      .rejects.toMatchObject({ status: 400 });

    const overlayOnly = new ConfigDomainStore(new FakeKv());
    const result = dataOf(await configHandlers.updateSystem(
      ctx(overlayOnly, {}, { trace_enable: false }),
    ));
    expect(result.applied.traceSettings).toBe(false);
    const runtime = dataOf(await configHandlers.systemRuntime(ctx(overlayOnly)));
    expect(runtime.runtime.stored_only_fields).toContain('trace_enable');
    const wiredRuntime = dataOf(await configHandlers.systemRuntime(ctx(store)));
    expect(wiredRuntime.runtime.stored_only_fields).not.toContain('trace_enable');
    expect(wiredRuntime.runtime.stored_only_fields).not.toContain('trace_*');
  });
});

describe('resolveConfigStore', () => {
  it('accepts the existing AdminApiRouterDeps opts shape and caches per storage', async () => {
    const kv = new FakeKv();
    const deps = { opts: { storage: kv, rootDir: '/tmp/example-root' } };
    const first = resolveConfigStore(deps);
    expect(resolveConfigStore(deps)).toBe(first);
    const listed = dataOf(await configHandlers.listProfiles(ctx(first)));
    expect(listed.info_list[0].id).toBe('default');
  });

  it('fails closed with 409 when no storage is wired', () => {
    expect(() => resolveConfigStore({ opts: {} })).toThrowError(expect.objectContaining({ status: 409 }));
    expect(() => resolveConfigStore(undefined)).toThrowError(expect.objectContaining({ status: 409 }));
  });
});
