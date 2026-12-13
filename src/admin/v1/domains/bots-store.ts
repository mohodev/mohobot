/**
 * Bot config-file store for the AstrBot `/api/v1/bots*` write paths.
 *
 * MohoBot bots are config-file driven: one YAML file per bot under
 * `<dataDir>/config/bots/<id>.yaml` (the default dataDir is
 * `<rootDir>/data`, so the in-tree layout is unchanged; an optional
 * `<id>.local.yaml` deep-merges over it in the loader and is never a bot
 * by itself). This
 * store is the only writer the v1 bots domain uses for create / update /
 * delete / persisted enable-disable, so the rules live in one place:
 *
 * - Writes are atomic (temp file in the same directory + rename; create
 *   uses link(2) so it can never overwrite an existing bot file) and
 *   serialized per bots directory inside this process. The temp name has
 *   no `.yaml` suffix, so the config hot-reloader only ever sees the
 *   finished file.
 * - Every written config is validated with the loader's own
 *   `BotConfigSchema` before it touches disk; an invalid patch is a 400,
 *   never a file the loader would silently skip.
 * - Secrets never land in YAML (AGENTS.md): plaintext secret-shaped
 *   fields in the input are rejected, `${ENV_NAME}` / `env:ENV_NAME`
 *   placeholders and empty values are accepted but stripped from the
 *   file (the loader reads the real value from the environment:
 *   `MOHO_BOT_<ID>_DISCORD_TOKEN` / `DISCORD_TOKEN`, `AI_API_KEY`, ...).
 *   Secret-shaped fields already present in an existing file are also
 *   stripped on rewrite and reported, instead of being re-persisted.
 * - Update / set-enabled go through the `yaml` Document API so comments
 *   and formatting of untouched sections survive.
 *
 * Effect on the running process is NOT this store's job: the config
 * hot-reloader (default on, watches `<dataDir>/config`) registers/starts new
 * bots, stops/unregisters removed or disabled ones and restarts changed
 * ones; with hot reload off the file takes effect on process restart.
 * The domain layer states that in every write response.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isMap, parse as parseYaml, parseDocument, stringify as stringifyYaml, type Document } from 'yaml';
import { deepMerge } from '../../../config/loader.js';
import { BotConfigSchema } from '../../../config/schema.js';

export type BotConfigRecord = {
  /** Bot id (`id` field, falling back to the filename stem like the loader). */
  id: string;
  /** Filename stem; create always writes `<id>.yaml`. */
  stem: string;
  /** Basename inside the bots directory, e.g. `main.yaml`. */
  file: string;
  /** Parsed config mapping (secret-shaped fields are NOT stripped here). */
  config: Record<string, unknown>;
  enabled: boolean;
  name: string;
  adapter: string;
  /** `<stem>.local.yaml` exists and deep-merges over this file at load. */
  localOverride: boolean;
  /** YAML or schema invalid: the loader skips this bot. Delete still works. */
  invalid?: string;
};

export type BotWriteResult = {
  record: BotConfigRecord;
  /** Secret-shaped field paths stripped from the written file. */
  strippedSecretFields: string[];
};

export class BotsConfigError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'BotsConfigError';
    this.status = status;
  }
}

type Rec = Record<string, unknown>;

const BOT_FILE_RE = /\.ya?ml$/i;
const LOCAL_BOT_FILE_RE = /\.local\.ya?ml$/i;
/** Filename-safe bot id: also the config filename stem, so no separators. */
const BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_PLACEHOLDER_RE = /^\$\{[A-Z_][A-Z0-9_]*\}$|^env:[A-Z_][A-Z0-9_]*$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
/** Keys whose value must never be a plaintext secret in YAML. */
const SECRET_KEY_RE = /(token|apikey|password|secret|privatekey|authorization)$/;

const KNOWN_TOP_LEVEL = new Set(Object.keys(BotConfigSchema.shape));

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function assertValidBotId(id: string): void {
  if (!BOT_ID_RE.test(id) || id.includes('..') || id.toLowerCase().endsWith('.local')) {
    throw new BotsConfigError(
      400,
      `invalid bot id: ${JSON.stringify(id)} (letters/digits plus . _ -, max 64 chars; it becomes the config filename)`,
    );
  }
}

function secretKeyKind(key: string): 'secret' | 'env-name' | undefined {
  const normalized = key.toLowerCase().replace(/[_-]/g, '');
  if (normalized.endsWith('env') && SECRET_KEY_RE.test(normalized.slice(0, -3))) return 'env-name';
  if (SECRET_KEY_RE.test(normalized)) return 'secret';
  return undefined;
}

/**
 * Reject plaintext secrets anywhere in the input. Placeholders and empty
 * values pass (they are stripped before writing); `*Env` fields must hold
 * an environment variable NAME, never the secret itself.
 */
function assertNoPlaintextSecrets(value: unknown, at: string, problems: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoPlaintextSecrets(item, `${at}[${index}]`, problems));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const here = at ? `${at}.${key}` : key;
    const kind = secretKeyKind(key);
    if (kind === 'secret') {
      if (typeof child === 'string') {
        if (child.trim() !== '' && !ENV_PLACEHOLDER_RE.test(child.trim())) {
          problems.push(`${here} (plaintext secret; use an env placeholder like \${ENV_NAME} or leave it out)`);
        }
      } else if (child !== undefined && child !== null) {
        problems.push(`${here} (secret fields must be an env placeholder string or omitted)`);
      }
      continue;
    }
    if (kind === 'env-name' && child !== undefined && child !== null && child !== '') {
      if (typeof child !== 'string' || !ENV_NAME_RE.test(child)) {
        problems.push(`${here} (must be an environment variable name, e.g. AI_API_KEY)`);
      }
      continue;
    }
    assertNoPlaintextSecrets(child, here, problems);
  }
}

/** Deep-copy without secret-shaped fields; report the paths removed. */
function stripSecrets(value: unknown, at: string, stripped: string[]): unknown {
  if (Array.isArray(value)) return value.map((item, index) => stripSecrets(item, `${at}[${index}]`, stripped));
  if (!isRecord(value)) return value;
  const out: Rec = {};
  for (const [key, child] of Object.entries(value)) {
    const here = at ? `${at}.${key}` : key;
    if (secretKeyKind(key) === 'secret') {
      if (child !== undefined && child !== null && child !== '') stripped.push(here);
      continue;
    }
    out[key] = stripSecrets(child, here, stripped);
  }
  return out;
}

function validateConfig(config: Rec): void {
  const parsed = BotConfigSchema.safeParse(config);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
      .join('; ');
    throw new BotsConfigError(400, `invalid bot config: ${issues}`);
  }
  const promptFile = config['systemPromptFile'];
  if (typeof promptFile === 'string' && promptFile !== '') {
    const segments = promptFile.split(/[\\/]+/);
    if (path.isAbsolute(promptFile) || segments.includes('..')) {
      throw new BotsConfigError(400, 'systemPromptFile must be a path relative to the project root without .. segments');
    }
  }
}

/**
 * Normalize an AstrBot-shaped or MohoBot-shaped write body into a MohoBot
 * bot-config patch. Unknown top-level fields are a 400 (never silently
 * stored or dropped); gateway-specific extras belong under `extra`.
 */
function normalizeInput(raw: unknown, targetId?: string): Rec {
  if (!isRecord(raw)) throw new BotsConfigError(400, 'bot config must be an object');
  const inner = isRecord(raw['config']) ? raw['config'] : undefined;
  const merged: Rec = { ...(inner ?? {}), ...raw };
  delete merged['config'];

  const patch: Rec = {};
  const unknown: string[] = [];
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) continue;
    if (key === 'bot_id') {
      if (targetId !== undefined && typeof value === 'string' && value.trim() !== '' && value.trim() !== targetId) {
        throw new BotsConfigError(400, `bot_id ${JSON.stringify(value)} does not match target bot ${JSON.stringify(targetId)}`);
      }
      continue;
    }
    if (key === 'type') {
      if (patch['adapter'] === undefined) patch['adapter'] = value;
      continue;
    }
    if (key === 'enable') {
      if (patch['enabled'] === undefined) patch['enabled'] = value;
      continue;
    }
    if (!KNOWN_TOP_LEVEL.has(key)) {
      unknown.push(key);
      continue;
    }
    patch[key] = value;
  }
  if (unknown.length > 0) {
    throw new BotsConfigError(
      400,
      `unsupported bot config field(s): ${unknown.sort().join(', ')} (MohoBot bot config fields are: ${[...KNOWN_TOP_LEVEL].sort().join(', ')}; gateway-specific options belong under extra)`,
    );
  }
  if (patch['id'] !== undefined) {
    if (typeof patch['id'] !== 'string' || patch['id'].trim() === '') {
      throw new BotsConfigError(400, 'bot id must be a non-empty string');
    }
    patch['id'] = patch['id'].trim();
    if (targetId !== undefined && patch['id'] !== targetId) {
      throw new BotsConfigError(400, `bot id cannot be changed (${JSON.stringify(targetId)} -> ${JSON.stringify(patch['id'])}); create a new bot and delete the old one instead`);
    }
  }
  if (patch['adapter'] !== undefined && (typeof patch['adapter'] !== 'string' || patch['adapter'].trim() === '')) {
    throw new BotsConfigError(400, 'adapter/type must be a non-empty string');
  }
  if (typeof patch['adapter'] === 'string') patch['adapter'] = patch['adapter'].trim().toLowerCase();
  if (patch['enabled'] !== undefined && typeof patch['enabled'] !== 'boolean') {
    throw new BotsConfigError(400, 'enabled must be a boolean');
  }
  if (patch['name'] !== undefined && (typeof patch['name'] !== 'string' || patch['name'].trim() === '')) {
    throw new BotsConfigError(400, 'name must be a non-empty string');
  }

  const problems: string[] = [];
  assertNoPlaintextSecrets(patch, '', problems);
  if (problems.length > 0) {
    throw new BotsConfigError(
      400,
      `refusing to store secrets in bot config YAML: ${problems.join('; ')}. Secrets come from the environment (DISCORD_TOKEN / MOHO_BOT_<ID>_DISCORD_TOKEN, AI_API_KEY, ...).`,
    );
  }
  return patch;
}

/** Apply a plain-object patch onto a YAML document, preserving comments. */
function applyPatchToDocument(doc: Document, patch: Rec, at: string[] = []): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const here = [...at, key];
    if (isRecord(value) && isMap(doc.getIn(here, true))) {
      applyPatchToDocument(doc, value, here);
    } else {
      doc.setIn(here, clone(value));
    }
  }
}

/** In-process write serialization, keyed by bots directory. */
const writeChains = new Map<string, Promise<unknown>>();

export interface BotsConfigStoreOptions {
  /** Mutable data dir; bots live in `<dataDir>/config/bots`. Wins over rootDir. */
  dataDir?: string;
  /** Project root; fallback only, bots live in `<rootDir>/data/config/bots`. */
  rootDir?: string;
  /** Explicit bots config directory (wins over dataDir/rootDir). */
  botsDir?: string;
}

export class BotsConfigStore {
  readonly botsDir: string;

  constructor(options: BotsConfigStoreOptions) {
    // dataDir wins over rootDir, matching every other store
    // (core/data-dir.ts resolveDataDir): with an external MOHO_DATA_DIR
    // the config hot-reloader watches <dataDir>/config, so writing under
    // <rootDir>/data would land where nothing picks it up. In the default
    // in-tree layout dataDir IS <rootDir>/data, so nothing moves.
    if (options.botsDir) this.botsDir = path.resolve(options.botsDir);
    else if (options.dataDir) this.botsDir = path.join(path.resolve(options.dataDir), 'config', 'bots');
    else if (options.rootDir) this.botsDir = path.join(path.resolve(options.rootDir), 'data', 'config', 'bots');
    else throw new Error('BotsConfigStore requires dataDir, rootDir or botsDir');
  }

  /** All bot config files (valid and invalid), sorted by filename. */
  async list(): Promise<BotConfigRecord[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.botsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const files = names.filter((name) => BOT_FILE_RE.test(name) && !LOCAL_BOT_FILE_RE.test(name)).sort();
    const records: BotConfigRecord[] = [];
    for (const file of files) records.push(await this.#readRecord(file, names));
    return records;
  }

  /** The unique record for a bot id, or undefined. Duplicates are a 409. */
  async get(botId: string): Promise<BotConfigRecord | undefined> {
    const matches = (await this.list()).filter((record) => record.id === botId);
    if (matches.length > 1) {
      throw new BotsConfigError(
        409,
        `multiple bot config files declare id ${JSON.stringify(botId)} (${matches.map((m) => m.file).join(', ')}); the loader only runs the first - fix the duplicates in data/config/bots`,
      );
    }
    return matches[0];
  }

  async create(raw: unknown): Promise<BotWriteResult> {
    return this.#exclusive(async () => {
      const patch = normalizeInput(raw);
      const id = typeof patch['id'] === 'string' ? patch['id'] : '';
      if (!id) throw new BotsConfigError(400, 'bot id required');
      assertValidBotId(id);
      const adapter = typeof patch['adapter'] === 'string' ? patch['adapter'] : 'discord';
      if (adapter !== 'discord') {
        throw new BotsConfigError(400, `unsupported bot type: ${adapter} (MohoBot only supports discord via this API)`);
      }
      const existing = await this.list();
      const clash = existing.find((record) => record.id === id || record.stem === id);
      if (clash) {
        throw new BotsConfigError(409, `bot already exists: ${id} (data/config/bots/${clash.file})`);
      }
      const stripped: string[] = [];
      const config = stripSecrets(
        {
          id,
          name: typeof patch['name'] === 'string' ? patch['name'] : id,
          enabled: typeof patch['enabled'] === 'boolean' ? patch['enabled'] : true,
          adapter,
          ...patch,
        },
        '',
        stripped,
      ) as Rec;
      config['id'] = id;
      validateConfig(config);
      const file = `${id}.yaml`;
      const header =
        '# One file per bot. The filename stem is the bot id when "id" is omitted.\n' +
        '# Secrets come from the environment (DISCORD_TOKEN or\n' +
        `# MOHO_BOT_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_DISCORD_TOKEN) - never from here.\n\n`;
      await this.#writeAtomic(file, header + stringifyYaml(config), true);
      const record = await this.#readRecord(file);
      return { record, strippedSecretFields: stripped };
    });
  }

  async update(botId: string, raw: unknown): Promise<BotWriteResult> {
    return this.#exclusive(async () => {
      assertValidBotId(botId);
      const patch = normalizeInput(raw, botId);
      const record = await this.#requireRecord(botId);
      if (record.invalid && !isRecord(record.config)) {
        throw new BotsConfigError(409, `existing bot config data/config/bots/${record.file} is not parseable (${record.invalid}); fix or delete it first`);
      }
      if (typeof patch['adapter'] === 'string' && patch['adapter'] !== record.adapter && patch['adapter'] !== 'discord') {
        throw new BotsConfigError(400, `unsupported bot type: ${patch['adapter']} (MohoBot only supports discord via this API)`);
      }
      const stripped: string[] = [];
      const cleanPatch = stripSecrets(patch, '', stripped) as Rec;
      // knowledge.characterId 是可选字段：空字符串 = 清除（schema 不收
      // 空串，deepMerge 也删不掉键）。merged 与落盘 patch 同步处理。
      const clearCharacterId = isRecord(cleanPatch['knowledge'])
        && (cleanPatch['knowledge'] as Rec)['characterId'] === '';
      if (clearCharacterId) delete (cleanPatch['knowledge'] as Rec)['characterId'];
      const merged = stripSecrets(deepMerge(clone(record.config), clone(cleanPatch)), '', stripped) as Rec;
      if (clearCharacterId && isRecord(merged['knowledge'])) {
        delete (merged['knowledge'] as Rec)['characterId'];
      }
      merged['id'] = botId;
      validateConfig(merged);
      await this.#rewriteWithPatch(record, cleanPatch, stripped);
      if (clearCharacterId) {
        // #rewriteWithPatch 只 set 不 delete；再删掉 characterId 键本身。
        const text = await fs.readFile(path.join(this.botsDir, record.file), 'utf8');
        const doc = parseDocument(text);
        if (doc.errors.length === 0 && isMap(doc.contents) && doc.hasIn(['knowledge', 'characterId'])) {
          doc.deleteIn(['knowledge', 'characterId']);
          await this.#writeAtomic(record.file, doc.toString(), false);
        }
      }
      const fresh = await this.#readRecord(record.file);
      return { record: fresh, strippedSecretFields: [...new Set(stripped)] };
    });
  }

  /** Persist the enabled flag. Returns undefined when no config file exists. */
  async setEnabled(botId: string, enabled: boolean): Promise<BotWriteResult | undefined> {
    return this.#exclusive(async () => {
      assertValidBotId(botId);
      const record = await this.get(botId);
      if (!record) return undefined;
      const stripped: string[] = [];
      const merged = stripSecrets({ ...clone(record.config), enabled, id: botId }, '', stripped) as Rec;
      validateConfig(merged);
      await this.#rewriteWithPatch(record, { enabled }, stripped);
      // A local override that pins `enabled` would win at load time and
      // silently undo this toggle; keep it in sync when present.
      if (record.localOverride) {
        const localFile = `${record.stem}.local.yaml`;
        const localText = await fs.readFile(path.join(this.botsDir, localFile), 'utf8').catch(() => undefined);
        if (localText !== undefined) {
          const localDoc = parseDocument(localText);
          if (localDoc.errors.length === 0 && isMap(localDoc.contents) && localDoc.has('enabled')) {
            localDoc.set('enabled', enabled);
            await this.#writeAtomic(localFile, localDoc.toString(), false);
          }
        }
      }
      const fresh = await this.#readRecord(record.file);
      return { record: fresh, strippedSecretFields: [...new Set(stripped)] };
    });
  }

  async remove(botId: string): Promise<{ file: string; removedLocalOverride: boolean }> {
    return this.#exclusive(async () => {
      assertValidBotId(botId);
      const record = await this.#requireRecord(botId);
      await fs.unlink(path.join(this.botsDir, record.file));
      let removedLocalOverride = false;
      // Leaving the override behind would silently resurrect its settings
      // if a bot with the same id is created again.
      for (const suffix of ['.local.yaml', '.local.yml']) {
        try {
          await fs.unlink(path.join(this.botsDir, `${record.stem}${suffix}`));
          removedLocalOverride = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      return { file: record.file, removedLocalOverride };
    });
  }

  async #requireRecord(botId: string): Promise<BotConfigRecord> {
    const record = await this.get(botId);
    if (!record) throw new BotsConfigError(404, 'bot not found');
    return record;
  }

  async #readRecord(file: string, dirNames?: string[]): Promise<BotConfigRecord> {
    const stem = file.replace(BOT_FILE_RE, '');
    const names = dirNames ?? (await fs.readdir(this.botsDir).catch(() => [] as string[]));
    const localOverride = names.some((name) => name === `${stem}.local.yaml` || name === `${stem}.local.yml`);
    let config: Rec = {};
    let invalid: string | undefined;
    try {
      const parsed: unknown = parseYaml(await fs.readFile(path.join(this.botsDir, file), 'utf8')) ?? {};
      if (!isRecord(parsed)) invalid = 'bot config must contain a mapping';
      else config = parsed;
    } catch (error) {
      invalid = error instanceof Error ? error.message : String(error);
      config = undefined as unknown as Rec;
    }
    const id = isRecord(config) && typeof config['id'] === 'string' && config['id'].trim() !== '' ? config['id'].trim() : stem;
    if (!invalid && isRecord(config)) {
      const parsed = BotConfigSchema.safeParse({ ...config, id });
      if (!parsed.success) {
        invalid = parsed.error.issues
          .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
          .join('; ');
      }
    }
    return {
      id,
      stem,
      file,
      config,
      enabled: isRecord(config) ? config['enabled'] !== false : false,
      name: isRecord(config) && typeof config['name'] === 'string' && config['name'] !== '' ? config['name'] : id,
      adapter: isRecord(config) && typeof config['adapter'] === 'string' && config['adapter'] !== '' ? config['adapter'] : 'discord',
      localOverride,
      ...(invalid ? { invalid } : {}),
    };
  }

  /** Rewrite an existing file applying only the patch, keeping comments. */
  async #rewriteWithPatch(record: BotConfigRecord, patch: Rec, stripped: string[]): Promise<void> {
    const text = await fs.readFile(path.join(this.botsDir, record.file), 'utf8');
    const doc = parseDocument(text);
    if (doc.errors.length > 0 || !isMap(doc.contents)) {
      throw new BotsConfigError(409, `existing bot config data/config/bots/${record.file} is not parseable; fix or delete it first`);
    }
    applyPatchToDocument(doc, patch);
    if (doc.get('id') === undefined) doc.set('id', record.id);
    for (const field of stripped) {
      const parts = field.split('.');
      if (doc.hasIn(parts)) doc.deleteIn(parts);
    }
    await this.#writeAtomic(record.file, doc.toString(), false);
  }

  async #writeAtomic(file: string, text: string, exclusive: boolean): Promise<void> {
    await fs.mkdir(this.botsDir, { recursive: true });
    const target = path.join(this.botsDir, file);
    const tmp = path.join(this.botsDir, `.${file}.tmp-${process.pid}-${randomUUID()}`);
    try {
      const handle = await fs.open(tmp, 'wx');
      try {
        await handle.writeFile(text, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (exclusive) {
        try {
          await fs.link(tmp, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new BotsConfigError(409, `bot config already exists: data/config/bots/${file}`);
          }
          throw error;
        }
      } else {
        await fs.rename(tmp, target);
      }
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
  }

  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = writeChains.get(this.botsDir) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    writeChains.set(this.botsDir, previous.then(() => current));
    await previous.catch(() => {});
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

/** Structural deps the bots domain may carry (flat, opts, or pre-built). */
export interface BotsStoreDeps {
  botsStore?: unknown;
  botsConfigStore?: unknown;
  botsConfigDir?: string;
  rootDir?: string;
  dataDir?: string;
  opts?: {
    botsStore?: unknown;
    botsConfigStore?: unknown;
    botsConfigDir?: string;
    rootDir?: string;
    dataDir?: string;
  };
}

function asStore(value: unknown): BotsConfigStore | undefined {
  if (value instanceof BotsConfigStore) return value;
  if (
    isRecord(value) &&
    typeof value['create'] === 'function' &&
    typeof value['update'] === 'function' &&
    typeof value['remove'] === 'function' &&
    typeof value['list'] === 'function'
  ) {
    return value as unknown as BotsConfigStore;
  }
  return undefined;
}

/**
 * Resolve the config store from domain deps. Real wiring carries both
 * `rootDir` and the resolved `dataDir` (V1Deps); dataDir wins so an
 * external MOHO_DATA_DIR receives the writes the hot-reloader watches
 * (rootDir alone would write into APP_ROOT/data and enable/disable would
 * never take effect). A bare unit-test deps object without any directory
 * yields undefined and the domain answers an explicit 409 instead of
 * writing somewhere guessed.
 */
export function resolveBotsConfigStore(deps: BotsStoreDeps): BotsConfigStore | undefined {
  const prebuilt = asStore(deps.botsStore ?? deps.botsConfigStore ?? deps.opts?.botsStore ?? deps.opts?.botsConfigStore);
  if (prebuilt) return prebuilt;
  const botsDir = deps.botsConfigDir ?? deps.opts?.botsConfigDir;
  if (botsDir) return new BotsConfigStore({ botsDir });
  const dataDir = deps.dataDir ?? deps.opts?.dataDir;
  if (typeof dataDir === 'string' && dataDir !== '') return new BotsConfigStore({ dataDir });
  const rootDir = deps.rootDir ?? deps.opts?.rootDir;
  if (typeof rootDir === 'string' && rootDir !== '') return new BotsConfigStore({ rootDir });
  return undefined;
}
