/**
 * Knowledge document import: server-path import (allowlisted root) and
 * URL import (SSRF-guarded). Security-first; see the two sections below.
 *
 * Server-path import never reads arbitrary files: every requested path must
 * resolve (realpath, so symlinks are followed before the check) to a regular
 * file inside the import root (`<dataDir>/knowledge-import` unless the host
 * configures another root). Anything outside is rejected before any file is
 * read. The final component is then opened with O_NOFOLLOW so a symlink
 * swapped in after the realpath check cannot redirect the read.
 *
 * URL import only fetches http/https on the default port, with no embedded
 * credentials. The hostname is resolved first and *every* answer must be a
 * public address (loopback/private/link-local/CGNAT/documentation/multicast/
 * reserved, IPv4-mapped and other special IPv6 forms are all rejected; a
 * single non-public answer fails the whole request). The connection then
 * pins those validated addresses through a custom DNS lookup, so a second
 * resolution (DNS rebinding) cannot substitute a different address, while
 * Host header and TLS SNI/certificate validation still use the hostname.
 * Redirects are followed manually (max 5), each hop re-validated the same
 * way, and https -> http downgrades are refused. The body is streamed with
 * a hard byte cap and an overall deadline; only text content types (or a
 * missing content type with a text file extension) are accepted.
 *
 * Resolver/fetcher are dependency-injected for tests; production defaults
 * are the real DNS lookup and the pinning http/https request below. There
 * is deliberately no switch to disable the SSRF checks.
 */

import { promises as dns } from 'node:dns';
import { constants as fsConstants, promises as fs } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';

import { BINARY_EXTENSIONS, extractBinaryDocumentText, SUPPORTED_FORMATS_LABEL } from './extract.js';

/** Mirrors KnowledgeBaseStore's MAX_DOC; imported docs obey the upload cap. */
export const MAX_IMPORT_BYTES = 512 * 1024;
export const MAX_IMPORT_FILES = 50;
export const IMPORT_URL_TIMEOUT_MS = 15_000;
export const IMPORT_URL_MAX_REDIRECTS = 5;

/** Text extensions accepted by every ingest path (upload/import/import-url).
 * ZIP-container formats (docx/pptx/xlsx/epub/odt/ods/odp, see extract.ts)
 * are additionally accepted by upload and server-path import; URL import
 * stays text-only. PDF / legacy OLE formats are never accepted. */
export const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'rst', 'adoc', 'text', 'log', 'csv', 'tsv',
  'json', 'yaml', 'yml', 'toml', 'ini', 'xml', 'html', 'htm',
]);

export class KnowledgeImportError extends Error {
  /** HTTP status the admin layer should surface for this failure. */
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'KnowledgeImportError';
    this.status = status;
  }
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

// ---------------------------------------------------------------------------
// Server-path import (allowlisted root)
// ---------------------------------------------------------------------------

export interface ImportedFile {
  /** Basename used as the document name. */
  name: string;
  text: string;
  byteLength: number;
}

/**
 * Resolve one requested path against the import root without reading it.
 * Returns the real path, or throws KnowledgeImportError(403) when the path
 * escapes the root (traversal, absolute path elsewhere, symlink escape).
 * Existence/type/size problems are *not* decided here; see readImportFile.
 */
export async function resolveImportPath(rootDir: string, requested: string): Promise<string> {
  if (!requested || requested.includes('\0')) {
    throw new KnowledgeImportError(400, 'import path is empty or invalid');
  }
  let root: string;
  try {
    root = await fs.realpath(rootDir);
  } catch {
    throw new KnowledgeImportError(
      400,
      `knowledge import directory does not exist: ${rootDir} (create it and place files there, or use document upload)`,
    );
  }
  const candidate = path.isAbsolute(requested)
    ? path.normalize(requested)
    : path.resolve(root, requested);
  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch {
    // Nonexistent (or dangling symlink): still enforce containment on the
    // lexical path so "../secret" is a 403, not a probing oracle. A path
    // lexically inside the root is reported by the caller as not found.
    if (candidate !== root && !candidate.startsWith(root + path.sep)) {
      throw new KnowledgeImportError(403, `import path is outside the knowledge import directory: ${requested}`);
    }
    throw new KnowledgeImportError(400, `import file not found inside the knowledge import directory: ${requested}`);
  }
  if (real === root || !real.startsWith(root + path.sep)) {
    throw new KnowledgeImportError(403, `import path is outside the knowledge import directory: ${requested}`);
  }
  return real;
}

/** Read one allowlisted file as UTF-8 text, enforcing type/extension/size. */
export async function readImportFile(rootDir: string, requested: string): Promise<ImportedFile> {
  const real = await resolveImportPath(rootDir, requested);
  const name = path.basename(real);
  const ext = extensionOf(name);
  if (!TEXT_EXTENSIONS.has(ext) && !BINARY_EXTENSIONS.has(ext)) {
    throw new KnowledgeImportError(400, `unsupported document type: ${ext || '(none)'} (supported: ${SUPPORTED_FORMATS_LABEL})`);
  }
  let handle: fs.FileHandle;
  try {
    // O_NONBLOCK so a FIFO/device in the import root cannot hang the open;
    // the fstat below then rejects anything that is not a regular file.
    handle = await fs.open(real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw new KnowledgeImportError(400, `cannot open import file ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new KnowledgeImportError(400, `import path is not a regular file: ${requested}`);
    }
    if (stat.size > MAX_IMPORT_BYTES) {
      throw new KnowledgeImportError(400, `document too large: ${name} is ${stat.size} bytes (max ${MAX_IMPORT_BYTES})`);
    }
    const buffer = await handle.readFile();
    if (buffer.byteLength > MAX_IMPORT_BYTES) {
      throw new KnowledgeImportError(400, `document too large: ${name} exceeds ${MAX_IMPORT_BYTES} bytes`);
    }
    if (BINARY_EXTENSIONS.has(ext)) {
      try {
        return { name, text: extractBinaryDocumentText(name, buffer), byteLength: buffer.byteLength };
      } catch (error) {
        throw new KnowledgeImportError(400, error instanceof Error ? error.message : String(error));
      }
    }
    return { name, text: decodeText(buffer, undefined, name), byteLength: buffer.byteLength };
  } finally {
    await handle.close();
  }
}

function decodeText(buffer: Buffer, charset: string | undefined, label: string): string {
  try {
    return new TextDecoder(charset || 'utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new KnowledgeImportError(400, `document is not valid ${charset || 'utf-8'} text: ${label}`);
  }
}

// ---------------------------------------------------------------------------
// URL import (SSRF-guarded)
// ---------------------------------------------------------------------------

export interface ResolvedAddress {
  address: string;
  family: number;
}

export interface ImportUrlResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
}

export interface ImportUrlDeps {
  /** DNS resolution seam (tests); default: dns.lookup(all). */
  lookup?: (hostname: string) => Promise<ResolvedAddress[]>;
  /**
   * Request seam (tests). Receives only URLs whose hostname resolved to
   * `addresses` (all public); the default implementation pins them.
   */
  request?: (url: URL, addresses: ResolvedAddress[], signal: AbortSignal) => Promise<ImportUrlResponse>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

function ipv4ToInt(ip: string): number | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet > 255) return undefined;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

const IPV4_NON_PUBLIC: Array<[number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8 "this host"
  [0x0a000000, 8], // 10.0.0.0/8 private
  [0x64400000, 10], // 100.64.0.0/10 CGNAT shared
  [0x7f000000, 8], // 127.0.0.0/8 loopback
  [0xa9fe0000, 16], // 169.254.0.0/16 link-local (cloud metadata)
  [0xac100000, 12], // 172.16.0.0/12 private
  [0xc0000000, 24], // 192.0.0.0/24 IETF special
  [0xc0000200, 24], // 192.0.2.0/24 TEST-NET-1
  [0xc0586300, 24], // 192.88.99.0/24 6to4 relay (deprecated)
  [0xc0a80000, 16], // 192.168.0.0/16 private
  [0xc6120000, 15], // 198.18.0.0/15 benchmarking
  [0xc6336400, 24], // 198.51.100.0/24 TEST-NET-2
  [0xcb007100, 24], // 203.0.113.0/24 TEST-NET-3
  [0xe0000000, 4], // 224.0.0.0/4 multicast
  [0xf0000000, 4], // 240.0.0.0/4 reserved (incl. broadcast)
];

function isPublicIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === undefined) return false;
  return !IPV4_NON_PUBLIC.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) === (base & mask);
  });
}

/** Expand an IPv6 literal to eight 16-bit groups, or undefined if invalid. */
function ipv6Groups(ip: string): number[] | undefined {
  let rest = ip.toLowerCase();
  // Embedded dotted-quad tail (::ffff:127.0.0.1) -> two hex groups.
  const v4Tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(rest);
  if (v4Tail) {
    const value = ipv4ToInt(v4Tail[1]!);
    if (value === undefined) return undefined;
    rest = `${rest.slice(0, v4Tail.index)}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`;
  }
  const halves = rest.split('::');
  if (halves.length > 2) return undefined;
  const parse = (part: string): number[] | undefined => {
    if (!part) return [];
    const groups: number[] = [];
    for (const piece of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return undefined;
      groups.push(parseInt(piece, 16));
    }
    return groups;
  };
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  if (!head || !tail) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  if (head.length + tail.length > 7) return undefined;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

function isPublicIpv6(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return false;
  // IPv4-mapped ::ffff:a.b.c.d: judge the embedded IPv4 address.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return isPublicIpv4(`${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`);
  }
  // Only global unicast 2000::/3 can be public; this alone rejects
  // unspecified/loopback, ULA fc00::/7, link-local fe80::/10, multicast
  // ff00::/8, discard 100::/64, NAT64 64:ff9b::/96, SRv6 5f00::/16, etc.
  if ((g[0]! & 0xe000) !== 0x2000) return false;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x2001 && g[1] === 0x0000) return false; // Teredo (embeds IPv4)
  if (g[0] === 0x2001 && g[1] === 0x0002) return false; // benchmarking
  if (g[0] === 0x2001 && (g[1]! & 0xfff0) === 0x0010) return false; // ORCHID
  if (g[0] === 0x2001 && (g[1]! & 0xfff0) === 0x0020) return false; // ORCHIDv2
  if (g[0] === 0x2002) return false; // 6to4 (embeds IPv4)
  if (g[0] === 0x3fff && (g[1]! & 0xf000) === 0) return false; // documentation 3fff::/20
  return true;
}

/** True only for globally routable unicast addresses. Fail closed. */
export function isPublicIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isPublicIpv4(ip);
  if (family === 6) return isPublicIpv6(ip);
  return false;
}

async function defaultLookup(hostname: string): Promise<ResolvedAddress[]> {
  const rows = await dns.lookup(hostname, { all: true, verbatim: true });
  return rows.map((row) => ({ address: row.address, family: row.family }));
}

/**
 * Default fetcher: plain http/https request whose DNS lookup is pinned to
 * the pre-validated addresses. The URL hostname stays in place, so the Host
 * header, TLS SNI and certificate check all use the real hostname.
 */
function pinnedRequest(url: URL, addresses: ResolvedAddress[], signal: AbortSignal): Promise<ImportUrlResponse> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      url,
      {
        method: 'GET',
        signal,
        headers: { accept: 'text/*, application/json, application/xml;q=0.9', 'user-agent': 'moa/1.0 knowledge import (formerly MohoBot)' },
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
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: res as AsyncIterable<Uint8Array>,
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}


/** Best-effort bounded drain so redirect/error sockets are released. */
async function discardBody(body: AsyncIterable<Uint8Array>): Promise<void> {
  try {
    let total = 0;
    for await (const chunk of body) {
      total += chunk.byteLength;
      if (total > 256 * 1024) break;
    }
  } catch { /* ignore */ }
}

function parseImportUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new KnowledgeImportError(400, `invalid import url: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new KnowledgeImportError(400, `import url scheme is not allowed: ${url.protocol} (http/https only)`);
  }
  if (url.username || url.password) {
    throw new KnowledgeImportError(400, 'import url must not contain credentials');
  }
  if (!url.hostname) {
    throw new KnowledgeImportError(400, 'import url has no host');
  }
  const defaultPort = url.protocol === 'https:' ? '443' : '80';
  if (url.port && url.port !== defaultPort) {
    throw new KnowledgeImportError(400, `import url port is not allowed: ${url.port} (default ${defaultPort} only)`);
  }
  return url;
}

async function validatedAddresses(url: URL, lookup: (hostname: string) => Promise<ResolvedAddress[]>): Promise<ResolvedAddress[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: ResolvedAddress[];
  if (isIP(hostname)) {
    addresses = [{ address: hostname, family: isIP(hostname) }];
  } else {
    try {
      addresses = await lookup(hostname);
    } catch (error) {
      throw new KnowledgeImportError(502, `cannot resolve import url host ${hostname}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (addresses.length === 0) {
    throw new KnowledgeImportError(502, `cannot resolve import url host ${hostname}: no addresses`);
  }
  for (const { address } of addresses) {
    if (!isPublicIp(address)) {
      throw new KnowledgeImportError(
        400,
        `import url host ${hostname} resolves to a non-public address (${address}); refusing to fetch`,
      );
    }
  }
  return addresses;
}

const TEXT_CONTENT_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/xhtml+xml',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/javascript',
]);

function documentNameFor(url: URL, contentType: string): string {
  let base = '';
  try {
    base = decodeURIComponent(path.posix.basename(url.pathname));
  } catch {
    base = path.posix.basename(url.pathname);
  }
  base = base.replace(/[\\/:*?"<>|\0-\x1f]/g, '_').slice(0, 100);
  if (!base || base === '.' || base === '..') base = 'imported';
  if (!TEXT_EXTENSIONS.has(extensionOf(base))) {
    const ext = contentType === 'text/html' || contentType === 'application/xhtml+xml' ? 'html'
      : contentType === 'application/json' ? 'json'
      : contentType === 'text/markdown' ? 'md'
      : 'txt';
    base = `${base}.${ext}`;
  }
  return base;
}

/**
 * Fetch one URL as a text document under the SSRF/size/timeout rules above.
 * Throws KnowledgeImportError with an honest status/message on any failure.
 */
export async function fetchImportUrl(rawUrl: string, deps: ImportUrlDeps = {}): Promise<ImportedFile> {
  const lookup = deps.lookup ?? defaultLookup;
  const request = deps.request ?? pinnedRequest;
  const timeoutMs = deps.timeoutMs ?? IMPORT_URL_TIMEOUT_MS;
  const maxBytes = deps.maxBytes ?? MAX_IMPORT_BYTES;
  const maxRedirects = deps.maxRedirects ?? IMPORT_URL_MAX_REDIRECTS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  try {
    let url = parseImportUrl(rawUrl);
    for (let hop = 0; ; hop++) {
      const addresses = await validatedAddresses(url, lookup);
      let response: ImportUrlResponse;
      try {
        response = await request(url, addresses, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) {
          throw new KnowledgeImportError(504, `import url fetch timed out after ${timeoutMs}ms: ${url.href}`);
        }
        throw new KnowledgeImportError(502, `import url fetch failed for ${url.href}: ${error instanceof Error ? error.message : String(error)}`);
      }

      if (response.status >= 300 && response.status < 400) {
        // Drain best-effort so sockets are released, but never read a body.
        await discardBody(response.body);
        const location = response.headers['location'];
        const target = Array.isArray(location) ? location[0] : location;
        if (!target) {
          throw new KnowledgeImportError(502, `import url returned ${response.status} without a Location header: ${url.href}`);
        }
        if (hop >= maxRedirects) {
          throw new KnowledgeImportError(502, `import url exceeded ${maxRedirects} redirects: ${rawUrl}`);
        }
        const next = parseImportUrl(new URL(target, url).href);
        if (url.protocol === 'https:' && next.protocol === 'http:') {
          throw new KnowledgeImportError(400, `import url redirect downgrades https to http: ${next.href}`);
        }
        url = next;
        continue;
      }
      if (response.status !== 200) {
        await discardBody(response.body);
        throw new KnowledgeImportError(502, `import url returned HTTP ${response.status}: ${url.href}`);
      }

      const rawType = response.headers['content-type'];
      const contentTypeHeader = (Array.isArray(rawType) ? rawType[0] : rawType) ?? '';
      const [mediaTypeRaw, ...params] = contentTypeHeader.split(';');
      const mediaType = (mediaTypeRaw ?? '').trim().toLowerCase();
      const charsetParam = params.map((p) => p.trim()).find((p) => p.toLowerCase().startsWith('charset='));
      const charset = charsetParam?.slice('charset='.length).replace(/^"|"$/g, '').trim() || undefined;
      const name = documentNameFor(url, mediaType);
      // Missing content type: judge by the URL path extension, not the
      // synthesized document name (which always gains a text extension).
      const typeOk = mediaType.startsWith('text/') || TEXT_CONTENT_TYPES.has(mediaType)
        || (mediaType === '' && TEXT_EXTENSIONS.has(extensionOf(path.posix.basename(url.pathname))));
      if (!typeOk) {
        await discardBody(response.body);
        throw new KnowledgeImportError(400, `import url content type is not text: ${mediaType || '(missing)'} (${url.href})`);
      }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await discardBody(response.body);
        throw new KnowledgeImportError(400, `document too large: ${url.href} declares ${declared} bytes (max ${maxBytes})`);
      }

      const encoding = String(response.headers['content-encoding'] ?? '').trim().toLowerCase();
      const decoder = encoding === 'gzip' || encoding === 'x-gzip' ? zlib.createGunzip()
        : encoding === 'deflate' ? zlib.createInflate()
        : encoding === 'br' ? zlib.createBrotliDecompress()
        : undefined;
      if (encoding && encoding !== 'identity' && !decoder) {
        await discardBody(response.body);
        throw new KnowledgeImportError(502, 'import url uses unsupported content-encoding: ' + encoding + ' (' + url.href + ')');
      }
      // The byte cap applies to the decompressed text (zip-bomb safe).
      const bodyStream: AsyncIterable<Uint8Array> = decoder
        ? (Readable.from(response.body).pipe(decoder) as AsyncIterable<Uint8Array>)
        : response.body;
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for await (const chunk of bodyStream) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buffer.byteLength;
          if (total > maxBytes) {
            controller.abort(new Error('response too large'));
            throw new KnowledgeImportError(400, `document too large: ${url.href} exceeds ${maxBytes} bytes`);
          }
          chunks.push(buffer);
        }
      } catch (error) {
        if (error instanceof KnowledgeImportError) throw error;
        if (controller.signal.aborted) {
          throw new KnowledgeImportError(504, `import url fetch timed out after ${timeoutMs}ms: ${url.href}`);
        }
        throw new KnowledgeImportError(502, `import url fetch failed for ${url.href}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const buffer = Buffer.concat(chunks);
      return { name, text: decodeText(buffer, charset, url.href), byteLength: buffer.byteLength };
    }
  } finally {
    clearTimeout(timer);
  }
}
