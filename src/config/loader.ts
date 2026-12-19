/**
 * Configuration loader: YAML files + environment -> ResolvedConfig.
 *
 * Design rules:
 *  - Booting must never be blocked by a bad config file. Anything unreadable is
 *    logged and skipped; the runtime falls back to schema defaults.
 *  - Environment variables ALWAYS win over YAML (per-bot env wins over global env).
 *  - Secrets found in YAML are accepted but loudly warned about, and every
 *    resolved secret is registered with the logger so it can never be printed.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { parse as parseYaml } from 'yaml';
import { z } from 'zod/v3';

import { rebaseDataPath, resolveDataDir } from '../core/data-dir.js';
import type { EventBus } from '../core/event.js';
import { registerSecret, type Logger } from '../core/logger.js';
import {
  AIConfigSchema,
  BotConfigSchema,
  GlobalConfigSchema,
  LogLevelSchema,
  MemoryConfigSchema,
  MediaConfigSchema,
  MediaProviderConfigSchema,
  SessionConfigSchema,
  type AIConfig,
  type BotConfig,
  type GlobalConfig,
  type ResolvedBotConfig,
  type ResolvedConfig,
} from './schema.js';

const BOT_FILE_RE = /\.ya?ml$/i;
const LOCAL_BOT_FILE_RE = /\.local\.ya?ml$/i;
/** Whole-string env references allowed for <DATA_DIR>/config.json keys. */
const ENV_PLACEHOLDER_RE = /^\$\{([A-Z_][A-Z0-9_]*)\}$/;
const ENV_REF_RE = /^env:([A-Z_][A-Z0-9_]*)$/;
/** Redaction sentinel written by the providers domain; never a real key. */
const REDACTED_KEY = '__MOHO_KEY_REDACTED__';

export interface ConfigLoaderOptions {
  /** APP_ROOT (code tree). Legacy `config/` and root `.env*` resolve against it. */
  rootDir: string;
  /**
   * DATA_DIR (mutable state): `config/`, `.env*`, `config.json` and
   * `provider(.local).yaml` live here. Explicit value wins, then
   * `MOHO_DATA_DIR`, then `<rootDir>/data` (core/data-dir.ts), so an unset
   * env keeps the historical layout byte-for-byte.
   */
  dataDir?: string;
  logger: Logger;
  events?: EventBus;
}

interface RawBotFile {
  file: string;
  stem: string;
  data: Record<string, unknown>;
}

interface GlobalLoad {
  global: GlobalConfig;
  /** Set when global.yaml exists but is unusable (syntax or schema failure). */
  fatal?: string;
  fatalPath?: string;
}

interface BuildResult {
  config: ResolvedConfig;
  fatal?: string;
  fatalPath?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()) : [];
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function pruneUndefined(input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isRecord(input)) return out;
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Objects merge recursively; arrays and scalar values replace the base. */
export function deepMerge(base: unknown, override: unknown): unknown {
  if (!isRecord(base) || !isRecord(override)) return override === undefined ? base : override;
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    result[key] = isRecord(value) && isRecord(result[key]) ? deepMerge(result[key], value) : value;
  }
  return result;
}

export function normalizeLegacyAi(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const out: Record<string, unknown> = { ...input };
  const legacyKeys = ['profiles', 'defaultProfile', 'taskRoutes', 'budget'] as const;
  const legacy: Record<string, unknown> = {};
  for (const key of legacyKeys) if (out[key] !== undefined) legacy[key] = out[key];
  if (Object.keys(legacy).length === 0) return out;
  out.options = deepMerge(legacy, isRecord(out.options) ? out.options : {});
  for (const key of legacyKeys) delete out[key];
  return out;
}

function normalizeAiAt(container: Record<string, unknown>): void {
  if (container.ai !== undefined) container.ai = normalizeLegacyAi(container.ai);
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Persona files (CharacterCatalog.save) start with a `# 标题` heading line
 * followed by blank lines; the heading is display metadata, not prompt
 * text, so strip exactly that first line plus the blank lines after it.
 * A `#` line anywhere else (or a `##` heading) is body and stays.
 */
function stripPersonaTitle(text: string): string {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const title = /^#[ \t]+[^\r\n]*(?:\r?\n|$)/.exec(withoutBom);
  if (!title) return withoutBom;
  return withoutBom.slice(title[0].length).replace(/^(?:[ \t]*\r?\n)+/, '');
}

/** A personaId is a bare file stem under `<DATA_DIR>/characters`, never a path. */
function isSafePersonaId(id: string): boolean {
  return (
    id.length > 0 &&
    id !== '.' &&
    !id.includes('/') &&
    !id.includes('\\') &&
    !id.includes('..') &&
    !id.includes('\0')
  );
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    return `${where}: ${issue.message}`;
  });
}

/** MOHO_BOT_<ID>_ prefix, non-alphanumerics folded to underscore. */
export function botEnvPrefix(id: string): string {
  return `MOHO_BOT_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_`;
}

/** Reads one immutable environment snapshot, treating blank values as unset. */
function envValue(source: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  const raw = source[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Minimal KEY=VALUE .env parser - no dotenv dependency. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    let key = trimmed.slice(0, eq).trim();
    if (key.startsWith('export ')) key = key.slice('export '.length).trim();
    if (key.length === 0) continue;
    let value = trimmed.slice(eq + 1).trim();
    const quoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")));
    if (quoted) {
      value = value.slice(1, -1);
    } else {
      // Strip a trailing ` # comment` from unquoted values.
      const comment = value.search(/\s#/);
      if (comment >= 0) value = value.slice(0, comment).trimEnd();
    }
    // A blank duplicate never erases an earlier real value in the same
    // file (e.g. an appended empty MOHO_ADMIN_TOKEN= line).
    if (value.trim().length === 0 && (out[key] ?? '').trim().length > 0) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Merge one env layer over another. Blank values are "unset": they never
 * overwrite a non-blank value from an earlier layer. Without this, an
 * empty MOHO_ADMIN_TOKEN in .env.local (or an empty process-env variable
 * injected by a container runtime) would shadow the real master token,
 * making a live deployment look uninitialized and reopening setup.
 */
export function mergeEnvLayer(
  target: Record<string, string | undefined>,
  source: Readonly<Record<string, string | undefined>>,
): void {
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (value.trim().length === 0 && (target[key] ?? '').trim().length > 0) continue;
    target[key] = value;
  }
}

export class ConfigLoader {
  readonly #rootDir: string;
  readonly #dataDir: string;
  readonly #log: Logger;
  readonly #events: EventBus | undefined;
  /** Canonical configuration directory: `<DATA_DIR>/config`. */
  readonly #dataConfigDir: string;
  /**
   * Pre-migration directory `<root>/config`. Only honoured in the default
   * in-tree layout (`<root>/data`); with an external DATA_DIR the volume is
   * canonical and the code tree is never read for config, so a stale
   * template tree cannot shadow the seeded/user config on the volume.
   */
  readonly #legacyConfigDir: string;
  #configDir: string;
  #last: ResolvedConfig | undefined;
  #env: Readonly<Record<string, string | undefined>> = Object.freeze({ ...process.env });
  #dataConfig: Record<string, unknown> | undefined;
  #dataConfigAi: Record<string, unknown> | undefined;

  constructor(opts: ConfigLoaderOptions) {
    this.#rootDir = path.resolve(opts.rootDir);
    // Resolve once: a mid-process env change must not split config reads.
    this.#dataDir = resolveDataDir({ rootDir: this.#rootDir, dataDir: opts.dataDir });
    this.#log = opts.logger.child({ mod: 'config' });
    this.#events = opts.events;
    this.#dataConfigDir = path.join(this.#dataDir, 'config');
    this.#legacyConfigDir = path.join(this.#rootDir, 'config');
    this.#configDir = this.#pickConfigDir();
  }

  get rootDir(): string {
    return this.#rootDir;
  }

  /** Resolved DATA_DIR every mutable config file is read from. */
  get dataDir(): string {
    return this.#dataDir;
  }

  get configDir(): string {
    return this.#configDir;
  }

  /**
   * Everything mutable lives under DATA_DIR so a single volume mount survives
   * a container rebuild. In the default in-tree layout a pre-migration
   * `<root>/config` tree is still honoured when `<root>/data/config` does not
   * exist (fresh clones always ship `data/config`). With an external
   * DATA_DIR there is no legacy fallback: seed-on-first-boot fills
   * `<DATA_DIR>/config` from the tracked templates and that copy is read.
   */
  #pickConfigDir(): string {
    const inTree = this.#dataDir === path.join(this.#rootDir, 'data');
    if (existsSync(this.#dataConfigDir)) {
      if (inTree) this.#warnLegacyOverlays();
      return this.#dataConfigDir;
    }
    if (inTree && existsSync(this.#legacyConfigDir)) {
      this.#log.warn(
        { dir: this.#legacyConfigDir, target: this.#dataConfigDir },
        'legacy config directory in use - move it to data/config',
      );
      return this.#legacyConfigDir;
    }
    return this.#dataConfigDir;
  }

  /** Machine-local overlays left behind in the legacy directory are silently ignored today. */
  #warnLegacyOverlays(): void {
    const stale: string[] = [];
    if (existsSync(path.join(this.#legacyConfigDir, 'global.local.yaml'))) stale.push('config/global.local.yaml');
    const legacyBots = path.join(this.#legacyConfigDir, 'bots');
    if (existsSync(legacyBots)) {
      try {
        for (const name of readdirSync(legacyBots)) {
          if (name.endsWith('.local.yaml') || name.endsWith('.local.yml')) stale.push(`config/bots/${name}`);
        }
      } catch {
        // Unreadable legacy directory: nothing to warn about.
      }
    }
    if (stale.length > 0) {
      this.#log.warn(
        { files: stale, target: 'data/config' },
        'machine-local config overlays found outside data/ - they are ignored; move them into data/config',
      );
    }
  }

  get globalFile(): string {
    return path.join(this.configDir, 'global.yaml');
  }

  get globalLocalFile(): string {
    return path.join(this.configDir, 'global.local.yaml');
  }

  get botsDir(): string {
    return path.join(this.configDir, 'bots');
  }

  /** Last successfully resolved config, if any. */
  current(): ResolvedConfig | undefined {
    return this.#last;
  }

  async load(): Promise<ResolvedConfig> {
    const built = await this.#build();
    if (built.fatal !== undefined) {
      this.#log.warn(
        { file: built.fatalPath, error: built.fatal },
        'global config unusable - falling back to defaults',
      );
    }
    this.#last = built.config;
    return built.config;
  }

  /**
   * Re-read everything. Never throws. On failure the previously good config is
   * returned unchanged and `config:reload:failed` is emitted.
   */
  async reload(): Promise<ResolvedConfig> {
    try {
      const built = await this.#build();
      if (built.fatal !== undefined && this.#last !== undefined) {
        this.#log.error(
          { file: built.fatalPath, error: built.fatal },
          'config reload rejected - keeping previous config',
        );
        this.#events?.emit('config:reload:failed', {
          path: built.fatalPath ?? this.configDir,
          error: built.fatal,
        });
        return this.#last;
      }
      if (built.fatal !== undefined) {
        this.#log.warn(
          { file: built.fatalPath, error: built.fatal },
          'global config unusable - falling back to defaults',
        );
      }
      this.#last = built.config;
      this.#log.info({ bots: built.config.bots.length }, 'config reloaded');
      this.#events?.emit('config:reload', { path: this.configDir });
      return built.config;
    } catch (error) {
      const message = errText(error);
      this.#log.error({ error: message }, 'config reload failed');
      this.#events?.emit('config:reload:failed', { path: this.configDir, error: message });
      return this.#last ?? (await this.#fallback());
    }
  }

  // ---------------------------------------------------------------- internals

  async #build(): Promise<BuildResult> {
    this.#env = await this.#loadEnvSnapshot();
    this.#dataConfig = undefined;
    this.#dataConfigAi = undefined;

    const loaded = await this.#loadGlobal();
    const global = loaded.global;

    const { found, entries } = await this.#readBotFiles();
    const bots: ResolvedBotConfig[] = [];
    const seen = new Set<string>();

    for (const entry of entries) {
      const data: Record<string, unknown> = { ...entry.data };
      const rawId = data['id'];
      if (typeof rawId !== 'string' || rawId.trim().length === 0) data['id'] = entry.stem;

      this.#warnYamlSecrets(entry.file, data);

      const parsed = BotConfigSchema.safeParse(data);
      if (!parsed.success) {
        this.#log.error(
          { file: entry.file, issues: formatIssues(parsed.error) },
          'invalid bot config - skipping this bot',
        );
        continue;
      }
      if (seen.has(parsed.data.id)) {
        this.#log.error({ file: entry.file, id: parsed.data.id }, 'duplicate bot id - skipping');
        continue;
      }
      seen.add(parsed.data.id);
      bots.push(await this.#resolveBot(parsed.data, global));
    }

    if (found === 0) {
      this.#log.warn({ dir: this.botsDir }, 'no bot config files found - synthesizing default bot "main"');
      bots.push(await this.#resolveBot(BotConfigSchema.parse({ id: 'main' }), global));
    } else if (bots.length === 0) {
      this.#log.error({ dir: this.botsDir, files: found }, 'every bot config failed validation - no bots loaded');
    }

    this.#registerSecrets(global, bots);

    return {
      config: { global, bots, rootDir: this.#rootDir },
      fatal: loaded.fatal,
      fatalPath: loaded.fatalPath,
    };
  }

  async #fallback(): Promise<ResolvedConfig> {
    const global = this.#applyGlobalEnv(GlobalConfigSchema.parse({}));
    return {
      global,
      bots: [await this.#resolveBot(BotConfigSchema.parse({ id: 'main' }), global)],
      rootDir: this.#rootDir,
    };
  }

  async #loadEnvSnapshot(): Promise<Readonly<Record<string, string | undefined>>> {
    const files: Record<string, string> = {};
    // Shared .env is the base; machine-local .env.local overrides it. For each
    // layer the canonical copy lives in DATA_DIR (volume-mounted) and a pre-
    // migration copy at the root is still read as the base, with DATA_DIR
    // winning per key. In the default layout DATA_DIR is `<root>/data`, so
    // this is exactly the historical root-then-data order. Note
    // MOHO_DATA_DIR itself must come from the process environment: it is
    // resolved before these files are read (docs/DATA_DIR.md).
    for (const filename of ['.env', '.env.local']) {
      for (const dir of [this.#rootDir, this.#dataDir]) {
        const envPath = path.join(dir, filename);
        try {
          mergeEnvLayer(files, parseEnvFile(await readFile(envPath, 'utf8')));
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT') this.#log.warn({ file: envPath, error: errText(error) }, `unable to read ${filename}`);
        }
      }
    }
    const merged: Record<string, string | undefined> = { ...files };
    mergeEnvLayer(merged, process.env);
    const snapshot = Object.freeze(merged);
    this.#log.debug({ fileKeys: Object.keys(files).length }, 'built isolated environment snapshot');
    return snapshot;
  }

  async #loadGlobal(): Promise<GlobalLoad> {
    const file = this.globalFile;
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        const local = await this.#readOptionalMapping(this.globalLocalFile, 'global local override');
        if (local) {
          this.#warnUnknownFields(this.globalLocalFile, local, GlobalConfigSchema);
          const parsed = GlobalConfigSchema.safeParse(local);
          if (parsed.success) return { global: this.#applyGlobalEnv(parsed.data) };
          this.#log.warn({ file: this.globalLocalFile, issues: formatIssues(parsed.error) }, 'invalid global local override - using schema defaults');
        }
        this.#log.warn({ file }, 'global.yaml not found - using schema defaults');
        return { global: this.#applyGlobalEnv(GlobalConfigSchema.parse({})) };
      }
      return {
        global: this.#applyGlobalEnv(GlobalConfigSchema.parse({})),
        fatal: errText(error),
        fatalPath: file,
      };
    }

    let data: unknown;
    try {
      data = parseYaml(text) ?? {};
    } catch (error) {
      return {
        global: this.#applyGlobalEnv(GlobalConfigSchema.parse({})),
        fatal: `invalid YAML: ${errText(error)}`,
        fatalPath: file,
      };
    }

    if (!isRecord(data)) {
      return {
        global: this.#applyGlobalEnv(GlobalConfigSchema.parse({})),
        fatal: 'global.yaml must contain a mapping',
        fatalPath: file,
      };
    }

    let mergedData: Record<string, unknown> = data;
    normalizeAiAt(mergedData);
    const local = await this.#readOptionalMapping(this.globalLocalFile, 'global local override');
    if (local) { normalizeAiAt(local); mergedData = deepMerge(mergedData, local) as Record<string, unknown>; }

    // <DATA_DIR>/config.json is a private AstrBot-compatible control-plane file. When
    // present its explicitly selected provider is authoritative for the fields
    // it declares; never silently select another model from a pool or fallback
    // list. The projection deep-merges OVER global/local ai so declared fields
    // win while undeclared multi-provider routing (options.profiles /
    // taskRoutes / budget / defaultProfile, e.g. written to global.local.yaml
    // by system-config) is preserved instead of flattened.
    const dataConfigOverrides = await this.#loadDataConfigOverrides();
    this.#dataConfigAi = Object.keys(dataConfigOverrides).length > 0 ? dataConfigOverrides : undefined;
    if (this.#dataConfigAi) {
      // Warn on YAML secrets before the projection lands so a resolved
      // config.json key is not misreported as a YAML secret.
      this.#warnYamlSecrets(file, mergedData);
      mergedData.ai = deepMerge(pruneUndefined(mergedData.ai), this.#dataConfigAi);
    } else {
      const providerOverrides = await this.#loadProviderOverrides();
      if (Object.keys(providerOverrides).length > 0) {
        mergedData.ai = deepMerge(providerOverrides, pruneUndefined(mergedData.ai));
      }
      this.#warnYamlSecrets(file, mergedData);
    }
    this.#warnUnknownFields(file, mergedData, GlobalConfigSchema);

    const parsed = GlobalConfigSchema.safeParse(mergedData);
    if (!parsed.success) {
      return {
        global: this.#applyGlobalEnv(GlobalConfigSchema.parse({})),
        fatal: formatIssues(parsed.error).join('; '),
        fatalPath: file,
      };
    }
    return { global: this.#applyGlobalEnv(parsed.data) };
  }

  async #readBotFiles(): Promise<{ found: number; entries: RawBotFile[] }> {
    let names: string[];
    try {
      names = await readdir(this.botsDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.#log.warn({ dir: this.botsDir, error: errText(error) }, 'unable to read bots directory');
      }
      return { found: 0, entries: [] };
    }

    // A *.local.yaml file only overrides its tracked sibling; it is never a bot.
    const files = names.filter((name) => BOT_FILE_RE.test(name) && !LOCAL_BOT_FILE_RE.test(name)).sort();
    const entries: RawBotFile[] = [];

    for (const name of files) {
      const file = path.join(this.botsDir, name);
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        this.#log.error({ file, error: errText(error) }, 'unable to read bot config - skipping');
        continue;
      }
      let data: unknown;
      try {
        data = parseYaml(text) ?? {};
      } catch (error) {
        this.#log.error({ file, error: errText(error) }, 'invalid YAML in bot config - skipping');
        continue;
      }
      if (!isRecord(data)) {
        this.#log.error({ file }, 'bot config must contain a mapping - skipping');
        continue;
      }
      const stem = name.replace(BOT_FILE_RE, '');
      const localFile = path.join(this.botsDir, `${stem}.local.yaml`);
      const local = await this.#readOptionalMapping(localFile, 'bot local override');
      normalizeAiAt(data);
      if(local) normalizeAiAt(local);
      const merged = local ? deepMerge(data, local) as Record<string, unknown> : data;
      this.#warnUnknownFields(file, merged, BotConfigSchema);
      entries.push({ file, stem, data: merged });
    }

    return { found: files.length, entries };
  }

  async #resolveBot(bot: BotConfig, global: GlobalConfig): Promise<ResolvedBotConfig> {
    const prefix = botEnvPrefix(bot.id);

    // With a config.json projection, global and bot ai deep-merge so
    // nested routing (options.profiles/taskRoutes/budget/defaultProfile)
    // from either layer survives; without one, keep the established shallow
    // inheritance exactly as before.
    const inheritedAi = this.#dataConfigAi
      ? deepMerge(global.ai, pruneUndefined(bot.ai))
      : { ...global.ai, ...pruneUndefined(bot.ai) };
    const mergedAi = this.#parseOr(
      AIConfigSchema,
      inheritedAi,
      global.ai,
      `bot ${bot.id} ai`,
    );
    // A valid config.json has a deliberately selected provider/model and
    // is authoritative for the fields it declares, so it deep-merges over the
    // inherited ai (a shallow spread would replace options wholesale and drop
    // the routing above). Do not let legacy AI_* environment variables
    // silently change it. Without data config, preserve the established env
    // precedence.
    const selectedAi = this.#dataConfigAi
      ? this.#parseOr(AIConfigSchema, deepMerge(mergedAi, this.#dataConfigAi), mergedAi, `bot ${bot.id} ai (data config)`)
      : this.#parseOr(AIConfigSchema, this.#applyAiEnv(this.#applyAiEnv(mergedAi, ''), prefix), mergedAi, `bot ${bot.id} ai (env)`);
    const ai = selectedAi;

    const { contextSummary: botContextSummary, ...botSessionRest } = bot.session;
    let session = this.#parseOr(
      SessionConfigSchema,
      {
        ...global.session,
        ...pruneUndefined(botSessionRest),
        // Deep-merge so a bot overriding one summary knob keeps the global rest.
        contextSummary: { ...global.session.contextSummary, ...pruneUndefined(botContextSummary ?? {}) },
      },
      global.session,
      `bot ${bot.id} session`,
    );

    const memory = this.#parseOr(
      MemoryConfigSchema,
      { ...global.memory, ...pruneUndefined(bot.memory) },
      global.memory,
      `bot ${bot.id} memory`,
    );

    const inheritedMedia = this.#parseOr(
      MediaConfigSchema,
      { ...global.media, ...pruneUndefined(bot.media), vision: { ...global.media.vision, ...pruneUndefined(bot.media.vision) }, ocr: { ...global.media.ocr, ...pruneUndefined(bot.media.ocr) } },
      global.media,
      `bot ${bot.id} media`,
    );
    const resolveMediaProvider = (provider: typeof inheritedMedia.vision, label: string) => {
      const apiKey = provider.enabled ? (envValue(this.#env, provider.apiKeyEnv!) ?? '') : '';
      if (provider.enabled && !apiKey) this.#log.warn({ bot: bot.id, provider: label, env: provider.apiKeyEnv }, 'media provider enabled but secret env is unset; provider disabled');
      return { ...MediaProviderConfigSchema.parse(provider), enabled: provider.enabled && apiKey.length > 0, apiKey };
    };
    const media = { ...inheritedMedia, vision: resolveMediaProvider(inheritedMedia.vision, 'vision'), ocr: resolveMediaProvider(inheritedMedia.ocr, 'ocr') };

    const discord = { ...bot.discord };
    const privateMoho = this.#dataConfig && isRecord(this.#dataConfig['mohobot']) ? this.#dataConfig['mohobot'] : {};
    const privateDiscord = isRecord(privateMoho['discord']) ? privateMoho['discord'] : {};
    const dataToken = typeof privateDiscord['token'] === 'string' && privateDiscord['token'].trim() ? privateDiscord['token'].trim() : undefined;
    const token = dataToken ?? envValue(this.#env, `${prefix}DISCORD_TOKEN`) ?? envValue(this.#env, 'DISCORD_TOKEN');
    if (token !== undefined) discord.token = token;

    // `adapter` is an open registry name, so env can select any registered
    // gateway (e.g. MOHO_ADAPTER=telegram) without a schema change.
    let adapter = bot.adapter;
    const adapterEnv = envValue(this.#env, 'MOHO_ADAPTER');
    if (adapterEnv !== undefined) {
      const trimmed = adapterEnv.trim().toLowerCase();
      if (trimmed.length > 0) adapter = trimmed;
      else this.#log.warn({ MOHO_ADAPTER: adapterEnv }, 'ignoring empty MOHO_ADAPTER value');
    }

    // System prompt precedence: bound persona (personaId ->
    // <DATA_DIR>/characters/<id>.md|.txt) > systemPromptFile > inline
    // systemPrompt. A persona that cannot be read logs a warning inside
    // #loadPersonaPrompt and resolution falls through to the older logic.
    let systemPrompt = bot.systemPrompt;
    let personaRevision: string | undefined;
    const personaId = bot.personaId?.trim();
    if (personaId) {
      const persona = await this.#loadPersonaPrompt(bot.id, personaId);
      if (persona) {
        systemPrompt = persona.body;
        personaRevision = persona.revision;
      }
    }

    // A bot may keep its system prompt in a file (systemPromptFile) instead of
    // inline YAML - better for large prompts and hot reload. If the file is
    // missing or unreadable we fall back to the inline/ default systemPrompt.
    if (personaRevision === undefined && bot.systemPromptFile) {
      try {
        // `data/...` prompt paths rebase onto DATA_DIR (seeded prompts are
        // read from the volume); other relative paths stay APP_ROOT-relative
        // and absolute paths pass through (rebaseDataPath).
        const promptPath = rebaseDataPath(bot.systemPromptFile, {
          rootDir: this.#rootDir,
          dataDir: this.#dataDir,
        });
        systemPrompt = (await readFile(promptPath, 'utf8')).trimEnd();
        this.#log.debug({ file: bot.systemPromptFile }, 'loaded system prompt from file');
      } catch (error) {
        this.#log.warn(
          { file: bot.systemPromptFile, error: errText(error) },
          'systemPromptFile unreadable - using inline systemPrompt',
        );
      }
    }

    const platform = this.#dataConfig && isRecord(this.#dataConfig['platform_settings']) ? this.#dataConfig['platform_settings'] : {};
    const platformRate = isRecord(platform['rate_limit']) ? platform['rate_limit'] : {};
    const platformCount = numberValue(platformRate['count']);
    const platformTime = numberValue(platformRate['time']);
    const rateLimit = platformCount && platformCount > 0 && platformTime && platformTime > 0
      ? { ...bot.rateLimit, enabled: true, max: Math.round(platformCount), windowMs: Math.round(platformTime * 1000) }
      : bot.rateLimit;
    if (platform['unique_session'] === true) session = { ...session, scope: 'channel' };
    return {
      ...bot,
      adapter,
      discord,
      ai,
      session,
      memory,
      media,
      rateLimit,
      systemPrompt,
      // Only present when a persona actually bound; unbound/fallback bots
      // carry no revision key at all (undefined either way when read).
      ...(personaRevision !== undefined ? { personaRevision } : {}),
    };
  }

  /**
   * Resolve a bound personaId to its prompt body. The file lives in
   * `<DATA_DIR>/characters` - the same directory CharacterCatalog (the
   * dashboard 人格页) reads/writes, resolved from the loader's dataDir so
   * an external DATA_DIR volume works exactly like systemPromptFile's
   * `data/...` rebase. `.md` wins over `.txt` (CharacterCatalog.list
   * order). Any failure - unsafe id, missing/unreadable file, empty body -
   * warns and returns undefined so the caller falls back; booting a bot
   * must never be blocked by a dangling persona binding.
   */
  async #loadPersonaPrompt(
    botId: string,
    personaId: string,
  ): Promise<{ body: string; revision: string } | undefined> {
    if (!isSafePersonaId(personaId)) {
      this.#log.warn(
        { bot: botId, personaId },
        'personaId is not a bare persona id (path separators / ".." are not allowed) - falling back to systemPromptFile/inline systemPrompt',
      );
      return undefined;
    }
    const dir = path.join(this.#dataDir, 'characters');
    const errors: string[] = [];
    for (const ext of ['.md', '.txt']) {
      const file = path.join(dir, `${personaId}${ext}`);
      // Belt-and-braces containment on top of isSafePersonaId.
      if (!path.resolve(file).startsWith(path.resolve(dir) + path.sep)) {
        errors.push(`${file}: outside characters directory`);
        continue;
      }
      try {
        const body = stripPersonaTitle(await readFile(file, 'utf8')).trimEnd();
        if (body.trim().length === 0) {
          errors.push(`${file}: empty persona body`);
          continue;
        }
        this.#log.debug({ bot: botId, personaId, file }, 'loaded persona system prompt');
        return {
          body,
          revision: createHash('sha256').update(body).digest('hex').slice(0, 12),
        };
      } catch (error) {
        errors.push(`${file}: ${errText(error)}`);
      }
    }
    this.#log.warn(
      { bot: botId, personaId, errors },
      'persona file missing or unreadable - falling back to systemPromptFile/inline systemPrompt',
    );
    return undefined;
  }

  #applyGlobalEnv(global: GlobalConfig): GlobalConfig {
    const next: GlobalConfig = {
      ...global,
      admin: { ...global.admin },
      storage: { ...global.storage },
      ai: { ...global.ai },
      session: { ...global.session },
      memory: { ...global.memory },
      media: { ...global.media, vision: { ...global.media.vision }, ocr: { ...global.media.ocr } },
    };

    const level = envValue(this.#env, 'LOG_LEVEL');
    if (level !== undefined) {
      const parsed = LogLevelSchema.safeParse(level.toLowerCase());
      if (parsed.success) next.logLevel = parsed.data;
      else this.#log.warn({ LOG_LEVEL: level }, 'ignoring invalid LOG_LEVEL value');
    }

    const storagePath = envValue(this.#env, 'MOHO_STORAGE_PATH');
    if (storagePath !== undefined) next.storage.path = storagePath;
    const privateMoho = this.#dataConfig && isRecord(this.#dataConfig['mohobot']) ? this.#dataConfig['mohobot'] : {};
    const privateAdmin = isRecord(privateMoho['admin']) ? privateMoho['admin'] : {};
    const adminToken = typeof privateAdmin['token'] === 'string' && privateAdmin['token'].trim() ? privateAdmin['token'].trim() : envValue(this.#env,'MOHO_ADMIN_TOKEN');
    if(adminToken!==undefined)next.admin.token=adminToken;
    const adminHost = typeof privateAdmin['host'] === 'string' && privateAdmin['host'].trim() ? privateAdmin['host'].trim() : envValue(this.#env,'MOHO_ADMIN_HOST');
    if(adminHost!==undefined)next.admin.host=adminHost;
    const adminPortRaw = numberValue(privateAdmin['port']) ?? (envValue(this.#env,'MOHO_ADMIN_PORT') === undefined ? undefined : Number(envValue(this.#env,'MOHO_ADMIN_PORT')));
    if(adminPortRaw!==undefined){const port=adminPortRaw;if(Number.isInteger(port)&&port>=1&&port<=65535)next.admin.port=port;else this.#log.warn({key:'admin.port'},'ignoring invalid admin port');}

    // A config.json projection is authoritative for global ai too;
    // legacy AI_* env vars only apply when there is no projection.
    if (!this.#dataConfigAi) next.ai = this.#applyAiEnv(next.ai, '');
    return next;
  }

  #applyAiEnv(ai: AIConfig, prefix: string): AIConfig {
    const out: AIConfig = { ...ai };

    const apiKey = envValue(this.#env, `${prefix}AI_API_KEY`)
      ?? (prefix === '' ? envValue(this.#env, 'NVIDIA_NIM_API_KEY') ?? envValue(this.#env, 'NVIDIA_API_KEY') : undefined);
    if (apiKey !== undefined) out.apiKey = apiKey;

    const model = envValue(this.#env, `${prefix}AI_MODEL`);
    if (model !== undefined) out.model = model;

    const baseUrl = envValue(this.#env, `${prefix}AI_BASE_URL`);
    if (baseUrl !== undefined) {
      const parsed = AIConfigSchema.shape.baseUrl.safeParse(baseUrl);
      if (parsed.success) out.baseUrl = parsed.data;
      else this.#log.warn({ key: `${prefix}AI_BASE_URL`, value: baseUrl }, 'ignoring invalid base URL');
    }

    return out;
  }

  #parseOr<S extends z.ZodTypeAny>(schema: S, value: unknown, fallback: z.output<S>, label: string): z.output<S> {
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data as z.output<S>;
    this.#log.warn({ section: label, issues: formatIssues(parsed.error) }, 'invalid config section - using inherited values');
    return fallback;
  }

  #warnYamlSecrets(file: string, data: Record<string, unknown>): void {
    const ai = data['ai'];
    if (isRecord(ai)) {
      const apiKey = ai['apiKey'];
      if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
        registerSecret(apiKey);
        this.#log.warn({ file, field: 'ai.apiKey' }, 'API key found in YAML - move it to the environment (AI_API_KEY)');
      }
    }
    const discord = data['discord'];
    if (isRecord(discord)) {
      const token = discord['token'];
      if (typeof token === 'string' && token.trim().length > 0) {
        registerSecret(token);
        this.#log.warn(
          { file, field: 'discord.token' },
          'Discord token found in YAML - move it to the environment (DISCORD_TOKEN)',
        );
      }
    }
  }

  #registerSecrets(global: GlobalConfig, bots: ResolvedBotConfig[]): void {
    if (global.admin.token.length > 0) registerSecret(global.admin.token);
    if (global.ai.apiKey.length > 0) registerSecret(global.ai.apiKey);
    for (const bot of bots) {
      if (bot.ai.apiKey.length > 0) registerSecret(bot.ai.apiKey);
      if (bot.discord.token.length > 0) registerSecret(bot.discord.token);
      if (bot.media.vision.apiKey.length > 0) registerSecret(bot.media.vision.apiKey);
      if (bot.media.ocr.apiKey.length > 0) registerSecret(bot.media.ocr.apiKey);
    }
  }

  async #readOptionalMapping(file: string, label: string): Promise<Record<string, unknown> | undefined> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      this.#log.warn({ file, error: errText(error) }, `unable to read ${label} - ignoring`);
      return undefined;
    }
    try {
      const data = parseYaml(text) ?? {};
      if (!isRecord(data)) {
        this.#log.warn({ file }, `${label} must contain a mapping - ignoring`);
        return undefined;
      }
      return data;
    } catch (error) {
      this.#log.warn({ file, error: errText(error) }, `invalid YAML in ${label} - ignoring`);
      return undefined;
    }
  }

  #warnUnknownFields(file: string, data: Record<string, unknown>, schema: z.AnyZodObject): void {
    const fields: string[] = [];
    const visit = (value: Record<string, unknown>, objectSchema: z.AnyZodObject, prefix = ''): void => {
      const shape = objectSchema.shape as Record<string, z.ZodTypeAny>;
      for (const [key, child] of Object.entries(value)) {
        const field = prefix ? `${prefix}.${key}` : key;
        const expected = shape[key];
        if (!expected) { fields.push(field); continue; }
        let unwrapped: z.ZodTypeAny = expected;
        while (unwrapped instanceof z.ZodOptional || unwrapped instanceof z.ZodDefault || unwrapped instanceof z.ZodNullable) {
          unwrapped = unwrapped._def.innerType as z.ZodTypeAny;
        }
        if (isRecord(child) && unwrapped instanceof z.ZodObject) visit(child, unwrapped, field);
      }
    };
    visit(data, schema);
    if (fields.length > 0) {
      this.#log.warn({ file, fields: fields.sort() }, 'unknown config fields retained for forward compatibility and ignored by this version');
    }
  }

  /**
   * Private AstrBot-compatible provider control plane. Only the explicitly
   * selected default_provider_id is projected into moa's AI config, and
   * only the fields it declares: callers deep-merge the returned override
   * over global/bot ai so multi-provider routing (options.profiles /
   * taskRoutes / budget / defaultProfile) survives the projection.
   *
   * Keys may be `${ENV_NAME}` / `env:ENV_NAME` placeholders (the shape the
   * providers domain persists) resolved against the loader env snapshot
   * (<DATA_DIR>/.env* + process env). A placeholder whose env var is unset never
   * becomes a literal API key: the whole projection is dropped with an
   * error log and global/bot/env config applies instead. Historical
   * plaintext keys still work but are warned about; the file is not
   * rewritten.
   */
  async #loadDataConfigOverrides(): Promise<Record<string, unknown>> {
    const file = path.join(this.#dataDir, 'config.json');
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.#log.warn({ file, error: errText(error) }, 'invalid data config; ignoring it');
      return {};
    }
    if (!isRecord(parsed)) {
      this.#log.warn({ file }, 'data config must contain an object; ignoring it');
      return {};
    }
    this.#dataConfig = parsed;
    const settings = isRecord(parsed['provider_settings']) ? parsed['provider_settings'] : {};
    const defaultId = typeof settings['default_provider_id'] === 'string' ? settings['default_provider_id'].trim() : '';
    const providers = Array.isArray(parsed['provider']) ? parsed['provider'] : [];
    const selected = providers.find((item) => isRecord(item) && item['id'] === defaultId && item['enable'] !== false);
    if (!defaultId || !isRecord(selected)) {
      this.#log.warn({ file, defaultProviderId: defaultId || undefined }, 'data config default provider is missing or disabled; ignoring it');
      return {};
    }
    // Only a chat provider may be projected into bot ai config. A
    // speech/embedding/rerank/decision entry selected as default (stale
    // hand-edited config.json) must fail closed, not become the chat model.
    const declaredType =
      (typeof selected['provider_type'] === 'string' && selected['provider_type'].trim()) ||
      (typeof selected['type'] === 'string' && selected['type'].trim()) ||
      '';
    const nonChatTypes = new Set([
      'speech_to_text', 'text_to_speech', 'embedding', 'rerank', 'decision',
      'openai_whisper_api', 'openai_tts_api', 'openai_embedding',
      'openai_rerank', 'openai_decision', 'system_one_decision',
    ]);
    if (declaredType && nonChatTypes.has(declaredType)) {
      this.#log.warn(
        { file, defaultProviderId: defaultId, providerType: declaredType },
        'data config default provider is not a chat_completion provider; ignoring it',
      );
      return {};
    }
    const sourceId = typeof selected['provider_source_id'] === 'string' ? selected['provider_source_id'] : '';
    const sources = Array.isArray(parsed['provider_sources']) ? parsed['provider_sources'] : [];
    const foundSource = sources.find((item) => isRecord(item) && item['id'] === sourceId && item['enable'] !== false);
    // A provider entry may carry its own endpoint (api_base + key/api_key)
    // with no source at all. A declared-but-missing/disabled source still
    // fails closed instead of silently using stale inline fields.
    const source = isRecord(foundSource)
      ? foundSource
      : !sourceId && firstString(selected['api_base'], selected['baseUrl']) !== undefined
        ? selected
        : undefined;
    if (!isRecord(source)) {
      this.#log.warn({ file, defaultProviderId: defaultId, sourceId: sourceId || undefined }, 'data config provider source is missing or disabled; ignoring it');
      return {};
    }
    const baseUrl = firstString(source['api_base'], source['baseUrl'], selected['api_base'], selected['baseUrl']) ?? '';
    const model = typeof selected['model'] === 'string' ? selected['model'].trim() : '';
    if (!baseUrl || !model) {
      this.#log.warn({ file, defaultProviderId: defaultId, hasBaseUrl: Boolean(baseUrl), hasModel: Boolean(model) }, 'data config default provider is incomplete; ignoring it');
      return {};
    }
    if (!AIConfigSchema.shape.baseUrl.safeParse(baseUrl).success) {
      this.#log.warn({ file, defaultProviderId: defaultId }, 'data config default provider api_base is not a valid URL; ignoring it');
      return {};
    }
    const apiKey = this.#resolveDataConfigKey(file, defaultId, sourceId, selected, source);
    if (apiKey === undefined) return {};
    const timeoutSeconds = numberValue(source['timeout']) ?? numberValue(selected['timeout']);
    const rateLimit = isRecord(parsed['platform_settings']) && isRecord(parsed['platform_settings']['rate_limit']) ? parsed['platform_settings']['rate_limit'] : {};
    const retries = numberValue(settings['request_max_retries']);
    const sourceProvider = firstString(source['provider'], selected['provider']) ?? '';
    // Only explicitly declared fields enter the override: an absent
    // provider/stream/timeout/retries leaves the global/bot value in place
    // instead of resetting it to a projection default.
    const override: Record<string, unknown> = {
      provider: sourceProvider ? (sourceProvider === 'duck' ? 'duck' : sourceProvider === 'kilo' ? 'kilo' : 'openai-compatible') : undefined,
      baseUrl, apiKey, model,
      timeoutMs: timeoutSeconds && timeoutSeconds > 0 ? Math.round(timeoutSeconds * 1000) : undefined,
      retries: retries !== undefined && retries >= 0 ? Math.min(10, Math.round(retries)) : undefined,
      stream: typeof settings['streaming_response'] === 'boolean' ? settings['streaming_response'] : undefined,
      options: { dataConfig: pruneUndefined({ providerId: defaultId, sourceId: sourceId || undefined, rateLimit: pruneUndefined({ time: numberValue(rateLimit['time']), count: numberValue(rateLimit['count']), strategy: rateLimit['strategy'] }) }) },
    };
    this.#log.info({ file, providerId: defaultId, sourceId: sourceId || undefined, model }, 'loaded selected data config provider');
    return pruneUndefined(override);
  }

  /**
   * Resolve the selected provider's key/api_key (provider entry first, then
   * its source, mirroring the providers domain's endpoint resolution).
   * Returns undefined when no usable key exists; the caller then drops the
   * projection rather than mixing a foreign baseUrl/model with an inherited
   * key or sending a placeholder literal upstream.
   */
  #resolveDataConfigKey(
    file: string,
    providerId: string,
    sourceId: string,
    selected: Record<string, unknown>,
    source: Record<string, unknown>,
  ): string | undefined {
    const fields: Array<[string, unknown]> = [
      ['provider.key', selected['key']],
      ['provider.api_key', selected['api_key']],
      ['provider.apiKey', selected['apiKey']],
      ['provider_sources.key', source['key']],
      ['provider_sources.api_key', source['api_key']],
      ['provider_sources.apiKey', source['apiKey']],
    ];
    const candidates: Array<{ field: string; value: string }> = [];
    for (const [field, raw] of fields) {
      const values = typeof raw === 'string' ? [raw.trim()] : strings(raw);
      for (const value of values) {
        if (value !== '' && value !== REDACTED_KEY) candidates.push({ field, value });
      }
    }
    if (candidates.length === 0) {
      this.#log.warn({ file, defaultProviderId: providerId, sourceId: sourceId || undefined }, 'data config default provider has no key/api_key; ignoring it');
      return undefined;
    }
    const missingEnv: string[] = [];
    const warnSkipped = (): void => {
      if (missingEnv.length > 0) {
        this.#log.warn(
          { file, defaultProviderId: providerId, sourceId: sourceId || undefined, missingEnv: [...new Set(missingEnv)] },
          'skipped data config key candidate(s) referencing unset environment variable(s); using the next configured key',
        );
      }
    };
    for (const { field, value } of candidates) {
      const placeholder = ENV_PLACEHOLDER_RE.exec(value) ?? ENV_REF_RE.exec(value);
      if (placeholder) {
        const resolved = envValue(this.#env, placeholder[1]!);
        if (resolved !== undefined) {
          registerSecret(resolved);
          warnSkipped();
          return resolved;
        }
        missingEnv.push(placeholder[1]!);
        continue;
      }
      if (value.includes('${') || value.startsWith('env:')) {
        // Embedded ${ENV} references resolve like provider.yaml; a malformed
        // or unset reference must never be sent as a literal key.
        const embedded = /\$\{([A-Z_][A-Z0-9_]*)\}/g;
        const names = [...value.matchAll(embedded)].map((match) => match[1]!);
        const missing = names.filter((name) => envValue(this.#env, name) === undefined);
        if (names.length > 0 && missing.length === 0) {
          const resolved = value.replace(embedded, (_match, name: string) => envValue(this.#env, name) ?? '');
          registerSecret(resolved);
          warnSkipped();
          return resolved;
        }
        missingEnv.push(...(missing.length > 0 ? missing : [value.startsWith('env:') ? value.slice('env:'.length) : 'malformed ${ENV} placeholder']));
        continue;
      }
      registerSecret(value);
      this.#log.warn(
        { file, defaultProviderId: providerId, sourceId: sourceId || undefined, field },
        'plaintext API key in config.json - move it to the environment and reference it as ${ENV_NAME}; using it as-is and leaving the file unchanged',
      );
      warnSkipped();
      return value;
    }
    this.#log.error(
      { file, defaultProviderId: providerId, sourceId: sourceId || undefined, missingEnv: [...new Set(missingEnv)] },
      'data config default provider key references unset environment variable(s); ignoring the config.json projection and falling back to global/bot/env config - set the variable(s) in <DATA_DIR>/.env.local or the process environment',
    );
    return undefined;
  }

  /**
   * Optional AstrBot-style provider config. provider.local.yaml recursively
   * overrides provider.yaml before global/bot/env precedence is applied.
   */
  async #loadProviderOverrides(): Promise<Record<string, unknown>> {
    const file = path.join(this.#dataDir, 'provider.yaml');
    const localFile = path.join(this.#dataDir, 'provider.local.yaml');
    const tracked = await this.#readOptionalMapping(file, 'provider.yaml');
    const local = await this.#readOptionalMapping(localFile, 'provider.local.yaml');
    const data = normalizeLegacyAi(deepMerge(tracked ?? {}, local ?? {})) as Record<string, unknown>;
    const resolveEnv = (value: unknown): unknown => {
      if (typeof value === 'string') return value.replace(/\$\{([^}]+)\}/g, (_m, name: string) => this.#env[name] ?? '');
      if (Array.isArray(value)) return value.map(resolveEnv);
      if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveEnv(item)]));
      return value;
    };
    const resolved = resolveEnv(data) as Record<string, unknown>;
    if (Object.keys(resolved).length > 0) {
      this.#warnUnknownFields(local ? localFile : file, resolved, AIConfigSchema);
      this.#log.debug({ file, local: Boolean(local) }, 'loaded provider overrides');
    }
    return resolved;
  }
}
