/**
 * AstrBot `/api/v1/plugins*` + `/api/v1/plugin-sources*` domain
 * (second wave, packages 20/21; upload install is another package and is
 * deliberately NOT registered here).
 *
 * Real data sources, in order:
 * - Bundled plugins are scanned from disk (`<rootDir>/plugins/<id>/plugin.json`,
 *   honouring `mohobot.plugins.dir` from the config domain, falling back to
 *   `dist/plugins` for the compiled runtime) and are `reserved: true` with
 *   `updates_enabled: false`.
 * - Uploaded plugins are scanned from `<dataDir>/plugins-installed/<id>/`
 *   (where the upload-install domain lands them; `deps.dataDir` /
 *   `deps.pluginInstallDir` override). They are `reserved: false`,
 *   `install_source.install_method: 'upload'`, and uninstallable. A
 *   bundled id shadows an installed copy (the loader does the same), so
 *   the list shows the bundled entry with
 *   `mohobot.shadowed_installed_copy: true`.
 * - `pages`/`views` come from the real page discovery shared with the
 *   upload domain (`pages/<view>/index.html` or `views/<view>/index.html`
 *   inside the plugin directory, titles from manifest `pages`): `pages`
 *   is the name list the dashboard sidebar consumes, `views` adds titles.
 * - Live state (`activated`, per-bot state/errors) comes from bot snapshots
 *   (`deps.opts.snapshots`, same shape the bots domain consumes).
 * - Registry contributions come from the extensions control facade
 *   (`deps.opts.extensions.list()`); entries stamped `plugin:<bot>:<id>`
 *   are attributed to that plugin.
 * - The global deny list / plugins-enabled flag come from the merged config
 *   domain (`ConfigDomainStore.getSystemConfig().mohobot.plugins`).
 *
 * Writes:
 * - Reload goes through the injected `deps.reloadPlugin(pluginId)` live
 *   capability when wired (fan-out to `BotRuntime.reloadPlugin`, which
 *   loads a not-yet-loaded plugin from either scan directory — e.g. a
 *   fresh upload), else through `BotControlFacade.reloadPlugin` for
 *   every bot that currently has the plugin. A disabled/denied plugin
 *   is refused with 409 instead of being resurrected; a plugin loaded
 *   nowhere and without the live capability is an explicit 409, never
 *   fake success.
 * - Enable/disable persists `mohobot.plugins.deny` through the config
 *   domain (SQLite overlay + `data/config/global.local.yaml` + publication)
 *   and, when `deps.setPluginEnabled(pluginId, enabled)` is wired (the
 *   production host wires it), applies live: disable unloads, enable
 *   loads from the bundled or installed directory. Without the live
 *   capability the change applies on next bot/process restart; the
 *   response says so (`restart_required: true`) and the list keeps
 *   showing the true live `activated` state. A plugin disabled in its
 *   own manifest (`"enabled": false`) cannot be enabled from here: 409.
 * - Plugin config is the manifest `config` object (`ctx.config`). Saving
 *   rewrites the plugin's `plugin.json` atomically (bundled or installed
 *   directory; other manifest fields preserved) and reloads the plugin,
 *   which is exactly how the runtime picks the new config up. A disabled
 *   plugin is saved without a reload attempt. If every reload fails the
 *   response is 502 with `saved: true` in data: persisted, not applied.
 * - Uninstall is real for uploaded plugins: the route is `dangerous` +
 *   confirmation + `plugins.write` (framework chain), the live plugin
 *   is unloaded first when `deps.unloadPlugin` is wired, then
 *   `<dataDir>/plugins-installed/<id>/` is deleted (symlinks and paths
 *   outside the install root are refused) and any deny-list entry is
 *   cleaned up best-effort so a later reinstall is not silently denied.
 *   Bundled plugins stay 409: they are removed from the repository.
 * - Remote install is real for https zip archives: `install/url` and
 *   `install/github` (GitHub archive zip for owner/repo) fetch through
 *   an SSRF guard (https only, default port, no credentials, every DNS
 *   answer must be public via knowledge-import's `isPublicIp`, pinned
 *   connection, redirects re-validated, archive size cap) and then go
 *   through the exact upload-install zip pipeline (`installPluginZip`):
 *   dangerous + confirmation (framework), nothing executed on install.
 *   `validate/repo` fetches + inspects the same way without installing.
 *   `install/git` is a controlled shallow clone (see
 *   plugin-git-install.ts): https only, no credentials, every DNS answer
 *   public + IP-pinned via http.curloptResolve, redirects off, isolated
 *   git config/env, hooks/submodules/LFS-smudge disabled, timeout and
 *   clone-size caps, then the checkout lands through the exact zip
 *   manifest/limit/conflict rules — disabled by default via a persisted
 *   deny-list entry written before landing.
 * - There is no MohoBot plugin market/index, and AstrBot market plugins
 *   are Python (incompatible with MohoBot Node plugins), so market and
 *   market/categories return the empty set with that reason, and
 *   plugin-sources list is an empty list. All three reads are
 *   `degraded`, not `real`: an always-empty catalogue is not a working
 *   market (2026-12-13 honesty reclassification). Creating/replacing a
 *   registry source stays degraded: no market/index consumer would
 *   ever fetch it, so storing it would be fake state (deleting from
 *   the always-empty list is an honest 404). Binding a source to one
 *   installed plugin IS real, because it has a consumer: the locator
 *   (https zip URL or GitHub repository, shape-validated, no
 *   credentials/query) persists as `update_source` in the install
 *   receipt and `POST /plugins/{id}/update` without an explicit
 *   locator fetches it through the SSRF/validate pipeline and
 *   compares versions before replacing. Remote installs also record
 *   `source_url` in the receipt, which update falls back to.
 * - Update is real for installed plugins: `POST /plugins/{id}/update`
 *   (and the batch route with a single plugin_id) takes an explicit
 *   https zip URL / download_url / GitHub repository, requires the same
 *   manifest id and a strictly newer version, unloads live when wired
 *   (409 when activated without an unload capability), swaps the
 *   directory via staging+backup, and reloads when possible. Without
 *   an explicit locator it consumes the bound `update_source` (else
 *   the receipt `source_url`); with neither it is an explicit 409
 *   (no market to fetch from);
 *   re-upload with `update=true` is the other overwrite path. Bundled
 *   plugins stay 409.
 * - Version-support check is real: a constraint from the request
 *   (`astrbot_version`/`mohobot_version`) or the plugin manifest
 *   (`engines.mohobot`, `mohobot_version`, `astrbot_version`) is judged
 *   against the running MohoBot version (package.json); `engines.node`
 *   is judged against the Node runtime when present.
 * - Per-plugin log level is real: the override persists in config
 *   `mohobot.plugins.logLevels` (null = follow global) through the
 *   config domain and applies immediately to the core/logger registry
 *   that gates every `{ plugin: <id> }`-bound logger (sink + console,
 *   stricter and looser than the global level alike), so loaded
 *   plugins change verbosity without a reload; boot / config reload
 *   re-apply the persisted map. Without a config store the write is
 *   an explicit 409 rather than runtime-only fake state.
 * - Config files are real operator-managed attachments stored under
 *   `<dataDir>/plugin-config-files/<pluginId>/<configKey>/` (survive
 *   plugin update, removed on uninstall): list/upload/delete with the
 *   files domain's filename/type validation (plus text-config
 *   extensions), a per-file size cap, symlink refusal, and atomic
 *   writes. MohoBot manifest config generates no `file`-typed items and
 *   plugin code does not auto-consume these files; they are the
 *   dashboard file-config surface, stored truthfully.
 *
 * Handler contract (frozen): return `{ status, body }` where body already
 * carries the AstrBot envelope `{ status:'ok', message?, data }` /
 * `{ status:'error', message, data }`; the framework must not re-wrap.
 * List data is a bare array and detail/config/readme data are bare objects,
 * matching what the dashboard actually consumes (`res.data.data`).
 */
import { promises as dns } from 'node:dns';
import fs from 'node:fs/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { BotControlError, type BotControlFacade } from '../../bot-control.js';
import type { ExtensionsControl } from '../../extensions-control.js';
import type { BotSnapshot } from '../../../bot/runtime.js';
import {
  resolveConfigStore,
  type ConfigDomainStore,
} from './config-store.js';
import { resolveDataDir } from '../../../core/data-dir.js';
import { setPluginLogLevel, type LogLevel } from '../../../core/logger.js';
import {
  comparePluginVersions,
  inspectPluginZip,
  installPluginZip,
  listPluginViews,
  PLUGIN_INSTALL_LIMITS,
  type PluginInstallDeps,
} from './plugin-install.js';
import { FilesStoreError, validateUploadName } from './files-store.js';
import { isPublicIp, type ImportUrlDeps, type ResolvedAddress } from '../../../knowledge/import.js';
import {
  installPluginFromGit,
  type PluginGitInstallSeams,
} from './plugin-git-install.js';

export interface PluginsDeps {
  opts?: {
    rootDir?: string;
    dataDir?: string;
    pluginInstallDir?: string;
    storage?: unknown;
    snapshots?: () => BotSnapshot[];
    botControl?: BotControlFacade;
    extensions?: ExtensionsControl;
    configPublication?: unknown;
    setPluginEnabled?: (pluginId: string, enabled: boolean) => Promise<boolean>;
    reloadPlugin?: (pluginId: string) => Promise<boolean>;
    unloadPlugin?: (pluginId: string) => Promise<boolean>;
    /** SSRF-guarded remote-zip fetch seams (tests); see fetchPluginZip. */
    pluginUrlFetch?: ImportUrlDeps;
    /** Controlled git-clone seams (tests); see plugin-git-install.ts. */
    pluginGitInstall?: PluginGitInstallSeams;
    /** Running MohoBot version override (tests); default package.json. */
    mohobotVersion?: string;
  };
  rootDir?: string;
  /** DATA_DIR; uploaded plugins live under `<dataDir>/plugins-installed`. */
  dataDir?: string;
  /** Installed-plugins directory override; default `<dataDir>/plugins-installed`. */
  pluginInstallDir?: string;
  storage?: unknown;
  snapshots?: () => BotSnapshot[];
  botControl?: BotControlFacade;
  extensions?: ExtensionsControl;
  configStore?: ConfigDomainStore;
  /** Explicit plugins directory; wins over config `mohobot.plugins.dir`. */
  pluginsDir?: string;
  /**
   * Optional live capability: load/unload a plugin in every running bot
   * (e.g. fan-out to BotRuntime.reloadPlugin/unloadPlugin). Without it,
   * enable/disable only persists the deny list for the next restart.
   */
  setPluginEnabled?: (pluginId: string, enabled: boolean) => Promise<boolean>;
  /**
   * Optional live capability: (re)load a plugin even when no bot snapshot
   * currently lists it (failed/disabled at boot). Without it, reload only
   * works through BotControlFacade for already-loaded plugins.
   */
  reloadPlugin?: (pluginId: string) => Promise<boolean>;
  /**
   * Optional live capability: unload a plugin in every running bot
   * before uninstall deletes its installed directory. Without it, an
   * activated plugin keeps running until restart (reported honestly).
   */
  unloadPlugin?: (pluginId: string) => Promise<boolean>;
  /** SSRF-guarded remote-zip fetch seams (tests); see fetchPluginZip. */
  pluginUrlFetch?: ImportUrlDeps;
  /** Controlled git-clone seams (tests); see plugin-git-install.ts. */
  pluginGitInstall?: PluginGitInstallSeams;
  /** Running MohoBot version override (tests); default package.json. */
  mohobotVersion?: string;
}

type Result = { status: number; body: unknown };
type Rec = Record<string, unknown>;

function ok(data: unknown, message?: string, status = 200): Result {
  return { status, body: { status: 'ok', ...(message ? { message } : {}), data } };
}
function err(status: number, message: string, data: unknown = {}): Result {
  return { status, body: { status: 'error', message, data } };
}
function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
function queryOf(ctx: V1Context): Rec {
  const q = (ctx as { query?: unknown }).query;
  if (q instanceof URLSearchParams) return Object.fromEntries(q.entries());
  return rec(q);
}
function paramsOf(ctx: V1Context): Rec {
  return rec((ctx as { params?: unknown }).params);
}
function bodyOf(ctx: V1Context): Rec {
  return rec((ctx as { body?: unknown }).body);
}
function depsOf(ctx: V1Context): PluginsDeps {
  return rec((ctx as { deps?: unknown }).deps) as PluginsDeps;
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
function boolQuery(value: unknown): boolean | undefined {
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return undefined;
}

/** Plugin ids are directory names; reject anything that could escape. */
function validPluginId(id: string): boolean {
  return id.length > 0 && id === path.basename(id) && id !== '.' && id !== '..' && !id.includes('\0');
}

function rootDirOf(deps: PluginsDeps): string {
  return deps.opts?.rootDir ?? deps.rootDir ?? process.cwd();
}
function snapshotsOf(deps: PluginsDeps): BotSnapshot[] {
  const fn = deps.opts?.snapshots ?? deps.snapshots;
  try {
    return fn ? fn() : [];
  } catch {
    return [];
  }
}
function controlOf(deps: PluginsDeps): BotControlFacade | undefined {
  return deps.opts?.botControl ?? deps.botControl;
}
function extensionsOf(deps: PluginsDeps): ExtensionsControl | undefined {
  return deps.opts?.extensions ?? deps.extensions;
}
function reloadCapOf(deps: PluginsDeps): PluginsDeps['reloadPlugin'] {
  return deps.reloadPlugin ?? deps.opts?.reloadPlugin;
}
function setEnabledCapOf(deps: PluginsDeps): PluginsDeps['setPluginEnabled'] {
  return deps.setPluginEnabled ?? deps.opts?.setPluginEnabled;
}
function unloadCapOf(deps: PluginsDeps): PluginsDeps['unloadPlugin'] {
  return deps.unloadPlugin ?? deps.opts?.unloadPlugin;
}
/** DATA_DIR: explicit deps win, then MOHO_DATA_DIR, then `<rootDir>/data`. */
function dataDirOf(deps: PluginsDeps): string {
  return resolveDataDir({ dataDir: deps.dataDir ?? deps.opts?.dataDir, rootDir: rootDirOf(deps) });
}
/** Where upload install lands plugins; the loader's second scan directory. */
function installRootOf(deps: PluginsDeps): string {
  const explicit = deps.pluginInstallDir ?? deps.opts?.pluginInstallDir;
  return explicit ? path.resolve(explicit) : path.join(dataDirOf(deps), 'plugins-installed');
}

/** Config store when storage is wired; undefined (not a throw) otherwise. */
function configStoreOf(deps: PluginsDeps): ConfigDomainStore | undefined {
  try {
    return resolveConfigStore(deps);
  } catch {
    return undefined;
  }
}

interface GlobalPluginsConfig {
  enabled: boolean;
  dir?: string;
  deny: string[];
  allow: string[];
  /** Persisted per-plugin log levels (pino spelling); null/absent = global. */
  logLevels: Record<string, LogLevel | null>;
}

async function globalPluginsConfig(deps: PluginsDeps): Promise<GlobalPluginsConfig> {
  const fallback: GlobalPluginsConfig = { enabled: true, deny: [], allow: [], logLevels: {} };
  const store = configStoreOf(deps);
  if (!store) return fallback;
  try {
    const system = await store.getSystemConfig();
    const plugins = rec(rec(system['mohobot'])['plugins']);
    return {
      enabled: plugins['enabled'] !== false,
      dir: str(plugins['dir']) || undefined,
      deny: Array.isArray(plugins['deny']) ? plugins['deny'].filter((x): x is string => typeof x === 'string') : [],
      allow: Array.isArray(plugins['allow']) ? plugins['allow'].filter((x): x is string => typeof x === 'string') : [],
      logLevels: parsePluginLogLevels(plugins['logLevels']),
    };
  } catch {
    return fallback;
  }
}

const PINO_LOG_LEVELS = new Set<string>(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);

/** Keep only well-typed persisted levels; anything else follows global. */
function parsePluginLogLevels(value: unknown): Record<string, LogLevel | null> {
  const out: Record<string, LogLevel | null> = {};
  for (const [id, level] of Object.entries(rec(value))) {
    if (level === null) out[id] = null;
    else if (typeof level === 'string' && PINO_LOG_LEVELS.has(level)) out[id] = level as LogLevel;
  }
  return out;
}

/** AstrBot/frontend spelling (WARNING/CRITICAL) for a persisted level. */
function frontendLogLevel(level: LogLevel | null | undefined): string | null {
  if (!level) return null;
  if (level === 'warn') return 'WARNING';
  if (level === 'fatal') return 'CRITICAL';
  return level.toUpperCase();
}

interface DiskPlugin {
  id: string;
  dir: string;
  manifest: Rec;
  /** Install receipt (.mohobot-install.json) for uploaded/remote installs. */
  receipt?: Rec;
  manifestError?: string;
  hasManifest: boolean;
  source: 'bundled' | 'installed';
  /** Bundled entry hiding an installed copy with the same id. */
  shadowedInstalled?: boolean;
}

async function scanPluginsDir(
  dir: string,
  source: DiskPlugin['source'],
  skipDot: boolean,
): Promise<DiskPlugin[] | undefined> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const out: DiskPlugin[] = [];
  // Dot entries in the installed root are install staging dirs, never plugins.
  for (const entry of entries
    .filter((d) => d.isDirectory() && !(skipDot && d.name.startsWith('.')))
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const pluginDir = path.join(dir, entry.name);
    let manifest: Rec = {};
    let manifestError: string | undefined;
    let hasManifest = false;
    try {
      const raw = await fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8');
      hasManifest = true;
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifest = parsed as Rec;
      else manifestError = 'plugin.json is not a JSON object';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        hasManifest = true;
        manifestError = error instanceof Error ? error.message : String(error);
      }
    }
    let receipt: Rec | undefined;
    if (source === 'installed') {
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(path.join(pluginDir, '.mohobot-install.json'), 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) receipt = parsed as Rec;
      } catch { /* receipt is advisory metadata */ }
    }
    out.push({ id: entry.name, dir: pluginDir, manifest, receipt, manifestError, hasManifest, source });
  }
  return out;
}

/**
 * Bundled scan (first non-empty candidate, as before) merged with the
 * installed scan. Bundled ids win: an installed copy with a bundled id
 * only marks `shadowedInstalled` on the bundled entry, mirroring the
 * loader. When the configured plugins dir IS the install root, the
 * second scan is skipped so entries are not double-counted.
 */
async function diskPlugins(deps: PluginsDeps, global: GlobalPluginsConfig): Promise<DiskPlugin[]> {
  const root = rootDirOf(deps);
  const candidates: string[] = [];
  const configured = deps.pluginsDir ?? global.dir;
  if (configured) candidates.push(path.isAbsolute(configured) ? configured : path.join(root, configured));
  candidates.push(path.join(root, 'plugins'), path.join(root, 'dist', 'plugins'));
  const seen = new Set<string>();
  let bundled: DiskPlugin[] = [];
  let bundledDir: string | undefined;
  for (const dir of candidates) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const found = await scanPluginsDir(dir, 'bundled', false);
    if (found && found.length > 0) {
      bundled = found;
      bundledDir = dir;
      break;
    }
  }
  const installRoot = installRootOf(deps);
  const installed = bundledDir && path.resolve(bundledDir) === path.resolve(installRoot)
    ? []
    : ((await scanPluginsDir(installRoot, 'installed', true)) ?? []);
  const byId = new Map(bundled.map((plugin) => [plugin.id, plugin]));
  for (const plugin of installed) {
    const existing = byId.get(plugin.id);
    if (existing) existing.shadowedInstalled = true;
    else byId.set(plugin.id, plugin);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

interface PluginView {
  [key: string]: unknown;
  name: string;
  activated: boolean;
  enabled: boolean;
}

function extensionContributions(deps: PluginsDeps, pluginId: string): Record<string, string[]> {
  const out: Record<string, string[]> = { providers: [], gateways: [], storages: [], memories: [] };
  const control = extensionsOf(deps);
  if (!control) return out;
  let listed: ReturnType<ExtensionsControl['list']>;
  try {
    listed = control.list();
  } catch {
    return out;
  }
  for (const category of ['providers', 'gateways', 'storages', 'memories'] as const) {
    for (const entry of listed[category] ?? []) {
      // PluginManager stamps `plugin:<botId>:<pluginId>`; tolerate a bare id.
      if (entry.source === pluginId || entry.source.endsWith(`:${pluginId}`)) {
        out[category]!.push(entry.name);
      }
    }
  }
  return out;
}

async function pluginViews(deps: PluginsDeps): Promise<PluginView[]> {
  const global = await globalPluginsConfig(deps);
  const disk = await diskPlugins(deps, global);
  const snapshots = snapshotsOf(deps);

  const liveByPlugin = new Map<string, Array<{ bot_id: string; state: string; errors: number }>>();
  for (const bot of snapshots) {
    for (const plugin of bot.plugins ?? []) {
      const rows = liveByPlugin.get(plugin.id) ?? [];
      rows.push({ bot_id: bot.id, state: plugin.state, errors: plugin.errors ?? 0 });
      liveByPlugin.set(plugin.id, rows);
    }
  }

  const ids = new Set<string>([...disk.map((p) => p.id), ...liveByPlugin.keys()]);
  const views: PluginView[] = [];
  for (const id of [...ids].sort()) {
    const onDisk = disk.find((p) => p.id === id);
    const manifest = onDisk?.manifest ?? {};
    const bots = liveByPlugin.get(id) ?? [];
    const activated = bots.some((b) => b.state === 'loaded');
    const manifestEnabled = manifest['enabled'] !== false;
    const denied = global.deny.includes(id);
    const allowed = global.allow.length === 0 || global.allow.includes(id);
    const enabled = global.enabled && manifestEnabled && !denied && allowed;
    const state = onDisk?.manifestError
      ? 'failed'
      : activated
        ? 'loaded'
        : bots.some((b) => b.state === 'failed')
          ? 'failed'
          : bots.some((b) => b.state === 'disabled')
            ? 'disabled'
            : bots.length > 0
              ? (bots[0]?.state ?? 'unloaded')
              : 'not_loaded';
    const description = str(manifest['description']);
    const pageInfos = onDisk ? await listPluginViews(onDisk.dir) : [];
    const source = onDisk?.source ?? 'unknown';
    views.push({
      name: id,
      display_name: str(manifest['display_name']) || id,
      dir_name: id,
      desc: description,
      description,
      author: str(manifest['author']),
      version: str(manifest['version']) || '0.0.0',
      activated,
      enabled,
      reserved: source !== 'installed',
      state,
      errors: bots.reduce((sum, b) => sum + b.errors, 0),
      ...(onDisk?.manifestError ? { error: onDisk.manifestError } : {}),
      priority: typeof manifest['priority'] === 'number' ? manifest['priority'] : 100,
      tags: [],
      pages: pageInfos.map((page) => page.name),
      views: pageInfos.map((page) => ({ name: page.name, title: page.title })),
      log_level: frontendLogLevel(global.logLevels[id]),
      repo: '',
      marketplace_name: id,
      online_version: '',
      has_update: false,
      // Installed plugins can be updated from an explicit zip URL /
      // re-upload; there is no market checker, so has_update stays false.
      updates_enabled: source === 'installed',
      install_source: {
        install_method: str(onDisk?.receipt?.['install_method'])
          || (source === 'installed' ? 'upload' : source === 'bundled' ? 'bundled' : 'unknown'),
        ...(str(onDisk?.receipt?.['source_url']) ? { source_url: str(onDisk?.receipt?.['source_url']) } : {}),
        ...(str(onDisk?.receipt?.['update_source']) ? { update_source: str(onDisk?.receipt?.['update_source']) } : {}),
      },
      bots,
      extensions: extensionContributions(deps, id),
      mohobot: {
        manifest_enabled: manifestEnabled,
        denied_by_config: denied,
        in_allow_list: allowed,
        plugins_globally_enabled: global.enabled,
        on_disk: Boolean(onDisk),
        has_manifest: onDisk?.hasManifest ?? false,
        source,
        shadowed_installed_copy: onDisk?.shadowedInstalled ?? false,
      },
    });
  }
  return views;
}

async function findPlugin(deps: PluginsDeps, id: string): Promise<PluginView | undefined> {
  return (await pluginViews(deps)).find((p) => p.name === id);
}

function pluginIdOrError(id: string): Result | undefined {
  if (!id) return err(400, 'plugin_id required');
  if (!validPluginId(id)) return err(400, `invalid plugin_id: ${id}`);
  return undefined;
}

async function listPlugins(ctx: V1Context): Promise<Result> {
  const query = queryOf(ctx);
  let plugins = await pluginViews(depsOf(ctx));
  const enabled = boolQuery(query['enabled']);
  if (enabled !== undefined) plugins = plugins.filter((p) => p.enabled === enabled);
  // Bundled plugins are reserved, uploaded ones are not; honour the
  // AstrBot filter now that both kinds exist.
  if (boolQuery(query['include_reserved']) === false) {
    plugins = plugins.filter((p) => p['reserved'] !== true);
  }
  return ok(plugins);
}

async function getPlugin(ctx: V1Context, id: string): Promise<Result> {
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  const plugin = await findPlugin(depsOf(ctx), id);
  if (!plugin) return err(404, 'plugin not found');
  return ok(plugin);
}

async function listFailed(ctx: V1Context): Promise<Result> {
  const plugins = await pluginViews(depsOf(ctx));
  const failed: Rec = {};
  for (const plugin of plugins) {
    if (plugin['state'] !== 'failed' && plugin['state'] !== 'disabled') continue;
    failed[plugin.name] = {
      name: plugin.name,
      display_name: plugin['display_name'],
      error: str(plugin['error']) || `plugin state: ${String(plugin['state'])}`,
      traceback: '',
      reserved: plugin['reserved'] === true,
    };
  }
  return ok(failed);
}

/** Reload through injected capability or the bot-control facade. */
async function reloadPluginEverywhere(
  deps: PluginsDeps,
  id: string,
): Promise<{ reloadedBots: string[]; failures: Array<{ bot_id: string; error: string }>; unavailable?: string }> {
  const reloadCap = reloadCapOf(deps);
  if (reloadCap) {
    try {
      const done = await reloadCap(id);
      return done
        ? { reloadedBots: snapshotsOf(deps).map((b) => b.id), failures: [] }
        : { reloadedBots: [], failures: [{ bot_id: '*', error: 'reload returned false' }] };
    } catch (error) {
      return { reloadedBots: [], failures: [{ bot_id: '*', error: error instanceof Error ? error.message : String(error) }] };
    }
  }
  const control = controlOf(deps);
  if (!control) return { reloadedBots: [], failures: [], unavailable: 'bot control unavailable' };
  const targets = snapshotsOf(deps).filter((bot) => (bot.plugins ?? []).some((p) => p.id === id));
  if (targets.length === 0) {
    return {
      reloadedBots: [],
      failures: [],
      unavailable:
        'plugin is not loaded in any running bot (disabled, denied, failed at boot, or no bots running); ' +
        'the bot-control facade can only reload loaded plugins',
    };
  }
  const reloadedBots: string[] = [];
  const failures: Array<{ bot_id: string; error: string }> = [];
  for (const bot of targets) {
    try {
      await control.reloadPlugin(bot.id, id);
      reloadedBots.push(bot.id);
    } catch (error) {
      const code = error instanceof BotControlError ? error.code : 'plugin_reload_failed';
      failures.push({ bot_id: bot.id, error: code });
    }
  }
  return { reloadedBots, failures };
}

async function reloadPlugin(ctx: V1Context, id: string): Promise<Result> {
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  const deps = depsOf(ctx);
  const plugin = await findPlugin(deps, id);
  if (!plugin) return err(404, 'plugin not found');
  if (plugin.enabled === false) {
    const mohobot = rec(plugin['mohobot']);
    const reason = mohobot['manifest_enabled'] === false
      ? 'disabled in its own manifest (plugin.json "enabled": false)'
      : mohobot['denied_by_config'] === true
        ? 'denied by mohobot.plugins.deny; enable it first'
        : mohobot['plugins_globally_enabled'] === false
          ? 'plugins are globally disabled (mohobot.plugins.enabled=false)'
          : 'not in mohobot.plugins.allow';
    return err(409, `cannot reload plugin '${id}': ${reason}`);
  }
  const outcome = await reloadPluginEverywhere(deps, id);
  if (outcome.unavailable) return err(409, `cannot reload plugin '${id}': ${outcome.unavailable}`);
  if (outcome.failures.length > 0) {
    return err(
      502,
      `plugin reload failed for bot(s): ${outcome.failures.map((f) => `${f.bot_id} (${f.error})`).join(', ')}`,
      { plugin_id: id, reloaded_bots: outcome.reloadedBots, failures: outcome.failures },
    );
  }
  const fresh = await findPlugin(deps, id);
  return ok(
    { ...(fresh ?? plugin), reloaded_bots: outcome.reloadedBots },
    `plugin '${id}' reloaded`,
  );
}

async function setPluginEnabled(ctx: V1Context, id: string, enabledValue: unknown): Promise<Result> {
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  if (typeof enabledValue !== 'boolean') return err(400, 'enabled (boolean) required');
  const deps = depsOf(ctx);
  const plugin = await findPlugin(deps, id);
  if (!plugin) return err(404, 'plugin not found');
  const mohobot = rec(plugin['mohobot']);
  if (enabledValue && mohobot['manifest_enabled'] === false) {
    return err(
      409,
      `plugin '${id}' is disabled in its own manifest (plugin.json "enabled": false); ` +
        'edit the manifest to enable it',
    );
  }
  if (enabledValue && mohobot['plugins_globally_enabled'] === false) {
    return err(409, 'plugins are globally disabled (mohobot.plugins.enabled=false)');
  }
  if (enabledValue && mohobot['in_allow_list'] === false) {
    return err(409, `plugin '${id}' is not in mohobot.plugins.allow`);
  }

  const setEnabledCap = setEnabledCapOf(deps);
  const store = configStoreOf(deps);
  if (!store && !setEnabledCap) {
    return err(409, 'plugin enable/disable unavailable: config store (storage) is not wired');
  }

  let persisted = false;
  let applied: unknown;
  if (store) {
    const global = await globalPluginsConfig(deps);
    const deny = enabledValue
      ? global.deny.filter((x) => x !== id)
      : [...new Set([...global.deny, id])];
    try {
      const result = await store.updateSystemConfig(
        { mohobot: { plugins: { deny } } },
        (ctx as { principal?: unknown }).principal,
      );
      persisted = true;
      applied = result.applied;
    } catch (error) {
      const status = error && typeof error === 'object' && 'status' in error
        ? Number((error as { status: unknown }).status) || 502
        : 502;
      return err(status, `failed to persist plugin ${enabledValue ? 'enable' : 'disable'}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let liveApplied = false;
  let liveError: string | undefined;
  if (setEnabledCap) {
    try {
      liveApplied = await setEnabledCap(id, enabledValue);
      if (!liveApplied) liveError = 'live enable/disable returned false';
    } catch (error) {
      liveError = error instanceof Error ? error.message : String(error);
    }
  }

  const fresh = await findPlugin(deps, id);
  const restartRequired = !liveApplied;
  return ok(
    {
      ...(fresh ?? plugin),
      enabled: enabledValue,
      persisted,
      applied,
      live_applied: liveApplied,
      ...(liveError ? { live_error: liveError } : {}),
      restart_required: restartRequired,
    },
    restartRequired
      ? `plugin '${id}' ${enabledValue ? 'enabled' : 'disabled'} in config; restart the bot/process to apply (live plugin state unchanged)`
      : `plugin '${id}' ${enabledValue ? 'enabled' : 'disabled'}`,
  );
}

function configMetadata(pluginId: string, config: Rec): Rec {
  const itemFor = (value: unknown): Rec => {
    if (typeof value === 'boolean') return { type: 'bool', description: '' };
    if (typeof value === 'number') return { type: Number.isInteger(value) ? 'int' : 'float', description: '' };
    if (typeof value === 'string') return { type: 'string', description: '' };
    if (Array.isArray(value)) return { type: 'list', description: '' };
    if (value && typeof value === 'object') {
      const items: Rec = {};
      for (const [key, child] of Object.entries(value as Rec)) items[key] = itemFor(child);
      return { type: 'object', description: '', items };
    }
    return { type: 'string', description: '' };
  };
  const items: Rec = {};
  for (const [key, value] of Object.entries(config)) items[key] = itemFor(value);
  return {
    [pluginId]: {
      type: 'object',
      description: `MohoBot plugin config (plugin.json "config", exposed to the plugin as ctx.config)`,
      items,
    },
  };
}

async function diskPluginFor(deps: PluginsDeps, id: string): Promise<DiskPlugin | undefined> {
  const global = await globalPluginsConfig(deps);
  return (await diskPlugins(deps, global)).find((p) => p.id === id);
}

async function getPluginConfig(ctx: V1Context, id: string): Promise<Result> {
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  const deps = depsOf(ctx);
  const plugin = await findPlugin(deps, id);
  if (!plugin) return err(404, 'plugin not found');
  const onDisk = await diskPluginFor(deps, id);
  const config = rec(onDisk?.manifest['config']);
  const global = await globalPluginsConfig(deps);
  return ok({
    metadata: configMetadata(id, config),
    config: structuredClone(config),
    i18n: {},
    log_level: frontendLogLevel(global.logLevels[id]),
  });
}

async function getPluginConfigSchema(ctx: V1Context, id: string): Promise<Result> {
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  const deps = depsOf(ctx);
  const plugin = await findPlugin(deps, id);
  if (!plugin) return err(404, 'plugin not found');
  const onDisk = await diskPluginFor(deps, id);
  return ok(configMetadata(id, rec(onDisk?.manifest['config'])));
}

async function updatePluginConfig(ctx: V1Context, id: string, configValue: unknown): Promise<Result> {
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  if (!configValue || typeof configValue !== 'object' || Array.isArray(configValue)) {
    return err(400, 'config must be an object');
  }
  const deps = depsOf(ctx);
  const onDisk = await diskPluginFor(deps, id);
  if (!onDisk) {
    const plugin = await findPlugin(deps, id);
    if (!plugin) return err(404, 'plugin not found');
    return err(409, `plugin '${id}' has no on-disk plugin directory; its config cannot be edited here`);
  }
  if (onDisk.manifestError) {
    return err(409, `plugin '${id}' plugin.json is unreadable (${onDisk.manifestError}); fix it on disk first`);
  }
  const manifest: Rec = onDisk.hasManifest
    ? { ...onDisk.manifest }
    : { name: id, version: '0.0.0' };
  manifest['config'] = structuredClone(configValue as Rec);
  const manifestPath = path.join(onDisk.dir, 'plugin.json');
  const tmp = `${manifestPath}.tmp-${process.pid}`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, manifestPath);
  } catch (error) {
    await fs.unlink(tmp).catch(() => undefined);
    return err(502, `failed to write plugin.json: ${error instanceof Error ? error.message : String(error)}`);
  }

  // A disabled/denied plugin must not be resurrected by a config save;
  // the new config applies when it is next enabled/loaded.
  const view = await findPlugin(deps, id);
  const reloadSkipped = view?.enabled === false;
  const outcome = reloadSkipped
    ? { reloadedBots: [] as string[], failures: [] as Array<{ bot_id: string; error: string }> }
    : await reloadPluginEverywhere(deps, id);
  const applied = outcome.reloadedBots.length > 0 && outcome.failures.length === 0;
  const data = {
    plugin_id: id,
    config: structuredClone(configValue as Rec),
    saved: true,
    applied,
    reloaded_bots: outcome.reloadedBots,
    failures: outcome.failures,
    restart_required: !applied,
    ...(reloadSkipped ? { reload_skipped: 'plugin_disabled' } : {}),
  };
  if (outcome.failures.length > 0 && outcome.reloadedBots.length === 0) {
    return err(502, `plugin config saved to plugin.json but reload failed: ${outcome.failures.map((f) => `${f.bot_id} (${f.error})`).join(', ')}`, data);
  }
  return ok(
    data,
    applied
      ? `plugin '${id}' config saved and reloaded`
      : `plugin '${id}' config saved to plugin.json; it applies when the plugin next loads (not currently loaded in any bot)`,
  );
}

async function pluginDocument(ctx: V1Context, id: string, kind: 'readme' | 'changelog'): Promise<Result> {
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  const deps = depsOf(ctx);
  const onDisk = await diskPluginFor(deps, id);
  if (!onDisk) {
    const plugin = await findPlugin(deps, id);
    if (!plugin) return err(404, 'plugin not found');
    return ok({ content: '' });
  }
  const names = kind === 'readme'
    ? ['README.md', 'readme.md', 'README']
    : ['CHANGELOG.md', 'changelog.md', 'CHANGELOG'];
  for (const name of names) {
    try {
      const content = await fs.readFile(path.join(onDisk.dir, name), 'utf8');
      return ok({ content });
    } catch {
      // try next candidate
    }
  }
  return ok({ content: '' });
}

const BUNDLED =
  'MohoBot plugins are bundled with the repository (reserved); remove or update them in the repo and restart';

/**
 * Uninstall an uploaded plugin: unload live (when wired), then delete
 * `<dataDir>/plugins-installed/<id>/`. The routes are dangerous +
 * confirmation + plugins.write, so the framework has already bound a
 * confirmation nonce to this exact request before we run. Bundled
 * plugins (including one shadowing an installed copy) stay 409.
 */
async function uninstallPlugin(ctx: V1Context, id: string): Promise<Result> {
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  const deps = depsOf(ctx);
  const plugin = await findPlugin(deps, id);
  if (!plugin) return err(404, 'plugin not found');
  const onDisk = await diskPluginFor(deps, id);
  if (!onDisk) {
    return err(409, `cannot uninstall plugin '${id}': it has no on-disk plugin directory (live state only)`);
  }
  if (onDisk.source === 'bundled') {
    return err(
      409,
      onDisk.shadowedInstalled
        ? `cannot uninstall plugin '${id}': a bundled plugin with this id wins over the installed copy in ` +
            'plugins-installed, so deleting the installed copy would not uninstall the visible plugin; ' +
            'remove the shadowed copy manually if that is really intended'
        : `cannot uninstall plugin '${id}': ${BUNDLED}`,
    );
  }
  const installRoot = installRootOf(deps);
  if (path.dirname(path.resolve(onDisk.dir)) !== path.resolve(installRoot)) {
    return err(409, `cannot uninstall plugin '${id}': installed directory is outside the install root`);
  }
  let stat;
  try {
    stat = await fs.lstat(onDisk.dir);
  } catch {
    return err(404, 'plugin not found');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return err(409, `cannot uninstall plugin '${id}': installed path is not a real directory; refusing to delete`);
  }

  let liveUnloaded = false;
  let liveError: string | undefined;
  const unloadCap = unloadCapOf(deps);
  if (plugin.activated && unloadCap) {
    try {
      liveUnloaded = (await unloadCap(id)) !== false;
    } catch (error) {
      liveError = error instanceof Error ? error.message : String(error);
    }
  }
  try {
    await fs.rm(onDisk.dir, { recursive: true, force: true });
  } catch (error) {
    return err(
      502,
      `failed to delete installed plugin directory: ${error instanceof Error ? error.message : String(error)}`,
      { plugin_id: id, live_unloaded: liveUnloaded },
    );
  }

  // Stored config files belong to the installed plugin; remove them too
  // (best effort: the plugin directory is already gone).
  let configFilesRemoved = false;
  try {
    await fs.rm(path.join(dataDirOf(deps), 'plugin-config-files', id), { recursive: true, force: true });
    configFilesRemoved = true;
  } catch { /* best effort only */ }

  // Best-effort deny cleanup: a reinstall of the same id must not be
  // silently denied by a leftover entry. Failure here does not undo
  // the uninstall, which has already happened.
  let denyRemoved = false;
  const store = configStoreOf(deps);
  if (store) {
    try {
      const global = await globalPluginsConfig(deps);
      if (global.deny.includes(id)) {
        await store.updateSystemConfig(
          { mohobot: { plugins: { deny: global.deny.filter((x) => x !== id) } } },
          (ctx as { principal?: unknown }).principal,
        );
        denyRemoved = true;
      }
    } catch {
      // best effort only
    }
  }

  const restartRequired = plugin.activated && !liveUnloaded;
  return ok(
    {
      plugin_id: id,
      name: id,
      uninstalled: true,
      config_files_removed: configFilesRemoved,
      live_unloaded: liveUnloaded,
      deny_removed: denyRemoved,
      restart_required: restartRequired,
      ...(liveError ? { live_error: liveError } : {}),
    },
    restartRequired
      ? `plugin '${id}' uninstalled (installed directory deleted); it is still loaded in a running bot, ` +
          'restart the bot/process to fully unload it'
      : `plugin '${id}' uninstalled`,
  );
}


const MARKET_EMPTY =
  'MohoBot has no compatible plugin market: there is no MohoBot plugin index, and AstrBot market '
  + 'plugins are Python packages that cannot run in MohoBot (Node plugins with plugin.json). '
  + 'Install a MohoBot plugin zip via upload, POST /api/v1/plugins/install/url, or '
  + 'POST /api/v1/plugins/install/github instead';
const SOURCES_DISABLED =
  'plugin registry sources are not supported: there is no MohoBot plugin market/index for a source '
  + 'to feed, so a stored source would never be fetched and would be fake state. Per-plugin update '
  + 'sources are real instead: bind one with POST /api/v1/plugins/{plugin_id}/source '
  + '(registry_url = https zip URL or GitHub repository) and POST /api/v1/plugins/{plugin_id}/update '
  + 'consumes it; remote installs also record source_url in the install receipt';

// ---------------------------------------------------------------------------
// Remote plugin zip fetch (SSRF-guarded, https only)
//
// Mirrors knowledge-import's URL guard, adapted for a binary archive:
// https on the default port only, no embedded credentials, the hostname
// is resolved first and *every* answer must be a public address
// (`isPublicIp`), and the connection pins those validated addresses so
// DNS rebinding cannot substitute another one (Host/SNI/cert still use
// the hostname). Redirects are followed manually (max 5), each hop
// re-validated; https-only makes downgrades impossible. The body is
// streamed under the plugin archive size cap with an overall deadline.
// Resolver/fetcher are dependency-injected for tests
// (`deps.pluginUrlFetch`, same shape as knowledge-import); there is no
// switch to disable the SSRF checks, and a `proxy` request field is
// refused rather than silently ignored.
// ---------------------------------------------------------------------------

class RemoteFetchError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function installDepsOf(deps: PluginsDeps): PluginInstallDeps {
  return deps as unknown as PluginInstallDeps;
}
function urlFetchDepsOf(deps: PluginsDeps): ImportUrlDeps {
  return deps.pluginUrlFetch ?? deps.opts?.pluginUrlFetch ?? {};
}

function parseHttpsZipUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RemoteFetchError(400, `invalid plugin zip url: ${raw}`);
  }
  if (url.protocol !== 'https:') {
    throw new RemoteFetchError(400, `plugin zip url must use https (got ${url.protocol}); plain http and other schemes are refused`);
  }
  if (url.username || url.password) {
    throw new RemoteFetchError(400, 'plugin zip url must not contain credentials');
  }
  if (!url.hostname) throw new RemoteFetchError(400, 'plugin zip url has no host');
  if (url.port && url.port !== '443') {
    throw new RemoteFetchError(400, `plugin zip url port is not allowed: ${url.port} (default 443 only)`);
  }
  return url;
}

async function validatedPublicAddresses(
  url: URL,
  lookup: (hostname: string) => Promise<ResolvedAddress[]>,
): Promise<ResolvedAddress[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: ResolvedAddress[];
  if (isIP(hostname)) {
    addresses = [{ address: hostname, family: isIP(hostname) }];
  } else {
    try {
      addresses = await lookup(hostname);
    } catch (error) {
      throw new RemoteFetchError(502, `cannot resolve plugin zip url host ${hostname}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (addresses.length === 0) {
    throw new RemoteFetchError(502, `cannot resolve plugin zip url host ${hostname}: no addresses`);
  }
  for (const { address } of addresses) {
    if (!isPublicIp(address)) {
      throw new RemoteFetchError(400, `plugin zip url host ${hostname} resolves to a non-public address (${address}); refusing to fetch`);
    }
  }
  return addresses;
}

function pinnedHttpsRequest(
  url: URL,
  addresses: ResolvedAddress[],
  signal: AbortSignal,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: AsyncIterable<Uint8Array> }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'GET',
        signal,
        headers: {
          accept: 'application/zip, application/octet-stream;q=0.9',
          'accept-encoding': 'identity',
          'user-agent': 'MohoBot plugin install',
        },
        lookup: (_hostname, options, callback) => {
          const wanted = typeof options === 'object' && options !== null ? options.family : undefined;
          const usable = wanted ? addresses.filter((a) => a.family === wanted) : addresses;
          const chosen = usable.length > 0 ? usable : addresses;
          if (typeof options === 'object' && options !== null && options.all) {
            callback(null, chosen.map((a) => ({ address: a.address, family: a.family })));
          } else {
            callback(null, chosen[0]!.address, chosen[0]!.family);
          }
        },
      },
      (res) => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res as AsyncIterable<Uint8Array> });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function discardRemoteBody(body: AsyncIterable<Uint8Array>): Promise<void> {
  try {
    let total = 0;
    for await (const chunk of body) {
      total += chunk.byteLength;
      if (total > 256 * 1024) break;
    }
  } catch { /* ignore */ }
}

/** Fetch one https zip archive under the SSRF/size/timeout rules above. */
async function fetchPluginZip(
  deps: PluginsDeps,
  rawUrl: string,
): Promise<{ zip: Buffer; finalUrl: string }> {
  const seams = urlFetchDepsOf(deps);
  const lookup = seams.lookup ?? (async (hostname: string) => {
    const rows = await dns.lookup(hostname, { all: true, verbatim: true });
    return rows.map((row) => ({ address: row.address, family: row.family }));
  });
  const request = seams.request ?? pinnedHttpsRequest;
  const timeoutMs = seams.timeoutMs ?? 30_000;
  const maxBytes = Math.min(seams.maxBytes ?? PLUGIN_INSTALL_LIMITS.maxArchiveBytes, PLUGIN_INSTALL_LIMITS.maxArchiveBytes);
  const maxRedirects = seams.maxRedirects ?? 5;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  try {
    let url = parseHttpsZipUrl(rawUrl);
    for (let hop = 0; ; hop += 1) {
      const addresses = await validatedPublicAddresses(url, lookup);
      let response;
      try {
        response = await request(url, addresses, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) {
          throw new RemoteFetchError(504, `plugin zip fetch timed out after ${timeoutMs}ms: ${url.href}`);
        }
        throw new RemoteFetchError(502, `plugin zip fetch failed for ${url.href}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (response.status >= 300 && response.status < 400) {
        await discardRemoteBody(response.body);
        const location = response.headers['location'];
        const target = Array.isArray(location) ? location[0] : location;
        if (!target) {
          throw new RemoteFetchError(502, `plugin zip url returned ${response.status} without a Location header: ${url.href}`);
        }
        if (hop >= maxRedirects) {
          throw new RemoteFetchError(502, `plugin zip url exceeded ${maxRedirects} redirects: ${rawUrl}`);
        }
        // Re-validated (https-only, public addresses) on the next hop.
        url = parseHttpsZipUrl(new URL(target, url).href);
        continue;
      }
      if (response.status !== 200) {
        await discardRemoteBody(response.body);
        throw new RemoteFetchError(502, `plugin zip url returned HTTP ${response.status}: ${url.href}`);
      }
      const encoding = String(response.headers['content-encoding'] ?? '').trim().toLowerCase();
      if (encoding && encoding !== 'identity') {
        await discardRemoteBody(response.body);
        throw new RemoteFetchError(502, `plugin zip url uses unsupported content-encoding: ${encoding} (${url.href})`);
      }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await discardRemoteBody(response.body);
        throw new RemoteFetchError(413, `plugin zip is too large: ${url.href} declares ${declared} bytes (max ${maxBytes})`);
      }
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for await (const chunk of response.body) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buffer.byteLength;
          if (total > maxBytes) {
            controller.abort(new Error('response too large'));
            throw new RemoteFetchError(413, `plugin zip is too large: ${url.href} exceeds ${maxBytes} bytes`);
          }
          chunks.push(buffer);
        }
      } catch (error) {
        if (error instanceof RemoteFetchError) throw error;
        if (controller.signal.aborted) {
          throw new RemoteFetchError(504, `plugin zip fetch timed out after ${timeoutMs}ms: ${url.href}`);
        }
        throw new RemoteFetchError(502, `plugin zip fetch failed for ${url.href}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const zip = Buffer.concat(chunks);
      if (zip.length === 0) throw new RemoteFetchError(502, `plugin zip url returned an empty body: ${url.href}`);
      // Report origin+path only: a signed download URL's query may carry a token.
      return { zip, finalUrl: `${url.origin}${url.pathname}` };
    }
  } finally {
    clearTimeout(timer);
  }
}

/** GitHub owner/repo (+ optional ref) -> archive zip URL, or undefined. */
function githubArchiveUrl(repository: string, ref: string): string | undefined {
  let owner = '';
  let repo = '';
  const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository);
  const ssh = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(repository);
  if (shorthand) {
    [, owner, repo] = shorthand as unknown as [string, string, string];
  } else if (ssh) {
    [, owner, repo] = ssh as unknown as [string, string, string];
  } else {
    let url: URL;
    try {
      url = new URL(repository);
    } catch {
      return undefined;
    }
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return undefined;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return undefined;
    [owner, repo] = parts as [string, string];
    repo = repo.replace(/\.git$/, '');
    // A /tree/<ref> page URL names the branch/tag to archive.
    if (!ref && parts[2] === 'tree' && parts.length > 3) ref = parts.slice(3).join('/');
    else if (parts.length > 2 && parts[2] !== 'tree') return undefined;
  }
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return undefined;
  if (ref) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || ref.includes('..') || ref.endsWith('/')) return undefined;
    const encoded = ref.split('/').map((part) => encodeURIComponent(part)).join('/');
    // Branch archive; a tag with the same name resolves via refs/tags on
    // GitHub's side only when the branch does not exist is NOT guaranteed,
    // so the ref is documented as a branch name.
    return `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/${encoded}`;
  }
  return `https://github.com/${owner}/${repo}/archive/HEAD.zip`;
}

type RemoteSource = { zipUrl: string; method: 'url' | 'github' };

/**
 * Resolve an install/validate/update request body to one https zip URL.
 * Accepts `download_url`, `repository` (GitHub shorthand/page/ssh form,
 * optional `ref` branch), or `url` (direct zip, or a GitHub repo page).
 * A non-empty `proxy` is refused: silently ignoring it would fetch from
 * a different origin than the operator asked for.
 */
function remoteSourceOf(body: Rec, kind: 'url' | 'github'): RemoteSource | Result {
  if (str(body['proxy'])) {
    return err(400, 'proxy is not supported for plugin install; the zip is fetched directly over https');
  }
  const downloadUrl = str(body['download_url']);
  if (downloadUrl) return { zipUrl: downloadUrl, method: kind };
  const repository = str(body['repository']);
  if (repository) {
    const archive = githubArchiveUrl(repository, str(body['ref']));
    if (!archive) {
      return err(400, `unsupported repository locator: ${repository} `
        + '(expected GitHub owner/repo, an https://github.com/owner/repo page, or a direct https zip url)');
    }
    return { zipUrl: archive, method: 'github' };
  }
  const url = str(body['url']);
  if (url) {
    const archive = githubArchiveUrl(url, str(body['ref']));
    if (archive) return { zipUrl: archive, method: 'github' };
    return { zipUrl: url, method: kind };
  }
  return err(400, 'url, download_url, or repository (GitHub owner/repo) is required');
}

async function fetchRemoteZip(
  deps: PluginsDeps,
  body: Rec,
  kind: 'url' | 'github',
): Promise<{ zip: Buffer; finalUrl: string; method: 'url' | 'github' } | Result> {
  const source = remoteSourceOf(body, kind);
  if (!('zipUrl' in source)) return source;
  try {
    const { zip, finalUrl } = await fetchPluginZip(deps, source.zipUrl);
    return { zip, finalUrl, method: source.method };
  } catch (error) {
    if (error instanceof RemoteFetchError) return err(error.status, error.message);
    throw error;
  }
}

async function installRemote(ctx: V1Context, kind: 'url' | 'github'): Promise<Result> {
  const deps = depsOf(ctx);
  const fetched = await fetchRemoteZip(deps, bodyOf(ctx), kind);
  if (!('zip' in fetched)) return fetched;
  return installPluginZip(installDepsOf(deps), fetched.zip, {
    sourceUrl: fetched.finalUrl,
    installMethod: fetched.method,
  });
}

/**
 * Git install is serialized so the deny-list read-modify-write below
 * cannot clobber a concurrent git install's disabled-by-default entry.
 */
let gitInstallChain: Promise<unknown> = Promise.resolve();
function withGitInstallLock<T>(work: () => Promise<T>): Promise<T> {
  const run = gitInstallChain.then(work, work);
  gitInstallChain = run.then(() => undefined, () => undefined);
  return run;
}

/** Current persisted deny list, read strictly (errors propagate). */
async function persistedDenyList(store: ConfigDomainStore): Promise<string[]> {
  const system = await store.getSystemConfig();
  const plugins = rec(rec(system['mohobot'])['plugins']);
  return Array.isArray(plugins['deny'])
    ? plugins['deny'].filter((x): x is string => typeof x === 'string')
    : [];
}

/**
 * Controlled git-clone install (plugin-git-install.ts). The deny entry
 * is persisted before the plugin lands, so it is disabled by default
 * across restarts and reloads; without a config store that guarantee
 * cannot be made and the install is refused up front. The live
 * capability, when wired, also marks it denied in running bots.
 */
async function installGit(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const store = configStoreOf(deps);
  if (!store) {
    return err(
      409,
      'git plugin install unavailable: config store (storage) is not wired, so the '
      + 'disabled-by-default deny entry cannot be persisted; use upload, '
      + 'POST /api/v1/plugins/install/url, or POST /api/v1/plugins/install/github instead',
    );
  }
  const principal = (ctx as { principal?: unknown }).principal;
  return withGitInstallLock(async () => {
    const result = await installPluginFromGit(
      { ...installDepsOf(deps), pluginGitInstall: deps.pluginGitInstall ?? deps.opts?.pluginGitInstall },
      bodyOf(ctx),
      {
        ensureDisabled: async (pluginId) => {
          const deny = await persistedDenyList(store);
          if (deny.includes(pluginId)) return async () => undefined;
          await store.updateSystemConfig(
            { mohobot: { plugins: { deny: [...deny, pluginId] } } },
            principal,
          );
          return async () => {
            const current = await persistedDenyList(store);
            await store.updateSystemConfig(
              { mohobot: { plugins: { deny: current.filter((x) => x !== pluginId) } } },
              principal,
            );
          };
        },
      },
    );
    if (result.status >= 400) return result;
    const body = rec(result.body);
    const data = rec(body['data']);
    const pluginId = str(data['plugin_id']);
    const setEnabledCap = setEnabledCapOf(deps);
    let liveDisabled = false;
    let liveError: string | undefined;
    if (setEnabledCap && pluginId) {
      try {
        liveDisabled = await setEnabledCap(pluginId, false);
        if (!liveDisabled) liveError = 'live disable returned false';
      } catch (error) {
        liveError = error instanceof Error ? error.message : String(error);
      }
    }
    return {
      status: result.status,
      body: {
        ...body,
        data: {
          ...data,
          live_disabled: liveDisabled,
          ...(liveError ? { live_disable_error: liveError } : {}),
        },
      },
    };
  });
}

async function validateRepo(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const fetched = await fetchRemoteZip(deps, bodyOf(ctx), 'url');
  if (!('zip' in fetched)) return fetched;
  const inspected = await inspectPluginZip(installDepsOf(deps), fetched.zip);
  if (inspected.status !== 200) return inspected;
  const body = rec(inspected.body);
  return ok(
    { ...rec(body['data']), source_url: fetched.finalUrl, install_method: fetched.method },
    str(body['message']),
  );
}

/**
 * Update an installed plugin from an explicit remote zip: same manifest
 * id, strictly newer version, live unload first when activated. There is
 * no market to discover updates from, so a missing source is a 409 that
 * names the two real paths (zip URL here, or re-upload with update=true).
 */
async function updatePlugin(ctx: V1Context, id: string): Promise<Result> {
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  const deps = depsOf(ctx);
  const plugin = await findPlugin(deps, id);
  if (!plugin) return err(404, 'plugin not found');
  const onDisk = await diskPluginFor(deps, id);
  if (!onDisk) {
    return err(409, `cannot update plugin '${id}': it has no on-disk plugin directory (live state only)`);
  }
  if (onDisk.source === 'bundled') {
    return err(409, `cannot update plugin '${id}': ${BUNDLED}`);
  }
  const body = bodyOf(ctx);
  // No explicit locator: consume the source bound via
  // POST /plugins/{id}/source (`update_source` in the receipt), else
  // the `source_url` a remote install recorded. This fetch + version
  // comparison is the consumer that makes binding a source real state
  // instead of a stored-but-never-read market record.
  const boundSource = str(onDisk.receipt?.['update_source']);
  const receiptSource = str(onDisk.receipt?.['source_url']);
  let fetchBody = body;
  let sourceOrigin: 'explicit' | 'bound-source' | 'install-receipt' = 'explicit';
  if (!str(body['url']) && !str(body['download_url']) && !str(body['repository'])) {
    const stored = boundSource || receiptSource;
    if (!stored) {
      return err(409, `no update source for plugin '${id}': MohoBot has no plugin market to fetch updates from, `
        + 'and no update source is bound. Pass url/download_url (https zip) or repository (GitHub owner/repo) '
        + 'with a newer version, bind one first via POST /api/v1/plugins/{plugin_id}/source, '
        + 'or re-upload the zip with update=true');
    }
    fetchBody = { url: stored };
    sourceOrigin = boundSource ? 'bound-source' : 'install-receipt';
  }
  const currentVersion = str(onDisk.manifest['version']) || '0.0.0';
  const fetched = await fetchRemoteZip(deps, fetchBody, 'url');
  if (!('zip' in fetched)) return fetched;

  // Validate identity + version before touching the live plugin.
  const inspected = await inspectPluginZip(installDepsOf(deps), fetched.zip);
  if (inspected.status !== 200) return inspected;
  const info = rec(rec(inspected.body)['data']);
  if (str(info['plugin_id']) !== id) {
    return err(400, `update package is for plugin '${str(info['plugin_id'])}', not '${id}'; refusing to replace a different plugin`);
  }
  if (comparePluginVersions(str(info['version']), currentVersion) <= 0) {
    return err(409, `update version ${str(info['version'])} is not newer than the installed version ${currentVersion} of plugin '${id}'`);
  }

  const wasActivated = plugin.activated;
  if (wasActivated) {
    const unloadCap = unloadCapOf(deps);
    if (!unloadCap) {
      return err(409, `plugin '${id}' is loaded and no live unload capability is wired; `
        + 'disable it or restart the bot/process before updating');
    }
    try {
      await unloadCap(id);
    } catch (error) {
      return err(502, `failed to unload plugin '${id}' before update: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const replaced = await installPluginZip(installDepsOf(deps), fetched.zip, {
    sourceUrl: fetched.finalUrl,
    installMethod: fetched.method,
    // A bound update source survives the receipt rewrite so the next
    // locator-less update consumes it again.
    ...(boundSource ? { updateSource: boundSource } : {}),
    replace: { pluginId: id, currentVersion },
  });
  if (replaced.status !== 200) return replaced;

  // Reload the new version when it was live and a capability exists;
  // report the true state either way.
  let loaded = false;
  let reloadError: string | undefined;
  if (wasActivated && reloadCapOf(deps)) {
    const outcome = await reloadPluginEverywhere(deps, id);
    loaded = outcome.reloadedBots.length > 0 && outcome.failures.length === 0;
    if (!loaded) {
      reloadError = outcome.unavailable
        ?? outcome.failures.map((f) => `${f.bot_id} (${f.error})`).join(', ');
    }
  }
  const data = {
    ...rec(rec(replaced.body)['data']),
    update_source_origin: sourceOrigin,
    ...(sourceOrigin !== 'explicit' ? { update_source: boundSource || receiptSource } : {}),
    loaded,
    restart_required: !loaded,
    requires_restart: !loaded,
    ...(reloadError ? { reload_error: reloadError } : {}),
  };
  return ok(
    data,
    loaded
      ? `plugin '${id}' updated ${currentVersion} -> ${str(info['version'])} and reloaded`
      : `plugin '${id}' updated ${currentVersion} -> ${str(info['version'])} but NOT loaded; `
        + 'restart the bot/process, or reload/enable it via the plugins API, to load the new version',
  );
}

async function updatePluginsBatch(ctx: V1Context): Promise<Result> {
  const body = bodyOf(ctx);
  const ids = Array.isArray(body['plugin_ids'])
    ? body['plugin_ids'].filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    : [];
  const single = str(body['plugin_id']) || (ids.length === 1 ? ids[0]! : '');
  if (!single) {
    if (ids.length > 1) {
      return err(409, 'batch update of multiple plugins is not supported: there is no market to fetch '
        + 'updates from, and each update needs its own explicit zip source and confirmation; '
        + 'update one plugin at a time');
    }
    return err(400, 'plugin_id is required');
  }
  return updatePlugin(ctx, single);
}

/**
 * Bind (or, with `registry_url: null`, unbind) the update source of one
 * installed plugin. AstrBot's shape is
 * `{ install_method?, registry_url?, market_plugin_id? }`; MohoBot has
 * no market, so `registry_url` must itself be a fetchable locator — an
 * https zip URL or a GitHub repository (page/shorthand/ssh form) —
 * and `market_plugin_id` alone binds nothing (400, not fake state).
 * `url`/`download_url`/`repository` (+`ref`) are accepted aliases, as
 * on install/update. The locator is shape-validated here (https, no
 * credentials, no query/fragment that could carry a signed token,
 * default port) and persisted as `update_source` (+ `source_url`) in
 * the install receipt; reachability and version are only checked when
 * update consumes it, and the response says `verified: false`.
 * Bundled plugins stay 409: they update through the repository.
 */
async function bindPluginSource(ctx: V1Context, id: string): Promise<Result> {
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  const deps = depsOf(ctx);
  const plugin = await findPlugin(deps, id);
  if (!plugin) return err(404, 'plugin not found');
  const onDisk = await diskPluginFor(deps, id);
  if (!onDisk) {
    return err(409, `cannot bind an update source for plugin '${id}': it has no on-disk plugin directory (live state only)`);
  }
  if (onDisk.source === 'bundled') {
    return err(409, `cannot bind an update source for plugin '${id}': ${BUNDLED}`);
  }
  const installRoot = installRootOf(deps);
  if (path.dirname(path.resolve(onDisk.dir)) !== path.resolve(installRoot)) {
    return err(409, `cannot bind an update source for plugin '${id}': installed directory is outside the install root`);
  }
  let stat;
  try {
    stat = await fs.lstat(onDisk.dir);
  } catch {
    return err(404, 'plugin not found');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return err(409, `cannot bind an update source for plugin '${id}': installed path is not a real directory; refusing to write the receipt`);
  }

  const body = bodyOf(ctx);
  if (str(body['proxy'])) {
    return err(400, 'proxy is not supported for plugin sources; the update zip is fetched directly over https');
  }
  const locator = str(body['registry_url']) || str(body['url'])
    || str(body['download_url']) || str(body['repository']);
  const receipt: Rec = { ...(onDisk.receipt ?? { plugin_id: id, install_method: 'upload' }) };
  const previous = str(receipt['update_source']);

  const writeReceipt = async (): Promise<void> => {
    const target = path.join(onDisk.dir, '.mohobot-install.json');
    const tmp = path.join(onDisk.dir, `.mohobot-install.json.tmp-${process.pid}`);
    await fs.writeFile(tmp, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o644 });
    await fs.rename(tmp, target);
  };

  if (!locator) {
    if (body['registry_url'] === null || body['url'] === null || body['update_source'] === null) {
      delete receipt['update_source'];
      // Clear the receipt fallback too, so unbind really means
      // locator-less update has no stored source left to consume.
      receipt['source_url'] = null;
      receipt['source_bound_at'] = null;
      await writeReceipt();
      return ok(
        { plugin_id: id, bound: false, was_bound: Boolean(previous), source_url: null, update_source: null },
        previous
          ? `update source unbound for plugin '${id}'; locator-less updates will 409 until a source is bound again`
          : `plugin '${id}' had no bound update source; nothing to unbind`,
      );
    }
    return err(400, 'registry_url (https zip URL or GitHub repository) is required to bind an update source; '
      + 'market_plugin_id/source_id alone bind nothing because MohoBot has no plugin market. '
      + 'Pass registry_url: null to unbind');
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(locator)) {
    return err(400, 'update source locator must not contain credentials');
  }
  if (locator.includes('?') || locator.includes('#')) {
    return err(400, 'update source locator must not contain a query string or fragment '
      + '(signed URLs expire and may carry tokens); bind the stable https zip URL or GitHub repository instead');
  }
  const source = remoteSourceOf(
    { url: str(body['registry_url']) || str(body['url']), download_url: str(body['download_url']), repository: str(body['repository']), ref: str(body['ref']) },
    'url',
  );
  if (!('zipUrl' in source)) return source;
  try {
    parseHttpsZipUrl(source.zipUrl);
  } catch (error) {
    if (error instanceof RemoteFetchError) return err(error.status, error.message);
    throw error;
  }

  receipt['update_source'] = locator;
  receipt['source_url'] = locator;
  receipt['source_bound_at'] = new Date().toISOString();
  await writeReceipt();
  return ok(
    {
      plugin_id: id,
      bound: true,
      source_url: locator,
      update_source: locator,
      source_kind: source.method,
      install_source: {
        install_method: str(receipt['install_method']) || 'upload',
        source_url: locator,
        update_source: locator,
      },
      consumed_by: 'POST /api/v1/plugins/{plugin_id}/update without an explicit url/download_url/repository',
      verified: false,
    },
    `update source bound for plugin '${id}': ${locator}. The locator shape was validated only; `
      + 'reachability and version are checked when update fetches it through the SSRF-guarded pipeline',
  );
}

// ---------------------------------------------------------------------------
// Version-support check
// ---------------------------------------------------------------------------

async function currentMohobotVersion(deps: PluginsDeps): Promise<string> {
  const override = deps.mohobotVersion ?? deps.opts?.mohobotVersion;
  if (override) return override;
  try {
    const raw = await fs.readFile(path.join(rootDirOf(deps), 'package.json'), 'utf8');
    const version = str(rec(JSON.parse(raw))['version']);
    if (version) return version;
  } catch { /* fall through */ }
  return '0.0.0';
}

/**
 * Judge a version constraint (`>=1.0,<2`, `~=1.2`, `^1.2.3`, `==1.2`,
 * bare `1.2.3`, comma/space = AND) against a concrete version.
 * Returns undefined for an unparseable constraint.
 */
function satisfiesConstraint(version: string, constraint: string): boolean | undefined {
  const tokens = constraint.split(',').flatMap((part) => part.trim().split(/\s+/)).filter(Boolean);
  if (tokens.length === 0) return undefined;
  // Re-join an operator separated from its version by a space (">= 1.2").
  const comparators: string[] = [];
  for (const token of tokens) {
    if (/^(>=|<=|==|!=|~=|>|<|=|\^|~)$/.test(token)) comparators.push(token);
    else if (comparators.length > 0 && /^(>=|<=|==|!=|~=|>|<|=|\^|~)$/.test(comparators[comparators.length - 1]!)) {
      comparators[comparators.length - 1] += token;
    } else comparators.push(token);
  }
  for (const comparator of comparators) {
    const match = /^(>=|<=|==|!=|~=|>|<|=|\^|~)?(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)$/.exec(comparator);
    if (!match) return undefined;
    const op = match[1] ?? '==';
    const target = match[2]!;
    const parts = target.split('-')[0]!.split('.').map((n) => Number(n));
    const padded = [...parts, 0, 0, 0].slice(0, 3).join('.') + (target.includes('-') ? `-${target.split('-').slice(1).join('-')}` : '');
    const cmp = comparePluginVersions(version, padded);
    // Upper bound for partial equality / ~= / ^ / ~ ranges.
    const bump = (index: number): string => {
      const core = [...parts, 0, 0, 0].slice(0, 3);
      core[index] = core[index]! + 1;
      for (let i = index + 1; i < 3; i += 1) core[i] = 0;
      return core.join('.');
    };
    let satisfied: boolean;
    switch (op) {
      case '>=': satisfied = cmp >= 0; break;
      case '<=': satisfied = cmp <= 0; break;
      case '>': satisfied = cmp > 0; break;
      case '<': satisfied = cmp < 0; break;
      case '==':
      case '=':
        satisfied = parts.length >= 3
          ? cmp === 0
          : cmp >= 0 && comparePluginVersions(version, bump(parts.length - 1)) < 0;
        break;
      case '!=':
        satisfied = parts.length >= 3
          ? cmp !== 0
          : !(cmp >= 0 && comparePluginVersions(version, bump(parts.length - 1)) < 0);
        break;
      case '~=': // PEP 440 compatible release: ~=1.2 -> >=1.2.0,<2.0.0; ~=1.2.3 -> <1.3.0
        satisfied = cmp >= 0 && comparePluginVersions(version, bump(Math.max(parts.length - 2, 0))) < 0;
        break;
      case '^':
        satisfied = cmp >= 0 && comparePluginVersions(version, bump(parts[0]! > 0 ? 0 : 1)) < 0;
        break;
      case '~':
        satisfied = cmp >= 0 && comparePluginVersions(version, bump(parts.length === 1 ? 0 : 1)) < 0;
        break;
      default:
        return undefined;
    }
    if (!satisfied) return false;
  }
  return true;
}

async function checkVersionSupport(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const body = bodyOf(ctx);
  const currentVersion = await currentMohobotVersion(deps);
  const pluginId = str(body['plugin_id']);
  let constraint = str(body['mohobot_version']) || str(body['astrbot_version'])
    || str(body['version_constraint']) || str(body['constraint']);
  let constraintSource = constraint ? 'request' : '';
  let nodeCheck: Rec | undefined;
  if (pluginId) {
    const invalid = pluginIdOrError(pluginId);
    if (invalid) return invalid;
    const onDisk = await diskPluginFor(deps, pluginId);
    if (!onDisk) {
      if (!(await findPlugin(deps, pluginId))) return err(404, 'plugin not found');
    } else {
      const engines = rec(onDisk.manifest['engines']);
      if (!constraint) {
        constraint = str(engines['mohobot']) || str(onDisk.manifest['mohobot_version'])
          || str(onDisk.manifest['astrbot_version']);
        if (constraint) constraintSource = 'manifest';
      }
      const nodeConstraint = str(engines['node']);
      if (nodeConstraint) {
        const nodeVersion = process.version.replace(/^v/, '');
        const nodeSupported = satisfiesConstraint(nodeVersion, nodeConstraint);
        nodeCheck = {
          constraint: nodeConstraint,
          current_version: nodeVersion,
          supported: nodeSupported ?? false,
          ...(nodeSupported === undefined ? { invalid_constraint: true } : {}),
        };
      }
    }
  }
  if (!constraint) {
    if (!pluginId) {
      return err(400, 'astrbot_version/mohobot_version constraint or plugin_id is required');
    }
    return ok({
      supported: nodeCheck ? nodeCheck['supported'] === true : true,
      checked: Boolean(nodeCheck),
      plugin_id: pluginId,
      current_version: currentVersion,
      constraint: null,
      ...(nodeCheck ? { node: nodeCheck } : {}),
    }, `plugin '${pluginId}' declares no MohoBot engine version constraint`);
  }
  const supported = satisfiesConstraint(currentVersion, constraint);
  if (supported === undefined) {
    return ok({
      supported: false,
      checked: true,
      ...(pluginId ? { plugin_id: pluginId } : {}),
      current_version: currentVersion,
      constraint,
      constraint_source: constraintSource,
      invalid_constraint: true,
      ...(nodeCheck ? { node: nodeCheck } : {}),
    }, `invalid version constraint: ${constraint} (use a range like >=1.0,<2)`);
  }
  const overall = supported && (!nodeCheck || nodeCheck['supported'] === true);
  return ok({
    supported: overall,
    checked: true,
    ...(pluginId ? { plugin_id: pluginId } : {}),
    current_version: currentVersion,
    constraint,
    constraint_source: constraintSource,
    ...(nodeCheck ? { node: nodeCheck } : {}),
  }, overall
    ? `MohoBot ${currentVersion} satisfies ${constraint}`
    : `MohoBot ${currentVersion} does not satisfy ${constraint}`);
}

// ---------------------------------------------------------------------------
// Plugin config files (operator-managed attachments under the data dir)
// ---------------------------------------------------------------------------

const CONFIG_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONFIG_FILE_MAX_BYTES = 16 * 1024 * 1024;
const CONFIG_FILE_MAX_COUNT = 64;
/**
 * Text-config extensions the generic files allowlist does not carry.
 * Filename safety still comes from `validateUploadName` (it rejects
 * traversal/control names with 400 before the 415 type check, so a 415
 * here means the name itself was clean); these files are stored, never
 * executed or served by MohoBot.
 */
const CONFIG_TEXT_EXTENSIONS = new Set(['yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'properties', 'xml']);

function configFilesDir(deps: PluginsDeps, pluginId: string, configKey?: string): string {
  const base = path.join(dataDirOf(deps), 'plugin-config-files', pluginId);
  return configKey ? path.join(base, configKey) : base;
}

/** Refuse a symlinked/non-directory config-files path component. */
async function assertRealDir(dir: string): Promise<Result | undefined> {
  try {
    const stat = await fs.lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return err(409, `plugin config-files path is not a real directory; refusing to use it: ${dir}`);
    }
  } catch {
    // Missing is fine; callers create or report empty.
  }
  return undefined;
}

async function configFileTarget(
  ctx: V1Context,
  pluginId: string,
  configKey: string,
): Promise<{ deps: PluginsDeps } | Result> {
  const invalid = pluginIdOrError(pluginId);
  if (invalid) return invalid;
  if (!configKey || !CONFIG_KEY_RE.test(configKey) || configKey === '.' || configKey === '..') {
    return err(400, `invalid config_key: ${configKey || '(missing)'}`);
  }
  const deps = depsOf(ctx);
  if (!(await findPlugin(deps, pluginId))) return err(404, 'plugin not found');
  return { deps };
}

async function listConfigFiles(ctx: V1Context, pluginId: string, configKey: string): Promise<Result> {
  const deps = depsOf(ctx);
  const invalid = pluginIdOrError(pluginId);
  if (invalid) return invalid;
  if (!(await findPlugin(deps, pluginId))) return err(404, 'plugin not found');
  const keys = configKey ? [configKey] : undefined;
  if (configKey && (!CONFIG_KEY_RE.test(configKey) || configKey === '.' || configKey === '..')) {
    return err(400, `invalid config_key: ${configKey}`);
  }
  const pluginDir = configFilesDir(deps, pluginId);
  const badPluginDir = await assertRealDir(pluginDir);
  if (badPluginDir) return badPluginDir;
  let keyNames = keys;
  if (!keyNames) {
    try {
      const entries = await fs.readdir(pluginDir, { withFileTypes: true });
      keyNames = entries.filter((e) => e.isDirectory() && CONFIG_KEY_RE.test(e.name)).map((e) => e.name).sort();
    } catch {
      keyNames = [];
    }
  }
  const files: string[] = [];
  for (const key of keyNames) {
    const dir = configFilesDir(deps, pluginId, key);
    const bad = await assertRealDir(dir);
    if (bad) return bad;
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries.filter((e) => e.isFile()).sort((a, b) => a.name.localeCompare(b.name))) {
        files.push(`${key}/${entry.name}`);
      }
    } catch { /* no files for this key yet */ }
  }
  return ok({ files, plugin_id: pluginId, config_key: configKey || null });
}

interface ConfigMultipartFile {
  name: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

async function uploadConfigFiles(ctx: V1Context, pluginId: string, configKey: string): Promise<Result> {
  const body = rec((ctx as { body?: unknown }).body);
  const fields = rec(body['fields']);
  const id = pluginId || str(fields['plugin_id']) || str(queryOf(ctx)['plugin_id']);
  const key = configKey || str(fields['config_key']) || str(queryOf(ctx)['config_key']);
  const target = await configFileTarget(ctx, id, key);
  if (!('deps' in target)) return target;
  const deps = target.deps;
  const files = (Array.isArray(body['files']) ? body['files'] : []) as ConfigMultipartFile[];
  if (files.length === 0) return err(400, 'multipart file upload required');
  if (files.length > CONFIG_FILE_MAX_COUNT) {
    return err(400, `too many config files in one upload (${files.length} > ${CONFIG_FILE_MAX_COUNT})`);
  }

  // Validate every file before writing any of them.
  const validated: Array<{ filename: string; data: Buffer }> = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data ?? []);
    let filename = '';
    try {
      filename = validateUploadName(file.filename, file.contentType).originalName;
    } catch (error) {
      const ext = str(file.filename).split('.').pop()?.toLowerCase() ?? '';
      if (error instanceof FilesStoreError && error.status === 415 && CONFIG_TEXT_EXTENSIONS.has(ext)) {
        filename = str(file.filename);
      } else {
        errors.push(`${str(file.filename) || '(unnamed)'}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
    }
    if (seen.has(filename.toLowerCase())) {
      errors.push(`${filename}: duplicate filename in one upload`);
      continue;
    }
    seen.add(filename.toLowerCase());
    if (data.length > CONFIG_FILE_MAX_BYTES) {
      errors.push(`${filename}: file is too large (${data.length} > ${CONFIG_FILE_MAX_BYTES} bytes)`);
      continue;
    }
    validated.push({ filename, data });
  }
  if (validated.length === 0) {
    return err(400, `no config files were uploaded: ${errors.join('; ')}`, { uploaded: [], errors });
  }

  const dir = configFilesDir(deps, id, key);
  for (const component of [configFilesDir(deps, id), dir]) {
    const bad = await assertRealDir(component);
    if (bad) return bad;
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o755 });
  for (const component of [configFilesDir(deps, id), dir]) {
    const bad = await assertRealDir(component);
    if (bad) return bad;
  }
  const uploaded: string[] = [];
  for (const { filename, data } of validated) {
    const destination = path.join(dir, filename);
    if (path.dirname(destination) !== dir) {
      errors.push(`${filename}: invalid filename`);
      continue;
    }
    try {
      const existing = await fs.lstat(destination).catch(() => undefined);
      if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
        errors.push(`${filename}: existing path is not a regular file; refusing to overwrite`);
        continue;
      }
      const tmp = path.join(dir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
      await fs.writeFile(tmp, data, { mode: 0o644 });
      await fs.chmod(tmp, 0o644);
      await fs.rename(tmp, destination);
      uploaded.push(`${key}/${filename}`);
    } catch (error) {
      errors.push(`${filename}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (uploaded.length === 0) {
    return err(502, `no config files were uploaded: ${errors.join('; ')}`, { uploaded, errors });
  }
  return ok(
    { uploaded, errors, plugin_id: id, config_key: key },
    `uploaded ${uploaded.length} config file(s) for plugin '${id}'`,
  );
}

async function deleteConfigFile(ctx: V1Context, pluginId: string): Promise<Result> {
  const body = bodyOf(ctx);
  const query = queryOf(ctx);
  const id = pluginId || str(body['plugin_id']) || str(query['plugin_id']);
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  const deps = depsOf(ctx);
  if (!(await findPlugin(deps, id))) return err(404, 'plugin not found');
  // Dashboard sends { path: "<config_key>/<filename>" }; also accept an
  // explicit config_key + filename/path pair.
  let configKey = str(body['config_key']) || str(query['config_key']);
  let filename = str(body['filename']);
  const rawPath = str(body['path']) || str(query['path']);
  if (!filename && rawPath) {
    const slash = rawPath.indexOf('/');
    if (slash > 0 && !configKey) {
      configKey = rawPath.slice(0, slash);
      filename = rawPath.slice(slash + 1);
    } else {
      filename = rawPath;
    }
  }
  if (!configKey || !CONFIG_KEY_RE.test(configKey) || configKey === '.' || configKey === '..') {
    return err(400, `invalid config_key: ${configKey || '(missing)'}`);
  }
  let cleanName = '';
  try {
    cleanName = validateUploadName(filename).originalName;
  } catch (error) {
    const ext = filename.split('.').pop()?.toLowerCase() ?? '';
    if (error instanceof FilesStoreError && error.status === 415 && CONFIG_TEXT_EXTENSIONS.has(ext)
      && filename === path.basename(filename)) {
      cleanName = filename;
    } else {
      return err(400, `invalid config file path: ${rawPath || filename}`);
    }
  }
  const dir = configFilesDir(deps, id, configKey);
  const bad = await assertRealDir(dir);
  if (bad) return bad;
  const destination = path.join(dir, cleanName);
  let stat;
  try {
    stat = await fs.lstat(destination);
  } catch {
    return err(404, 'config file not found');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return err(409, 'config file path is not a regular file; refusing to delete');
  }
  await fs.unlink(destination);
  return ok(
    { deleted: true, plugin_id: id, config_key: configKey, path: `${configKey}/${cleanName}` },
    `deleted config file ${configKey}/${cleanName} for plugin '${id}'`,
  );
}

// ---------------------------------------------------------------------------
// Per-plugin log level (real: persisted + applied live, see header)
// ---------------------------------------------------------------------------

/** Frontend/AstrBot spellings -> pino levels. */
const PLUGIN_LOG_LEVEL_INPUT: Record<string, LogLevel> = {
  TRACE: 'trace', DEBUG: 'debug', INFO: 'info',
  WARNING: 'warn', WARN: 'warn', ERROR: 'error',
  CRITICAL: 'fatal', FATAL: 'fatal',
};

async function updatePluginLogLevel(ctx: V1Context, id: string): Promise<Result> {
  const invalid = pluginIdOrError(id);
  if (invalid) return invalid;
  const deps = depsOf(ctx);
  if (!(await findPlugin(deps, id))) return err(404, 'plugin not found');
  const raw = bodyOf(ctx)['level'];
  let level: LogLevel | null;
  if (raw === null || raw === undefined) {
    level = null;
  } else if (typeof raw === 'string' && PLUGIN_LOG_LEVEL_INPUT[raw.trim().toUpperCase()]) {
    level = PLUGIN_LOG_LEVEL_INPUT[raw.trim().toUpperCase()]!;
  } else {
    return err(400, 'level must be one of DEBUG, INFO, WARNING, ERROR, CRITICAL, or null');
  }
  const store = configStoreOf(deps);
  if (!store) {
    return err(409, 'plugin log level unavailable: config store (storage) is not wired, '
      + 'so the level could not be persisted');
  }
  // Persist first (null = follow global; deep-merge cannot delete keys,
  // so clearing writes an explicit null), then apply to the live logger
  // registry. A persist failure changes nothing at runtime.
  let applied: unknown;
  try {
    const result = await store.updateSystemConfig(
      { mohobot: { plugins: { logLevels: { [id]: level } } } },
      (ctx as { principal?: unknown }).principal,
    );
    applied = result.applied;
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error
      ? Number((error as { status: unknown }).status) || 502
      : 502;
    return err(status, `failed to persist plugin log level: ${error instanceof Error ? error.message : String(error)}`);
  }
  setPluginLogLevel(id, level);
  return ok(
    {
      plugin_id: id,
      log_level: frontendLogLevel(level),
      persisted: true,
      applied_live: true,
      applied,
    },
    level
      ? `plugin '${id}' log level set to ${frontendLogLevel(level)}`
      : `plugin '${id}' log level follows the global level`,
  );
}

const read = { permission: 'plugin.read', risk: 'read', confirmation: false, auth: 'session', transport: 'json' } as const;
const writeImpact = { permission: 'plugins.write', risk: 'impact', confirmation: true, auth: 'session', transport: 'json' } as const;
const writeDangerous = { permission: 'plugins.write', risk: 'dangerous', confirmation: true, auth: 'session', transport: 'json' } as const;

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/plugins', action: 'v1.plugins.list', ...read, status: 'real',
    handler: (ctx: V1Context) => listPlugins(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/by-id', action: 'v1.plugins.get', ...read, status: 'real',
    handler: (ctx: V1Context) => getPlugin(ctx, str(queryOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugins/by-id', action: 'v1.plugins.uninstall', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => uninstallPlugin(ctx, str(queryOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/config', action: 'v1.plugins.config.get', ...read, status: 'real',
    handler: (ctx: V1Context) => getPluginConfig(ctx, str(queryOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/plugins/config', action: 'v1.plugins.config.update', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => updatePluginConfig(ctx, str(bodyOf(ctx)['plugin_id']), bodyOf(ctx)['config']),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/config/schema', action: 'v1.plugins.config.schema', ...read, status: 'real',
    handler: (ctx: V1Context) => getPluginConfigSchema(ctx, str(queryOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/config-files', action: 'v1.plugins.config-files.list', ...read, status: 'real',
    handler: (ctx: V1Context) => listConfigFiles(
      ctx, str(queryOf(ctx)['plugin_id']), str(queryOf(ctx)['config_key']),
    ),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/config-files', action: 'v1.plugins.config-files.upload',
    ...writeImpact, status: 'real', transport: 'multipart',
    handler: (ctx: V1Context) => uploadConfigFiles(
      ctx, str(queryOf(ctx)['plugin_id']), str(queryOf(ctx)['config_key']),
    ),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugins/config-files', action: 'v1.plugins.config-files.delete', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => deleteConfigFile(ctx, str(queryOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/readme', action: 'v1.plugins.readme', ...read, status: 'real',
    handler: (ctx: V1Context) => pluginDocument(ctx, str(queryOf(ctx)['plugin_id']), 'readme'),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/changelog', action: 'v1.plugins.changelog', ...read, status: 'real',
    handler: (ctx: V1Context) => pluginDocument(ctx, str(queryOf(ctx)['plugin_id']), 'changelog'),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/reload', action: 'v1.plugins.reload', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => reloadPlugin(ctx, str(bodyOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/plugins/enabled', action: 'v1.plugins.set-enabled', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => setPluginEnabled(ctx, str(bodyOf(ctx)['plugin_id']), bodyOf(ctx)['enabled']),
  }),
  // Literal segments above must win over {plugin_id} in the framework router.
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/failed', action: 'v1.plugins.failed.list', ...read, status: 'real',
    handler: (ctx: V1Context) => listFailed(ctx),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugins/failed/{plugin_id}', action: 'v1.plugins.failed.uninstall', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => uninstallPlugin(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/failed/{plugin_id}/reload', action: 'v1.plugins.failed.reload', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => reloadPlugin(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/install/github', action: 'v1.plugins.install.github', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => installRemote(ctx, 'github'),
  }),
  // Controlled shallow clone: https-only, SSRF-pinned, isolated git,
  // zip-rule landing, disabled by default (plugin-git-install.ts).
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/install/git', action: 'v1.plugins.install.git', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => installGit(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/install/url', action: 'v1.plugins.install.url', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => installRemote(ctx, 'url'),
  }),
  // Degraded empty set: no MohoBot market/index exists and AstrBot
  // market plugins are Python, so the compatible catalogue is empty.
  // Labelled degraded (not real): there is no market to browse.
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/market', action: 'v1.plugins.market.list', ...read, status: 'degraded',
    handler: async () => ok([], MARKET_EMPTY),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/market/categories', action: 'v1.plugins.market.categories', ...read, status: 'degraded',
    handler: async () => ok([], MARKET_EMPTY),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/update', action: 'v1.plugins.update-batch', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => updatePluginsBatch(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/version-support/check', action: 'v1.plugins.version-support.check', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => checkVersionSupport(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/validate/repo', action: 'v1.plugins.validate-repo', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => validateRepo(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}', action: 'v1.plugins.get-by-path', ...read, status: 'real',
    handler: (ctx: V1Context) => getPlugin(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugins/{plugin_id}', action: 'v1.plugins.uninstall-by-path', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => uninstallPlugin(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/config', action: 'v1.plugins.config.get-by-path', ...read, status: 'real',
    handler: (ctx: V1Context) => getPluginConfig(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/plugins/{plugin_id}/config', action: 'v1.plugins.config.update-by-path', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => updatePluginConfig(ctx, str(paramsOf(ctx)['plugin_id']), bodyOf(ctx)),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/plugins/{plugin_id}/log-level', action: 'v1.plugins.log-level', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => updatePluginLogLevel(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/config/schema', action: 'v1.plugins.config.schema-by-path', ...read, status: 'real',
    handler: (ctx: V1Context) => getPluginConfigSchema(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/config-files/{config_key}', action: 'v1.plugins.config-files.list-by-path', ...read, status: 'real',
    handler: (ctx: V1Context) => listConfigFiles(
      ctx,
      str(paramsOf(ctx)['plugin_id']) || str(queryOf(ctx)['plugin_id']),
      str(paramsOf(ctx)['config_key']) || str(queryOf(ctx)['config_key']),
    ),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/{plugin_id}/config-files/{config_key}', action: 'v1.plugins.config-files.upload-by-path',
    ...writeImpact, status: 'real', transport: 'multipart',
    handler: (ctx: V1Context) => uploadConfigFiles(
      ctx,
      str(paramsOf(ctx)['plugin_id']) || str(queryOf(ctx)['plugin_id']),
      str(paramsOf(ctx)['config_key']) || str(queryOf(ctx)['config_key']),
    ),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugins/{plugin_id}/config-files', action: 'v1.plugins.config-files.delete-by-path', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => deleteConfigFile(
      ctx, str(paramsOf(ctx)['plugin_id']) || str(queryOf(ctx)['plugin_id']),
    ),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/readme', action: 'v1.plugins.readme-by-path', ...read, status: 'real',
    handler: (ctx: V1Context) => pluginDocument(ctx, str(paramsOf(ctx)['plugin_id']), 'readme'),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/changelog', action: 'v1.plugins.changelog-by-path', ...read, status: 'real',
    handler: (ctx: V1Context) => pluginDocument(ctx, str(paramsOf(ctx)['plugin_id']), 'changelog'),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/{plugin_id}/reload', action: 'v1.plugins.reload-by-path', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => reloadPlugin(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  // Real: the bound locator persists in the install receipt and
  // locator-less update consumes it (see bindPluginSource).
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/{plugin_id}/source', action: 'v1.plugins.source.bind', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => bindPluginSource(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/plugins/{plugin_id}/enabled', action: 'v1.plugins.set-enabled-by-path', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => setPluginEnabled(ctx, str(paramsOf(ctx)['plugin_id']), bodyOf(ctx)['enabled']),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/{plugin_id}/update', action: 'v1.plugins.update', ...writeDangerous, status: 'real',
    handler: (ctx: V1Context) => updatePlugin(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  // Degraded empty list (no market/index exists, so no source can be
  // registered or fetched); create/replace stay degraded for the same
  // reason, and delete is an honest 404 against the empty list.
  defineRoute({
    method: 'GET', path: '/api/v1/plugin-sources', action: 'v1.plugin-sources.list', ...read, status: 'degraded',
    handler: async () => ok({ sources: [], degraded: true }, SOURCES_DISABLED),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugin-sources', action: 'v1.plugin-sources.create', ...writeImpact, status: 'degraded',
    handler: async () => err(409, SOURCES_DISABLED),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/plugin-sources', action: 'v1.plugin-sources.replace', ...writeImpact, status: 'degraded',
    handler: async () => err(409, SOURCES_DISABLED),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugin-sources/by-id', action: 'v1.plugin-sources.delete-by-id', ...writeDangerous, status: 'degraded',
    handler: async (ctx: V1Context) => err(404,
      `plugin source not found: ${str(queryOf(ctx)['source_id']) || '(missing source_id)'} `
      + '(the plugin-sources list is always empty). ' + SOURCES_DISABLED),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugin-sources/{source_id}', action: 'v1.plugin-sources.delete', ...writeDangerous, status: 'degraded',
    handler: async (ctx: V1Context) => err(404,
      `plugin source not found: ${str(paramsOf(ctx)['source_id']) || '(empty)'} `
      + '(the plugin-sources list is always empty). ' + SOURCES_DISABLED),
  }),
];
