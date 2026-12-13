/**
 * Config domain store + handlers for the AstrBot `/api/v1` config surface
 * (config-profiles + system-config). `config.ts` only wires these handlers
 * into the v1 registry; everything testable lives here so the domain can be
 * verified before the framework package lands `../registry.js`.
 *
 * Persistence (no new JSON files, per AGENTS.md):
 * - Config profiles and the AstrBot-shaped system-config overlay live in the
 *   shared SQLite-backed KV (`Storage`), under `v1-config:*` keys. There was
 *   no existing profile model: `<DATA_DIR>/config.json` is a read-only AstrBot
 *   projection the loader collapses to the single selected provider, and the
 *   config-publication machine is a revision/ack ledger whose payload the
 *   runtime does not apply (activation just reloads the loader from files).
 * - The MohoBot global config section of system-config is written back to
 *   `<DATA_DIR>/config/global.local.yaml` (the loader's existing local-override
 *   file, deep-merged over `global.yaml` and hot-reloaded), then published
 *   through the existing config-publication adapter when one is wired, so
 *   activation reloads the runtime from the file just written.
 *
 * Trace fields: the trace settings endpoint (`/api/v1/trace/settings`,
 * backed by `<DATA_DIR>/trace/trace.db`) is the runtime authority.
 * System-config `trace_enable` / `trace_retention_days` are a second
 * view of that same state, not a parallel store: reads overlay the
 * trace store's current settings (defaults when no trace db exists
 * yet, without creating one), and an explicit patch of either field
 * writes through `TraceStore.updateSettings` before the config save,
 * so the two surfaces can never disagree. The old consumer-less
 * `trace_db_path` / `trace_db_max_mb` fields are removed (the db path
 * is fixed under DATA_DIR and retention is age + entry cap, not MB);
 * stored overlays / stale clients still carrying them have them
 * stripped on read and write (migration). Default-behaviour note:
 * `trace_enable` used to default to false here while recording was
 * actually on (trace settings default enabled=true); it now truthfully
 * defaults/reports true. A previously stored trace_enable=false never
 * took effect and is superseded by the trace store's real setting on
 * read; setting it false now really disables recording.
 *
 * Stored-only honesty: fields with no runtime consumer (system timezone /
 * proxy / dashboard SSL / auth rate limit / log-file / temp-dir cap, and
 * profile default_provider_id / retries / streaming / provider lists) are
 * labelled as such in metadata hints and reported via `stored_only_fields`
 * on profile/system responses instead of pretending to apply. The only
 * agent runtime is the built-in one: a profile carrying
 * `agent.runtime` other than `astrbot` (dify/coze/dashscope/deerflow...)
 * is rejected with 409 on write, mirroring agent-configs, rather than
 * stored as a fake success; legacy stored values are flagged in
 * `stored_only_fields` on read so the UI can offer switching back.
 *
 * Merge rule (the projection-flattening fix): system-config update is a deep
 * merge over the current config, never a replace. A partial patch therefore
 * cannot drop `mohobot.ai.options.profiles` / `taskRoutes` / `budget` or any
 * other multi-provider routing fields the AstrBot form does not render.
 * Objects merge recursively; arrays and scalars replace (loader semantics).
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { HttpError } from '../../api-errors.js';
import { deepMerge, normalizeLegacyAi } from '../../../config/loader.js';
import { GlobalConfigSchema, LogLevelSchema } from '../../../config/schema.js';
import { resolveDataDir } from '../../../core/data-dir.js';
import { SESSION_POLICY_STORED_ONLY_FIELDS } from '../../../pipeline/session-policy.js';
import {
  DEFAULT_TRACE_SETTINGS,
  resolveTraceStore,
  type TraceSettings,
} from './trace-store.js';

/** Structural subset of the shared SQLite `Storage` KV. */
export interface ConfigKv {
  get<T>(key: string): Promise<T | undefined>;
  save<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  query<T>(filter: { prefix?: string; limit?: number; offset?: number }): Promise<Array<{ key: string; value: T }>>;
}

/** Structural subset of `ConfigPublicationAdapter` (src/admin/server.ts). */
export interface ConfigPublicationPort {
  get(): Promise<unknown>;
  publish(input: Record<string, unknown>, principal: unknown): Promise<unknown>;
}

export interface ConfigStoreOptions {
  /** APP_ROOT; with `dataDir` enables reading/writing `config/global*.yaml`. */
  rootDir?: string;
  /**
   * DATA_DIR holding `config/global(.local).yaml` (the files ConfigLoader
   * reads). Explicit wins, then `MOHO_DATA_DIR`, then `<rootDir>/data`.
   * Disk access is enabled when either `rootDir` or `dataDir` is given;
   * with neither the store is SQLite-overlay-only, as before.
   */
  dataDir?: string;
  now?: () => number;
  newId?: () => string;
  /**
   * Optional live global-config reader (e.g. loader.current().global).
   * When absent the store reads `<DATA_DIR>/config/global.yaml` (+ local
   * override). Returned values are secret-stripped before exposure.
   */
  readGlobalConfig?: () => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  publication?: ConfigPublicationPort;
}

export interface ConfigProfileRecord {
  id: string;
  name: string;
  config: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export type ConfigRecord = Record<string, unknown>;

const PROFILE_PREFIX = 'v1-config:profile:';
const SYSTEM_KEY = 'v1-config:system';
export const DEFAULT_PROFILE_ID = 'default';

/** The only agent runtime MohoBot can actually run (see agent-configs). */
export const SUPPORTED_AGENT_RUNTIME = 'astrbot';

/**
 * Profile fields persisted but with no per-session/runtime consumer.
 * Sourced from session-policy so the two surfaces cannot drift.
 */
export const PROFILE_STORED_ONLY_FIELDS: readonly string[] = SESSION_POLICY_STORED_ONLY_FIELDS;

/** System-config fields persisted with no runtime consumer. */
export const SYSTEM_STORED_ONLY_FIELDS: readonly string[] = [
  'timezone', 'callback_api_base', 'http_proxy', 'no_proxy', 'pip_install_arg',
  'dashboard.trust_proxy_headers',
  'dashboard.ssl.enable', 'dashboard.ssl.cert_file',
  'dashboard.ssl.key_file', 'dashboard.ssl.ca_certs',
  'dashboard.auth_rate_limit.enable',
  'dashboard.auth_rate_limit.average_interval',
  'dashboard.auth_rate_limit.max_burst',
  'dashboard.totp.enable',
  'log_file_enable', 'log_file_path', 'log_file_max_mb',
  'temp_dir_max_size',
];

const STORED_ONLY_HINT = '仅保存，未生效 (stored only, not applied): ';

function isRecord(value: unknown): value is ConfigRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

const SECRET_KEYS = new Set([
  'apikey', 'api_key', 'token', 'password', 'secret', 'access_token',
  'accesstoken', 'refresh_token', 'private_key', 'client_secret',
]);

/** Recursively drop credential-shaped fields before config leaves the store. */
export function stripConfigSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripConfigSecrets);
  if (!isRecord(value)) return value;
  const out: ConfigRecord = {};
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEYS.has(key.toLowerCase())) continue;
    out[key] = stripConfigSecrets(child);
  }
  return out;
}

/**
 * Deep-merge a system-config patch over the current config. This is the
 * anti-flattening rule: keys absent from the patch (notably the
 * multi-provider `mohobot.ai.options.{profiles,taskRoutes,budget}`) survive.
 */
export function mergeSystemConfig(current: ConfigRecord, patch: ConfigRecord): ConfigRecord {
  return deepMerge(clone(current), clone(patch)) as ConfigRecord;
}

const PROFILE_CONSUMED_TOP_LEVEL = new Set([
  'provider_settings', 'platform_settings', 'plugin_set', 'disabled_plugins',
]);

/**
 * Stored-only fields actually present in a profile config: the known
 * consumer-less fields, any unknown top-level section (AstrBot forward
 * compatibility keys are kept verbatim but nothing reads them), and a
 * legacy unsupported `agent.runtime` / its `agent.config`.
 */
export function profileStoredOnlyFields(config: ConfigRecord): string[] {
  const fields: string[] = [];
  const present = (dotted: string): boolean => {
    let cursor: unknown = config;
    for (const part of dotted.split('.')) {
      if (!isRecord(cursor) || !(part in cursor)) return false;
      cursor = cursor[part];
    }
    return true;
  };
  for (const field of PROFILE_STORED_ONLY_FIELDS) {
    if (present(field)) fields.push(field);
  }
  for (const key of Object.keys(config)) {
    if (key === 'agent') {
      const agent = config['agent'];
      if (isRecord(agent)) {
        if (typeof agent['runtime'] === 'string' && agent['runtime'] !== ''
          && agent['runtime'] !== SUPPORTED_AGENT_RUNTIME) {
          fields.push('agent.runtime');
        }
        if ('config' in agent) fields.push('agent.config');
      } else {
        fields.push('agent');
      }
    } else if (!PROFILE_CONSUMED_TOP_LEVEL.has(key)) {
      fields.push(key);
    }
  }
  return fields;
}

/**
 * Reject a profile that selects an agent runtime MohoBot does not have.
 * Storing it would report success while the built-in pipeline keeps
 * answering; agent-configs already 409s the same way.
 */
export function assertSupportedProfileRuntime(config: ConfigRecord): void {
  const agent = config['agent'];
  if (agent === undefined) return;
  if (!isRecord(agent)) throw new HttpError(400, 'agent must be an object');
  const runtime = agent['runtime'];
  if (runtime === undefined || runtime === '') return;
  if (typeof runtime !== 'string') throw new HttpError(400, 'agent.runtime must be a string');
  if (runtime !== SUPPORTED_AGENT_RUNTIME) {
    throw new HttpError(
      409,
      `agent runtime '${runtime}' is not registered in MohoBot; only '${SUPPORTED_AGENT_RUNTIME}' is available`,
    );
  }
}

/** AstrBot profile template returned by the schema endpoint / new profiles. */
export function defaultProfileConfig(): ConfigRecord {
  return {
    provider_settings: {
      enable: true,
      default_provider_id: '',
      request_max_retries: 2,
      streaming_response: false,
    },
    provider: [],
    provider_sources: [],
    platform_settings: {
      unique_session: false,
      id_blacklist: [],
      rate_limit: { time: 60, count: 0, strategy: 'stall' },
    },
    plugin_set: [],
    disabled_plugins: [],
    // ext_group t2i 项（见 configProfileMetadata）：开关与阈值保存在
    // 配置档案中；模板本身由 /api/v1/t2i/templates 管理，不进档案。
    t2i: false,
    t2i_word_threshold: 100,
  };
}

type MetadataItem = {
  type: string; description: string; hint: string; options?: string[];
  /** ConfigItemRenderer special renderer, e.g. 't2i_template'. */
  _special?: string;
};
type MetadataSection = { type: 'object'; description: string; hint: string; items: Record<string, MetadataItem> };
type MetadataGroup = { name: string; metadata: Record<string, MetadataSection> };

function item(
  type: string, description: string, hint = '', options?: string[],
  extra?: Pick<MetadataItem, '_special'>,
): MetadataItem {
  return {
    type, description, hint,
    ...(options ? { options } : {}),
    ...(extra ?? {}),
  };
}
function section(description: string, items: Record<string, MetadataItem>, hint = ''): MetadataSection {
  return { type: 'object', description, hint, items };
}

/**
 * Profile metadata in the shape AstrBotCoreConfigWrapper renders:
 * `{ <group>: { name, metadata: { <section>: { type:'object', items } } } }`.
 * Only fields MohoBot actually honours are listed; unknown profile keys are
 * still stored verbatim (forward compatibility with AstrBot profiles).
 * Exception, labelled in its hint: ext_group `t2i` / `t2i_word_threshold`
 * are stored in the profile only — MohoBot does not yet convert replies
 * to images automatically. The `t2i_template` item is real: it renders
 * the template editor backed by /api/v1/t2i/templates.
 */
export function configProfileMetadata(): Record<string, MetadataGroup> {
  return {
    ai_group: {
      name: 'ai_group.name',
      metadata: {
        agent: section('ai_group.agent.description', {
          'provider_settings.enable': item('bool', 'ai_group.agent.provider_settings.enable.description'),
        }, 'ai_group.agent.hint'),
        ai: section('ai_group.ai.description', {
          'provider_settings.default_provider_id': item('string', 'Default provider ID', STORED_ONLY_HINT + '配置文件里的默认模型不会切换会话实际使用的模型，模型由 Provider 设置与机器人配置决定。'),
          'provider_settings.request_max_retries': item('int', 'Request max retries', STORED_ONLY_HINT + '重试次数由 Provider/机器人配置决定。'),
          'provider_settings.streaming_response': item('bool', 'Streaming response', STORED_ONLY_HINT + '流式输出由平台与机器人配置决定。'),
        }, STORED_ONLY_HINT + '本组字段不会改变会话实际使用的模型。'),
      },
    },
    platform_group: {
      name: 'platform_group.name',
      metadata: {
        platform: section('Platform settings', {
          'platform_settings.unique_session': item('bool', 'Unique session per user'),
          'platform_settings.rate_limit.count': item('int', 'Rate limit count (0 = disabled)'),
          'platform_settings.rate_limit.time': item('int', 'Rate limit window (seconds)'),
        }),
      },
    },
    access_group: {
      name: 'access_group.name',
      metadata: {
        access: section('Access control', {
          'platform_settings.id_blacklist': item('list', 'Blacklisted user IDs'),
        }),
      },
    },
    plugin_group: {
      name: 'plugin_group.name',
      metadata: {
        plugin: section('Plugin set', {
          plugin_set: item('list', 'Enabled plugin set'),
          disabled_plugins: item('list', 'Disabled plugins'),
        }),
      },
    },
    ext_group: {
      name: 'ext_group.name',
      metadata: {
        t2i: section('ext_group.t2i.description', {
          t2i: item(
            'bool',
            'ext_group.t2i.t2i.description',
            'ext_group.t2i.t2i.hint',
          ),
          t2i_word_threshold: item(
            'int',
            'ext_group.t2i.t2i_word_threshold.description',
          ),
          // Value is not stored in the profile: the editor manages
          // templates/active template through /api/v1/t2i/templates.
          t2i_template: item(
            'string',
            'ext_group.t2i.t2i_template.description',
            'ext_group.t2i.t2i_template.hint',
            undefined,
            { _special: 't2i_template' },
          ),
        }),
      },
    },
  };
}

/**
 * System metadata. `system_group.metadata.system.items` keys are exactly the
 * ones Settings.vue groups into runtime/network/webuiSecurity/logs/
 * tempStorage; dotted keys bind into the nested config object.
 */
export function systemConfigMetadata(): Record<string, MetadataGroup> {
  return {
    system_group: {
      name: 'system_group.name',
      metadata: {
        system: section('System', {
          timezone: item('string', 'Timezone', STORED_ONLY_HINT + '不会改变进程、日志或定时任务的时区；定时任务在各自的计划里设置时区。'),
          callback_api_base: item('string', 'Callback API base URL', STORED_ONLY_HINT + 'MohoBot 不生成使用此地址的回调链接。'),
          http_proxy: item('string', 'HTTP proxy', STORED_ONLY_HINT + '出站请求不会走此代理。'),
          no_proxy: item('string', 'No-proxy hosts', STORED_ONLY_HINT + '出站请求不会走代理，此列表无消费者。'),
          pip_install_arg: item('string', 'pip install arguments', STORED_ONLY_HINT + 'MohoBot 不使用 pip 安装依赖。'),
          'dashboard.trust_proxy_headers': item('bool', 'Trust proxy headers', STORED_ONLY_HINT + '客户端 IP 不取自代理请求头。'),
          'dashboard.ssl.enable': item('bool', 'Enable dashboard SSL', STORED_ONLY_HINT + 'WebUI 只提供 HTTP（默认仅本机），HTTPS 请用反向代理。'),
          'dashboard.ssl.cert_file': item('string', 'SSL certificate file', STORED_ONLY_HINT + 'WebUI 不直接提供 HTTPS。'),
          'dashboard.ssl.key_file': item('string', 'SSL key file', STORED_ONLY_HINT + 'WebUI 不直接提供 HTTPS。'),
          'dashboard.ssl.ca_certs': item('string', 'SSL CA certificates', STORED_ONLY_HINT + 'WebUI 不直接提供 HTTPS。'),
          'dashboard.auth_rate_limit.enable': item('bool', 'Enable auth rate limit', STORED_ONLY_HINT + '登录接口未接此限速配置。'),
          'dashboard.auth_rate_limit.average_interval': item('float', 'Auth rate limit average interval (s)', STORED_ONLY_HINT + '登录接口未接此限速配置。'),
          'dashboard.auth_rate_limit.max_burst': item('int', 'Auth rate limit max burst', STORED_ONLY_HINT + '登录接口未接此限速配置。'),
          'dashboard.totp.enable': item('bool', 'Enable TOTP', STORED_ONLY_HINT + 'TOTP 是账户级 opt-in，在账户设置里启用，不是全局开关。'),
          log_level: item('string', 'Log level', '', [...LogLevelSchema.options]),
          log_file_enable: item('bool', 'Log to file', STORED_ONLY_HINT + '日志只输出到控制台与日志缓冲，不写文件。'),
          log_file_path: item('string', 'Log file path', STORED_ONLY_HINT + '日志不写文件。'),
          log_file_max_mb: item('int', 'Log file max size (MB)', STORED_ONLY_HINT + '日志不写文件。'),
          trace_enable: item('bool', 'Enable tracing'),
          trace_retention_days: item('int', 'Trace retention (days)'),
          temp_dir_max_size: item('int', 'Temp dir max size (MB)', STORED_ONLY_HINT + '没有按此上限自动清理临时目录的任务；清理在设置页手动执行。'),
        }),
      },
    },
  };
}

/** AstrBot system-config defaults, with MohoBot global config nested under `mohobot`. */
export function defaultSystemConfig(global: ConfigRecord = {}): ConfigRecord {
  const logLevel = typeof global['logLevel'] === 'string' ? global['logLevel'] : 'info';
  return {
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC',
    callback_api_base: '',
    http_proxy: '',
    no_proxy: '',
    pip_install_arg: '',
    dashboard: {
      trust_proxy_headers: false,
      ssl: { enable: false, cert_file: '', key_file: '', ca_certs: '' },
      auth_rate_limit: { enable: true, average_interval: 1, max_burst: 10 },
      totp: { enable: false },
    },
    log_level: logLevel,
    log_file_enable: false,
    log_file_path: 'data/logs/mohobot.log',
    log_file_max_mb: 20,
    // Mirrors DEFAULT_TRACE_SETTINGS; live reads overlay the trace
    // store's actual settings (see header).
    trace_enable: DEFAULT_TRACE_SETTINGS.enabled,
    trace_retention_days: DEFAULT_TRACE_SETTINGS.retention_days,
    temp_dir_max_size: 1024,
    mohobot: stripConfigSecrets(clone(global)) as ConfigRecord,
  };
}

function serverTimeFields(now: number): { server_utc_time: string; server_utc_offset_minutes: number } {
  return {
    server_utc_time: new Date(now).toISOString(),
    server_utc_offset_minutes: -new Date(now).getTimezoneOffset(),
  };
}

export class ConfigDomainStore {
  readonly #kv: ConfigKv;
  readonly #opts: ConfigStoreOptions;
  /** Resolved DATA_DIR, or undefined in SQLite-overlay-only mode. */
  readonly #dataDir: string | undefined;
  readonly #now: () => number;
  readonly #newId: () => string;

  constructor(kv: ConfigKv, opts: ConfigStoreOptions = {}) {
    this.#kv = kv;
    this.#opts = opts;
    this.#dataDir = opts.rootDir || opts.dataDir
      ? resolveDataDir({ rootDir: opts.rootDir, dataDir: opts.dataDir })
      : undefined;
    this.#now = opts.now ?? Date.now;
    this.#newId = opts.newId ?? (() => randomUUID());
  }

  /** Resolved DATA_DIR, or undefined when disk write-back is disabled. */
  get dataDir(): string | undefined {
    return this.#dataDir;
  }

  // ---- config profiles ----------------------------------------------------

  async #storedProfiles(): Promise<ConfigProfileRecord[]> {
    const rows = await this.#kv.query<ConfigProfileRecord>({ prefix: PROFILE_PREFIX });
    return rows
      .map((row) => row.value)
      .filter((r): r is ConfigProfileRecord => isRecord(r) && typeof r.id === 'string' && isRecord(r.config))
      .sort((a, b) => (a.id === DEFAULT_PROFILE_ID ? -1 : b.id === DEFAULT_PROFILE_ID ? 1 : a.createdAt - b.createdAt));
  }

  #syntheticDefault(): ConfigProfileRecord {
    const now = this.#now();
    return { id: DEFAULT_PROFILE_ID, name: 'default', config: defaultProfileConfig(), createdAt: now, updatedAt: now };
  }

  async listProfiles(): Promise<ConfigProfileRecord[]> {
    const stored = await this.#storedProfiles();
    if (!stored.some((p) => p.id === DEFAULT_PROFILE_ID)) stored.unshift(this.#syntheticDefault());
    return clone(stored);
  }

  async getProfile(id: string): Promise<ConfigProfileRecord> {
    const found = (await this.listProfiles()).find((p) => p.id === id);
    if (!found) throw new HttpError(404, 'config profile not found');
    return found;
  }

  async createProfile(input: { name?: unknown; config?: unknown }): Promise<ConfigProfileRecord> {
    if (input.config !== undefined && input.config !== null && !isRecord(input.config)) {
      throw new HttpError(400, 'config must be an object');
    }
    if (isRecord(input.config)) assertSupportedProfileRuntime(input.config);
    const existing = await this.listProfiles();
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name && existing.some((p) => p.name.trim() === name)) {
      throw new HttpError(409, 'config profile name already exists');
    }
    const now = this.#now();
    const record: ConfigProfileRecord = {
      id: this.#newId(),
      name: name || `Config ${existing.length}`,
      config: isRecord(input.config) ? clone(input.config) : defaultProfileConfig(),
      createdAt: now,
      updatedAt: now,
    };
    await this.#kv.save(PROFILE_PREFIX + record.id, record);
    return clone(record);
  }

  /** PUT semantics: replace profile content (AstrBot "Replace a configuration profile"). */
  async replaceProfile(id: string, config: unknown): Promise<ConfigProfileRecord> {
    if (!isRecord(config)) throw new HttpError(400, 'config must be an object');
    assertSupportedProfileRuntime(config);
    const current = await this.getProfile(id);
    const record: ConfigProfileRecord = { ...current, config: clone(config), updatedAt: this.#now() };
    await this.#kv.save(PROFILE_PREFIX + id, record);
    return clone(record);
  }

  async renameProfile(id: string, name: unknown): Promise<ConfigProfileRecord> {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new HttpError(400, 'name is required');
    const current = await this.getProfile(id);
    const existing = await this.listProfiles();
    if (existing.some((p) => p.id !== id && p.name.trim() === trimmed)) {
      throw new HttpError(409, 'config profile name already exists');
    }
    const record: ConfigProfileRecord = { ...current, name: trimmed, updatedAt: this.#now() };
    await this.#kv.save(PROFILE_PREFIX + id, record);
    return clone(record);
  }

  async deleteProfile(id: string): Promise<void> {
    if (id === DEFAULT_PROFILE_ID) throw new HttpError(409, 'default config profile cannot be deleted');
    await this.getProfile(id); // 404 when missing
    await this.#kv.delete(PROFILE_PREFIX + id);
  }

  // ---- system config ------------------------------------------------------

  async #readGlobalFromDisk(): Promise<ConfigRecord> {
    if (!this.#dataDir) return {};
    const dir = path.join(this.#dataDir, 'config');
    let merged: ConfigRecord = {};
    for (const file of ['global.yaml', 'global.local.yaml']) {
      try {
        const parsed: unknown = parseYaml(await fs.readFile(path.join(dir, file), 'utf8'));
        if (isRecord(parsed)) merged = deepMerge(merged, parsed) as ConfigRecord;
      } catch {
        // Missing/unreadable file: loader falls back to defaults; so do we.
      }
    }
    if (isRecord(merged['ai'])) merged['ai'] = normalizeLegacyAi(merged['ai']);
    return merged;
  }

  async #globalConfig(): Promise<ConfigRecord> {
    const live = this.#opts.readGlobalConfig ? await this.#opts.readGlobalConfig() : undefined;
    const global = isRecord(live) ? clone(live) : await this.#readGlobalFromDisk();
    if (isRecord(global['ai'])) global['ai'] = normalizeLegacyAi(global['ai']);
    return stripConfigSecrets(global) as ConfigRecord;
  }

  /**
   * Trace settings as the trace store reports them, without creating
   * the db on a config read: no trace.db yet means the defaults are
   * what recording will use. Undefined in overlay-only mode (no
   * DATA_DIR wired), where trace fields stay stored-only.
   */
  #traceSettings(): TraceSettings | undefined {
    if (!this.#dataDir) return undefined;
    if (!existsSync(path.join(this.#dataDir, 'trace', 'trace.db'))) {
      return { ...DEFAULT_TRACE_SETTINGS };
    }
    try {
      return resolveTraceStore({ dataDir: this.#dataDir }).getSettings();
    } catch {
      return undefined;
    }
  }

  /** Overlay the trace authority onto a merged config; strip removed fields. */
  #applyTraceView(config: ConfigRecord): ConfigRecord {
    delete config['trace_db_path'];
    delete config['trace_db_max_mb'];
    const settings = this.#traceSettings();
    if (settings) {
      config['trace_enable'] = settings.enabled;
      config['trace_retention_days'] = settings.retention_days;
    }
    return config;
  }

  /** Current exposed system config: defaults + live global, overlaid with the stored AstrBot section. */
  async getSystemConfig(): Promise<ConfigRecord> {
    const base = defaultSystemConfig(await this.#globalConfig());
    const stored = await this.#kv.get<ConfigRecord>(SYSTEM_KEY);
    if (!isRecord(stored)) return this.#applyTraceView(base);
    // The stored overlay is the last API writer and wins over the file/live
    // base, mirroring loader precedence (global.local.yaml, which update
    // writes, deep-merges over global.yaml). Keys that only exist in the
    // base still show through the merge. Trace fields are the exception:
    // the trace store is authoritative over any stored snapshot.
    return this.#applyTraceView(mergeSystemConfig(base, stored));
  }

  /**
   * Merge-update system config. Never replaces: absent keys survive, which
   * is what keeps multi-provider routing fields intact. Returns the merged
   * config plus how it was applied.
   */
  async updateSystemConfig(
    patch: unknown,
    principal?: unknown,
  ): Promise<{
    config: ConfigRecord;
    applied: {
      stored: true;
      globalLocalYaml: boolean;
      publication: boolean | 'conflict' | 'unavailable';
      traceSettings: boolean;
      /** Stored-only fields whose value this update actually changed. */
      storedOnlyFields: string[];
      /** True only when a field with a runtime consumer changed. */
      restartRequired: boolean;
    };
  }> {
    if (!isRecord(patch)) throw new HttpError(400, 'system config must be an object');
    if (patch['log_level'] !== undefined && !LogLevelSchema.safeParse(patch['log_level']).success) {
      throw new HttpError(400, `log_level must be one of ${LogLevelSchema.options.join(', ')}`);
    }
    if (patch['trace_enable'] !== undefined && typeof patch['trace_enable'] !== 'boolean') {
      throw new HttpError(400, 'trace_enable must be a boolean');
    }
    if (patch['trace_retention_days'] !== undefined
      && (typeof patch['trace_retention_days'] !== 'number'
        || !Number.isInteger(patch['trace_retention_days'])
        || patch['trace_retention_days'] < 1
        || patch['trace_retention_days'] > 3650)) {
      throw new HttpError(400, 'trace_retention_days must be an integer between 1 and 3650');
    }
    if (patch['timezone'] !== undefined && typeof patch['timezone'] !== 'string') {
      throw new HttpError(400, 'timezone must be a string');
    }
    if (patch['mohobot'] !== undefined && !isRecord(patch['mohobot'])) {
      throw new HttpError(400, 'mohobot must be an object');
    }

    const current = await this.getSystemConfig();
    const merged = mergeSystemConfig(current, patch);

    // Which fields did this update actually change? Settings autosaves the
    // whole config, so presence in the patch proves nothing. A save that
    // only touches stored-only fields must not claim a restart will apply
    // them.
    const changedTopLevel = [...new Set([...Object.keys(current), ...Object.keys(merged)])]
      .filter((key) => JSON.stringify(current[key]) !== JSON.stringify(merged[key]));
    const storedOnlyChanged = SYSTEM_STORED_ONLY_FIELDS.filter((field) => {
      const top = field.split('.')[0]!;
      if (!changedTopLevel.includes(top)) return false;
      const read = (root: ConfigRecord): unknown => field.split('.')
        .reduce<unknown>((cursor, part) => (isRecord(cursor) ? cursor[part] : undefined), root);
      return JSON.stringify(read(current)) !== JSON.stringify(read(merged));
    });
    const appliedChanged = changedTopLevel.some((key) => key === 'log_level' || key === 'mohobot'
      || (Boolean(this.#dataDir) && (key === 'trace_enable' || key === 'trace_retention_days')));

    // Keep the AstrBot log_level and MohoBot global logLevel in sync; the
    // explicitly patched side wins.
    const mohobot = isRecord(merged['mohobot']) ? (merged['mohobot'] as ConfigRecord) : {};
    if (typeof patch['log_level'] === 'string') mohobot['logLevel'] = patch['log_level'];
    else if (isRecord(patch['mohobot']) && typeof patch['mohobot']['logLevel'] === 'string') {
      merged['log_level'] = patch['mohobot']['logLevel'];
    }
    if (isRecord(mohobot['ai'])) mohobot['ai'] = normalizeLegacyAi(mohobot['ai']);
    merged['mohobot'] = stripConfigSecrets(mohobot) as ConfigRecord;

    const parsed = GlobalConfigSchema.safeParse(merged['mohobot']);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
      throw new HttpError(400, `invalid mohobot global config: ${issues}`);
    }

    // Removed consumer-less fields: strip from patch and stored overlay
    // alike so stale clients round-tripping them migrate silently.
    delete merged['trace_db_path'];
    delete merged['trace_db_max_mb'];

    // Explicit trace fields write through to the trace store (the
    // runtime authority) before the config save: a failure here fails
    // the whole update with nothing persisted, never a stored value
    // that silently disagrees with recording behaviour. Overlay-only
    // mode has no trace store to write; applied.traceSettings says so.
    let traceSettingsApplied = false;
    if (this.#dataDir
      && (patch['trace_enable'] !== undefined || patch['trace_retention_days'] !== undefined)) {
      const tracePatch: Record<string, unknown> = {};
      if (patch['trace_enable'] !== undefined) tracePatch['enabled'] = patch['trace_enable'];
      if (patch['trace_retention_days'] !== undefined) {
        tracePatch['retention_days'] = patch['trace_retention_days'];
      }
      try {
        resolveTraceStore({ dataDir: this.#dataDir }).updateSettings(tracePatch);
      } catch (error) {
        const status = error && typeof error === 'object' && 'status' in error
          ? Number((error as { status: unknown }).status) || 502
          : 502;
        throw new HttpError(status, `failed to apply trace settings: ${error instanceof Error ? error.message : String(error)}`);
      }
      traceSettingsApplied = true;
    }
    this.#applyTraceView(merged);

    await this.#kv.save(SYSTEM_KEY, merged);

    let globalLocalYaml = false;
    if (this.#dataDir) {
      const dir = path.join(this.#dataDir, 'config');
      const file = path.join(dir, 'global.local.yaml');
      // Preserve anything already only in the local override (including
      // secrets we strip from the exposed copy): merge under, never replace.
      let existingLocal: ConfigRecord = {};
      try {
        const parsedLocal: unknown = parseYaml(await fs.readFile(file, 'utf8'));
        if (isRecord(parsedLocal)) existingLocal = parsedLocal;
      } catch { /* first write */ }
      const forYaml = deepMerge(existingLocal, merged['mohobot']) as ConfigRecord;
      await fs.mkdir(dir, { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      await fs.writeFile(tmp, stringifyYaml(forYaml), 'utf8');
      await fs.rename(tmp, file);
      globalLocalYaml = true;
    }

    let publication: boolean | 'conflict' | 'unavailable' = 'unavailable';
    if (this.#opts.publication) {
      const snapshot = await this.#opts.publication.get().catch(() => undefined);
      const state = isRecord(snapshot) && isRecord(snapshot['snapshot']) && isRecord(snapshot['snapshot']['state'])
        ? (snapshot['snapshot']['state'] as ConfigRecord)
        : undefined;
      const expectedRevision = typeof state?.['desiredRevision'] === 'number' ? state['desiredRevision'] : 0;
      const { http_proxy: _proxy, ...systemSection } = merged;
      const result = await this.#opts.publication.publish(
        {
          scope: 'global',
          expectedRevision,
          payload: { kind: 'v1-system-config', updatedAt: this.#now(), system: systemSection, global: merged['mohobot'] },
        },
        principal,
      );
      publication = isRecord(result) && result['ok'] === false ? 'conflict' : true;
    }

    return {
      config: merged,
      applied: {
        stored: true,
        globalLocalYaml,
        publication,
        traceSettings: traceSettingsApplied,
        storedOnlyFields: storedOnlyChanged,
        restartRequired: appliedChanged,
      },
    };
  }

  async systemRuntime(): Promise<ConfigRecord> {
    const config = await this.getSystemConfig();
    const profiles = await this.listProfiles();
    return {
      config,
      metadata: systemConfigMetadata(),
      ...serverTimeFields(this.#now()),
      runtime: {
        timezone: config['timezone'],
        log_level: config['log_level'],
        profile_count: profiles.length,
        // Fields that take effect through global.local.yaml + hot reload /
        // publication activation vs AstrBot-only fields kept in the overlay.
        applied_via: this.#dataDir ? 'config/global.local.yaml' : 'sqlite-overlay-only',
        publication_wired: Boolean(this.#opts.publication),
        stored_only_fields: [
          ...SYSTEM_STORED_ONLY_FIELDS,
          'dashboard.*', 'log_file_*',
          // trace_enable / trace_retention_days write through to the
          // trace store when DATA_DIR is wired; overlay-only they are
          // stored snapshots with no consumer.
          ...(this.#dataDir ? [] : ['trace_enable', 'trace_retention_days']),
        ],
        restart_required: true,
      },
    };
  }
}

// ---- deps resolution -------------------------------------------------------

const storeCache = new WeakMap<object, Map<string, ConfigDomainStore>>();

function asKv(value: unknown): ConfigKv | undefined {
  if (!isRecord(value)) return undefined;
  const kv = value as Partial<ConfigKv>;
  return typeof kv.get === 'function' && typeof kv.save === 'function'
    && typeof kv.delete === 'function' && typeof kv.query === 'function'
    ? (value as unknown as ConfigKv)
    : undefined;
}

/**
 * Resolve the store from whatever deps shape the framework passes. Accepts,
 * in order: `deps.configStore`, `deps.config` ({storage|kv, rootDir,
 * dataDir, publication, readGlobalConfig}), or the existing
 * AdminApiRouterDeps shape (`deps.opts.storage` / `deps.opts.rootDir` /
 * `deps.opts.dataDir` / `deps.opts.configPublication`). Stores are cached
 * per storage object + resolved DATA_DIR so handlers share one instance
 * without a stale root/data dir winning over a later explicit injection.
 */
export function resolveConfigStore(deps: unknown): ConfigDomainStore {
  if (deps instanceof ConfigDomainStore) return deps;
  const root = isRecord(deps) ? deps : {};
  if (root['configStore'] instanceof ConfigDomainStore) return root['configStore'];
  const configDeps = isRecord(root['config']) ? root['config'] : {};
  const opts = isRecord(root['opts']) ? root['opts'] : {};
  const kv = asKv(configDeps['kv']) ?? asKv(configDeps['storage'])
    ?? asKv(root['kv']) ?? asKv(root['storage']) ?? asKv(opts['storage']);
  if (!kv) {
    throw new HttpError(409, 'config store unavailable: deps must provide storage (SQLite KV)');
  }
  const rootDir = (configDeps['rootDir'] ?? root['rootDir'] ?? opts['rootDir']) as string | undefined;
  const dataDir = (configDeps['dataDir'] ?? root['dataDir'] ?? opts['dataDir'] ?? opts['v1DataDir']) as
    | string
    | undefined;
  const cacheKey = rootDir || dataDir ? resolveDataDir({ rootDir, dataDir }) : '';
  let byDir = storeCache.get(kv);
  const cached = byDir?.get(cacheKey);
  if (cached) return cached;
  const publication = (configDeps['publication'] ?? root['configPublication'] ?? opts['configPublication']) as
    | ConfigPublicationPort
    | undefined;
  const store = new ConfigDomainStore(kv, {
    rootDir,
    dataDir,
    readGlobalConfig: configDeps['readGlobalConfig'] as ConfigStoreOptions['readGlobalConfig'],
    publication: publication && typeof publication.publish === 'function' ? publication : undefined,
  });
  if (!byDir) {
    byDir = new Map();
    storeCache.set(kv, byDir);
  }
  byDir.set(cacheKey, store);
  return store;
}

// ---- handlers (framework-agnostic; config.ts adapts ctx) -------------------

export interface ConfigHandlerContext {
  store: ConfigDomainStore;
  params: Record<string, string>;
  body: unknown;
  principal?: unknown;
}

export interface ConfigHandlerResult { status: number; body: unknown }

function ok(data: unknown, message?: string, status = 200): ConfigHandlerResult {
  return { status, body: { status: 'ok', ...(message ? { message } : {}), data } };
}

function profileInfo(p: ConfigProfileRecord): ConfigRecord {
  return { id: p.id, conf_id: p.id, name: p.name, created_at: p.createdAt, updated_at: p.updatedAt };
}

export const configHandlers = {
  async profileSchema(ctx: ConfigHandlerContext): Promise<ConfigHandlerResult> {
    void ctx;
    const config = defaultProfileConfig();
    return ok({
      config,
      metadata: configProfileMetadata(),
      supported_agent_runtimes: [SUPPORTED_AGENT_RUNTIME],
      stored_only_fields: profileStoredOnlyFields(config),
    });
  },
  async listProfiles(ctx: ConfigHandlerContext): Promise<ConfigHandlerResult> {
    const profiles = await ctx.store.listProfiles();
    return ok({ info_list: profiles.map(profileInfo) });
  },
  async createProfile(ctx: ConfigHandlerContext): Promise<ConfigHandlerResult> {
    const body = isRecord(ctx.body) ? ctx.body : {};
    const created = await ctx.store.createProfile({ name: body['name'], config: body['config'] });
    return ok({ conf_id: created.id, ...profileInfo(created) }, 'config profile created', 201);
  },
  async getProfile(ctx: ConfigHandlerContext): Promise<ConfigHandlerResult> {
    const profile = await ctx.store.getProfile(ctx.params['config_id'] ?? '');
    return ok({
      ...profileInfo(profile),
      config: profile.config,
      metadata: configProfileMetadata(),
      supported_agent_runtimes: [SUPPORTED_AGENT_RUNTIME],
      stored_only_fields: profileStoredOnlyFields(profile.config),
    });
  },
  async updateProfile(ctx: ConfigHandlerContext): Promise<ConfigHandlerResult> {
    const updated = await ctx.store.replaceProfile(ctx.params['config_id'] ?? '', ctx.body);
    return ok({
      ...profileInfo(updated),
      config: updated.config,
      metadata: configProfileMetadata(),
      stored_only_fields: profileStoredOnlyFields(updated.config),
    }, 'config profile saved');
  },
  async renameProfile(ctx: ConfigHandlerContext): Promise<ConfigHandlerResult> {
    const body = isRecord(ctx.body) ? ctx.body : {};
    const renamed = await ctx.store.renameProfile(ctx.params['config_id'] ?? '', body['name']);
    return ok(profileInfo(renamed), 'config profile renamed');
  },
  async deleteProfile(ctx: ConfigHandlerContext): Promise<ConfigHandlerResult> {
    await ctx.store.deleteProfile(ctx.params['config_id'] ?? '');
    return ok({ deleted: true, conf_id: ctx.params['config_id'] }, 'config profile deleted');
  },
  async systemSchema(ctx: ConfigHandlerContext): Promise<ConfigHandlerResult> {
    void ctx;
    return ok({ config: defaultSystemConfig(), metadata: systemConfigMetadata() });
  },
  async getSystem(ctx: ConfigHandlerContext): Promise<ConfigHandlerResult> {
    const config = await ctx.store.getSystemConfig();
    return ok({
      config,
      metadata: systemConfigMetadata(),
      stored_only_fields: [...SYSTEM_STORED_ONLY_FIELDS],
      ...serverTimeFields(Date.now()),
    });
  },
  async updateSystem(ctx: ConfigHandlerContext): Promise<ConfigHandlerResult> {
    const { config, applied } = await ctx.store.updateSystemConfig(ctx.body, ctx.principal);
    return ok(
      {
        config,
        metadata: systemConfigMetadata(),
        applied,
        stored_only_fields: applied.storedOnlyFields,
        restart_required: applied.restartRequired,
        ...serverTimeFields(Date.now()),
      },
      applied.storedOnlyFields.length > 0 && !applied.restartRequired
        ? 'system config saved (stored only, not applied)'
        : 'system config saved',
    );
  },
  async systemRuntime(ctx: ConfigHandlerContext): Promise<ConfigHandlerResult> {
    return ok(await ctx.store.systemRuntime());
  },
} as const;

export type ConfigHandlerKey = keyof typeof configHandlers;

/** Route table as plain data; `config.ts` maps it through `defineRoute`. */
export interface ConfigRouteDescriptor {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  action: string;
  permission: 'config.read' | 'config.write';
  risk: 'read' | 'impact';
  confirmation: boolean;
  auth: 'session';
  status: 'real';
  transport: 'json';
  handlerKey: ConfigHandlerKey;
}

const read = { permission: 'config.read', risk: 'read', confirmation: false } as const;
const write = { permission: 'config.write', risk: 'impact', confirmation: true } as const;
const base = { auth: 'session', status: 'real', transport: 'json' } as const;

export const configRouteDescriptors: ConfigRouteDescriptor[] = [
  { method: 'GET', path: '/api/v1/system-config/schema', action: 'config.system.schema', ...read, ...base, handlerKey: 'systemSchema' },
  { method: 'GET', path: '/api/v1/system-config', action: 'config.system.read', ...read, ...base, handlerKey: 'getSystem' },
  { method: 'PUT', path: '/api/v1/system-config', action: 'config.system.update', ...write, ...base, handlerKey: 'updateSystem' },
  { method: 'GET', path: '/api/v1/system-config/runtime', action: 'config.system.runtime', ...read, ...base, handlerKey: 'systemRuntime' },
  { method: 'GET', path: '/api/v1/config-profiles/schema', action: 'config.profiles.schema', ...read, ...base, handlerKey: 'profileSchema' },
  { method: 'GET', path: '/api/v1/config-profiles', action: 'config.profiles.list', ...read, ...base, handlerKey: 'listProfiles' },
  { method: 'POST', path: '/api/v1/config-profiles', action: 'config.profiles.create', ...write, ...base, handlerKey: 'createProfile' },
  { method: 'GET', path: '/api/v1/config-profiles/{config_id}', action: 'config.profiles.read', ...read, ...base, handlerKey: 'getProfile' },
  { method: 'PUT', path: '/api/v1/config-profiles/{config_id}', action: 'config.profiles.update', ...write, ...base, handlerKey: 'updateProfile' },
  { method: 'PATCH', path: '/api/v1/config-profiles/{config_id}', action: 'config.profiles.rename', ...write, ...base, handlerKey: 'renameProfile' },
  { method: 'DELETE', path: '/api/v1/config-profiles/{config_id}', action: 'config.profiles.delete', ...write, ...base, handlerKey: 'deleteProfile' },
];
