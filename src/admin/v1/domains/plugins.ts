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
 *   Update, market, remote install (github/git/url), repo validation,
 *   source binding and plugin sources are castrated/degraded: MohoBot
 *   has no plugin market. Market/source reads return shape-correct
 *   empty states; writes return explicit 409.
 * - Per-plugin log level has no backend consumer: 409 degraded.
 * - Config-file items do not exist in MohoBot plugin config (no `file`
 *   type is ever generated): listing is a real empty list, upload/delete
 *   are 409 degraded.
 *
 * Handler contract (frozen): return `{ status, body }` where body already
 * carries the AstrBot envelope `{ status:'ok', message?, data }` /
 * `{ status:'error', message, data }`; the framework must not re-wrap.
 * List data is a bare array and detail/config/readme data are bare objects,
 * matching what the dashboard actually consumes (`res.data.data`).
 */
import fs from 'node:fs/promises';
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
import { listPluginViews } from './plugin-install.js';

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
}

async function globalPluginsConfig(deps: PluginsDeps): Promise<GlobalPluginsConfig> {
  const fallback: GlobalPluginsConfig = { enabled: true, deny: [], allow: [] };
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
    };
  } catch {
    return fallback;
  }
}

interface DiskPlugin {
  id: string;
  dir: string;
  manifest: Rec;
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
    out.push({ id: entry.name, dir: pluginDir, manifest, manifestError, hasManifest, source });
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
      log_level: null,
      repo: '',
      marketplace_name: id,
      online_version: '',
      has_update: false,
      updates_enabled: false,
      install_source: {
        install_method: source === 'installed' ? 'upload' : source === 'bundled' ? 'bundled' : 'unknown',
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
  return ok({
    metadata: configMetadata(id, config),
    config: structuredClone(config),
    i18n: {},
    log_level: null,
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

const MARKET_DISABLED =
  'MohoBot has no plugin market or remote plugin installation; plugins are bundled with the repository';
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

async function degradedWrite(ctx: V1Context, id: string | undefined, message: string): Promise<Result> {
  if (id !== undefined) {
    const invalid = pluginIdOrError(id);
    if (invalid) return invalid;
    const plugin = await findPlugin(depsOf(ctx), id);
    if (!plugin) return err(404, 'plugin not found');
  }
  return err(409, message);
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
    handler: async (ctx: V1Context) => {
      const id = str(queryOf(ctx)['plugin_id']);
      const invalid = pluginIdOrError(id);
      if (invalid) return invalid;
      if (!(await findPlugin(depsOf(ctx), id))) return err(404, 'plugin not found');
      // MohoBot plugin config has no file-typed items, so this is a real
      // empty list, not a stub.
      return ok([]);
    },
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/config-files', action: 'v1.plugins.config-files.upload',
    ...writeImpact, status: 'degraded', transport: 'multipart',
    handler: async () => err(409, 'MohoBot plugin config has no file-typed items; config file upload is not supported'),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugins/config-files', action: 'v1.plugins.config-files.delete', ...writeDangerous, status: 'degraded',
    handler: async () => err(409, 'MohoBot plugin config has no file-typed items; there are no config files to delete'),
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
    method: 'POST', path: '/api/v1/plugins/install/github', action: 'v1.plugins.install.github', ...writeDangerous, status: 'degraded',
    handler: async () => err(409, MARKET_DISABLED),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/install/git', action: 'v1.plugins.install.git', ...writeDangerous, status: 'degraded',
    handler: async () => err(409, MARKET_DISABLED),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/install/url', action: 'v1.plugins.install.url', ...writeDangerous, status: 'degraded',
    handler: async () => err(409, MARKET_DISABLED),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/market', action: 'v1.plugins.market.list', ...read, status: 'degraded',
    handler: async () => ok([], MARKET_DISABLED),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/market/categories', action: 'v1.plugins.market.categories', ...read, status: 'degraded',
    handler: async () => ok([], MARKET_DISABLED),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/update', action: 'v1.plugins.update-batch', ...writeDangerous, status: 'degraded',
    handler: async () => err(409, BUNDLED),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/version-support/check', action: 'v1.plugins.version-support.check', ...writeImpact, status: 'degraded',
    handler: async () => err(409, 'MohoBot has no AstrBot version-constraint concept for bundled plugins'),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/validate/repo', action: 'v1.plugins.validate-repo', ...writeImpact, status: 'degraded',
    handler: async () => err(409, MARKET_DISABLED),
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
    method: 'PUT', path: '/api/v1/plugins/{plugin_id}/log-level', action: 'v1.plugins.log-level', ...writeImpact, status: 'degraded',
    handler: (ctx: V1Context) => degradedWrite(
      ctx,
      str(paramsOf(ctx)['plugin_id']),
      'per-plugin log level is not supported by the MohoBot backend (only the global logLevel)',
    ),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/config/schema', action: 'v1.plugins.config.schema-by-path', ...read, status: 'real',
    handler: (ctx: V1Context) => getPluginConfigSchema(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/config-files/{config_key}', action: 'v1.plugins.config-files.list-by-path', ...read, status: 'real',
    handler: async (ctx: V1Context) => {
      const id = str(paramsOf(ctx)['plugin_id']);
      const invalid = pluginIdOrError(id);
      if (invalid) return invalid;
      if (!(await findPlugin(depsOf(ctx), id))) return err(404, 'plugin not found');
      return ok([]);
    },
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/{plugin_id}/config-files/{config_key}', action: 'v1.plugins.config-files.upload-by-path',
    ...writeImpact, status: 'degraded', transport: 'multipart',
    handler: async () => err(409, 'MohoBot plugin config has no file-typed items; config file upload is not supported'),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugins/{plugin_id}/config-files', action: 'v1.plugins.config-files.delete-by-path', ...writeDangerous, status: 'degraded',
    handler: async () => err(409, 'MohoBot plugin config has no file-typed items; there are no config files to delete'),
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
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/{plugin_id}/source', action: 'v1.plugins.source.bind', ...writeImpact, status: 'degraded',
    handler: (ctx: V1Context) => degradedWrite(ctx, str(paramsOf(ctx)['plugin_id']), MARKET_DISABLED),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/plugins/{plugin_id}/enabled', action: 'v1.plugins.set-enabled-by-path', ...writeImpact, status: 'real',
    handler: (ctx: V1Context) => setPluginEnabled(ctx, str(paramsOf(ctx)['plugin_id']), bodyOf(ctx)['enabled']),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/{plugin_id}/update', action: 'v1.plugins.update', ...writeDangerous, status: 'degraded',
    handler: (ctx: V1Context) => degradedWrite(ctx, str(paramsOf(ctx)['plugin_id']), BUNDLED),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugin-sources', action: 'v1.plugin-sources.list', ...read, status: 'degraded',
    handler: async () => ok({ sources: [] }, MARKET_DISABLED),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugin-sources', action: 'v1.plugin-sources.create', ...writeImpact, status: 'degraded',
    handler: async () => err(409, MARKET_DISABLED),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/plugin-sources', action: 'v1.plugin-sources.replace', ...writeImpact, status: 'degraded',
    handler: async () => err(409, MARKET_DISABLED),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugin-sources/by-id', action: 'v1.plugin-sources.delete-by-id', ...writeDangerous, status: 'degraded',
    handler: async () => err(409, MARKET_DISABLED),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugin-sources/{source_id}', action: 'v1.plugin-sources.delete', ...writeDangerous, status: 'degraded',
    handler: async () => err(409, MARKET_DISABLED),
  }),
];
