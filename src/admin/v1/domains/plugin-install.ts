/**
 * AstrBot plugin upload install + plugin views/pages/extensions surface
 * (second wave, package 22). Companion to `plugins.ts`, which deliberately
 * does not register these routes.
 *
 * SECURITY MODEL — plugin upload is an arbitrary-code-execution surface:
 * - `POST /api/v1/plugins/install/upload` is `dangerous` + confirmation +
 *   `plugins.write` (framework chain: session -> permission -> confirmation
 *   nonce bound to the exact multipart bytes -> audit). This handler adds
 *   no bypass and never executes, imports, or spawns anything from the zip
 *   (no `npm install`, no lifecycle scripts, no entry-point evaluation).
 * - The zip is parsed in-house (no new dependency) from the central
 *   directory with hard limits, and every entry is rejected — never
 *   sanitized into acceptance — when it has a traversing/absolute/drive/
 *   backslash path, is a symlink or any non-regular file, is encrypted,
 *   uses an unsupported method, duplicates another entry, or blows the
 *   entry-count / per-file / total-uncompressed / compression-ratio caps
 *   (zip-bomb defence; inflation itself is output-capped via zlib).
 *   CRC-32 and declared sizes are verified against the inflated bytes.
 * - `plugin.json` must sit at the zip root or inside a single top-level
 *   wrapper directory. Required manifest fields follow the real loader
 *   contract (`src/plugins/types.ts` PluginManifest): `name` (the plugin
 *   id, strict charset, not a reserved route segment, not colliding with
 *   a bundled/loaded/already-installed plugin) and `version`; `main`
 *   (default `index.ts`) must exist inside the zip and stay inside the
 *   plugin directory, mirroring PluginManager's entry containment check.
 * - Files land in a controlled directory, `<dataDir>/plugins-installed/
 *   <id>/`, extracted to a staging sibling and atomically renamed into
 *   place. The bundled `plugins/` tree is never written or overwritten,
 *   and an existing install is never replaced (409; no silent update).
 *   Extracted modes are forced to 0644/0755 regardless of zip metadata.
 * - The same landing core backs the plugins domain's remote URL/GitHub
 *   archive install, its controlled git-clone install (a validated file
 *   tree via `readPluginTree`/`installPluginTree`, same manifest/limits/
 *   conflict rules, landed disabled-by-default by the caller), and its
 *   update-by-replacement flow
 *   (same id, strictly newer version, staging + backup rename); the
 *   upload route additionally accepts `update=true` as a multipart field
 *   for re-upload overwrite. `inspectPluginZip` validates a package
 *   (manifest + conflicts) without writing anything.
 * - Install does NOT load the plugin. The response says so explicitly
 *   (`loaded: false`, `restart_required: true`): the code only runs
 *   after an operator restart, or a reload/enable through the plugins
 *   domain (see wiring note below), at which point it runs with the
 *   full in-process PluginContext privileges of any bundled plugin.
 *
 * LOADER WIRING: PluginManager scans the bundled directory
 * (`mohobot.plugins.dir`, default `./plugins`, or `dist/plugins` when
 * MOHO_COMPILED=1) first and `<dataDir>/plugins-installed` second.
 * Bundled ids win conflicts (an installed copy is ignored with a
 * warning, even if the bundled one is denied/disabled — install also
 * rejects collisions up front), and the allow/deny lists plus manifest
 * `enabled: false` apply to installed plugins exactly as to bundled
 * ones. So an uploaded plugin loads at the next bot start, or
 * immediately via the plugins domain reload/enable endpoints; install
 * itself still executes nothing. A `.ts`/`.mts` entry loads directly
 * under the tsx dev runtime; the compiled runtime resolves only a
 * compiled `.js`/`.mjs` sibling shipped in the zip and otherwise
 * fails the load with that reason (install never builds). The install
 * response surfaces these facts as warnings instead of pretending the
 * plugin is already live.
 *
 * VIEWS/PAGES: moa plugins have no page registry, but a plugin may
 * ship static pages as `pages/<view>/index.html` (or `views/<view>/…`)
 * inside its plugin directory (bundled or installed). Listing/entry are
 * real filesystem reads; no plugin code runs. The entry endpoint (session
 * + `plugin.read`) issues a short-lived HMAC token scoped to one
 * plugin+view, and assets are served under `…/views/{view}/_t/{token}/…`.
 * That asset route and `page-bridge-sdk.js` are deliberately
 * `auth: 'public'`: the dashboard loads them as an iframe `src` / script
 * tag, which cannot send the bearer session header — the scoped token
 * (assets) or the non-sensitive static SDK is the credential. Assets are
 * containment-checked by realpath, size-capped, and served with
 * `content-security-policy: sandbox` + `nosniff` so direct navigation
 * cannot become script execution in the dashboard origin; the dashboard
 * iframe additionally sandboxes without `allow-same-origin`.
 * Token secret: `deps.pluginViewSecret` when the host injects one,
 * otherwise an ephemeral per-process secret (tokens die on restart and
 * are re-issued when the page is reopened).
 *
 * EXTENSIONS: plugins register HTTP routes via
 * `ctx.registerHttpRoute(route, handler, { methods })` (AstrBot
 * `register_web_api` parity) and `/api/v1/plugins/extensions/
 * {plugin_id}/{route}` dispatches to them through the host-injected
 * `dispatchPluginHttp` capability (fan-out across bots). The framework
 * chain (session -> permission -> confirmation -> audit) runs before
 * dispatch; credential headers are stripped so plugin code never sees
 * the admin session. Unknown plugin/route/method and handler failures
 * are explicit 404/405/500 — never fake data. Bare handler returns are
 * envelope-wrapped, returned envelopes pass through, `Uint8Array`
 * bodies are raw downloads, and async iterables stream as SSE (the
 * plugin-page bridge `subscribeSse` path).
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { resolveDataDir } from '../../../core/data-dir.js';
import type {
  PluginHttpDispatchResult,
  PluginHttpMethod,
  PluginHttpRequest,
} from '../../../plugins/types.js';

export type PluginHttpDispatch = (
  pluginId: string,
  request: Omit<PluginHttpRequest, 'pluginId' | 'params'>,
) => Promise<PluginHttpDispatchResult>;

export interface PluginInstallLimits {
  /** Whole uploaded zip. Transport already caps multipart at 64 MiB. */
  maxArchiveBytes: number;
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  /** Reject entries inflating more than this many times (bomb heuristic). */
  maxCompressionRatio: number;
  maxManifestBytes: number;
}

export const PLUGIN_INSTALL_LIMITS: PluginInstallLimits = {
  maxArchiveBytes: 32 * 1024 * 1024,
  maxEntries: 512,
  maxFileBytes: 16 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxManifestBytes: 64 * 1024,
};

const MAX_ASSET_BYTES = 16 * 1024 * 1024;
const VIEW_TOKEN_TTL_MS = 60 * 60 * 1000;
const RECEIPT_NAME = '.mohobot-install.json';

/** Route literal segments a plugin id must never shadow. */
const RESERVED_PLUGIN_IDS = new Set([
  'by-id', 'config', 'config-files', 'readme', 'changelog', 'reload',
  'enabled', 'failed', 'install', 'market', 'update', 'validate',
  'version-support', 'views', 'pages', 'view', 'page',
  'page-bridge-sdk.js', 'extensions', 'plugin-sources',
]);

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VIEW_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const ENTRY_EXTENSIONS = new Set(['.ts', '.mts', '.js', '.mjs', '.cjs']);

export interface PluginInstallDeps {
  opts?: {
    rootDir?: string;
    dataDir?: string;
    pluginsDir?: string;
    pluginInstallDir?: string;
    pluginViewSecret?: string;
    snapshots?: () => unknown[];
    dispatchPluginHttp?: PluginHttpDispatch;
  };
  rootDir?: string;
  dataDir?: string;
  /** Bundled plugins directory override (conflict checks + views). */
  pluginsDir?: string;
  /** Installed-plugins directory override; default `<dataDir>/plugins-installed`. */
  pluginInstallDir?: string;
  pluginViewSecret?: string;
  pluginInstallLimits?: Partial<PluginInstallLimits>;
  snapshots?: () => unknown[];
  /** Host fan-out to bot plugin managers; absent = extensions unwired. */
  dispatchPluginHttp?: PluginHttpDispatch;
  [key: string]: unknown;
}

type Result = { status: number; body: unknown; headers?: Record<string, string> };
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
function depsOf(ctx: V1Context): PluginInstallDeps {
  return rec((ctx as { deps?: unknown }).deps) as PluginInstallDeps;
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function rootDirOf(deps: PluginInstallDeps): string {
  return deps.opts?.rootDir ?? deps.rootDir ?? process.cwd();
}
function dataDirOf(deps: PluginInstallDeps): string {
  // Same resolution as the loader/plugins domain: explicit deps win,
  // then MOHO_DATA_DIR, then <rootDir>/data.
  return resolveDataDir({ dataDir: deps.dataDir ?? deps.opts?.dataDir, rootDir: rootDirOf(deps) });
}
export function installRootOf(deps: PluginInstallDeps): string {
  const explicit = deps.pluginInstallDir ?? deps.opts?.pluginInstallDir;
  return explicit ? path.resolve(explicit) : path.join(dataDirOf(deps), 'plugins-installed');
}
export function bundledDirsOf(deps: PluginInstallDeps): string[] {
  const root = rootDirOf(deps);
  const dirs: string[] = [];
  const explicit = deps.pluginsDir ?? deps.opts?.pluginsDir;
  if (explicit) dirs.push(path.isAbsolute(explicit) ? explicit : path.join(root, explicit));
  dirs.push(path.join(root, 'plugins'), path.join(root, 'dist', 'plugins'));
  return [...new Set(dirs)];
}
function limitsOf(deps: PluginInstallDeps): PluginInstallLimits {
  return { ...PLUGIN_INSTALL_LIMITS, ...(deps.pluginInstallLimits ?? {}) };
}
export { limitsOf as pluginInstallLimitsOf };

export class InstallError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
function reject(status: number, message: string): never {
  throw new InstallError(status, message);
}

// ---------------------------------------------------------------------------
// Zip parsing (central directory is authoritative; nothing is trusted)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  /** Normalized name (leading "./" stripped); rawName is as stored. */
  name: string;
  rawName: string;
  isDirectory: boolean;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

/** Validate one entry name; returns its segments (directory flag separate). */
function validateEntryName(name: string): string[] {
  if (!name || name.length > 512) reject(400, `invalid plugin package entry name: ${JSON.stringify(name.slice(0, 80))}`);
  if (name.includes('\\')) reject(400, `plugin package entry uses backslash path separators: ${name}`);
  if (/[\0-\x1f\x7f]/.test(name)) reject(400, 'plugin package entry name contains control characters');
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) reject(400, `plugin package entry has an absolute path: ${name}`);
  const isDirectory = name.endsWith('/');
  const segments = (isDirectory ? name.slice(0, -1) : name).split('/');
  if (segments.length > 16) reject(400, `plugin package entry path is too deep: ${name}`);
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      reject(400, `plugin package entry path traverses or is malformed: ${name}`);
    }
    if (segment.length > 255) reject(400, `plugin package entry path segment is too long: ${name}`);
    if (segment === '.git' || segment === '__MACOSX') {
      reject(400, `entry is not allowed in a plugin package: ${name}`);
    }
  }
  return segments;
}

function parseCentralDirectory(zip: Buffer, limits: PluginInstallLimits): { entries: ZipEntry[]; cdOffset: number } {
  if (zip.length < 22) reject(400, 'uploaded file is not a zip archive');
  // End of central directory: scan the tail (comment up to 64 KiB).
  let eocd = -1;
  const scanFloor = Math.max(0, zip.length - 22 - 0xffff);
  for (let i = zip.length - 22; i >= scanFloor; i -= 1) {
    if (zip.readUInt32LE(i) === 0x06054b50 && i + 22 + zip.readUInt16LE(i + 20) === zip.length) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) reject(400, 'uploaded file is not a zip archive (no end of central directory)');
  const disk = zip.readUInt16LE(eocd + 4);
  const cdDisk = zip.readUInt16LE(eocd + 6);
  const entriesThisDisk = zip.readUInt16LE(eocd + 8);
  const entryCount = zip.readUInt16LE(eocd + 10);
  const cdSize = zip.readUInt32LE(eocd + 12);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || entriesThisDisk !== entryCount) {
    reject(400, 'multi-disk zip archives are not supported');
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    reject(400, 'zip64 archives are not supported');
  }
  if (entryCount === 0) reject(400, 'zip archive is empty');
  if (entryCount > limits.maxEntries) {
    reject(413, `zip archive has too many entries (${entryCount} > ${limits.maxEntries})`);
  }
  if (cdOffset > eocd || cdSize > eocd - cdOffset) reject(400, 'zip central directory is out of bounds');

  const entries: ZipEntry[] = [];
  const seenNames = new Set<string>();
  let totalUncompressed = 0;
  let cursor = cdOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > cdOffset + cdSize || zip.readUInt32LE(cursor) !== 0x02014b50) {
      reject(400, 'zip central directory is corrupt');
    }
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const crc = zip.readUInt32LE(cursor + 16);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const externalAttrs = zip.readUInt32LE(cursor + 38);
    const localOffset = zip.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > cdOffset + cdSize) {
      reject(400, 'zip central directory is corrupt');
    }
    const rawName = zip.subarray(nameStart, nameEnd).toString('utf8');
    // Some zip tools prefix every entry with "./"; normalize that one
    // benign form, reject everything else malformed below.
    const name = rawName.replace(/^(\.\/)+/, '');
    cursor = nameEnd + extraLength + commentLength;

    if (flags & 0x0001 || flags & 0x0040) reject(400, `zip entry is encrypted: ${name}`);
    if (method !== 0 && method !== 8) reject(400, `zip entry uses unsupported compression method ${method}: ${name}`);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      reject(400, 'zip64 archives are not supported');
    }
    validateEntryName(name);
    const isDirectory = name.endsWith('/');
    // Unix file type from external attributes; 0 means "unspecified"
    // (e.g. created on Windows) and is judged by the trailing slash only.
    const unixMode = externalAttrs >>> 16;
    const fileType = unixMode & 0o170000;
    if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
      reject(400, `zip entry is not a regular file (symlinks and special files are rejected): ${name}`);
    }
    if (isDirectory && fileType === 0o100000) reject(400, `zip entry type conflicts with its name: ${name}`);
    if (!isDirectory && fileType === 0o040000) reject(400, `zip entry type conflicts with its name: ${name}`);

    const folded = name.toLowerCase();
    if (seenNames.has(folded)) reject(400, `zip archive contains a duplicate entry: ${name}`);
    seenNames.add(folded);

    if (!isDirectory) {
      if (uncompressedSize > limits.maxFileBytes) {
        reject(413, `zip entry is too large when extracted: ${name} (${uncompressedSize} > ${limits.maxFileBytes} bytes)`);
      }
      totalUncompressed += uncompressedSize;
      if (totalUncompressed > limits.maxTotalBytes) {
        reject(413, `zip archive extracts to more than ${limits.maxTotalBytes} bytes (possible zip bomb)`);
      }
      if (
        uncompressedSize > 1024 * 1024
        && compressedSize > 0
        && uncompressedSize > compressedSize * limits.maxCompressionRatio
      ) {
        reject(413, `zip entry compression ratio is implausible (possible zip bomb): ${name}`);
      }
    } else if (uncompressedSize !== 0) {
      reject(400, `zip directory entry carries data: ${name}`);
    }
    if (localOffset >= cdOffset) reject(400, `zip entry data is out of bounds: ${name}`);
    entries.push({ name, rawName, isDirectory, method, crc, compressedSize, uncompressedSize, localOffset });
  }
  if (cursor !== cdOffset + cdSize) reject(400, 'zip central directory size mismatch');

  // A file entry must not also be a directory prefix of another entry.
  const fileNames = new Set(entries.filter((e) => !e.isDirectory).map((e) => e.name.toLowerCase()));
  for (const entry of entries) {
    const segments = entry.name.replace(/\/$/, '').split('/');
    for (let depth = 1; depth < segments.length; depth += 1) {
      if (fileNames.has(segments.slice(0, depth).join('/').toLowerCase())) {
        reject(400, `zip entry conflicts with a file entry of the same path: ${entry.name}`);
      }
    }
  }
  return { entries, cdOffset };
}

function extractEntry(zip: Buffer, entry: ZipEntry, cdFloor: number): Buffer {
  const offset = entry.localOffset;
  if (offset + 30 > zip.length || zip.readUInt32LE(offset) !== 0x04034b50) {
    reject(400, `zip local header is corrupt: ${entry.name}`);
  }
  const localNameLength = zip.readUInt16LE(offset + 26);
  const localExtraLength = zip.readUInt16LE(offset + 28);
  const localName = zip.subarray(offset + 30, offset + 30 + localNameLength).toString('utf8');
  if (localName !== entry.rawName) reject(400, `zip local/central name mismatch: ${entry.name}`);
  const dataStart = offset + 30 + localNameLength + localExtraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > cdFloor || dataEnd > zip.length) reject(400, `zip entry data is out of bounds: ${entry.name}`);
  const compressed = zip.subarray(dataStart, dataEnd);
  let data: Buffer;
  try {
    data = entry.method === 0
      ? Buffer.from(compressed)
      // Output-capped inflation: a lying central directory cannot expand
      // past the declared (already limit-checked) size in memory.
      : inflateRawSync(compressed, { maxOutputLength: Math.max(entry.uncompressedSize, 1) });
  } catch {
    reject(400, `zip entry cannot be decompressed: ${entry.name}`);
  }
  if (data!.length !== entry.uncompressedSize) {
    reject(400, `zip entry extracted size does not match its header: ${entry.name}`);
  }
  if (crc32(data!) !== entry.crc) reject(400, `zip entry CRC mismatch: ${entry.name}`);
  return data!;
}

// ---------------------------------------------------------------------------
// Shared zip extraction / building (skills subsystem reuse)
// ---------------------------------------------------------------------------

export interface ExtractedZipArchive {
  /** Regular files by normalized entry name, fully inflated + CRC-verified. */
  files: Map<string, Buffer>;
  /** Directory entry names (trailing slash stripped). */
  directories: string[];
}

/**
 * Validate + inflate a whole zip archive under caller-supplied limits.
 * This is the exact validator plugin install uses (traversal / absolute /
 * backslash paths, symlinks and special files, duplicates, entry / per-file
 * / total / compression-ratio bomb caps, output-capped inflation, CRC and
 * declared-size verification); the skills store reuses it with tighter
 * limits instead of growing a second zip parser. Throws InstallError.
 */
export function extractZipArchive(zip: Buffer, limits: PluginInstallLimits): ExtractedZipArchive {
  const { entries, cdOffset } = parseCentralDirectory(zip, limits);
  const files = new Map<string, Buffer>();
  const directories: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory) directories.push(entry.name.replace(/\/$/, ''));
    else files.set(entry.name, extractEntry(zip, entry, cdOffset));
  }
  return { files, directories };
}

/** Build a store-method (uncompressed) zip; inverse of extractZipArchive. */
export function buildZipArchive(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, entry.data);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(entry.data.length, 20);
    header.writeUInt32LE(entry.data.length, 24);
    header.writeUInt16LE(nameBuf.length, 28);
    header.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    central.push(header, nameBuf);
    offset += local.length + nameBuf.length + entry.data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

// ---------------------------------------------------------------------------
// Manifest validation
// ---------------------------------------------------------------------------

interface ValidatedManifest {
  id: string;
  version: string;
  main: string;
  manifest: Rec;
  warnings: string[];
}

function validateManifest(raw: Buffer, limits: PluginInstallLimits, fileNames: Set<string>): ValidatedManifest {
  if (raw.length > limits.maxManifestBytes) reject(400, 'plugin.json is too large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    reject(400, 'plugin.json is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    reject(400, 'plugin.json must be a JSON object');
  }
  const manifest = parsed as Rec;
  const warnings: string[] = [];

  const id = str(manifest['name']);
  if (!id) reject(400, 'plugin.json is missing required field: name');
  if (!PLUGIN_ID_RE.test(id)) {
    reject(400, `plugin.json name is not a valid plugin id (lowercase letters, digits, ".", "_", "-"): ${id}`);
  }
  if (RESERVED_PLUGIN_IDS.has(id)) reject(400, `plugin id is reserved: ${id}`);

  const version = str(manifest['version']);
  if (!version) reject(400, 'plugin.json is missing required field: version');
  if (!VERSION_RE.test(version)) reject(400, `plugin.json version is not a valid version: ${version}`);

  for (const field of ['description', 'author', 'display_name'] as const) {
    if (manifest[field] !== undefined && typeof manifest[field] !== 'string') {
      reject(400, `plugin.json field ${field} must be a string`);
    }
  }
  if (manifest['enabled'] !== undefined && typeof manifest['enabled'] !== 'boolean') {
    reject(400, 'plugin.json field enabled must be a boolean');
  }
  if (manifest['priority'] !== undefined
    && (typeof manifest['priority'] !== 'number' || !Number.isFinite(manifest['priority']))) {
    reject(400, 'plugin.json field priority must be a number');
  }
  if (manifest['config'] !== undefined
    && (!manifest['config'] || typeof manifest['config'] !== 'object' || Array.isArray(manifest['config']))) {
    reject(400, 'plugin.json field config must be an object');
  }
  if (manifest['enabled'] === false) {
    warnings.push('manifest sets "enabled": false; the plugin will not load until that is changed in plugin.json');
  }

  const main = (manifest['main'] === undefined ? 'index.ts' : str(manifest['main'])).replace(/^(\.\/)+/, '');
  if (!main) reject(400, 'plugin.json field main must be a non-empty string');
  if (main.includes('\\') || main.startsWith('/') || /^[a-zA-Z]:/.test(main)) {
    reject(400, `plugin.json main must be a relative path inside the plugin: ${main}`);
  }
  const mainSegments = main.split('/');
  if (mainSegments.some((s) => !s || s === '.' || s === '..')) {
    reject(400, `plugin.json main escapes the plugin directory: ${main}`);
  }
  if (!ENTRY_EXTENSIONS.has(path.posix.extname(main).toLowerCase())) {
    reject(400, `plugin.json main must be a .ts/.mts/.js/.mjs/.cjs entry file: ${main}`);
  }
  if (!fileNames.has(main)) reject(400, `plugin entry file declared in plugin.json is missing from the package: ${main}`);
  if (main.endsWith('.ts') || main.endsWith('.mts')) {
    const compiledSibling = `${main.slice(0, main.lastIndexOf('.'))}.js`;
    if (!fileNames.has(compiledSibling)) {
      warnings.push(
        `entry ${main} is TypeScript with no compiled ${compiledSibling}; `
        + 'the compiled runtime (MOHO_COMPILED=1) cannot load it until it is built',
      );
    }
  }
  return { id, version, main, manifest, warnings };
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

export async function listSubdirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

function loadedPluginIds(deps: PluginInstallDeps): Set<string> {
  const ids = new Set<string>();
  const fn = deps.snapshots ?? deps.opts?.snapshots;
  try {
    for (const bot of fn ? fn() : []) {
      for (const plugin of (rec(bot)['plugins'] as unknown[] | undefined) ?? []) {
        const id = str(rec(plugin)['id']);
        if (id) ids.add(id.toLowerCase());
      }
    }
  } catch {
    // Snapshots are advisory for conflict detection; disk checks still run.
  }
  return ids;
}

/** Serialize installs so two uploads cannot race the same target directory. */
let installChain: Promise<unknown> = Promise.resolve();
function withInstallLock<T>(work: () => Promise<T>): Promise<T> {
  const run = installChain.then(work, work);
  installChain = run.then(() => undefined, () => undefined);
  return run;
}

interface MultipartFile {
  name: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

/** Compare two `x.y.z[-pre][+build]` versions; -1 / 0 / 1. */
export function comparePluginVersions(a: string, b: string): number {
  const parse = (v: string): { core: number[]; pre: string[] } => {
    const noBuild = v.split('+')[0]!;
    const dash = noBuild.indexOf('-');
    const corePart = dash === -1 ? noBuild : noBuild.slice(0, dash);
    const prePart = dash === -1 ? undefined : noBuild.slice(dash + 1);
    const core = corePart.split('.').map((n) => Number.parseInt(n, 10) || 0);
    while (core.length < 3) core.push(0);
    return { core, pre: prePart ? prePart.split('.') : [] };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i]! !== right.core[i]!) return left.core[i]! < right.core[i]! ? -1 : 1;
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0;
  if (left.pre.length === 0) return 1; // release > prerelease
  if (right.pre.length === 0) return -1;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i += 1) {
    const l = left.pre[i];
    const r = right.pre[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const ln = /^\d+$/.test(l) ? Number(l) : undefined;
    const rn = /^\d+$/.test(r) ? Number(r) : undefined;
    if (ln !== undefined && rn !== undefined) {
      if (ln !== rn) return ln < rn ? -1 : 1;
    } else if (l !== r) {
      return l < r ? -1 : 1;
    }
  }
  return 0;
}

interface ParsedPackage {
  cdOffset: number;
  relative: Map<string, ZipEntry>;
  validated: ValidatedManifest;
}

/** Parse + manifest-validate a plugin zip; writes nothing, runs nothing. */
function parsePluginPackage(zip: Buffer, limits: PluginInstallLimits): ParsedPackage {
  const { entries, cdOffset } = parseCentralDirectory(zip, limits);
  const fileEntries = entries.filter((e) => !e.isDirectory);
  // Plugin root: zip root, or one wrapper directory (GitHub archives).
  let prefix = '';
  if (!fileEntries.some((e) => e.name === 'plugin.json')) {
    const wrappers = fileEntries
      .map((e) => e.name.match(/^([^/]+)\/plugin\.json$/)?.[1])
      .filter((name): name is string => Boolean(name));
    if (wrappers.length !== 1 || !entries.every((e) => e.name.startsWith(`${wrappers[0]}/`))) {
      reject(400, 'plugin.json must be at the zip root or inside a single top-level folder '
        + '(moa plugins are Node packages with a plugin.json manifest; '
        + 'AstrBot Python plugins are not compatible)');
    }
    prefix = `${wrappers[0]}/`;
  }
  const relative = new Map<string, ZipEntry>();
  for (const entry of fileEntries) {
    const rel = entry.name.slice(prefix.length);
    if (!rel) reject(400, `zip entry has no path inside the plugin: ${entry.name}`);
    if (rel === RECEIPT_NAME) reject(400, `zip must not contain the reserved file ${RECEIPT_NAME}`);
    relative.set(rel, entry);
  }
  const manifestRaw = extractEntry(zip, relative.get('plugin.json')!, cdOffset);
  const validated = validateManifest(manifestRaw, limits, new Set(relative.keys()));
  return { cdOffset, relative, validated };
}

export interface InstallPluginZipOptions {
  sourceFilename?: string | null;
  /** Credential-free source URL the package was fetched from (receipt only). */
  sourceUrl?: string | null;
  /**
   * Update source bound via POST /plugins/{id}/source (receipt only).
   * Preserved across the receipt rewrite on update so locator-less
   * updates keep consuming it.
   */
  updateSource?: string | null;
  installMethod?: 'upload' | 'url' | 'github' | 'git';
  /**
   * Caller has persisted a deny-list entry for this plugin before landing
   * (git install): the response/receipt say so instead of implying a
   * restart alone will load it.
   */
  disabledByDefault?: boolean;
  /** Extra receipt fields (e.g. git ref/commit); never credentials. */
  receiptExtra?: Record<string, unknown>;
  /** Extra response-data fields mirroring `receiptExtra`. */
  responseExtra?: Record<string, unknown>;
  /**
   * Replace an already-installed plugin (update): the manifest id must
   * match and its version must be strictly newer than `currentVersion`.
   * The caller is responsible for unloading a live plugin first; this
   * function only swaps directories (staging + backup rename) and still
   * executes nothing.
   */
  replace?: { pluginId: string; currentVersion: string };
}

/** Shared inspect report for a validated package (zip or file tree). */
async function inspectValidated(
  deps: PluginInstallDeps,
  validated: ValidatedManifest,
  fileCount: number,
  totalBytes: number,
  extra: Record<string, unknown>,
  message: string,
): Promise<Result> {
  const { id, version, main, manifest } = validated;
  let bundledConflict = false;
  for (const dir of bundledDirsOf(deps)) {
    if ((await listSubdirs(dir)).some((name) => name.toLowerCase() === id)) bundledConflict = true;
  }
  const installedDir = path.join(installRootOf(deps), id);
  const alreadyInstalled = await pathExists(installedDir);
  let installedVersion: string | undefined;
  if (alreadyInstalled) {
    try {
      const raw = await fs.readFile(path.join(installedDir, 'plugin.json'), 'utf8');
      installedVersion = str(rec(JSON.parse(raw))['version']) || undefined;
    } catch { /* unreadable installed manifest: version unknown */ }
  }
  return ok({
    name: id,
    plugin_id: id,
    version,
    main,
    description: str(manifest['description']),
    author: str(manifest['author']),
    display_name: str(manifest['display_name']) || id,
    file_count: fileCount,
    total_bytes: totalBytes,
    ...extra,
    bundled_conflict: bundledConflict,
    already_installed: alreadyInstalled,
    ...(installedVersion ? { installed_version: installedVersion } : {}),
    loaded: loadedPluginIds(deps).has(id),
    update_available: Boolean(
      alreadyInstalled && installedVersion && comparePluginVersions(version, installedVersion) > 0,
    ),
    warnings: validated.warnings,
  }, message);
}

/**
 * Validate a plugin zip and report its manifest + install conflicts
 * without installing. Backs `POST /api/v1/plugins/validate/repo`.
 */
export async function inspectPluginZip(deps: PluginInstallDeps, zip: Buffer): Promise<Result> {
  const limits = limitsOf(deps);
  if (zip.length === 0) return err(400, 'plugin zip is empty');
  if (zip.length > limits.maxArchiveBytes) {
    return err(413, `plugin zip is too large (${zip.length} > ${limits.maxArchiveBytes} bytes)`);
  }
  try {
    const { relative, validated } = parsePluginPackage(zip, limits);
    return await inspectValidated(
      deps,
      validated,
      relative.size,
      [...relative.values()].reduce((sum, e) => sum + e.uncompressedSize, 0),
      { zip_sha256: crypto.createHash('sha256').update(zip).digest('hex') },
      `plugin package '${validated.id}' ${validated.version} is a valid moa plugin zip (not installed)`,
    );
  } catch (error) {
    if (error instanceof InstallError) return err(error.status, error.message);
    throw error;
  }
}

/**
 * Validate an in-memory plugin file tree (git-clone checkout) under the
 * exact zip limits: entry names (traversal/absolute/backslash/`.git`),
 * entry-count / per-file / total caps, reserved receipt name, and the
 * manifest contract with `plugin.json` at the tree root. Submodule
 * declarations are refused: clone never recurses into them, so landing
 * the tree would silently ship an incomplete plugin.
 */
function validateTreeFiles(files: Map<string, Buffer>, limits: PluginInstallLimits): ValidatedManifest {
  if (files.size === 0) reject(400, 'plugin package is empty');
  if (files.size > limits.maxEntries) {
    reject(413, `plugin package has too many files (${files.size} > ${limits.maxEntries})`);
  }
  let totalBytes = 0;
  for (const [name, data] of files) {
    validateEntryName(name);
    if (name === RECEIPT_NAME) reject(400, `plugin package must not contain the reserved file ${RECEIPT_NAME}`);
    if (name === '.gitmodules') {
      reject(400, 'plugin repository declares git submodules (.gitmodules); submodules are not cloned or installed');
    }
    if (data.length > limits.maxFileBytes) {
      reject(413, `plugin file is too large: ${name} (${data.length} > ${limits.maxFileBytes} bytes)`);
    }
    totalBytes += data.length;
    if (totalBytes > limits.maxTotalBytes) {
      reject(413, `plugin package is too large uncompressed (>${limits.maxTotalBytes} bytes)`);
    }
  }
  const manifestRaw = files.get('plugin.json');
  if (!manifestRaw) {
    reject(400, 'plugin.json must be at the repository root '
      + '(moa plugins are Node packages with a plugin.json manifest; '
      + 'AstrBot Python plugins are not compatible)');
  }
  return validateManifest(manifestRaw, limits, new Set(files.keys()));
}

/** Tree counterpart of `inspectPluginZip`: validate + conflicts, no writes. */
export async function inspectPluginTree(
  deps: PluginInstallDeps,
  files: Map<string, Buffer>,
): Promise<Result> {
  try {
    const validated = validateTreeFiles(files, limitsOf(deps));
    return await inspectValidated(
      deps,
      validated,
      files.size,
      [...files.values()].reduce((sum, data) => sum + data.length, 0),
      {},
      `plugin package '${validated.id}' ${validated.version} is a valid moa plugin (not installed)`,
    );
  } catch (error) {
    if (error instanceof InstallError) return err(error.status, error.message);
    throw error;
  }
}

/**
 * Read a checked-out plugin tree (git clone staging) into memory under
 * the zip limits. The top-level `.git` directory is clone metadata and
 * is skipped; every other symlink, special file, hardlink, nested
 * `.git`, or traversing/oversized path is rejected, never sanitized.
 * Nothing is executed. Throws InstallError.
 */
export async function readPluginTree(
  root: string,
  limits: PluginInstallLimits = PLUGIN_INSTALL_LIMITS,
): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  let totalBytes = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const target = path.join(dir, entry.name);
      const stat = await fs.lstat(target);
      if (!prefix && entry.name === '.git') {
        if (stat.isDirectory() && !stat.isSymbolicLink()) continue;
        reject(400, 'plugin checkout .git is not a real directory; refusing to install');
      }
      if (stat.isSymbolicLink()) reject(400, `plugin package contains a symlink: ${rel}`);
      if (stat.isDirectory()) {
        validateEntryName(`${rel}/`);
        await walk(target, rel);
        continue;
      }
      if (!stat.isFile()) reject(400, `plugin package contains a non-regular file: ${rel}`);
      if (stat.nlink > 1) reject(400, `plugin package contains a hardlink: ${rel}`);
      validateEntryName(rel);
      if (files.size >= limits.maxEntries) {
        reject(413, `plugin package has too many files (>${limits.maxEntries})`);
      }
      if (stat.size > limits.maxFileBytes) {
        reject(413, `plugin file is too large: ${rel} (${stat.size} > ${limits.maxFileBytes} bytes)`);
      }
      totalBytes += stat.size;
      if (totalBytes > limits.maxTotalBytes) {
        reject(413, `plugin package is too large uncompressed (>${limits.maxTotalBytes} bytes)`);
      }
      const data = await fs.readFile(target);
      if (data.length !== stat.size) reject(400, `plugin file changed while reading: ${rel}`);
      files.set(rel, data);
    }
  };
  await walk(root, '');
  return files;
}

interface LandOptions extends InstallPluginZipOptions {
  /** Zip provenance for receipt/response; absent for tree (git) installs. */
  archive?: { sha256: string; bytes: number };
}

/**
 * Land a validated package into `<dataDir>/plugins-installed/<id>/`:
 * conflict checks, staging sibling, receipt, atomic rename (backup swap
 * for `replace`). Caller holds the install lock and has already bounded
 * the file map by the install limits. Never executes package code.
 */
async function landPluginFiles(
  deps: PluginInstallDeps,
  extracted: Map<string, Buffer>,
  validated: ValidatedManifest,
  options: LandOptions,
): Promise<Result> {
  const { id, version } = validated;
  const warnings = [...validated.warnings];
  const replace = options.replace;

  if (replace && replace.pluginId !== id) {
    reject(400, `update package is for plugin '${id}', not '${replace.pluginId}'; refusing to replace a different plugin`);
  }
  if (replace && comparePluginVersions(version, replace.currentVersion) <= 0) {
    reject(409, `update version ${version} is not newer than the installed version ${replace.currentVersion} of plugin '${id}'`);
  }

  // Conflicts: bundled plugins are never overwritten, in either mode.
  for (const dir of bundledDirsOf(deps)) {
    const bundled = await listSubdirs(dir);
    if (bundled.some((name) => name.toLowerCase() === id)) {
      reject(409, `plugin id '${id}' conflicts with a bundled plugin; install never overwrites bundled plugins`);
    }
  }
  if (!replace && loadedPluginIds(deps).has(id)) {
    reject(409, `plugin id '${id}' is already loaded; install never replaces a loaded plugin`);
  }
  const installRoot = installRootOf(deps);
  const target = path.join(installRoot, id);
  const targetExists = await pathExists(target);
  if (!replace && targetExists) {
    reject(409, `plugin '${id}' is already installed; update it with a newer-version package `
      + '(POST /api/v1/plugins/{plugin_id}/update with a zip URL, or re-upload with update=true), '
      + 'or remove it first');
  }
  if (replace && !targetExists) {
    reject(409, `plugin '${id}' is not installed; there is nothing to update (install it first)`);
  }
  if (replace) {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      reject(409, `installed path for plugin '${id}' is not a real directory; refusing to replace it`);
    }
  }

  const packageJson = extracted.get('package.json');
  if (packageJson) {
    try {
      const pkg = rec(JSON.parse(packageJson.toString('utf8')));
      const depsField = rec(pkg['dependencies']);
      if (Object.keys(depsField).length > 0) {
        warnings.push('package.json declares dependencies; they are NOT installed (no npm install is run) — vendor them in the package');
      }
    } catch {
      warnings.push('package.json is not valid JSON');
    }
  }

  const totalBytes = [...extracted.values()].reduce((sum, data) => sum + data.length, 0);
  await fs.mkdir(installRoot, { recursive: true, mode: 0o755 });
  const rootStat = await fs.lstat(installRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    reject(500, 'plugin install directory is not a real directory');
  }
  const staging = path.join(installRoot, `.staging-${id}-${crypto.randomBytes(6).toString('hex')}`);
  const backup = path.join(installRoot, `.backup-${id}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fs.mkdir(staging, { mode: 0o755 });
    for (const rel of [...extracted.keys()].sort()) {
      const destination = path.join(staging, ...rel.split('/'));
      // rel segments were validated; assert containment anyway.
      if (!destination.startsWith(`${staging}${path.sep}`)) {
        reject(400, `plugin package entry escapes the install directory: ${rel}`);
      }
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o755 });
      await fs.writeFile(destination, extracted.get(rel)!, { flag: 'wx', mode: 0o644 });
      await fs.chmod(destination, 0o644);
    }
    const receipt = {
      plugin_id: id,
      version,
      install_method: options.installMethod ?? 'upload',
      source_filename: options.sourceFilename || null,
      source_url: options.sourceUrl || null,
      ...(options.updateSource ? { update_source: options.updateSource } : {}),
      ...(replace ? { previous_version: replace.currentVersion } : {}),
      ...(options.archive
        ? { zip_sha256: options.archive.sha256, zip_bytes: options.archive.bytes }
        : {}),
      ...(options.receiptExtra ?? {}),
      file_count: extracted.size,
      total_bytes: totalBytes,
      installed_at: new Date().toISOString(),
      loaded: false,
      ...(options.disabledByDefault ? { disabled_by_default: true } : {}),
    };
    await fs.writeFile(path.join(staging, RECEIPT_NAME), `${JSON.stringify(receipt, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o644,
    });
    if (!replace) {
      if (await pathExists(target)) {
        reject(409, `plugin '${id}' is already installed; update it with a newer-version package or remove it first`);
      }
      await fs.rename(staging, target);
    } else {
      // Swap via a backup sibling so a failed rename restores the
      // previous version instead of leaving no plugin at all.
      await fs.rename(target, backup);
      try {
        await fs.rename(staging, target);
      } catch (error) {
        await fs.rename(backup, target).catch(() => undefined);
        throw error;
      }
      // A leftover .backup-* sibling is ignored by the loader scan;
      // failing to remove it must not fail a completed update.
      await fs.rm(backup, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  const root = rootDirOf(deps);
  const relativeTarget = path.relative(root, target);
  const installDir = relativeTarget && !relativeTarget.startsWith('..') ? relativeTarget : target;
  if (options.disabledByDefault) {
    warnings.push(
      'installed disabled by default: a deny-list entry was persisted before landing, so neither '
      + 'a restart nor reload will load it until an operator enables it via the plugins API',
    );
  } else {
    warnings.push(
      'the plugin loader scans plugins-installed at bot start (bundled ids win conflicts, '
      + 'the deny list applies); restart the bot/process or reload/enable the plugin to load it now',
    );
  }
  if (replace) {
    warnings.push(
      'the new package plugin.json (including its "config") replaced the old one; '
      + 'config files stored under the data directory are preserved',
    );
  }
  return ok(
    {
      name: id,
      plugin_id: id,
      version,
      ...(replace ? { previous_version: replace.currentVersion, updated: true } : { updated: false }),
      repo: options.sourceUrl || '',
      install_method: options.installMethod ?? 'upload',
      installed: true,
      loaded: false,
      ...(options.disabledByDefault ? { enabled: false, disabled_by_default: true } : {}),
      restart_required: true,
      requires_restart: true,
      install_dir: installDir,
      file_count: extracted.size,
      total_bytes: totalBytes,
      ...(options.archive ? { zip_sha256: options.archive.sha256 } : {}),
      ...(options.responseExtra ?? {}),
      warnings,
    },
    replace
      ? `plugin '${id}' updated ${replace.currentVersion} -> ${version} but NOT loaded; no plugin code was executed. `
        + 'Restart the bot/process, or reload/enable it via the plugins API, to load the new version.'
      : options.disabledByDefault
        ? `plugin '${id}' installed disabled by default and NOT loaded; no plugin code was executed. `
          + 'Enable it via the plugins API when ready — on load it will run in-process with full plugin privileges.'
        : `plugin '${id}' installed but NOT loaded; no plugin code was executed. `
          + 'Restart the bot/process, or reload/enable it via the plugins API, to load it — '
          + 'on load it will run in-process with full plugin privileges.',
    replace ? 200 : 201,
  );
}

/**
 * Install (or, with `options.replace`, update) a plugin from zip bytes.
 * Shared by upload install and the plugins domain's remote install /
 * update routes so every path gets identical zip safety checks. Never
 * executes, imports, or spawns anything from the archive.
 */
export async function installPluginZip(
  deps: PluginInstallDeps,
  zip: Buffer,
  options: InstallPluginZipOptions = {},
): Promise<Result> {
  const limits = limitsOf(deps);
  if (zip.length === 0) return err(400, 'plugin zip is empty');
  if (zip.length > limits.maxArchiveBytes) {
    return err(413, `plugin zip is too large (${zip.length} > ${limits.maxArchiveBytes} bytes)`);
  }
  try {
    return await withInstallLock(async () => {
      const { cdOffset, relative, validated } = parsePluginPackage(zip, limits);
      // Extract everything in memory first (bounded by the limits above):
      // a corrupt entry late in the archive must not leave a half-written
      // plugin on disk.
      const extracted = new Map<string, Buffer>();
      for (const [rel, entry] of relative) {
        extracted.set(rel, extractEntry(zip, entry, cdOffset));
      }
      return landPluginFiles(deps, extracted, validated, {
        ...options,
        archive: {
          sha256: crypto.createHash('sha256').update(zip).digest('hex'),
          bytes: zip.length,
        },
      });
    });
  } catch (error) {
    if (error instanceof InstallError) return err(error.status, error.message);
    throw error;
  }
}

/**
 * Install a plugin from a validated file tree (controlled git clone).
 * Same manifest/limits/conflict/landing rules as the zip pipeline;
 * the caller owns transport safety and disabled-by-default persistence.
 */
export async function installPluginTree(
  deps: PluginInstallDeps,
  files: Map<string, Buffer>,
  options: InstallPluginZipOptions = {},
): Promise<Result> {
  try {
    return await withInstallLock(async () => {
      const validated = validateTreeFiles(files, limitsOf(deps));
      return landPluginFiles(deps, files, validated, options);
    });
  } catch (error) {
    if (error instanceof InstallError) return err(error.status, error.message);
    throw error;
  }
}

async function installUpload(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const limits = limitsOf(deps);
  const body = rec((ctx as { body?: unknown }).body);
  const files = (Array.isArray(body['files']) ? body['files'] : []) as MultipartFile[];
  if (files.length === 0) return err(400, 'multipart file upload required (form field "file")');
  if (files.length > 1) return err(400, 'upload exactly one plugin zip file');
  const file = files.find((f) => f.name === 'file') ?? files[0]!;
  const zip = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data ?? []);
  if (zip.length === 0) return err(400, 'uploaded plugin file is empty');
  if (zip.length > limits.maxArchiveBytes) {
    return err(413, `plugin zip is too large (${zip.length} > ${limits.maxArchiveBytes} bytes)`);
  }
  if (file.filename && !file.filename.toLowerCase().endsWith('.zip')) {
    return err(400, 'plugin upload must be a .zip file');
  }

  // Re-upload overwrite: multipart field update=true (or replace=true)
  // replaces an installed plugin with a strictly newer version of the
  // same id. Without it, an existing install is a 409 (never silent).
  const fields = rec(body['fields']);
  const wantsUpdate = fields['update'] === true || fields['update'] === 'true'
    || fields['replace'] === true || fields['replace'] === 'true';
  if (!wantsUpdate) {
    return installPluginZip(deps, zip, { sourceFilename: file.filename || null, installMethod: 'upload' });
  }
  const inspected = await inspectPluginZip(deps, zip);
  if (inspected.status !== 200) return inspected;
  const info = rec(rec(inspected.body)['data']);
  const id = str(info['plugin_id']);
  if (info['bundled_conflict'] === true) {
    return err(409, `plugin id '${id}' conflicts with a bundled plugin; upload never overwrites bundled plugins`);
  }
  if (info['already_installed'] !== true) {
    return err(409, `plugin '${id}' is not installed; upload without update=true to install it`);
  }
  const currentVersion = str(info['installed_version']);
  if (!currentVersion) {
    return err(409, `installed plugin '${id}' has no readable version; refusing to overwrite it blindly`);
  }
  if (info['loaded'] === true) {
    const unload = deps['unloadPlugin'];
    if (typeof unload !== 'function') {
      return err(409, `plugin '${id}' is loaded and no live unload capability is wired; `
        + 'disable it or restart the bot/process before updating');
    }
    try {
      await (unload as (pluginId: string) => Promise<unknown>)(id);
    } catch (error) {
      return err(502, `failed to unload plugin '${id}' before update: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return installPluginZip(deps, zip, {
    sourceFilename: file.filename || null,
    installMethod: 'upload',
    replace: { pluginId: id, currentVersion },
  });
}

// ---------------------------------------------------------------------------
// Views / pages (static files shipped inside a plugin directory)
// ---------------------------------------------------------------------------

export async function resolvePluginDir(deps: PluginInstallDeps, id: string): Promise<string | undefined> {
  if (!PLUGIN_ID_RE.test(id) && !VIEW_NAME_RE.test(id)) return undefined;
  if (id !== path.basename(id)) return undefined;
  const candidates = [
    ...bundledDirsOf(deps).map((dir) => path.join(dir, id)),
    path.join(installRootOf(deps), id),
  ];
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) return candidate;
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

export interface PluginViewInfo {
  name: string;
  title: string;
  dir: string;
}

/**
 * Static pages shipped inside a plugin directory (`pages/<view>/` or
 * `views/<view>/` with an index.html; titles from manifest `pages`).
 * Shared with the plugins domain list so both surfaces agree.
 */
export async function listPluginViews(pluginDir: string): Promise<PluginViewInfo[]> {
  const titles = new Map<string, string>();
  try {
    const manifest = rec(JSON.parse(await fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8')));
    const declared = Array.isArray(manifest['pages']) ? manifest['pages'] : [];
    for (const item of declared) {
      if (typeof item === 'string') titles.set(item, item);
      else if (item && typeof item === 'object') {
        const name = str(rec(item)['name']);
        if (name) titles.set(name, str(rec(item)['title']) || name);
      }
    }
  } catch {
    // Manifest is optional for view discovery; titles fall back to names.
  }
  const views = new Map<string, PluginViewInfo>();
  for (const container of ['pages', 'views']) {
    for (const name of await listSubdirs(path.join(pluginDir, container))) {
      if (views.has(name) || !VIEW_NAME_RE.test(name)) continue;
      const dir = path.join(pluginDir, container, name);
      try {
        const stat = await fs.lstat(path.join(dir, 'index.html'));
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
      } catch {
        continue;
      }
      views.set(name, { name, title: titles.get(name) ?? name, dir });
    }
  }
  return [...views.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function pluginIdError(id: string): Result | undefined {
  if (!id) return err(400, 'plugin_id required');
  if (!VIEW_NAME_RE.test(id) || id !== path.basename(id)) return err(400, `invalid plugin_id: ${id}`);
  return undefined;
}

async function listViews(ctx: V1Context, id: string): Promise<Result> {
  const invalid = pluginIdError(id);
  if (invalid) return invalid;
  const pluginDir = await resolvePluginDir(depsOf(ctx), id);
  if (!pluginDir) return err(404, 'plugin not found');
  const views = await listPluginViews(pluginDir);
  return ok(views.map((view) => ({
    name: view.name,
    title: view.title,
    plugin_id: id,
    plugin_name: id,
  })));
}

// Ephemeral fallback secret; hosts may inject a stable one via deps.
const ephemeralViewSecret = crypto.randomBytes(32);
function viewSecretOf(deps: PluginInstallDeps): Buffer {
  const injected = deps.pluginViewSecret ?? deps.opts?.pluginViewSecret;
  return injected ? crypto.createHash('sha256').update(injected).digest() : ephemeralViewSecret;
}

export function issueViewToken(deps: PluginInstallDeps, pluginId: string, viewName: string): string {
  const payload = Buffer.from(JSON.stringify({
    p: pluginId,
    v: viewName,
    exp: Date.now() + VIEW_TOKEN_TTL_MS,
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', viewSecretOf(deps)).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyViewToken(deps: PluginInstallDeps, token: string, pluginId: string, viewName: string): boolean {
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return false;
  const expected = crypto.createHmac('sha256', viewSecretOf(deps)).update(payload).digest();
  let presented: Buffer;
  try {
    presented = Buffer.from(signature, 'base64url');
  } catch {
    return false;
  }
  if (presented.length !== expected.length || !crypto.timingSafeEqual(presented, expected)) return false;
  try {
    const claims = rec(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
    return claims['p'] === pluginId
      && claims['v'] === viewName
      && typeof claims['exp'] === 'number'
      && claims['exp'] > Date.now();
  } catch {
    return false;
  }
}

async function getViewEntry(ctx: V1Context, id: string, viewName: string): Promise<Result> {
  const invalid = pluginIdError(id);
  if (invalid) return invalid;
  if (!viewName) return err(400, 'page_name required');
  if (!VIEW_NAME_RE.test(viewName)) return err(400, `invalid view name: ${viewName}`);
  const deps = depsOf(ctx);
  const pluginDir = await resolvePluginDir(deps, id);
  if (!pluginDir) return err(404, 'plugin not found');
  const views = await listPluginViews(pluginDir);
  const view = views.find((candidate) => candidate.name === viewName);
  if (!view) {
    return err(404, `plugin '${id}' has no page/view '${viewName}'`, {
      available: views.map((candidate) => candidate.name),
    });
  }
  const token = issueViewToken(deps, id, viewName);
  return ok({
    name: view.name,
    title: view.title,
    plugin_id: id,
    plugin_name: id,
    content_path: `/api/v1/plugins/${encodeURIComponent(id)}/views/${encodeURIComponent(viewName)}/_t/${token}/index.html`,
  });
}

const ASSET_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm',
};

async function getViewAsset(ctx: V1Context): Promise<Result> {
  const params = paramsOf(ctx);
  const id = str(params['plugin_id']);
  const viewName = str(params['view_name']);
  const token = str(params['token']);
  const assetPath = str(params['asset_path']) || 'index.html';
  const invalid = pluginIdError(id);
  if (invalid) return invalid;
  if (!VIEW_NAME_RE.test(viewName)) return err(400, `invalid view name: ${viewName}`);
  const deps = depsOf(ctx);
  if (!verifyViewToken(deps, token, id, viewName)) {
    return err(403, 'invalid or expired plugin view token');
  }
  return serveViewAsset(ctx, id, viewName, assetPath);
}

/**
 * AstrBot 4.28 page-asset contracts (session-authenticated, no view
 * token): path form `plugins/{plugin_id}/pages/{page_name}/assets/{asset_path}`
 * and query form `plugins/page/assets?plugin_id&page_name&asset_path`.
 * Both serve the same discovered pages/views directory as the token
 * route, with identical traversal/symlink containment and sandbox CSP.
 */
async function getPageAsset(ctx: V1Context, id: string, viewName: string, assetPath: string): Promise<Result> {
  const invalid = pluginIdError(id);
  if (invalid) return invalid;
  if (!viewName) return err(400, 'page_name required');
  if (!VIEW_NAME_RE.test(viewName)) return err(400, `invalid view name: ${viewName}`);
  if (!assetPath) return err(400, 'asset_path required');
  return serveViewAsset(ctx, id, viewName, assetPath);
}

async function serveViewAsset(ctx: V1Context, id: string, viewName: string, assetPath: string): Promise<Result> {
  const deps = depsOf(ctx);
  if (assetPath.includes('\\') || assetPath.startsWith('/') || /[\0-\x1f\x7f]/.test(assetPath)) {
    return err(400, 'invalid asset path');
  }
  const segments = assetPath.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) {
    return err(400, 'invalid asset path');
  }
  const pluginDir = await resolvePluginDir(deps, id);
  if (!pluginDir) return err(404, 'plugin not found');
  const view = (await listPluginViews(pluginDir)).find((candidate) => candidate.name === viewName);
  if (!view) return err(404, 'plugin view not found');
  const target = path.join(view.dir, ...segments);
  let realViewDir: string;
  let realTarget: string;
  try {
    [realViewDir, realTarget] = await Promise.all([fs.realpath(view.dir), fs.realpath(target)]);
  } catch {
    return err(404, 'plugin view asset not found');
  }
  if (realTarget !== realViewDir && !realTarget.startsWith(`${realViewDir}${path.sep}`)) {
    return err(400, 'asset path escapes the plugin view directory');
  }
  const stat = await fs.stat(realTarget).catch(() => undefined);
  if (!stat?.isFile()) return err(404, 'plugin view asset not found');
  if (stat.size > MAX_ASSET_BYTES) return err(413, 'plugin view asset is too large');
  const data = await fs.readFile(realTarget);
  const filename = segments[segments.length - 1]!;
  return {
    status: 200,
    body: data,
    headers: {
      'content-type': ASSET_CONTENT_TYPES[path.extname(filename).toLowerCase()] ?? 'application/octet-stream',
      'content-length': String(data.length),
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'x-content-type-options': 'nosniff',
      // Plugin-supplied HTML must never execute in the dashboard origin
      // on direct navigation; the dashboard iframe is sandboxed as well.
      'content-security-policy': 'sandbox allow-scripts allow-forms allow-downloads',
      // The dashboard embeds this in a same-origin sandboxed iframe; the
      // global DENY would block it, so scope framing to same-origin.
      'x-frame-options': 'SAMEORIGIN',
      'cache-control': 'private, no-store',
    },
  };
}

/**
 * Minimal real bridge SDK for plugin pages. Implements the postMessage
 * protocol PluginViewFrame.vue speaks: `ready` -> `context`,
 * `request`/`response` pairs for api/files/sse. Api/files/sse calls land
 * on the plugin's registered HTTP extension routes
 * (`ctx.registerHttpRoute`); unregistered routes surface the explicit
 * 404 to the page.
 *
 * Dual compatibility (same contract as the full guest SDK in
 * dashboard/public/plugin_page_bridge.js): the legacy AstrBot names are
 * an author-facing contract and stay — channel `astrbot-plugin-page`,
 * globals `window.AstrBotPluginView` / `window.AstrBotPluginPage`, CSS
 * variables `--astrbot-color-*` — with moa aliases alongside: channel
 * `moa-plugin-page`, `window.MoaPluginView` / `window.MoaPluginPage`,
 * `--moa-color-*`. The guest sends on the legacy channel (older hosts
 * keep working), listens on both, and dedupes the host's mirrored
 * context/sse messages.
 */
const PAGE_BRIDGE_SDK = `/* moa plugin page bridge SDK (dual AstrBot/moa names). */
(function () {
  var SEND_CHANNEL = 'astrbot-plugin-page';
  var LISTEN_CHANNELS = ['astrbot-plugin-page', 'moa-plugin-page'];
  var VAR_PREFIXES = ['--astrbot-color-', '--moa-color-'];
  var sequence = 0;
  var pending = new Map();
  var contextWaiters = [];
  var context = null;
  var sseHandlers = new Map();
  var lastContextSignature = '';
  var lastSseSignature = '';
  var lastSseAt = 0;
  var session = null;
  function send(payload) {
    var message = Object.assign({ channel: SEND_CHANNEL }, payload);
    if (session) message.session = session;
    window.parent.postMessage(message, '*');
  }
  function kebab(name) {
    return name.replace(/[A-Z]/g, function (ch) { return '-' + ch.toLowerCase(); });
  }
  function applyTheme() {
    var root = document.documentElement;
    if (!root) return;
    var dark = !!(context && context.isDark);
    if (typeof root.setAttribute === 'function') {
      root.setAttribute('data-theme', dark ? 'dark' : 'light');
      root.setAttribute('data-moa-theme', dark ? 'dark' : 'light');
    }
    var style = root.style;
    if (!style || typeof style.setProperty !== 'function') return;
    style.setProperty('color-scheme', dark ? 'dark' : 'light');
    var colors = context && (context.moaThemeColors || context.themeColors);
    if (!colors || typeof colors !== 'object') return;
    Object.keys(colors).forEach(function (key) {
      if (colors[key] === null || colors[key] === undefined) return;
      var name = key === 'primaryText' ? 'text' : kebab(key);
      VAR_PREFIXES.forEach(function (prefix) {
        style.setProperty(prefix + name, String(colors[key]));
      });
    });
  }
  window.addEventListener('message', function (event) {
    var message = event.data;
    if (!message || LISTEN_CHANNELS.indexOf(message.channel) === -1) return;
    if (message.kind === 'context') {
      if (message.session) session = message.session;
      var signature = '';
      try { signature = JSON.stringify(message.context); } catch (e) { /* keep */ }
      if (signature && signature === lastContextSignature) return;
      lastContextSignature = signature;
      context = message.context;
      applyTheme();
      contextWaiters.splice(0).forEach(function (resolve) { resolve(context); });
    } else if (message.kind === 'response') {
      var entry = pending.get(message.requestId);
      if (!entry) return;
      pending.delete(message.requestId);
      if (message.ok) entry.resolve(message.data);
      else entry.reject(new Error(message.error || 'plugin bridge request failed'));
    } else if (message.kind === 'sse_message' || message.kind === 'sse_state') {
      var sseSignature = '';
      try {
        sseSignature = message.kind + ':' + message.subscriptionId + ':' +
          JSON.stringify(message.data !== undefined ? message.data : message.state);
      } catch (e) { /* keep */ }
      var now = Date.now();
      if (sseSignature && sseSignature === lastSseSignature && now - lastSseAt < 1000) return;
      lastSseSignature = sseSignature;
      lastSseAt = now;
      var handler = sseHandlers.get(message.subscriptionId);
      if (handler) handler(message);
    }
  });
  function request(action, fields) {
    return new Promise(function (resolve, reject) {
      var requestId = 'req-' + (++sequence) + '-' + Date.now();
      pending.set(requestId, { resolve: resolve, reject: reject });
      send(Object.assign({ kind: 'request', requestId: requestId, action: action }, fields || {}));
    });
  }
  var api = {
    ready: function () {
      send({ kind: 'ready' });
      if (context) return Promise.resolve(context);
      return new Promise(function (resolve) { contextWaiters.push(resolve); });
    },
    getContext: function () { return context; },
    apiGet: function (endpoint, params) { return request('api:get', { endpoint: endpoint, params: params || {} }); },
    apiPost: function (endpoint, body) { return request('api:post', { endpoint: endpoint, body: body || {} }); },
    upload: function (endpoint, file, fileName) {
      return file.arrayBuffer().then(function (buffer) {
        return request('files:upload', {
          endpoint: endpoint,
          fileBuffer: buffer,
          fileName: fileName || file.name || 'upload.bin',
          fileType: file.type || 'application/octet-stream',
          fileLastModified: file.lastModified || Date.now(),
        });
      });
    },
    download: function (endpoint, filename, params) {
      return request('files:download', { endpoint: endpoint, filename: filename, params: params || {} });
    },
    subscribeSse: function (endpoint, params, handler) {
      var subscriptionId = 'sse-' + (++sequence) + '-' + Date.now();
      sseHandlers.set(subscriptionId, handler);
      return request('sse:subscribe', { endpoint: endpoint, params: params || {}, subscriptionId: subscriptionId })
        .then(function () {
          return {
            subscriptionId: subscriptionId,
            unsubscribe: function () {
              sseHandlers.delete(subscriptionId);
              return request('sse:unsubscribe', { subscriptionId: subscriptionId });
            },
          };
        });
    },
  };
  window.AstrBotPluginView = api;
  window.AstrBotPluginPage = api;
  window.MoaPluginView = api;
  window.MoaPluginPage = api;
  window.MohoPluginPage = api;
  send({ kind: 'ready' });
})();
`;

async function getBridgeSdk(): Promise<Result> {
  return {
    status: 200,
    body: PAGE_BRIDGE_SDK,
    headers: {
      'content-type': 'text/javascript; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'public, max-age=3600',
    },
  };
}

// ---------------------------------------------------------------------------
// Extensions proxy: dispatch to plugin-registered HTTP routes
// ---------------------------------------------------------------------------

/** Request headers that must never reach plugin code (admin credentials). */
const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization', 'cookie', 'proxy-authorization',
  'x-admin-confirmation', 'x-api-key', 'api-key', 'x-auth-token',
]);
/** Response headers plugin code may not set (hop-by-hop / origin safety). */
const BLOCKED_RESPONSE_HEADERS = new Set([
  'set-cookie', 'content-length', 'connection', 'keep-alive',
  'transfer-encoding', 'content-security-policy', 'authorization',
]);

function isPlainRecord(value: unknown): value is Rec {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && !(value instanceof Uint8Array);
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return Boolean(value) && typeof value === 'object'
    && Symbol.asyncIterator in (value as object);
}

function isSyncIterable(value: unknown): value is Iterable<unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && !(value instanceof Uint8Array)
    && Symbol.iterator in (value as object);
}

function sanitizeResponseHeaders(raw: unknown, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (isPlainRecord(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      const lower = name.toLowerCase();
      if (BLOCKED_RESPONSE_HEADERS.has(lower)) continue;
      if (typeof value === 'string') headers[lower] = value;
      else if (typeof value === 'number') headers[lower] = String(value);
    }
  }
  if (contentType) headers['content-type'] = contentType;
  if (!headers['x-content-type-options']) headers['x-content-type-options'] = 'nosniff';
  return headers;
}

/**
 * Normalize a plugin handler return into a v1 result:
 * - explicit `{ status?, body?, headers?, contentType? }` (only those keys)
 * - envelope `{ status: 'ok'|'error', message?, data? }` passthrough
 * - `Uint8Array` raw download; async/sync iterable SSE stream
 * - anything else envelope-wrapped as `data`
 */
function normalizeExtensionResponse(response: unknown): Result {
  let status = 200;
  let body: unknown = response;
  let headers: Record<string, string> = {};
  let explicit = false;

  if (isPlainRecord(response)) {
    const keys = Object.keys(response);
    const explicitKeys = new Set(['status', 'body', 'headers', 'contentType']);
    if (
      keys.every((key) => explicitKeys.has(key))
      && ('body' in response || 'headers' in response || 'contentType' in response)
      && (response['status'] === undefined || typeof response['status'] === 'number')
    ) {
      explicit = true;
      status = typeof response['status'] === 'number' ? response['status'] : 200;
      body = response['body'];
      headers = sanitizeResponseHeaders(
        response['headers'],
        typeof response['contentType'] === 'string' ? response['contentType'] : undefined,
      );
    }
  }
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    return err(500, `plugin extension handler returned invalid HTTP status: ${String(status)}`);
  }

  if (status >= 400 && (isAsyncIterable(body) || isSyncIterable(body) || body instanceof Uint8Array)) {
    // Error statuses always answer the JSON envelope; a stream/binary
    // error body cannot be framed by the transport.
    return { ...err(status, `plugin extension request failed (${status})`), headers };
  }
  if (isAsyncIterable(body) || isSyncIterable(body)) {
    return {
      status,
      body,
      headers: { ...headers, 'content-type': 'text/event-stream; charset=utf-8' },
    };
  }
  if (body instanceof Uint8Array) {
    return {
      status,
      body: Buffer.from(body),
      headers: { ...headers, 'content-type': headers['content-type'] ?? 'application/octet-stream' },
    };
  }
  if (explicit && typeof body === 'string') {
    return {
      status,
      body: Buffer.from(body, 'utf8'),
      headers: { ...headers, 'content-type': headers['content-type'] ?? 'text/plain; charset=utf-8' },
    };
  }
  if (isPlainRecord(body) && (body['status'] === 'ok' || body['status'] === 'error')
    && ('data' in body || 'message' in body)) {
    return { status, body, headers };
  }
  if (status >= 400) {
    const message = isPlainRecord(body) && typeof body['message'] === 'string'
      ? body['message']
      : `plugin extension request failed (${status})`;
    const data = isPlainRecord(body) && 'data' in body ? body['data'] : (body ?? {});
    return { ...err(status, message, data), headers };
  }
  return { ...ok(body === undefined ? null : body, undefined, status), headers };
}

async function extensionRoute(ctx: V1Context): Promise<Result> {
  const pluginPath = str(paramsOf(ctx)['plugin_path']);
  const segments = pluginPath.split('/');
  const pluginId = segments[0] ?? '';
  const invalid = pluginIdError(pluginId);
  if (invalid) return invalid;
  const routeSegments = segments.slice(1);
  if (
    routeSegments.some((segment) => !segment || segment === '.' || segment === '..')
    || pluginPath.includes('\\')
    || /[\0-\x1f\x7f]/.test(pluginPath)
  ) {
    return err(400, `invalid plugin extension path: ${pluginPath}`);
  }
  const deps = depsOf(ctx);
  const dispatch = deps.dispatchPluginHttp ?? deps.opts?.dispatchPluginHttp;
  if (typeof dispatch !== 'function') {
    return err(409, 'plugin HTTP extension dispatch is not wired in this host', {
      plugin_id: pluginId,
      plugin_path: pluginPath,
    });
  }
  const headers: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(ctx.headers ?? {})) {
    if (!STRIPPED_REQUEST_HEADERS.has(name.toLowerCase())) headers[name] = value;
  }
  const query = ctx.query instanceof URLSearchParams
    ? ctx.query
    : new URLSearchParams(Object.entries(queryOf(ctx)).map(([k, v]): [string, string] => [k, String(v)]));
  let result: PluginHttpDispatchResult;
  try {
    result = await dispatch(pluginId, {
      method: ctx.method as PluginHttpMethod,
      path: `/${routeSegments.join('/')}`,
      query,
      headers,
      body: ctx.body ?? {},
      ...(ctx.principal ? { principal: { id: ctx.principal.id, role: ctx.principal.role } } : {}),
      signal: ctx.signal ?? new AbortController().signal,
    });
  } catch (error) {
    return err(500, `plugin extension dispatch failed: ${error instanceof Error ? error.message : String(error)}`, {
      plugin_id: pluginId,
    });
  }
  switch (result.kind) {
    case 'handled':
      return normalizeExtensionResponse(result.response);
    case 'plugin-not-loaded':
      return err(404, `plugin '${pluginId}' is not loaded (unknown, disabled, or failed to load)`, {
        plugin_id: pluginId,
      });
    case 'route-not-found':
      return err(404, `plugin '${pluginId}' has no HTTP extension route for ${ctx.method} /${routeSegments.join('/')}`, {
        plugin_id: pluginId,
        available: result.available,
      });
    case 'method-not-allowed':
      return {
        ...err(405, `plugin '${pluginId}' extension route does not allow ${ctx.method}`, {
          plugin_id: pluginId,
          allowed: result.allowed,
        }),
        headers: { allow: result.allowed.join(', ') },
      };
    case 'handler-error':
      return err(result.timedOut ? 504 : 500, `plugin '${pluginId}' extension handler failed: ${result.message}`, {
        plugin_id: pluginId,
      });
    default:
      return err(500, 'plugin extension dispatch returned an unknown result', { plugin_id: pluginId });
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const read = { permission: 'plugin.read', risk: 'read', confirmation: false, auth: 'session', transport: 'json' } as const;

export const routes: V1Route[] = [
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/install/upload', action: 'v1.plugins.install.upload',
    permission: 'plugins.write', risk: 'dangerous', confirmation: true, auth: 'session',
    status: 'real', transport: 'multipart',
    handler: (ctx: V1Context) => installUpload(ctx),
  }),
  // Literal segments must win over {plugin_id} in the framework router.
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/views', action: 'v1.plugins.views.list-by-id', ...read, status: 'real',
    handler: (ctx: V1Context) => listViews(ctx, str(queryOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/pages', action: 'v1.plugins.pages.list-by-id', ...read, status: 'real',
    handler: (ctx: V1Context) => listViews(ctx, str(queryOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/view', action: 'v1.plugins.view.get-by-id', ...read, status: 'real',
    handler: (ctx: V1Context) => getViewEntry(ctx, str(queryOf(ctx)['plugin_id']), str(queryOf(ctx)['page_name'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/page', action: 'v1.plugins.page.get-by-id', ...read, status: 'real',
    handler: (ctx: V1Context) => getViewEntry(ctx, str(queryOf(ctx)['plugin_id']), str(queryOf(ctx)['page_name'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/page-bridge-sdk.js', action: 'v1.plugins.page-bridge-sdk',
    risk: 'read', confirmation: false, auth: 'public', status: 'real', transport: 'binary',
    handler: () => getBridgeSdk(),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/extensions/{plugin_path}', action: 'v1.plugins.extensions.get',
    ...read, status: 'real',
    handler: (ctx: V1Context) => extensionRoute(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/plugins/extensions/{plugin_path}', action: 'v1.plugins.extensions.post',
    permission: 'plugins.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: (ctx: V1Context) => extensionRoute(ctx),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/plugins/extensions/{plugin_path}', action: 'v1.plugins.extensions.put',
    permission: 'plugins.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: (ctx: V1Context) => extensionRoute(ctx),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/plugins/extensions/{plugin_path}', action: 'v1.plugins.extensions.patch',
    permission: 'plugins.write', risk: 'impact', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: (ctx: V1Context) => extensionRoute(ctx),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/plugins/extensions/{plugin_path}', action: 'v1.plugins.extensions.delete',
    permission: 'plugins.write', risk: 'dangerous', confirmation: true, auth: 'session',
    status: 'real', transport: 'json',
    handler: (ctx: V1Context) => extensionRoute(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/views', action: 'v1.plugins.views.list', ...read, status: 'real',
    handler: (ctx: V1Context) => listViews(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/pages', action: 'v1.plugins.pages.list', ...read, status: 'real',
    handler: (ctx: V1Context) => listViews(ctx, str(paramsOf(ctx)['plugin_id'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/views/{view_name}', action: 'v1.plugins.view.get', ...read, status: 'real',
    handler: (ctx: V1Context) => getViewEntry(ctx, str(paramsOf(ctx)['plugin_id']), str(paramsOf(ctx)['view_name'])),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/pages/{view_name}', action: 'v1.plugins.page.get', ...read, status: 'real',
    handler: (ctx: V1Context) => getViewEntry(ctx, str(paramsOf(ctx)['plugin_id']), str(paramsOf(ctx)['view_name'])),
  }),
  defineRoute({
    // AstrBot 4.28 query form; session auth + plugin.read (no view token).
    method: 'GET', path: '/api/v1/plugins/page/assets', action: 'v1.plugins.page.asset-by-id',
    permission: 'plugin.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'binary',
    handler: (ctx: V1Context) => getPageAsset(
      ctx, str(queryOf(ctx)['plugin_id']), str(queryOf(ctx)['page_name']), str(queryOf(ctx)['asset_path']),
    ),
  }),
  defineRoute({
    // AstrBot 4.28 path form; asset_path is catch-all (nested assets).
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/pages/{page_name}/assets/{asset_path}',
    action: 'v1.plugins.page.asset',
    permission: 'plugin.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'binary',
    handler: (ctx: V1Context) => getPageAsset(
      ctx, str(paramsOf(ctx)['plugin_id']), str(paramsOf(ctx)['page_name']), str(paramsOf(ctx)['asset_path']),
    ),
  }),
  defineRoute({
    // Public by design: iframe asset loads cannot send the bearer session;
    // the HMAC token in the path (scoped to plugin+view, 1h) is the credential.
    method: 'GET', path: '/api/v1/plugins/{plugin_id}/views/{view_name}/_t/{token}/{asset_path}',
    action: 'v1.plugins.view.asset',
    risk: 'read', confirmation: false, auth: 'public', status: 'real', transport: 'binary',
    handler: (ctx: V1Context) => getViewAsset(ctx),
  }),
];
