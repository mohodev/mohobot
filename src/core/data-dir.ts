/**
 * APP_ROOT vs DATA_DIR split (stage 1.5, first cut). See docs/DATA_DIR.md
 * for the full inventory, the seed-on-first-boot design and the list of
 * call sites that have not migrated yet.
 *
 * - APP_ROOT (`rootDir` in existing code, `MOHO_ROOT` env): the code tree.
 *   Treated as read-only at runtime: `src/`, `dist/`, `plugins/`,
 *   `extensions/`, `dashboard/`, `docs/`, `package.json` and the built
 *   dashboard bundle in `webui/` all live here.
 * - DATA_DIR (`MOHO_DATA_DIR` env): every mutable byte. Defaults to
 *   `<APP_ROOT>/data`, which is exactly the historical layout, so an
 *   unset `MOHO_DATA_DIR` changes nothing. On Maritime-style deployments
 *   it is set to the persistent volume (e.g. `/data`).
 * - SEED_DIR (`MOHO_SEED_DIR` env): read-only seed-template source that
 *   `seedDataDir` copies its allowlist from. Defaults to
 *   `<APP_ROOT>/data` (the tracked templates in a source checkout), so
 *   an unset `MOHO_SEED_DIR` changes nothing. The Docker image ships a
 *   single copy at `/app/data-seed` and sets `MOHO_SEED_DIR` to it, so
 *   the templates no longer have to be duplicated into `<APP_ROOT>/data`
 *   just to be found. Same precedence/relative rules as DATA_DIR:
 *   explicit `seedDir` option, then env (blank = unset, relative =
 *   against APP_ROOT), then the default. Like `MOHO_DATA_DIR` it must
 *   be a process env var: seeding happens before `.env*` is read.
 *
 * Resolution precedence for DATA_DIR:
 *   1. an explicit `dataDir` option injected by the host/tests;
 *   2. `MOHO_DATA_DIR` (blank counts as unset; a relative value resolves
 *      against APP_ROOT, never against the process cwd, so the result
 *      does not depend on where the process was launched from);
 *   3. `<APP_ROOT>/data`.
 *
 * Note the deliberate change from the three v1 stores' original inline
 * fallback (`dataDir ?? rootDir/data ?? MOHO_DATA_DIR ?? ...`): the env
 * var now wins over a rootDir-derived default. Previously AdminServer
 * always injected `<rootDir>/data`, so `MOHO_DATA_DIR` could never take
 * effect on the production path. An explicit `dataDir` still wins over
 * the env var.
 */

import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface DataDirOptions {
  /** Explicit data directory. Wins over `MOHO_DATA_DIR`. */
  dataDir?: string;
  /** Explicit seed-template source. Wins over `MOHO_SEED_DIR`. */
  seedDir?: string;
  /** APP_ROOT. Defaults to `MOHO_ROOT`, then the process cwd. */
  rootDir?: string;
  /** Environment to read. Defaults to `process.env` (tests inject). */
  env?: Record<string, string | undefined>;
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** APP_ROOT: explicit option, then `MOHO_ROOT`, then cwd. Always absolute. */
export function resolveAppRoot(opts: { rootDir?: string; env?: Record<string, string | undefined> } = {}): string {
  const env = opts.env ?? process.env;
  return path.resolve(clean(opts.rootDir) ?? clean(env['MOHO_ROOT']) ?? process.cwd());
}

/** DATA_DIR per the precedence documented above. Always absolute. */
export function resolveDataDir(opts: DataDirOptions = {}): string {
  const env = opts.env ?? process.env;
  const rootDir = resolveAppRoot({ rootDir: opts.rootDir, env });
  const explicit = clean(opts.dataDir);
  if (explicit) return path.resolve(rootDir, explicit);
  const fromEnv = clean(env['MOHO_DATA_DIR']);
  if (fromEnv) return path.resolve(rootDir, fromEnv);
  return path.join(rootDir, 'data');
}

/** SEED_DIR: explicit option, then `MOHO_SEED_DIR`, then `<APP_ROOT>/data`. */
export function resolveSeedDir(opts: DataDirOptions = {}): string {
  const env = opts.env ?? process.env;
  const rootDir = resolveAppRoot({ rootDir: opts.rootDir, env });
  const explicit = clean(opts.seedDir) ?? clean(env['MOHO_SEED_DIR']);
  return explicit ? path.resolve(rootDir, explicit) : path.join(rootDir, 'data');
}


/**
 * The built dashboard bundle. This is code, not state: it stays under
 * APP_ROOT (`<APP_ROOT>/webui`, where `dashboard/vite.config.ts` builds
 * it) and must NOT follow DATA_DIR onto the volume, or the console 404s
 * on a fresh volume. `MOHO_WEBUI_DIR` (or an explicit option) exists for
 * images that ship the bundle elsewhere.
 */
/** True when DATA_DIR is the historical in-tree `<APP_ROOT>/data`. */
export function isInTreeDataDir(opts: DataDirOptions = {}): boolean {
  const rootDir = resolveAppRoot({ rootDir: opts.rootDir, env: opts.env });
  return resolveDataDir(opts) === path.join(rootDir, 'data');
}

/**
 * Process log directory. Historically `<APP_ROOT>/logs` (pm2 out/error
 * files), which is NOT under the default DATA_DIR (`<APP_ROOT>/data`).
 * To keep the default layout byte-for-byte identical, the in-tree layout
 * keeps `<APP_ROOT>/logs`; an external DATA_DIR (e.g. Maritime `/data`)
 * moves logs to `<DATA_DIR>/logs` so APP_ROOT can stay read-only.
 */
export function resolveLogsDir(opts: DataDirOptions = {}): string {
  if (isInTreeDataDir(opts)) return path.join(resolveAppRoot({ rootDir: opts.rootDir, env: opts.env }), 'logs');
  return path.join(resolveDataDir(opts), 'logs');
}

/**
 * Secrets directory, same rule as resolveLogsDir: historical
 * `<APP_ROOT>/.secrets` in the default layout, `<DATA_DIR>/.secrets`
 * on an external volume. Callers creating it must use mode 0o700
 * (files inside 0o600); migration must never widen permissions.
 */
export function resolveSecretsDir(opts: DataDirOptions = {}): string {
  if (isInTreeDataDir(opts)) return path.join(resolveAppRoot({ rootDir: opts.rootDir, env: opts.env }), '.secrets');
  return path.join(resolveDataDir(opts), '.secrets');
}

export function resolveWebuiDir(opts: { webuiDir?: string; rootDir?: string; env?: Record<string, string | undefined> } = {}): string {
  const env = opts.env ?? process.env;
  const rootDir = resolveAppRoot({ rootDir: opts.rootDir, env });
  const explicit = clean(opts.webuiDir) ?? clean(env['MOHO_WEBUI_DIR']);
  return explicit ? path.resolve(rootDir, explicit) : path.join(rootDir, 'webui');
}

/**
 * Rebase a config-relative path that points into the historical in-tree
 * `data/` directory onto DATA_DIR: `./data/mohobot.db` becomes
 * `<DATA_DIR>/mohobot.db`. Anything else keeps its old meaning:
 * absolute paths and `:memory:` pass through, other relative paths
 * resolve against APP_ROOT. A `data/../` escape is not rebased (it
 * keeps the historical APP_ROOT resolution) so a config value can never
 * be silently redirected outside DATA_DIR.
 */
export function rebaseDataPath(raw: string, opts: DataDirOptions = {}): string {
  const value = raw.trim();
  if (value === ':memory:' || path.isAbsolute(value)) return value;
  const rootDir = resolveAppRoot({ rootDir: opts.rootDir, env: opts.env });
  const segments = value.split(/[\\/]+/).filter((segment) => segment !== '' && segment !== '.');
  if (segments[0] === 'data' && segments.length > 1 && !segments.includes('..')) {
    return path.join(resolveDataDir(opts), ...segments.slice(1));
  }
  if (segments.length === 1 && segments[0] === 'data') return resolveDataDir(opts);
  return path.resolve(rootDir, value);
}

/* ------------------------------------------------------------------ */
/* Seed-on-first-boot                                                  */
/* ------------------------------------------------------------------ */

/**
 * Bump when the seed manifest or a seeded template changes in a way
 * operators should notice. The version is recorded in the marker file;
 * it never triggers an overwrite (see seedDataDir).
 */
export const SEED_VERSION = 2;

/** Marker written into an external DATA_DIR after seeding. */
export const SEED_MARKER = '.moho-seed.json';

/**
 * Allowlist of tracked files copied from SEED_DIR into DATA_DIR on
 * first boot, as paths relative to the data dir.
 *
 * An allowlist, never a directory walk: in a real deployment the source
 * `<APP_ROOT>/data` also holds runtime state and secrets (`.env.local`,
 * `config.json`, `*.db`, chat logs), and none of that may be copied
 * into a fresh volume. Only files that are tracked in git and needed
 * for a cold boot (or useful as reference examples) are listed.
 *
 * Persona library decision (seed v2, docs/DATA_DIR.md §7): the 14
 * imported `prompts/*.txt` character templates are generic public
 * character prompts with no deployment IDs or secrets, so they seed
 * (fill-missing, user edits win) together with their provenance
 * records `admin/prompt-source*.json` — attribution travels with the
 * prompts. The source repos declare no license, so this does not
 * relicense them; it only copies files already tracked in this repo /
 * baked into the image into the operator's own volume. Deliberately
 * NOT seeded: `prompts/moho-persona-acceptance.local.md` (operator-
 * local acceptance note, `.local` = deployment-private), `.gitkeep`
 * placeholders and `models/*.example.yaml` reference examples.
 */
export const SEED_FILES: readonly string[] = [
  'config/global.yaml',
  'config/bots/main.yaml',
  'config/global.local.example.yaml',
  'provider.yaml',
  'provider.example.yaml',
  'config.example.json',
  '.env.example',
  'characters/moho.md',
  'prompts/moho-system.md',
  'models/free-endpoint-catalog.json',
  // Persona prompt library (generic character templates) + provenance.
  'prompts/V6 图片识别提示词.txt',
  'prompts/乐正绫1.0.txt',
  'prompts/初音未来1.0.txt',
  'prompts/墨清弦1.0.txt',
  'prompts/天依1.0.txt',
  'prompts/天依测试.txt',
  'prompts/心华1.0.txt',
  'prompts/摩柯1.0.txt',
  'prompts/星尘1.0.txt',
  'prompts/海伊1.0.txt',
  'prompts/言和1.0.txt',
  'prompts/诗岸1.0.txt',
  'prompts/赤羽1.0.txt',
  'prompts/龙牙1.0.txt',
  'admin/prompt-source.json',
  'admin/prompt-source-vc.json',
];

export interface SeedResult {
  dataDir: string;
  /** Resolved seed-template source (see resolveSeedDir). */
  seedDir: string;
  /** True when DATA_DIR is the in-tree `<APP_ROOT>/data`. */
  inTree: boolean;
  /** Relative paths copied on this run. */
  seeded: string[];
  /** Relative paths that already existed and were left untouched. */
  kept: string[];
  /** Manifest entries whose source file does not exist in APP_ROOT. */
  missing: string[];
  seedVersion: number;
}

interface SeedMarker {
  seedVersion: number;
  seededAt: string;
  files: string[];
}

/**
 * Seed DATA_DIR from the tracked templates in SEED_DIR
 * (`MOHO_SEED_DIR`, default `<APP_ROOT>/data`). Fill-missing only, on
 * every boot:
 *
 * - a file that already exists in DATA_DIR is never overwritten, so
 *   user edits survive upgrades and restarts (copy uses COPYFILE_EXCL,
 *   so even a race with another writer loses safely);
 * - a template added by a newer release appears on the next boot;
 * - a template *changed* by a newer release does not merge into an
 *   existing user file. The marker records the seed version the volume
 *   was last seeded with so support can tell how stale the templates
 *   are; merging is a manual, documented step (docs/DATA_DIR.md);
 * - when SEED_DIR and DATA_DIR are the same directory — the default
 *   in-tree layout, both `<APP_ROOT>/data` — this is a no-op and
 *   writes no marker, keeping the historical layout (and the git
 *   working tree) untouched. An in-tree DATA_DIR with a *distinct*
 *   SEED_DIR (Docker `MOHO_DATA_LINK=0` against the single
 *   `/app/data-seed` copy) does seed fill-missing into `<APP_ROOT>/data`.
 */
export async function seedDataDir(opts: DataDirOptions & { now?: () => Date } = {}): Promise<SeedResult> {
  const rootDir = resolveAppRoot({ rootDir: opts.rootDir, env: opts.env });
  const dataDir = resolveDataDir(opts);
  const seedDir = resolveSeedDir(opts);
  const result: SeedResult = {
    dataDir,
    seedDir,
    inTree: dataDir === path.join(rootDir, 'data'),
    seeded: [],
    kept: [],
    missing: [],
    seedVersion: SEED_VERSION,
  };
  if (seedDir === dataDir) return result;

  const sourceDir = seedDir;
  await fs.mkdir(dataDir, { recursive: true });
  for (const relative of SEED_FILES) {
    const from = path.join(sourceDir, relative);
    const to = path.join(dataDir, relative);
    try {
      await fs.access(from);
    } catch {
      result.missing.push(relative);
      continue;
    }
    await fs.mkdir(path.dirname(to), { recursive: true });
    try {
      await fs.copyFile(from, to, fsConstants.COPYFILE_EXCL);
      result.seeded.push(relative);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') result.kept.push(relative);
      else throw error;
    }
  }

  const markerPath = path.join(dataDir, SEED_MARKER);
  let previous: SeedMarker | undefined;
  try {
    previous = JSON.parse(await fs.readFile(markerPath, 'utf8')) as SeedMarker;
  } catch {
    previous = undefined;
  }
  const files = [...new Set([...(previous?.files ?? []), ...result.seeded, ...result.kept])].sort();
  const marker: SeedMarker = {
    seedVersion: SEED_VERSION,
    seededAt: (opts.now?.() ?? new Date()).toISOString(),
    files,
  };
  await fs.writeFile(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  return result;
}
