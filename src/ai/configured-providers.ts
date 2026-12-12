/**
 * Shared resolution of AstrBot-shaped provider entries from
 * `<DATA_DIR>/config.json` (the canonical store the providers admin domain
 * writes and ConfigLoader projects).
 *
 * One resolver, three consumers, identical rules everywhere:
 *  - providers domain: pre-save validation of the default projection and
 *    truthful saved/applied reporting;
 *  - webchat per-request selection (`selected_provider`/`selected_model`):
 *    only entries already configured here may be selected — the request can
 *    never introduce a new endpoint or credential;
 *  - capability consumers (STT transcriptions, TTS speech, knowledge rerank,
 *    knowledge embedding indexing/retrieval, opt-in message-planner
 *    decision): pick the enabled entry of that provider_type.
 *
 * Secret rules mirror the loader: keys are `${ENV_NAME}` / `env:ENV_NAME`
 * placeholders resolved against the same env layers the loader reads
 * (`<root>/.env`, `<DATA_DIR>/.env`, `.env.local` variants, then the
 * process-env overlay). An unset placeholder never becomes a literal key:
 * resolution fails with the env *name* (never a value) so callers can
 * report it. Historical plaintext keys still resolve (loader parity) but
 * are registered with the logger redactor and never returned in views.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseEnvFile } from '../config/loader.js';
import { resolveDataDir } from '../core/data-dir.js';
import { registerSecret } from '../core/logger.js';

export type JsonRecord = Record<string, unknown>;

const ENV_PLACEHOLDER_RE = /^\$\{([A-Z_][A-Z0-9_]*)\}$/;
const ENV_REF_RE = /^env:([A-Z_][A-Z0-9_]*)$/;
const REDACTED_KEY = '__MOHO_KEY_REDACTED__';

/** AstrBot legacy `type` names -> provider_type. */
export const LEGACY_TYPE_TO_PROVIDER_TYPE: Record<string, string> = {
  openai_chat_completion: 'chat_completion',
  openai_embedding: 'embedding',
  openai_whisper_api: 'speech_to_text',
  openai_tts_api: 'text_to_speech',
  openai_rerank: 'rerank',
  openai_decision: 'decision',
  system_one_decision: 'decision',
};

export const KNOWN_PROVIDER_TYPES = new Set([
  'chat_completion',
  'speech_to_text',
  'text_to_speech',
  'embedding',
  'rerank',
  'decision',
]);

export interface ProviderRuntimeSupport {
  support: 'runtime' | 'stored-only';
  /** Human-readable, truthful description of what consumes this type. */
  detail: string;
}

/**
 * What actually consumes each provider_type today. `stored-only` entries
 * persist and round-trip through the admin API but no runtime path calls
 * them; the detail names the blocker instead of pretending otherwise.
 */
export const PROVIDER_RUNTIME_SUPPORT: Record<string, ProviderRuntimeSupport> = {
  chat_completion: {
    support: 'runtime',
    detail:
      'Projected into every bot when selected as provider_settings.default_provider_id (hot-reload/publication restart), and selectable per webchat run via selected_provider/selected_model.',
  },
  embedding: {
    support: 'runtime',
    detail:
      'Consumed by knowledge bases: document upload/import and admin retrieve index chunk vectors via {api_base}/embeddings into <DATA_DIR>/knowledge/vectors.db (fingerprint = provider+model+dimension), and retrieval (admin retrieve/search and, when knowledge.enabled, chat context) fuses cosine similarity with keyword hits; no provider or a failed call degrades explicitly to keyword order. The embedding-dimension probe also calls the endpoint.',
  },
  speech_to_text: {
    support: 'runtime',
    detail:
      'Consumed by POST /api/v1/chat/transcriptions and live voice turns on /api/v1/live-chat/ws: the requested provider_id (or the first enabled speech_to_text entry) is called at {api_base}/audio/transcriptions.',
  },
  text_to_speech: {
    support: 'runtime',
    detail:
      'Consumed by POST /api/v1/chat/tts (audio stored via the files domain, attachment_id + download url) and live voice replies on /api/v1/live-chat/ws (chunked base64 audio frames): the requested provider_id (or the first enabled text_to_speech entry) is called at {api_base}/audio/speech. Discord voice-channel playback is not wired.',
  },
  rerank: {
    support: 'runtime',
    detail:
      'Consumed as the optional knowledge-retrieval reranker: when a bot has knowledge retrieval enabled, the first enabled rerank entry reorders retrieved chunks via {api_base}/rerank (failure keeps keyword order).',
  },
  decision: {
    support: 'runtime',
    detail:
      'Consumed only when a bot opts in with messagePlanner.enabled + messagePlanner.useDecisionProvider: the message planner asks the first enabled decision entry (or default_decision_provider_id / messagePlanner.decisionProviderId) a noul should-reply question via {api_base}/systemone (system_one_decision) or {api_base}/decisions (openai_decision), falling back to the chat-provider planner on any failure. With the opt-in off this entry is never called. The providers test probe sends one minimal decision request.',
  },
};

export function providerTypeOf(entry: JsonRecord, source?: JsonRecord): string {
  const pick = (rec: JsonRecord | undefined): string | undefined => {
    if (!rec) return undefined;
    const explicit = asString(rec['provider_type']);
    if (explicit) return explicit;
    const type = asString(rec['type']);
    if (type && LEGACY_TYPE_TO_PROVIDER_TYPE[type]) return LEGACY_TYPE_TO_PROVIDER_TYPE[type];
    if (type && KNOWN_PROVIDER_TYPES.has(type)) return type;
    return undefined;
  };
  return pick(entry) ?? pick(source) ?? 'chat_completion';
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

export interface ConfiguredProvidersStore {
  /** Whole config.json object (unknown top-level keys preserved). */
  root: JsonRecord;
  providers: JsonRecord[];
  sources: JsonRecord[];
  settings: JsonRecord;
  existed: boolean;
  /** Env layers merged exactly like ConfigLoader (files under overlay). */
  env: Record<string, string | undefined>;
  dataDir: string;
  rootDir: string;
}

export interface ConfiguredProvidersOptions {
  rootDir: string;
  dataDir?: string;
  /** Process-env overlay; defaults to process.env. Explicit values win. */
  env?: Record<string, string | undefined>;
}

/**
 * Merge env layers in ConfigLoader order: for each of `.env`, `.env.local`
 * the root copy is the base and the DATA_DIR copy wins per key; the
 * explicit/process overlay wins over all files. Blank values are unset.
 */
export async function loadProviderEnv(
  rootDir: string,
  dataDir: string,
  overlay?: Record<string, string | undefined>,
): Promise<Record<string, string | undefined>> {
  const files: Record<string, string> = {};
  for (const filename of ['.env', '.env.local']) {
    for (const dir of [rootDir, dataDir]) {
      try {
        Object.assign(files, parseEnvFile(await readFile(path.join(dir, filename), 'utf8')));
      } catch {
        /* missing/unreadable env file: loader parity, ignore */
      }
    }
  }
  const env: Record<string, string | undefined> = { ...files };
  for (const [key, value] of Object.entries(overlay ?? process.env)) {
    if (typeof value === 'string' && value.trim() !== '') env[key] = value;
    else if (value !== undefined && !(key in env)) env[key] = value;
  }
  return env;
}

/** Read `<DATA_DIR>/config.json` + env layers. Never throws on a bad file. */
export async function loadConfiguredProviders(
  options: ConfiguredProvidersOptions,
): Promise<ConfiguredProvidersStore> {
  const rootDir = path.resolve(options.rootDir);
  const dataDir = resolveDataDir({ rootDir, dataDir: options.dataDir });
  const env = await loadProviderEnv(rootDir, dataDir, options.env);
  let root: JsonRecord = {};
  let existed = false;
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(dataDir, 'config.json'), 'utf8'));
    if (isRecord(parsed)) {
      root = parsed;
      existed = true;
    }
  } catch {
    /* absent/invalid: empty store; the providers domain owns write errors */
  }
  return storeFromRoot(root, existed, env, rootDir, dataDir);
}

/** Build a store view over an in-memory config.json object (pre-save checks). */
export function storeFromRoot(
  root: JsonRecord,
  existed: boolean,
  env: Record<string, string | undefined>,
  rootDir: string,
  dataDir: string,
): ConfiguredProvidersStore {
  return {
    root,
    providers: Array.isArray(root['provider']) ? root['provider'].filter(isRecord) : [],
    sources: Array.isArray(root['provider_sources']) ? root['provider_sources'].filter(isRecord) : [],
    settings: isRecord(root['provider_settings']) ? root['provider_settings'] : {},
    existed,
    env,
    rootDir,
    dataDir,
  };
}

export function defaultProviderId(store: ConfiguredProvidersStore): string | undefined {
  return asString(store.settings['default_provider_id']);
}

/** Selection/resolution failure with a stable machine-readable code. */
export class ProviderSelectionError extends Error {
  readonly code = 'selected_provider_unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'ProviderSelectionError';
  }
}

export interface ResolvedProviderEndpoint {
  providerId: string;
  sourceId?: string;
  providerType: string;
  apiBase: string;
  /** Resolved secret. Internal only: never log or return in a response. */
  apiKey: string;
  /** Env var name the key came from, when it was a placeholder. */
  keyEnv?: string;
  model: string;
  timeoutMs?: number;
  /** Configured TTS voice (entry/source voice, voice_id or tts_voice). */
  voice?: string;
  /** Provider implementation name declared on the source/entry, if any. */
  providerName?: string;
  /** Legacy AstrBot `type` declared on the entry/source, if any. */
  legacyType?: string;
  /** Decision concurrency cap (`max_concurrency`), when configured. */
  maxConcurrency?: number;
  /** Extra request headers (`custom_headers`), when configured. */
  customHeaders?: Record<string, string>;
}

function keyCandidates(entry: JsonRecord, source: JsonRecord | undefined): string[] {
  const fields = [
    entry['key'], entry['api_key'], entry['apiKey'],
    source?.['key'], source?.['api_key'], source?.['apiKey'],
  ];
  const out: string[] = [];
  for (const raw of fields) {
    const values = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
    for (const value of values) {
      if (typeof value === 'string' && value.trim() !== '' && value.trim() !== REDACTED_KEY) {
        out.push(value.trim());
      }
    }
  }
  return out;
}

/**
 * Resolve one provider entry (+ its source) to a callable endpoint.
 * Throws ProviderSelectionError naming the exact blocker (disabled,
 * missing source, bad api_base, unset key env, ...) — never a secret.
 */
export function resolveProviderEndpoint(
  store: ConfiguredProvidersStore,
  entry: JsonRecord,
  options: { modelOverride?: string; requireEnabled?: boolean } = {},
): ResolvedProviderEndpoint {
  const providerId = asString(entry['id']) ?? '(unnamed)';
  if (options.requireEnabled !== false && entry['enable'] === false) {
    throw new ProviderSelectionError(`provider "${providerId}" is disabled`);
  }
  const sourceId = asString(entry['provider_source_id']);
  const source = sourceId ? store.sources.find((s) => s['id'] === sourceId) : undefined;
  if (sourceId && !source) {
    throw new ProviderSelectionError(
      `provider "${providerId}" references missing provider source "${sourceId}"`,
    );
  }
  if (source && source['enable'] === false) {
    throw new ProviderSelectionError(
      `provider source "${sourceId}" for provider "${providerId}" is disabled`,
    );
  }
  const inlineBase = asString(entry['api_base']) ?? asString(entry['baseUrl']);
  const apiBaseRaw = inlineBase ?? asString(source?.['api_base']) ?? asString(source?.['baseUrl']);
  if (!apiBaseRaw) {
    throw new ProviderSelectionError(
      `provider "${providerId}" has no api_base (no provider source endpoint configured)`,
    );
  }
  let url: URL;
  try {
    url = new URL(apiBaseRaw);
  } catch {
    throw new ProviderSelectionError(`provider "${providerId}" api_base is not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ProviderSelectionError(`provider "${providerId}" api_base must use http or https`);
  }
  if (url.username || url.password) {
    throw new ProviderSelectionError(`provider "${providerId}" api_base must not embed credentials`);
  }
  const model = options.modelOverride ?? asString(entry['model']) ?? asString(entry['embedding_model']);
  if (!model) {
    throw new ProviderSelectionError(`provider "${providerId}" has no model configured`);
  }

  const candidates = keyCandidates(entry, source);
  if (candidates.length === 0) {
    throw new ProviderSelectionError(
      `provider "${providerId}" has no API key configured (set an env placeholder key like \${AI_API_KEY} on the provider source)`,
    );
  }
  const missingEnv: string[] = [];
  for (const candidate of candidates) {
    const placeholder = ENV_PLACEHOLDER_RE.exec(candidate) ?? ENV_REF_RE.exec(candidate);
    if (placeholder) {
      const resolved = store.env[placeholder[1]!];
      if (typeof resolved === 'string' && resolved.trim() !== '') {
        registerSecret(resolved);
        return endpoint(providerId, sourceId, entry, source, apiBaseRaw, resolved, placeholder[1], model);
      }
      missingEnv.push(placeholder[1]!);
      continue;
    }
    if (candidate.includes('${') || candidate.startsWith('env:')) {
      missingEnv.push('malformed env placeholder');
      continue;
    }
    // Historical plaintext key: loader parity, internal use only.
    registerSecret(candidate);
    return endpoint(providerId, sourceId, entry, source, apiBaseRaw, candidate, undefined, model);
  }
  throw new ProviderSelectionError(
    `provider "${providerId}" API key env ${[...new Set(missingEnv)].join(', ')} is not set in the runtime environment (set it in <DATA_DIR>/.env.local or the process environment)`,
  );
}

function endpoint(
  providerId: string,
  sourceId: string | undefined,
  entry: JsonRecord,
  source: JsonRecord | undefined,
  apiBaseRaw: string,
  apiKey: string,
  keyEnv: string | undefined,
  model: string,
): ResolvedProviderEndpoint {
  // Decision entries declare `total_timeout` (whole-request budget);
  // it wins over the generic `timeout` when both are present.
  const timeoutSeconds =
    typeof entry['total_timeout'] === 'number' ? entry['total_timeout']
    : typeof source?.['total_timeout'] === 'number' ? source['total_timeout']
    : typeof source?.['timeout'] === 'number' ? source['timeout']
    : typeof entry['timeout'] === 'number' ? entry['timeout']
    : undefined;
  const maxConcurrencyRaw =
    typeof entry['max_concurrency'] === 'number' ? entry['max_concurrency']
    : typeof source?.['max_concurrency'] === 'number' ? source['max_concurrency']
    : undefined;
  const customHeaders = parseCustomHeaders(entry['custom_headers'] ?? source?.['custom_headers']);
  const voice = asString(entry['voice']) ?? asString(entry['voice_id']) ?? asString(entry['tts_voice'])
    ?? asString(source?.['voice']) ?? asString(source?.['voice_id']) ?? asString(source?.['tts_voice']);
  return {
    providerId,
    ...(sourceId ? { sourceId } : {}),
    providerType: providerTypeOf(entry, source),
    apiBase: apiBaseRaw.replace(/\/+$/, ''),
    apiKey,
    ...(keyEnv ? { keyEnv } : {}),
    model,
    ...(timeoutSeconds && timeoutSeconds > 0 ? { timeoutMs: Math.round(timeoutSeconds * 1000) } : {}),
    ...(voice ? { voice } : {}),
    providerName: asString(source?.['provider']) ?? asString(entry['provider']),
    legacyType: asString(entry['type']) ?? asString(source?.['type']),
    ...(maxConcurrencyRaw && maxConcurrencyRaw > 0
      ? { maxConcurrency: Math.floor(maxConcurrencyRaw) }
      : {}),
    ...(customHeaders ? { customHeaders } : {}),
  };
}

/**
 * `custom_headers` from provider config: string->string only, bounded.
 * Authorization/content-type are dropped here so config can never
 * override the resolved credential or the JSON content type.
 */
export function parseCustomHeaders(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw).slice(0, 16)) {
    if (typeof value !== 'string') continue;
    const lower = name.toLowerCase();
    if (lower === 'authorization' || lower === 'content-type') continue;
    if (!/^[A-Za-z0-9-]{1,64}$/.test(name) || value.length > 512) continue;
    out[name] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Validate that the store's default projection would actually apply:
 * default exists, is an enabled chat_completion entry, and resolves to a
 * callable endpoint (source enabled, api_base valid, key env set).
 * Returns the endpoint, or throws ProviderSelectionError. Used before
 * persisting a selection so a broken switch never reaches disk and the
 * previously running provider keeps working.
 */
export function validateDefaultProjection(
  store: ConfiguredProvidersStore,
): ResolvedProviderEndpoint {
  const defaultId = defaultProviderId(store);
  if (!defaultId) {
    throw new ProviderSelectionError('no default_provider_id is selected');
  }
  const entry = store.providers.find((p) => p['id'] === defaultId);
  if (!entry) {
    throw new ProviderSelectionError(`default provider "${defaultId}" does not exist`);
  }
  const sourceId = asString(entry['provider_source_id']);
  const source = sourceId ? store.sources.find((s) => s['id'] === sourceId) : undefined;
  const type = providerTypeOf(entry, source);
  if (type !== 'chat_completion') {
    throw new ProviderSelectionError(
      `provider "${defaultId}" is provider_type "${type}", not chat_completion; only a chat provider can be the default (it is projected into every bot's chat config)`,
    );
  }
  return resolveProviderEndpoint(store, entry);
}

export interface ChatSelection {
  selectedProvider?: string;
  selectedModel?: string;
}

/**
 * Map a per-request webchat selection onto a configured chat provider.
 * Whitelist semantics:
 *  - selected_provider = provider entry id: that entry (enabled, chat
 *    type); selected_model, when given, overrides the model sent to that
 *    entry's endpoint (AstrBot model-picker semantics, same key/endpoint).
 *  - selected_provider = provider source id: requires selected_model;
 *    the source endpoint is used with that model.
 *  - only selected_model: the enabled chat entry whose model matches;
 *    ambiguous matches across different endpoints are an explicit error
 *    unless one of them is the default.
 * Anything else throws ProviderSelectionError — never a silent fallback
 * to the bot's configured provider.
 */
export function resolveChatSelection(
  store: ConfiguredProvidersStore,
  selection: ChatSelection,
): ResolvedProviderEndpoint {
  const selectedProvider = asString(selection.selectedProvider);
  const selectedModel = asString(selection.selectedModel);
  if (!selectedProvider && !selectedModel) {
    throw new ProviderSelectionError('no provider selection was provided');
  }

  if (selectedProvider) {
    const entry = store.providers.find((p) => p['id'] === selectedProvider);
    if (entry) {
      const sourceId = asString(entry['provider_source_id']);
      const source = sourceId ? store.sources.find((s) => s['id'] === sourceId) : undefined;
      const type = providerTypeOf(entry, source);
      if (type !== 'chat_completion') {
        throw new ProviderSelectionError(
          `selected provider "${selectedProvider}" is provider_type "${type}", not chat_completion; it cannot answer chat runs`,
        );
      }
      return resolveProviderEndpoint(store, entry, { modelOverride: selectedModel });
    }
    const source = store.sources.find((s) => s['id'] === selectedProvider);
    if (source) {
      const type = providerTypeOf(source);
      if (type !== 'chat_completion') {
        throw new ProviderSelectionError(
          `selected provider source "${selectedProvider}" is provider_type "${type}", not chat_completion; it cannot answer chat runs`,
        );
      }
      if (!selectedModel) {
        throw new ProviderSelectionError(
          `selected provider "${selectedProvider}" is a provider source; selected_model is required to pick a model on it`,
        );
      }
      return resolveProviderEndpoint(
        store,
        { id: `${selectedProvider}/${selectedModel}`, provider_source_id: selectedProvider, model: selectedModel, enable: true },
      );
    }
    throw new ProviderSelectionError(
      `selected provider "${selectedProvider}" is not a configured provider; configure it under providers first (per-request selection cannot introduce new endpoints)`,
    );
  }

  // Model-only selection.
  const matches = store.providers.filter((entry) => {
    if (entry['enable'] === false) return false;
    if (asString(entry['model']) !== selectedModel) return false;
    const sourceId = asString(entry['provider_source_id']);
    const source = sourceId ? store.sources.find((s) => s['id'] === sourceId) : undefined;
    return providerTypeOf(entry, source) === 'chat_completion';
  });
  if (matches.length === 0) {
    throw new ProviderSelectionError(
      `selected model "${selectedModel}" does not match any enabled configured chat provider`,
    );
  }
  if (matches.length > 1) {
    const defaultId = defaultProviderId(store);
    const preferred = matches.find((entry) => entry['id'] === defaultId);
    if (!preferred) {
      throw new ProviderSelectionError(
        `selected model "${selectedModel}" matches multiple configured providers (${matches.map((m) => String(m['id'])).join(', ')}); select a provider explicitly`,
      );
    }
    return resolveProviderEndpoint(store, preferred);
  }
  return resolveProviderEndpoint(store, matches[0]!);
}

/**
 * Resolve the endpoint for a capability consumer (speech_to_text, text_to_speech, rerank, embedding, decision).
 * Explicit providerId wins; then `provider_settings.default_<capability>_provider_id`;
 * then the first enabled entry of that type. Throws with the blocker when
 * nothing usable is configured.
 */
export function resolveCapabilityEndpoint(
  store: ConfiguredProvidersStore,
  providerType: string,
  providerId?: string,
): ResolvedProviderEndpoint {
  const capability = Object.entries({
    chat_completion: 'chat',
    speech_to_text: 'stt',
    text_to_speech: 'tts',
    embedding: 'embedding',
    rerank: 'rerank',
    decision: 'decision',
  }).find(([type]) => type === providerType)?.[1];
  const wantedId =
    asString(providerId) ??
    (capability ? asString(store.settings[`default_${capability}_provider_id`]) : undefined) ??
    asString(store.settings[`default_${providerType}_provider_id`]);

  const typeOf = (entry: JsonRecord): string => {
    const sourceId = asString(entry['provider_source_id']);
    const source = sourceId ? store.sources.find((s) => s['id'] === sourceId) : undefined;
    return providerTypeOf(entry, source);
  };

  if (wantedId) {
    const entry = store.providers.find((p) => p['id'] === wantedId);
    if (!entry) {
      throw new ProviderSelectionError(`provider "${wantedId}" is not configured`);
    }
    const type = typeOf(entry);
    if (type !== providerType) {
      throw new ProviderSelectionError(
        `provider "${wantedId}" is provider_type "${type}", not ${providerType}`,
      );
    }
    return resolveProviderEndpoint(store, entry);
  }
  const entry = store.providers.find((p) => p['enable'] !== false && typeOf(p) === providerType);
  if (!entry) {
    throw new ProviderSelectionError(
      `no enabled ${providerType} provider is configured; add one under providers first`,
    );
  }
  return resolveProviderEndpoint(store, entry);
}
