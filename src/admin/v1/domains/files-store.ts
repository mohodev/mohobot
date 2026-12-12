/**
 * Generic file/attachment storage for the AstrBot-compatible /api/v1 surface.
 *
 * Layout (all mutable state under the controlled data directory):
 *   <dataDir>/files/objects/<attachment_id><ext>   file bytes (generated names)
 *   <dataDir>/files/tmp/                           in-flight single/chunk writes
 *   <dataDir>/files/files.db                       SQLite metadata (never JSON)
 *
 * The metadata database is a dedicated SQLite file rather than a second
 * connection to data/mohobot.db, whose owner documents that no second
 * connection may be opened against it. Callers that already own a database
 * handle can inject `dbPath` (or a ready FilesStore via route deps).
 *
 * Security policy:
 * - Original filenames are metadata only; bytes are always stored under a
 *   generated `<uuid><ext>` name, so a hostile name can never choose a path.
 * - Names containing path separators, `..`, NUL/control characters or an
 *   absolute path are rejected outright (400), never silently rewritten.
 * - Extension whitelist (below) decides the canonical MIME type; the
 *   client-supplied Content-Type is advisory and only disambiguates
 *   audio/video containers (webm/ogg). Executable/script extensions
 *   (exe/dll/sh/bat/js/html/php/...) are not on the list and are rejected.
 * - Common binary formats (png/jpeg/gif/webp/pdf/zip/gzip) are magic-byte
 *   checked so a renamed payload cannot masquerade as an image/archive.
 * - Reads resolve the stored name inside objects/ and refuse symlinks and
 *   any realpath escaping the objects directory.
 * - Size caps: maxFileBytes for a finished file (single or chunked total),
 *   chunkSize for one chunk. Both are injectable for tests/other domains
 *   (plugins/backups may construct their own store with different limits).
 * - Quotas: per-owner and global byte quotas over finished files plus
 *   in-flight chunked-upload reservations, so parallel sessions cannot
 *   bypass the cap. Defaults 2 GiB/owner and 8 GiB total; injectable via
 *   options or MOHO_FILES_QUOTA_OWNER_BYTES / MOHO_FILES_QUOTA_TOTAL_BYTES
 *   (0 = unlimited). Over-quota uploads fail 413 `quota_exceeded` at
 *   put/init time and are re-checked at complete time.
 * - Cleanup (constructor/startup + throttled cleanupIfDue() on write
 *   paths and from the admin server's Maritime wake path alongside
 *   pollOnce; no timers, and the host may call cleanup() directly):
 *   expired upload
 *   sessions, stale tmp files / orphan session dirs, expired file
 *   tokens, orphan objects (on disk, no DB record) and dangling records
 *   (DB record, object gone). Reference policy: a file with a DB record
 *   is NEVER deleted by cleanup -- chat attachment refs and knowledge
 *   entries resolve through that record, so recorded files are treated
 *   as referenced. Only unreachable bytes (no record) and records whose
 *   bytes are already gone are reclaimed, and only after a grace period
 *   (default 1 h) so in-flight finalize (rename-then-insert) and
 *   just-started sessions are never raced. If *every* record is
 *   dangling, record pruning is skipped entirely (unmounted/mispointed
 *   data dir is far more likely than total object loss).
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { resolveDataDir } from '../../../core/data-dir.js';

export const DEFAULT_MAX_FILE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;
export const DEFAULT_UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_FILE_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MAX_FILE_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
export const DEFAULT_QUOTA_BYTES_PER_OWNER = 2 * 1024 * 1024 * 1024;
export const DEFAULT_QUOTA_BYTES_TOTAL = 8 * 1024 * 1024 * 1024;
export const DEFAULT_CLEANUP_GRACE_MS = 60 * 60 * 1000;
export const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/** Env byte quota: non-negative safe integer, 0 = unlimited, else ignored. */
function envBytes(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Extension -> canonical MIME type. Anything not listed is rejected (415). */
export const ALLOWED_FILE_TYPES: Readonly<Record<string, string>> = {
  // images
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  svg: 'image/svg+xml',
  // audio (chat voice notes: webm/ogg/m4a/wav/mp3)
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  flac: 'audio/flac', aac: 'audio/aac', opus: 'audio/opus',
  // video
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  // documents / text
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown',
  csv: 'text/csv', json: 'application/json', log: 'text/plain',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  epub: 'application/epub+zip', rtf: 'application/rtf',
  // archives (plugin install / backups / skill packs reuse this store)
  zip: 'application/zip', tar: 'application/x-tar', gz: 'application/gzip',
  tgz: 'application/gzip', bz2: 'application/x-bzip2', xz: 'application/x-xz',
  '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
};

/** MIME type -> extension, for uploads whose filename carries no extension. */
const EXTENSION_BY_MIME: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(ALLOWED_FILE_TYPES).map(([ext, mime]) => [mime, ext]),
);

export type FileKind = 'image' | 'record' | 'video' | 'file';

export interface FileMetadata {
  id: string;
  /** Generated on-disk name (`<id><ext>`); the frontend's stored_filename. */
  storedFilename: string;
  originalName: string;
  contentType: string;
  size: number;
  sha256: string;
  owner: string | null;
  createdAt: string;
}

export interface UploadSession {
  uploadId: string;
  originalName: string;
  contentType: string;
  totalSize: number;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: number[];
  owner: string | null;
  expiresAt: string;
}

export interface FilesStoreOptions {
  /** Repository root; files live under `<rootDir>/data/files`. */
  rootDir?: string;
  /** Explicit data directory; files live under `<dataDir>/files`. Wins over rootDir. */
  dataDir?: string;
  /** Explicit SQLite metadata path. Defaults to `<dataDir>/files/files.db`. */
  dbPath?: string;
  maxFileBytes?: number;
  chunkSize?: number;
  uploadSessionTtlMs?: number;
  /** Allow zero-byte files (default false; chat attachments must be non-empty). */
  allowEmpty?: boolean;
  /** Per-owner quota over finished + reserved bytes; 0 = unlimited. */
  quotaBytesPerOwner?: number;
  /** Global quota over finished + reserved bytes; 0 = unlimited. */
  quotaBytesTotal?: number;
  /** Age before tmp/orphan/dangling cleanup may reclaim (default 1 h). */
  cleanupGraceMs?: number;
  /** Minimum spacing between opportunistic cleanups (default 1 h). */
  cleanupIntervalMs?: number;
  /** Run cleanup in the constructor (default true; never blocks boot). */
  cleanupOnStart?: boolean;
  now?: () => number;
}

export interface FilesUsage {
  bytes: number;
  files: number;
  /** Bytes reserved by unexpired chunked-upload sessions. */
  pendingBytes: number;
  pendingSessions: number;
}

export interface FilesQuotaStatus extends FilesUsage {
  /** 0 = unlimited. */
  quotaBytesTotal: number;
  /** 0 = unlimited. */
  quotaBytesPerOwner: number;
}

export interface FilesCleanupReport {
  expiredSessions: number;
  orphanSessionDirs: number;
  tmpFiles: number;
  tmpBytes: number;
  expiredTokens: number;
  orphanObjects: number;
  orphanObjectBytes: number;
  danglingRecords: number;
  /** Dangling records kept (too young, or all-dangling safety guard). */
  danglingRecordsSkipped: number;
}

export interface OpenedFile {
  metadata: FileMetadata;
  /** Byte stream over [start, end] inclusive; transport pumps it as-is. */
  stream: fs.ReadStream;
  /** Full object size on disk. */
  size: number;
  start: number;
  end: number;
}

export class FilesStoreError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'FilesStoreError';
    this.status = status;
    this.code = code;
  }
}

function badRequest(message: string): FilesStoreError {
  return new FilesStoreError(400, 'bad_request', message);
}
function notFound(message = 'file not found'): FilesStoreError {
  return new FilesStoreError(404, 'not_found', message);
}

export function fileKind(contentType: string): FileKind {
  if (contentType.startsWith('image/')) return 'image';
  if (contentType.startsWith('audio/')) return 'record';
  if (contentType.startsWith('video/')) return 'video';
  return 'file';
}

/**
 * Validate an original filename and resolve its (extension, canonical MIME).
 * Rejects traversal/absolute/control-character names instead of sanitizing,
 * so attacks are visible as 400s rather than silently stored.
 */
export function validateUploadName(
  rawName: unknown,
  rawContentType?: unknown,
): { originalName: string; extension: string; contentType: string } {
  if (typeof rawName !== 'string' || rawName.trim() === '') {
    throw badRequest('filename is required');
  }
  const originalName = rawName.trim();
  if (
    originalName.length > 255
    || originalName.includes('/')
    || originalName.includes('\\')
    || originalName.includes('\0')
    || /[\u0000-\u001f\u007f]/.test(originalName)
    || originalName === '.'
    || originalName === '..'
    || path.isAbsolute(originalName)
  ) {
    throw badRequest('invalid filename');
  }
  const clientType = typeof rawContentType === 'string'
    ? rawContentType.split(';')[0]!.trim().toLowerCase()
    : '';
  const dot = originalName.lastIndexOf('.');
  let extension = dot > 0 ? originalName.slice(dot + 1).toLowerCase() : '';
  if (!extension && clientType && EXTENSION_BY_MIME[clientType]) {
    extension = EXTENSION_BY_MIME[clientType]!;
  }
  const canonical = ALLOWED_FILE_TYPES[extension];
  if (!canonical) {
    throw new FilesStoreError(415, 'unsupported_file_type', `file type not allowed: ${extension || '(none)'}`);
  }
  // webm/ogg carry either audio or video; trust the client's family there,
  // and only there. Everywhere else the extension decides the served type.
  let contentType = canonical;
  if ((extension === 'webm' || extension === 'ogg')
    && (clientType.startsWith('audio/') || clientType.startsWith('video/'))) {
    contentType = clientType;
  }
  return { originalName, extension, contentType };
}

/** Magic-byte check for formats where a renamed payload would be dangerous. */
function assertMagicBytes(extension: string, head: Buffer): void {
  const starts = (...bytes: number[]) => bytes.every((b, i) => head[i] === b);
  const ascii = (offset: number, text: string) =>
    head.subarray(offset, offset + text.length).toString('latin1') === text;
  let ok: boolean | undefined;
  switch (extension) {
    case 'png': ok = starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a); break;
    case 'jpg': case 'jpeg': ok = starts(0xff, 0xd8, 0xff); break;
    case 'gif': ok = ascii(0, 'GIF87a') || ascii(0, 'GIF89a'); break;
    case 'webp': ok = ascii(0, 'RIFF') && ascii(8, 'WEBP'); break;
    case 'pdf': ok = ascii(0, '%PDF-'); break;
    case 'zip': ok = starts(0x50, 0x4b, 0x03, 0x04) || starts(0x50, 0x4b, 0x05, 0x06) || starts(0x50, 0x4b, 0x07, 0x08); break;
    case 'gz': case 'tgz': ok = starts(0x1f, 0x8b); break;
    default: ok = undefined;
  }
  if (ok === false) {
    throw new FilesStoreError(415, 'content_type_mismatch', `file content does not match .${extension}`);
  }
}

interface FileRow {
  id: string; stored_filename: string; original_name: string;
  content_type: string; size: number; sha256: string;
  owner: string | null; created_at: string;
}
interface SessionRow {
  upload_id: string; original_name: string; content_type: string;
  extension: string; total_size: number; chunk_size: number;
  total_chunks: number; owner: string | null; created_at: number; expires_at: number;
}

function toMetadata(row: FileRow): FileMetadata {
  return {
    id: row.id,
    storedFilename: row.stored_filename,
    originalName: row.original_name,
    contentType: row.content_type,
    size: row.size,
    sha256: row.sha256,
    owner: row.owner,
    createdAt: row.created_at,
  };
}

export class FilesStore {
  readonly dataDir: string;
  readonly filesDir: string;
  readonly objectsDir: string;
  readonly maxFileBytes: number;
  readonly chunkSize: number;
  readonly quotaBytesPerOwner: number;
  readonly quotaBytesTotal: number;
  readonly #tmpDir: string;
  readonly #sessionTtlMs: number;
  readonly #allowEmpty: boolean;
  readonly #cleanupGraceMs: number;
  readonly #cleanupIntervalMs: number;
  readonly #now: () => number;
  #lastCleanupAt = 0;
  readonly #db: InstanceType<typeof Database>;

  constructor(opts: FilesStoreOptions = {}) {
    // Explicit dataDir > MOHO_DATA_DIR > <rootDir>/data (core/data-dir.ts).
    this.dataDir = resolveDataDir({ dataDir: opts.dataDir, rootDir: opts.rootDir });
    this.filesDir = path.join(this.dataDir, 'files');
    this.objectsDir = path.join(this.filesDir, 'objects');
    this.#tmpDir = path.join(this.filesDir, 'tmp');
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.quotaBytesPerOwner = opts.quotaBytesPerOwner
      ?? envBytes('MOHO_FILES_QUOTA_OWNER_BYTES') ?? DEFAULT_QUOTA_BYTES_PER_OWNER;
    this.quotaBytesTotal = opts.quotaBytesTotal
      ?? envBytes('MOHO_FILES_QUOTA_TOTAL_BYTES') ?? DEFAULT_QUOTA_BYTES_TOTAL;
    this.#sessionTtlMs = opts.uploadSessionTtlMs ?? DEFAULT_UPLOAD_SESSION_TTL_MS;
    this.#allowEmpty = opts.allowEmpty ?? false;
    this.#cleanupGraceMs = opts.cleanupGraceMs ?? DEFAULT_CLEANUP_GRACE_MS;
    this.#cleanupIntervalMs = opts.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    this.#now = opts.now ?? Date.now;
    if (!(this.maxFileBytes > 0) || !(this.chunkSize > 0)
      || !(this.quotaBytesPerOwner >= 0) || !(this.quotaBytesTotal >= 0)
      || !(this.#cleanupGraceMs >= 0) || !(this.#cleanupIntervalMs >= 0)) {
      throw new Error('files store limits must be positive (quotas may be 0 = unlimited)');
    }
    fs.mkdirSync(this.objectsDir, { recursive: true });
    fs.mkdirSync(this.#tmpDir, { recursive: true });
    const dbPath = opts.dbPath ?? path.join(this.filesDir, 'files.db');
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.#db = new Database(dbPath);
    this.#db.pragma('journal_mode = WAL');
    this.#db.pragma('foreign_keys = ON');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        stored_filename TEXT NOT NULL UNIQUE,
        original_name TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        owner TEXT,
        created_at TEXT NOT NULL,
        token_hash TEXT UNIQUE,
        token_expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS files_original_name ON files(original_name);
      CREATE TABLE IF NOT EXISTS file_upload_sessions (
        upload_id TEXT PRIMARY KEY,
        original_name TEXT NOT NULL,
        content_type TEXT NOT NULL,
        extension TEXT NOT NULL,
        total_size INTEGER NOT NULL,
        chunk_size INTEGER NOT NULL,
        total_chunks INTEGER NOT NULL,
        owner TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS file_upload_chunks (
        upload_id TEXT NOT NULL REFERENCES file_upload_sessions(upload_id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        size INTEGER NOT NULL,
        PRIMARY KEY (upload_id, chunk_index)
      );
    `);
    if (opts.cleanupOnStart ?? true) {
      try { this.cleanup(); } catch { /* startup cleanup never blocks boot */ }
    }
  }

  close(): void {
    this.#db.close();
  }

  // ---- single-shot upload -------------------------------------------------

  put(input: {
    filename: unknown;
    contentType?: unknown;
    data: Buffer;
    owner?: string | null;
  }): FileMetadata {
    const { originalName, extension, contentType } =
      validateUploadName(input.filename, input.contentType);
    if (!Buffer.isBuffer(input.data)) throw badRequest('file data is required');
    this.#assertSize(input.data.length);
    this.cleanupIfDue();
    this.#assertQuota(input.owner ?? null, input.data.length);
    assertMagicBytes(extension, input.data.subarray(0, 16));
    const id = randomUUID();
    const storedFilename = `${id}.${extension}`;
    const tmpPath = path.join(this.#tmpDir, `${id}.part`);
    fs.writeFileSync(tmpPath, input.data, { flag: 'wx' });
    try {
      const sha256 = createHash('sha256').update(input.data).digest('hex');
      return this.#finalize(tmpPath, {
        id, storedFilename, originalName, contentType,
        size: input.data.length, sha256, owner: input.owner ?? null,
      });
    } catch (error) {
      fs.rmSync(tmpPath, { force: true });
      throw error;
    }
  }

  // ---- chunked upload -----------------------------------------------------

  initUpload(input: {
    filename: unknown;
    totalSize: unknown;
    contentType?: unknown;
    owner?: string | null;
  }): UploadSession {
    const { originalName, extension, contentType } =
      validateUploadName(input.filename, input.contentType);
    const totalSize = typeof input.totalSize === 'number' ? input.totalSize : NaN;
    if (!Number.isSafeInteger(totalSize)) throw badRequest('total_size must be an integer');
    this.#assertSize(totalSize);
    this.cleanupIfDue();
    this.#assertQuota(input.owner ?? null, totalSize);
    const uploadId = randomUUID();
    const totalChunks = Math.max(1, Math.ceil(totalSize / this.chunkSize));
    const now = this.#now();
    fs.mkdirSync(this.#sessionDir(uploadId), { recursive: true });
    this.#db.prepare(
      `INSERT INTO file_upload_sessions
       (upload_id, original_name, content_type, extension, total_size, chunk_size, total_chunks, owner, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(uploadId, originalName, contentType, extension, totalSize,
      this.chunkSize, totalChunks, input.owner ?? null, now, now + this.#sessionTtlMs);
    return this.#sessionView(this.#mustSession(uploadId));
  }

  putChunk(uploadId: string, chunkIndex: unknown, data: Buffer): UploadSession {
    const session = this.#mustSession(uploadId);
    const index = typeof chunkIndex === 'number' ? chunkIndex
      : typeof chunkIndex === 'string' && /^\d+$/.test(chunkIndex) ? Number(chunkIndex) : NaN;
    if (!Number.isSafeInteger(index) || index < 0 || index >= session.total_chunks) {
      throw badRequest('chunk_index out of range');
    }
    if (!Buffer.isBuffer(data)) throw badRequest('chunk data is required');
    const expected = index === session.total_chunks - 1
      ? session.total_size - session.chunk_size * (session.total_chunks - 1)
      : session.chunk_size;
    if (data.length > session.chunk_size || data.length > this.maxFileBytes) {
      throw new FilesStoreError(413, 'file_too_large', 'chunk exceeds size limit');
    }
    if (data.length !== expected) {
      throw badRequest(`chunk ${index} must be ${expected} bytes, got ${data.length}`);
    }
    // Idempotent re-upload of the same index (frontend retries chunks):
    // write beside, then rename over, so a torn write never counts.
    const dir = this.#sessionDir(session.upload_id);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(dir, `${index}.part.${randomBytes(4).toString('hex')}`);
    fs.writeFileSync(tmpPath, data, { flag: 'wx' });
    fs.renameSync(tmpPath, path.join(dir, `${index}.part`));
    this.#db.prepare(
      `INSERT INTO file_upload_chunks (upload_id, chunk_index, size) VALUES (?, ?, ?)
       ON CONFLICT(upload_id, chunk_index) DO UPDATE SET size = excluded.size`,
    ).run(session.upload_id, index, data.length);
    return this.#sessionView(session);
  }

  uploadStatus(uploadId: string): UploadSession {
    return this.#sessionView(this.#mustSession(uploadId));
  }

  async completeUpload(uploadId: string): Promise<FileMetadata> {
    const session = this.#mustSession(uploadId);
    const received = this.#receivedChunks(session.upload_id);
    if (received.length !== session.total_chunks) {
      throw new FilesStoreError(409, 'upload_incomplete',
        `upload incomplete: ${received.length}/${session.total_chunks} chunks received`);
    }
    // Usage may have grown since init reserved space; re-check before
    // assembling. On failure the session is kept so the caller can free
    // space and retry complete before the session expires.
    this.#assertQuota(session.owner, session.total_size, session.upload_id);
    const id = randomUUID();
    const storedFilename = `${id}.${session.extension}`;
    const tmpPath = path.join(this.#tmpDir, `${id}.part`);
    const hash = createHash('sha256');
    let size = 0;
    let head = Buffer.alloc(0);
    const out = fs.createWriteStream(tmpPath, { flags: 'wx' });
    try {
      for (let index = 0; index < session.total_chunks; index++) {
        const chunkPath = this.#chunkPath(session.upload_id, index);
        for await (const piece of fs.createReadStream(chunkPath)) {
          const buffer = piece as Buffer;
          if (head.length < 16) head = Buffer.concat([head, buffer]).subarray(0, 16);
          hash.update(buffer);
          size += buffer.length;
          if (!out.write(buffer)) await new Promise<void>((r) => out.once('drain', r));
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.end((error?: Error | null) => (error ? reject(error) : resolve()));
      });
    } catch (error) {
      out.destroy();
      fs.rmSync(tmpPath, { force: true });
      throw error;
    }
    try {
      if (size !== session.total_size) {
        throw new FilesStoreError(409, 'upload_incomplete', 'assembled size does not match total_size');
      }
      assertMagicBytes(session.extension, head);
      const metadata = this.#finalize(tmpPath, {
        id, storedFilename, originalName: session.original_name,
        contentType: session.content_type, size,
        sha256: hash.digest('hex'), owner: session.owner,
      });
      this.#dropSession(session.upload_id);
      return metadata;
    } catch (error) {
      fs.rmSync(tmpPath, { force: true });
      throw error;
    }
  }

  abortUpload(uploadId: string): boolean {
    const session = this.#session(uploadId);
    if (!session) return false;
    this.#dropSession(session.upload_id);
    return true;
  }

  cleanupExpiredSessions(): number {
    const expired = this.#db.prepare(
      'SELECT upload_id FROM file_upload_sessions WHERE expires_at <= ?',
    ).all(this.#now()) as Array<{ upload_id: string }>;
    for (const row of expired) this.#dropSession(row.upload_id);
    return expired.length;
  }

  // ---- usage / quota ------------------------------------------------------

  /** Finished + reserved usage; omit owner for global, null for ownerless. */
  usage(owner?: string | null): FilesUsage {
    const where = owner === undefined ? '' : owner === null ? 'WHERE owner IS NULL' : 'WHERE owner = ?';
    const args = owner === undefined || owner === null ? [] : [owner];
    const finished = this.#db.prepare(
      `SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS files FROM files ${where}`,
    ).get(...args) as { bytes: number; files: number };
    const pendingWhere = owner === undefined
      ? 'WHERE expires_at > ?'
      : owner === null
        ? 'WHERE expires_at > ? AND owner IS NULL'
        : 'WHERE expires_at > ? AND owner = ?';
    const pending = this.#db.prepare(
      `SELECT COALESCE(SUM(total_size), 0) AS bytes, COUNT(*) AS sessions
       FROM file_upload_sessions ${pendingWhere}`,
    ).get(this.#now(), ...args) as { bytes: number; sessions: number };
    return {
      bytes: finished.bytes, files: finished.files,
      pendingBytes: pending.bytes, pendingSessions: pending.sessions,
    };
  }

  quotaStatus(): FilesQuotaStatus {
    return {
      ...this.usage(),
      quotaBytesTotal: this.quotaBytesTotal,
      quotaBytesPerOwner: this.quotaBytesPerOwner,
    };
  }

  #pendingBytes(owner: string | null | undefined, excludeUploadId?: string): number {
    const clauses = ['expires_at > ?'];
    const args: unknown[] = [this.#now()];
    if (owner === null) clauses.push('owner IS NULL');
    else if (owner !== undefined) { clauses.push('owner = ?'); args.push(owner); }
    if (excludeUploadId) { clauses.push('upload_id != ?'); args.push(excludeUploadId); }
    const row = this.#db.prepare(
      `SELECT COALESCE(SUM(total_size), 0) AS bytes FROM file_upload_sessions
       WHERE ${clauses.join(' AND ')}`,
    ).get(...args) as { bytes: number };
    return row.bytes;
  }

  #assertQuota(owner: string | null, additionalBytes: number, excludeUploadId?: string): void {
    if (this.quotaBytesTotal > 0) {
      const used = this.usage().bytes + this.#pendingBytes(undefined, excludeUploadId);
      if (used + additionalBytes > this.quotaBytesTotal) {
        throw new FilesStoreError(413, 'quota_exceeded',
          `files storage quota exceeded: global limit is ${this.quotaBytesTotal} bytes `
          + `(${used} in use/reserved, upload needs ${additionalBytes})`);
      }
    }
    // Ownerless internal writes are bounded by the global quota only;
    // routed uploads always carry a principal id as owner.
    if (owner !== null && this.quotaBytesPerOwner > 0) {
      const used = this.usage(owner).bytes + this.#pendingBytes(owner, excludeUploadId);
      if (used + additionalBytes > this.quotaBytesPerOwner) {
        throw new FilesStoreError(413, 'quota_exceeded',
          `files storage quota exceeded: per-owner limit is ${this.quotaBytesPerOwner} bytes `
          + `(${used} in use/reserved, upload needs ${additionalBytes})`);
      }
    }
  }

  // ---- expiry / orphan cleanup ---------------------------------------------

  /**
   * Reclaim expired/unreachable state. Never deletes a file that has a
   * DB record (chat/knowledge refs resolve through it); see header.
   * Safe to call concurrently from several store instances on one data
   * dir: every destructive step is grace-gated or idempotent.
   */
  cleanup(): FilesCleanupReport {
    const now = this.#now();
    this.#lastCleanupAt = now;
    const cutoff = now - this.#cleanupGraceMs;
    const report: FilesCleanupReport = {
      expiredSessions: this.cleanupExpiredSessions(),
      orphanSessionDirs: 0, tmpFiles: 0, tmpBytes: 0, expiredTokens: 0,
      orphanObjects: 0, orphanObjectBytes: 0,
      danglingRecords: 0, danglingRecordsSkipped: 0,
    };
    report.expiredTokens = this.#db.prepare(
      `UPDATE files SET token_hash = NULL, token_expires_at = NULL
       WHERE token_expires_at IS NOT NULL AND token_expires_at <= ?`,
    ).run(now).changes;

    // Stale tmp files (torn single/complete writes) and session dirs
    // whose DB session is gone. Fresh entries may be in flight: keep.
    for (const entry of this.#readdirSafe(this.#tmpDir)) {
      const full = path.join(this.#tmpDir, entry.name);
      if (entry.name === 'uploads' && entry.isDirectory()) continue;
      const stat = this.#lstatSafe(full);
      if (!stat || stat.mtimeMs > cutoff || stat.isDirectory()) continue;
      try {
        fs.rmSync(full, { force: true });
        report.tmpFiles += 1;
        if (stat.isFile()) report.tmpBytes += stat.size;
      } catch { /* raced with another cleaner; not counted */ }
    }
    const liveSessions = new Set(
      (this.#db.prepare('SELECT upload_id FROM file_upload_sessions').all() as
        Array<{ upload_id: string }>).map((row) => row.upload_id),
    );
    const uploadsDir = path.join(this.#tmpDir, 'uploads');
    for (const entry of this.#readdirSafe(uploadsDir)) {
      if (liveSessions.has(entry.name)) continue;
      const full = path.join(uploadsDir, entry.name);
      const stat = this.#lstatSafe(full);
      if (!stat || stat.mtimeMs > cutoff) continue;
      try {
        fs.rmSync(full, { recursive: true, force: true });
        report.orphanSessionDirs += 1;
      } catch { /* raced; not counted */ }
    }

    // Orphan objects: bytes with no DB record are unreachable through
    // any route/ref, so reclaiming them cannot break a reference.
    const rows = this.#db.prepare(
      'SELECT id, stored_filename, created_at FROM files',
    ).all() as Array<{ id: string; stored_filename: string; created_at: string }>;
    const recorded = new Set(rows.map((row) => row.stored_filename));
    for (const entry of this.#readdirSafe(this.objectsDir)) {
      if (recorded.has(entry.name)) continue;
      const full = path.join(this.objectsDir, entry.name);
      const stat = this.#lstatSafe(full);
      if (!stat || stat.mtimeMs > cutoff || stat.isDirectory()) continue;
      try {
        // rmSync on a symlink unlinks the link, never its target.
        fs.rmSync(full, { force: true });
        report.orphanObjects += 1;
        if (stat.isFile()) report.orphanObjectBytes += stat.size;
      } catch { /* raced; not counted */ }
    }

    // Dangling records: bytes already gone, record only holds quota.
    // A planted symlink still lstats, so it is not dangling and the
    // record (and its refs) survive for an operator to inspect.
    const dangling = rows.filter((row) => {
      try {
        return !this.#lstatSafe(this.#resolveObject(row.stored_filename));
      } catch {
        return false;
      }
    });
    if (dangling.length > 0 && dangling.length === rows.length) {
      // Everything missing at once: unmounted/mispointed data dir.
      report.danglingRecordsSkipped = dangling.length;
    } else {
      for (const row of dangling) {
        const createdMs = Date.parse(row.created_at);
        if (Number.isFinite(createdMs) && createdMs > cutoff) {
          report.danglingRecordsSkipped += 1;
          continue;
        }
        report.danglingRecords += this.#db.prepare(
          'DELETE FROM files WHERE id = ?',
        ).run(row.id).changes;
      }
    }
    return report;
  }

  /**
   * Timer-free periodic cleanup: write paths and the admin server's
   * Maritime wake path call this, so a resident process cleans at
   * most once per interval and a pollOnce wake cleans if due even
   * without file traffic. Errors are swallowed (the next due call
   * retries) so cleanup can never fail an upload or a wake.
   */
  cleanupIfDue(): FilesCleanupReport | null {
    if (this.#now() - this.#lastCleanupAt < this.#cleanupIntervalMs) return null;
    try {
      return this.cleanup();
    } catch {
      return null;
    }
  }

  #readdirSafe(dir: string): fs.Dirent[] {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  }

  #lstatSafe(full: string): fs.Stats | undefined {
    try {
      return fs.lstatSync(full);
    } catch {
      return undefined;
    }
  }

  // ---- lookup / download / delete ----------------------------------------

  get(id: string): FileMetadata | undefined {
    const row = this.#db.prepare('SELECT * FROM files WHERE id = ?')
      .get(id) as FileRow | undefined;
    return row ? toMetadata(row) : undefined;
  }

  /**
   * Lookup by stored filename (frontend `?filename=`), falling back to the
   * most recent file with that original name for legacy message parts that
   * only kept `filename`. Any path-shaped input is a 400, never a lookup.
   */
  getByName(filename: unknown): FileMetadata | undefined {
    if (typeof filename !== 'string' || filename === ''
      || filename.includes('/') || filename.includes('\\')
      || filename.includes('\0') || filename === '.' || filename === '..'
      || path.isAbsolute(filename)) {
      throw badRequest('invalid filename');
    }
    const byStored = this.#db.prepare('SELECT * FROM files WHERE stored_filename = ?')
      .get(filename) as FileRow | undefined;
    if (byStored) return toMetadata(byStored);
    const byOriginal = this.#db.prepare(
      'SELECT * FROM files WHERE original_name = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    ).get(filename) as FileRow | undefined;
    return byOriginal ? toMetadata(byOriginal) : undefined;
  }

  /** Internal listing for other domains; the frontend has no list route. */
  list(opts: { limit?: number; offset?: number; owner?: string } = {}): FileMetadata[] {
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 100), 1), 1000);
    const offset = Math.max(Math.trunc(opts.offset ?? 0), 0);
    const rows = (opts.owner !== undefined
      ? this.#db.prepare('SELECT * FROM files WHERE owner = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?')
        .all(opts.owner, limit, offset)
      : this.#db.prepare('SELECT * FROM files ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?')
        .all(limit, offset)) as FileRow[];
    return rows.map(toMetadata);
  }

  read(id: string): { metadata: FileMetadata; data: Buffer } {
    const metadata = this.get(id);
    if (!metadata) throw notFound();
    return { metadata, data: fs.readFileSync(this.#objectPath(metadata)) };
  }

  readByName(filename: unknown): { metadata: FileMetadata; data: Buffer } {
    const metadata = this.getByName(filename);
    if (!metadata) throw notFound();
    return { metadata, data: fs.readFileSync(this.#objectPath(metadata)) };
  }

  /**
   * Streaming download: a ranged fs.ReadStream instead of a whole-file
   * Buffer, so a 512 MiB object never sits in memory. `range` is
   * inclusive and must already be clamped to [0, size-1] by the caller.
   */
  openStream(metadata: FileMetadata, range?: { start: number; end: number }): OpenedFile {
    const objectPath = this.#objectPath(metadata);
    const size = fs.statSync(objectPath).size;
    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < 0 || end < start || end >= size) {
      throw new FilesStoreError(416, 'range_not_satisfiable', 'range not satisfiable');
    }
    return {
      metadata, size, start, end,
      stream: fs.createReadStream(objectPath, { start, end }),
    };
  }

  openRead(id: string, range?: { start: number; end: number }): OpenedFile {
    const metadata = this.get(id);
    if (!metadata) throw notFound();
    return this.openStream(metadata, range);
  }

  openReadByName(filename: unknown, range?: { start: number; end: number }): OpenedFile {
    const metadata = this.getByName(filename);
    if (!metadata) throw notFound();
    return this.openStream(metadata, range);
  }

  openReadByToken(token: unknown, range?: { start: number; end: number }): OpenedFile {
    return this.openStream(this.getByToken(token), range);
  }

  delete(id: string): boolean {
    const metadata = this.get(id);
    if (!metadata) return false;
    this.#db.prepare('DELETE FROM files WHERE id = ?').run(id);
    // unlink does not follow symlinks, so removing a planted link is safe;
    // the containment check still runs first via #resolveObject.
    fs.rmSync(this.#resolveObject(metadata.storedFilename), { force: true });
    return true;
  }

  // ---- public file tokens (/files/tokens/{file_token}) --------------------

  /**
   * Mint a public download token for one file. Only its SHA-256 hash is
   * stored. Minting is deliberately not exposed as a route: callers (e.g.
   * platform logo templates) decide when a file becomes publicly linkable.
   */
  mintToken(id: string, ttlSeconds = DEFAULT_FILE_TOKEN_TTL_SECONDS): string {
    if (!this.get(id)) throw notFound();
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      throw badRequest('token ttl must be positive');
    }
    // One live token per file (re-minting revokes the previous link),
    // hard-capped lifetime even for internal callers.
    const ttl = Math.min(Math.floor(ttlSeconds), MAX_FILE_TOKEN_TTL_SECONDS);
    const token = randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    this.#db.prepare('UPDATE files SET token_hash = ?, token_expires_at = ? WHERE id = ?')
      .run(hash, this.#now() + ttl * 1000, id);
    return token;
  }

  revokeToken(id: string): boolean {
    return this.#db.prepare(
      'UPDATE files SET token_hash = NULL, token_expires_at = NULL WHERE id = ?',
    ).run(id).changes > 0;
  }

  /** Resolve a public token to metadata; expired/unknown is a plain 404. */
  getByToken(token: unknown): FileMetadata {
    if (typeof token !== 'string' || token === '' || token.length > 256) throw notFound();
    const hash = createHash('sha256').update(token).digest('hex');
    const row = this.#db.prepare('SELECT * FROM files WHERE token_hash = ?')
      .get(hash) as (FileRow & { token_hash: string; token_expires_at: number | null }) | undefined;
    if (!row
      || !timingSafeEqual(Buffer.from(row.token_hash), Buffer.from(hash))
      || (row.token_expires_at !== null && row.token_expires_at <= this.#now())) {
      throw notFound();
    }
    return toMetadata(row);
  }

  readByToken(token: unknown): { metadata: FileMetadata; data: Buffer } {
    const metadata = this.getByToken(token);
    return { metadata, data: fs.readFileSync(this.#objectPath(metadata)) };
  }

  // ---- internals ----------------------------------------------------------

  #assertSize(size: number): void {
    if (size < 0) throw badRequest('invalid file size');
    if (size === 0 && !this.#allowEmpty) throw badRequest('file is empty');
    if (size > this.maxFileBytes) {
      throw new FilesStoreError(413, 'file_too_large',
        `file exceeds ${this.maxFileBytes} byte limit`);
    }
  }

  #finalize(tmpPath: string, meta: Omit<FileMetadata, 'createdAt'>): FileMetadata {
    const target = this.#resolveObject(meta.storedFilename);
    // rename within the same filesystem; 'wx'-style exclusivity comes from
    // the uuid name, but refuse to overwrite anything already present.
    if (fs.existsSync(target)) throw new Error(`stored file already exists: ${meta.storedFilename}`);
    fs.renameSync(tmpPath, target);
    try {
      this.#db.prepare(
        `INSERT INTO files (id, stored_filename, original_name, content_type, size, sha256, owner, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(meta.id, meta.storedFilename, meta.originalName, meta.contentType,
        meta.size, meta.sha256, meta.owner, new Date(this.#now()).toISOString());
    } catch (error) {
      fs.rmSync(target, { force: true });
      throw error;
    }
    return this.get(meta.id)!;
  }

  /** Resolve a stored name inside objects/, rejecting escape attempts. */
  #resolveObject(storedFilename: string): string {
    if (storedFilename !== path.basename(storedFilename)
      || storedFilename.includes('/') || storedFilename.includes('\\')) {
      throw badRequest('invalid stored filename');
    }
    const resolved = path.resolve(this.objectsDir, storedFilename);
    if (!resolved.startsWith(path.resolve(this.objectsDir) + path.sep)) {
      throw badRequest('invalid stored filename');
    }
    return resolved;
  }

  /** Object path for reading: must exist, not be a symlink, stay contained. */
  #objectPath(metadata: FileMetadata): string {
    const resolved = this.#resolveObject(metadata.storedFilename);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolved);
    } catch {
      throw notFound('file content missing');
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw notFound('file content missing');
    const realBase = fs.realpathSync(this.objectsDir);
    const real = fs.realpathSync(resolved);
    if (!real.startsWith(realBase + path.sep)) throw notFound('file content missing');
    return real;
  }

  #sessionDir(uploadId: string): string {
    // uploadId is server-generated (uuid) or DB-verified before use here.
    if (!/^[0-9a-f-]{36}$/i.test(uploadId)) throw badRequest('invalid upload_id');
    return path.join(this.#tmpDir, 'uploads', uploadId);
  }

  #chunkPath(uploadId: string, index: number): string {
    return path.join(this.#sessionDir(uploadId), `${index}.part`);
  }

  #session(uploadId: unknown): SessionRow | undefined {
    if (typeof uploadId !== 'string' || uploadId === '') return undefined;
    return this.#db.prepare('SELECT * FROM file_upload_sessions WHERE upload_id = ?')
      .get(uploadId) as SessionRow | undefined;
  }

  #mustSession(uploadId: unknown): SessionRow {
    const session = this.#session(uploadId);
    if (!session) throw notFound('upload session not found');
    if (session.expires_at <= this.#now()) {
      this.#dropSession(session.upload_id);
      throw new FilesStoreError(410, 'upload_expired', 'upload session expired');
    }
    return session;
  }

  #receivedChunks(uploadId: string): number[] {
    const rows = this.#db.prepare(
      'SELECT chunk_index FROM file_upload_chunks WHERE upload_id = ? ORDER BY chunk_index',
    ).all(uploadId) as Array<{ chunk_index: number }>;
    return rows.map((row) => row.chunk_index);
  }

  #sessionView(session: SessionRow): UploadSession {
    return {
      uploadId: session.upload_id,
      originalName: session.original_name,
      contentType: session.content_type,
      totalSize: session.total_size,
      chunkSize: session.chunk_size,
      totalChunks: session.total_chunks,
      receivedChunks: this.#receivedChunks(session.upload_id),
      owner: session.owner,
      expiresAt: new Date(session.expires_at).toISOString(),
    };
  }

  #dropSession(uploadId: string): void {
    this.#db.prepare('DELETE FROM file_upload_sessions WHERE upload_id = ?').run(uploadId);
    fs.rmSync(this.#sessionDir(uploadId), { recursive: true, force: true });
  }
}
