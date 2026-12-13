/**
 * Runtime consumption of the AstrBot session-governance surface persisted
 * by the admin misc domain:
 *
 * - config-routes: umo -> config profile id routing rules
 *   (`v1-misc:config-routes`), with wildcard keys.
 * - session rules: per-umo profile binding + `config_overrides`
 *   (`v1-misc:session-rule:<umo>`).
 * - session-groups: named umo sets carrying a default profile and
 *   group-level `config_overrides` (`v1-misc:session-group:<id>`).
 * - config profiles themselves (`v1-config:profile:<id>`, config domain).
 *
 * Precedence (highest first): session rule profile_id > config-route >
 * session-group profile_id > default profile. Config layering: profile
 * config < group overrides < session overrides (deep merge; overrides may
 * be nested objects or flat dotted keys, both shapes the dashboard emits).
 *
 * Only fields MohoBot can honestly enforce per session are consumed:
 * - provider_settings.enable=false  -> no AI reply for the session
 * - platform_settings.id_blacklist  -> author ignored before merge/queue
 * - platform_settings.rate_limit    -> per author+umo sliding window
 * - platform_settings.unique_session-> channel-shared vs per-user session
 * - disabled_plugins / plugin_set   -> plugin hooks skipped for session
 *
 * Per-session provider/service switches (PATCH /api/v1/sessions/provider
 * and /service, AstrBot 4.28 batch shapes) are stored on the session rule
 * (`session_provider` / `session_service`): chat_completion provider is
 * resolved per message by the pipeline (sessionChatProvider), and
 * session/LLM service-off disables the AI reply like
 * provider_settings.enable=false. STT/TTS provider ids and tts_enabled
 * are persisted and reported in the sessions list; the capability
 * endpoints (chat/transcriptions, chat/tts, live-chat) take an explicit
 * provider_id per request and do not read per-session values yet.
 *
 * Everything else in a profile (default_provider_id, retries, streaming,
 * provider lists, ...) is stored-only. The admin API reports these as
 * `stored_only_fields` instead of pretending.
 *
 * Resolution is fail-open: any storage error yields `undefined` and the
 * message travels the pipeline exactly as before. Group membership is
 * cached briefly (prefix scan); point lookups are read fresh.
 */

import type { MohoMessage } from '../core/types.js';

/** Structural subset of the shared Storage KV. */
export interface SessionPolicyKv {
  get<T>(key: string): Promise<T | undefined>;
  query<T>(filter: { prefix?: string; limit?: number; offset?: number }): Promise<Array<{ key: string; value: T }>>;
}

export interface SessionPolicy {
  /** umo the policy was resolved for (bot-scoped form). */
  umo: string;
  /** Effective config profile id ('default' when nothing routed). */
  profileId: string;
  /** Where the profile came from, for traces/admin preview. */
  profileSource: 'session-rule' | 'config-route' | 'session-group' | 'default';
  /** provider_settings.enable === false, or session/LLM service off. */
  providerDisabled: boolean;
  /** Per-session chat provider (PATCH /api/v1/sessions/provider). */
  chatProviderId?: string;
  /** Per-session STT/TTS provider ids (stored for capability consumers). */
  sttProviderId?: string;
  ttsProviderId?: string;
  /** Batch service switches (PATCH /api/v1/sessions/service). */
  sessionEnabled: boolean;
  llmEnabled: boolean;
  ttsEnabled: boolean;
  /** platform_settings.id_blacklist (author ids). */
  idBlacklist: string[];
  /** platform_settings.rate_limit when count > 0. */
  rateLimit?: { count: number; windowMs: number };
  /** platform_settings.unique_session when explicitly boolean. */
  uniqueSession?: boolean;
  /** Plugin ids to skip for this session (disabled_plugins + plugin_set). */
  disabledPlugins: string[];
  /** True when plugin_set restricts to an allow-list (non-empty). */
  pluginSetRestricted: boolean;
  pluginSet: string[];
}

/** Profile fields the runtime enforces per session. */
export const SESSION_POLICY_CONSUMED_FIELDS = [
  'provider_settings.enable',
  'platform_settings.id_blacklist',
  'platform_settings.rate_limit.count',
  'platform_settings.rate_limit.time',
  'platform_settings.unique_session',
  'disabled_plugins',
  'plugin_set',
] as const;

/** Profile fields persisted but not enforceable per session (see header). */
export const SESSION_POLICY_STORED_ONLY_FIELDS = [
  'provider_settings.default_provider_id',
  'provider_settings.request_max_retries',
  'provider_settings.streaming_response',
  'platform_settings.rate_limit.strategy',
  'provider',
  'provider_sources',
] as const;

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function strArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

/** Bot-scoped umo, matching the admin active-umos listing. */
export function umoForMessage(message: Pick<MohoMessage, 'botId' | 'channel' | 'author'>): string {
  return message.channel.dm
    ? `${message.botId}:FriendMessage:${message.author.id}`
    : `${message.botId}:GroupMessage:${message.channel.id}`;
}

/** Platform-scoped umo variant (AstrBot-style keys users may have stored). */
function platformUmoForMessage(message: Pick<MohoMessage, 'platform' | 'channel' | 'author'>): string {
  return message.channel.dm
    ? `${message.platform}:FriendMessage:${message.author.id}`
    : `${message.platform}:GroupMessage:${message.channel.id}`;
}

/** Routing lookup keys for one umo, most specific first. */
export function routingKeysForUmo(umo: string): string[] {
  const [head, type] = umo.split(':');
  return [
    umo,
    `${head}:${type}:*`,
    `${head}:*:*`,
    `${head}::`,
    `*:${type}:*`,
    '*:*:*',
  ];
}

/** Expand flat dotted keys ({'a.b': 1}) into nested objects. */
export function unflattenConfig(value: unknown): Rec {
  if (!isRec(value)) return {};
  const out: Rec = {};
  for (const [key, child] of Object.entries(value)) {
    if (!key.includes('.')) {
      out[key] = isRec(child) ? unflattenConfig(child) : child;
      continue;
    }
    const parts = key.split('.').filter(Boolean);
    let cursor: Rec = out;
    for (const part of parts.slice(0, -1)) {
      if (!isRec(cursor[part])) cursor[part] = {};
      cursor = cursor[part] as Rec;
    }
    const leaf = parts[parts.length - 1]!;
    cursor[leaf] = isRec(child) ? unflattenConfig(child) : child;
  }
  return out;
}

function deepMerge(base: Rec, patch: Rec): Rec {
  const out: Rec = { ...base };
  for (const [key, child] of Object.entries(patch)) {
    out[key] = isRec(child) && isRec(out[key]) ? deepMerge(out[key] as Rec, child) : child;
  }
  return out;
}

interface SessionRuleRecord {
  umo: string;
  profile_id: string | null;
  user_alias?: string;
  rules: Rec;
}
interface SessionGroupRecord {
  id: string;
  name: string;
  umos: string[];
  profile_id?: string | null;
  rules?: Rec;
}

const GROUP_CACHE_MS = 5_000;

export class SessionPolicyResolver {
  readonly #kv: SessionPolicyKv;
  readonly #now: () => number;
  #groupsCache: { at: number; groups: SessionGroupRecord[] } | undefined;

  constructor(kv: SessionPolicyKv, opts?: { now?: () => number }) {
    this.#kv = kv;
    this.#now = opts?.now ?? Date.now;
  }

  /** Resolve the effective policy for an inbound message; fail-open. */
  async resolve(message: MohoMessage): Promise<SessionPolicy | undefined> {
    try {
      return await this.#resolve(message);
    } catch {
      return undefined;
    }
  }

  async #resolve(message: MohoMessage): Promise<SessionPolicy> {
    const umo = umoForMessage(message);
    const altUmo = platformUmoForMessage(message);
    const umos = altUmo === umo ? [umo] : [umo, altUmo];

    const [routingRecord, rule, groups] = await Promise.all([
      this.#kv.get<{ routing?: Record<string, string> }>('v1-misc:config-routes'),
      this.#loadRule(umos),
      this.#loadGroups(),
    ]);
    const routing = isRec(routingRecord?.routing) ? routingRecord.routing : {};
    const group = groups.find((g) => Array.isArray(g.umos) && umos.some((u) => g.umos.includes(u)));

    let profileId = 'default';
    let profileSource: SessionPolicy['profileSource'] = 'default';
    const routed = umos.flatMap((u) => routingKeysForUmo(u)).map((k) => routing[k]).find((v) => typeof v === 'string' && v);
    if (group?.profile_id) {
      profileId = group.profile_id;
      profileSource = 'session-group';
    }
    if (routed) {
      profileId = routed;
      profileSource = 'config-route';
    }
    if (rule?.profile_id) {
      profileId = rule.profile_id;
      profileSource = 'session-rule';
    }

    let config: Rec = {};
    if (profileId !== 'default') {
      const profile = await this.#kv.get<{ config?: unknown }>(`v1-config:profile:${profileId}`);
      if (isRec(profile?.config)) config = profile.config;
      // A routed profile that no longer exists degrades to defaults
      // rather than breaking the session; admin writes validate ids.
    } else {
      const profile = await this.#kv.get<{ config?: unknown }>('v1-config:profile:default');
      if (isRec(profile?.config)) config = profile.config;
    }
    const groupOverrides = unflattenConfig(isRec(group?.rules) ? group.rules['config_overrides'] : undefined);
    const sessionOverrides = unflattenConfig(isRec(rule?.rules) ? rule.rules['config_overrides'] : undefined);
    config = deepMerge(deepMerge(config, groupOverrides), sessionOverrides);

    const providerSettings = isRec(config['provider_settings']) ? config['provider_settings'] : {};
    const sessionService = isRec(rule?.rules?.['session_service']) ? rule.rules['session_service'] as Rec : {};
    const sessionProvider = isRec(rule?.rules?.['session_provider']) ? rule.rules['session_provider'] as Rec : {};
    const sessionEnabled = sessionService['session_enabled'] !== false;
    const llmEnabled = sessionService['llm_enabled'] !== false;
    const providerIdOf = (value: unknown): string | undefined =>
      typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const platformSettings = isRec(config['platform_settings']) ? config['platform_settings'] : {};
    const rate = isRec(platformSettings['rate_limit']) ? platformSettings['rate_limit'] : {};
    const rateCount = typeof rate['count'] === 'number' ? Math.trunc(rate['count']) : 0;
    const rateTime = typeof rate['time'] === 'number' ? rate['time'] : 0;
    const pluginSet = strArray(config['plugin_set']);

    return {
      umo,
      profileId,
      profileSource,
      providerDisabled: providerSettings['enable'] === false || !sessionEnabled || !llmEnabled,
      ...(providerIdOf(sessionProvider['chat_completion'])
        ? { chatProviderId: providerIdOf(sessionProvider['chat_completion']) }
        : {}),
      ...(providerIdOf(sessionProvider['speech_to_text'])
        ? { sttProviderId: providerIdOf(sessionProvider['speech_to_text']) }
        : {}),
      ...(providerIdOf(sessionProvider['text_to_speech'])
        ? { ttsProviderId: providerIdOf(sessionProvider['text_to_speech']) }
        : {}),
      sessionEnabled,
      llmEnabled,
      ttsEnabled: sessionService['tts_enabled'] !== false,
      idBlacklist: (Array.isArray(platformSettings['id_blacklist']) ? platformSettings['id_blacklist'] : [])
        .filter((v) => typeof v === 'string' || typeof v === 'number').map(String),
      ...(rateCount > 0 && rateTime > 0
        ? { rateLimit: { count: rateCount, windowMs: Math.round(rateTime * 1000) } }
        : {}),
      ...(typeof platformSettings['unique_session'] === 'boolean'
        ? { uniqueSession: platformSettings['unique_session'] }
        : {}),
      disabledPlugins: strArray(config['disabled_plugins']),
      pluginSetRestricted: pluginSet.length > 0,
      pluginSet,
    };
  }

  async #loadRule(umos: string[]): Promise<SessionRuleRecord | undefined> {
    for (const umo of umos) {
      const rule = await this.#kv.get<SessionRuleRecord>(`v1-misc:session-rule:${encodeURIComponent(umo)}`);
      if (rule && isRec(rule)) return rule;
    }
    return undefined;
  }

  async #loadGroups(): Promise<SessionGroupRecord[]> {
    const now = this.#now();
    if (this.#groupsCache && now - this.#groupsCache.at < GROUP_CACHE_MS) return this.#groupsCache.groups;
    const rows = await this.#kv.query<SessionGroupRecord>({ prefix: 'v1-misc:session-group:', limit: 10_000 });
    const groups = rows.map((r) => r.value).filter((g): g is SessionGroupRecord => isRec(g) && Array.isArray(g.umos));
    this.#groupsCache = { at: now, groups };
    return groups;
  }
}
