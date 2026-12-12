/**
 * Webchat / conversations persistence for the AstrBot `/api/v1` surface.
 *
 * Layout: a dedicated SQLite file `<dataDir>/chat/chat.db`, mirroring the
 * files domain (`files.db`). The main `data/mohobot.db` schema is guarded by
 * storage/migrations.ts, which rejects unexpected tables, so webchat state
 * must not add tables there. No JSON-file persistence anywhere: message
 * parts are a JSON *column* inside SQLite, the same way the kv store holds
 * session records.
 *
 * This store owns only dashboard webchat state (sessions, their message
 * records, projects, side threads) plus per-conversation metadata
 * overrides (title/persona) for conversations that live elsewhere
 * (persisted Discord sessions in the kv store, chat_log channels).
 * It deliberately does NOT run the chat pipeline: sending/regenerating
 * messages is the streaming-runs package, and debug-chat.ts (which bypasses
 * the pipeline) is not a substitute for it.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { resolveDataDir } from '../../../core/data-dir.js';
import { logicalWorkspacePath } from '../../../core/chat-workspace.js';
import type { FilesStore } from './files-store.js';
import type { ChatLogRow } from '../../../storage/chatlog.js';
import type { Storage } from '../../../storage/types.js';
import type { OpsControlFacade } from '../../ops-control.js';

export type Rec = Record<string, unknown>;
export type Result = { status: number; body: unknown; headers?: Record<string, string> };

export function ok(data: unknown, status = 200): Result {
  return { status, body: { status: 'ok', data } };
}
export function err(status: number, message: string): Result {
  return { status, body: { status: 'error', message, data: {} } };
}
export function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
export function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
export function queryOf(ctx: unknown): Rec {
  const q = rec(ctx).query;
  if (q instanceof URLSearchParams) return Object.fromEntries(q.entries());
  return rec(q);
}
export function paramsOf(ctx: unknown): Rec {
  return rec(rec(ctx).params);
}
export function bodyOf(ctx: unknown): Rec {
  return rec(rec(ctx).body);
}
/** Principal id across the shapes the framework may pass (see auth.ts). */
export function principalIdOf(ctx: unknown): string | undefined {
  const raw = rec(ctx).principal as Rec | undefined;
  if (!raw) return undefined;
  if (typeof raw.id === 'string' && raw.id) return raw.id;
  const inner = rec(raw.principal);
  if (typeof inner.id === 'string' && inner.id) return inner.id;
  const user = rec(raw.user);
  if (typeof user.username === 'string' && user.username) return user.username;
  if (typeof raw.username === 'string' && raw.username) return raw.username;
  return undefined;
}
export function intOf(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}
export function boolOf(value: unknown): boolean | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return undefined;
}
export function csvOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => csvOf(v));
  if (typeof value !== 'string') return [];
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Deps the chat/conversations domains can use. Everything optional:
 * the store is built from dataDir/rootDir when not injected, and the
 * external-conversation sources degrade explicitly when not wired.
 */
export interface ChatDeps {
  opts?: {
    rootDir?: string;
    dataDir?: string;
    storage?: Storage;
    ops?: OpsControlFacade;
    snapshots?: () => Array<{ id: string; adapter?: string }>;
    fetchImpl?: typeof fetch;
    env?: Record<string, string | undefined>;
  };
  rootDir?: string;
  dataDir?: string;
  chatStore?: ChatStore;
  /** kv storage holding persisted `session:*` records (AdminServerOptions.storage). */
  storage?: Storage;
  /** Ops facade fallback when storage is not injected (list/delete only). */
  ops?: OpsControlFacade;
  snapshots?: () => Array<{ id: string; adapter?: string }>;
  /** chatLog query (storage/chatlog.ts); only usable with chatLogChannels. */
  chatLogQuery?: (channelId: string, limit?: number, botId?: string) => ChatLogRow[];
  /** Channel ids present in chat_log; chatlog.ts has no enumeration API. */
  chatLogChannels?: () => string[];
  /** Chat-selectable config profiles, if the wiring layer provides them. */
  chatConfigs?: () => unknown | Promise<unknown>;
  /**
   * Called after an external persisted session is deleted/replaced so the
   * wiring layer can drop SessionManager caches that would resurrect it.
   */
  invalidateSession?: (sessionKey: string) => void | Promise<void>;
  /** Injectable fetch for STT transcription upstream calls (tests). */
  fetchImpl?: typeof fetch;
  /** Env overlay for provider key resolution (tests); default process env. */
  env?: Record<string, string | undefined>;
  /** Files-domain store for TTS audio delivery; built from dataDir if absent. */
  filesStore?: FilesStore;
  files?: FilesStore;
}

export function depsOf(ctx: unknown): ChatDeps {
  return rec(rec(ctx).deps) as ChatDeps;
}
export function storageOf(deps: ChatDeps): Storage | undefined {
  return deps.storage ?? deps.opts?.storage;
}
export function opsOf(deps: ChatDeps): OpsControlFacade | undefined {
  return deps.ops ?? deps.opts?.ops;
}
export function snapshotsOf(deps: ChatDeps): Array<{ id: string; adapter?: string }> {
  const fn = deps.snapshots ?? deps.opts?.snapshots;
  try {
    return fn ? fn() : [];
  } catch {
    return [];
  }
}

const storeCache = new Map<string, ChatStore>();
export function storeFor(ctx: unknown): ChatStore {
  const deps = depsOf(ctx);
  if (deps.chatStore) return deps.chatStore;
  const dataDir = deps.dataDir ?? deps.opts?.dataDir;
  const rootDir = deps.rootDir ?? deps.opts?.rootDir;
  const key = resolveDataDir({ dataDir, rootDir });
  let store = storeCache.get(key);
  if (!store) {
    store = new ChatStore({ dataDir, rootDir });
    storeCache.set(key, store);
  }
  return store;
}

/* ------------------------------------------------------------------ */
/* Shapes                                                              */
/* ------------------------------------------------------------------ */

export interface ChatSessionRow {
  session_id: string;
  display_name: string | null;
  platform_id: string;
  creator: string;
  is_group: number;
  project_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ChatProjectRow {
  project_id: string;
  title: string;
  emoji: string;
  description: string;
  workspace_type: 'session' | 'project' | 'custom';
  workspace_path: string | null;
  resolved_workspace_path: string | null;
  created_at: string;
  updated_at: string;
}

export interface ChatThreadRow {
  thread_id: string;
  parent_session_id: string;
  parent_message_id: number;
  base_event_id: string;
  selected_text: string;
  created_at: string;
  updated_at: string;
}

/** One webchat history record, in the shape useMessages.ts consumes. */
export interface ChatRecord {
  id: number;
  content: Rec & { type: string; message: unknown[] };
  created_at: string;
  sender_id?: string;
  sender_name?: string;
  turn_id?: string | null;
}

export interface ConversationMeta {
  user_id: string;
  cid: string;
  title: string | null;
  persona_id: string | null;
}

export class ChatStoreError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'ChatStoreError';
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_sessions (
  session_id TEXT PRIMARY KEY,
  display_name TEXT,
  platform_id TEXT NOT NULL DEFAULT 'webchat',
  creator TEXT NOT NULL DEFAULT 'guest',
  is_group INTEGER NOT NULL DEFAULT 0,
  project_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_creator_updated
  ON chat_sessions (creator, updated_at DESC);
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  content_json TEXT NOT NULL,
  sender_id TEXT,
  sender_name TEXT,
  turn_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session_id
  ON chat_messages (session_id, id);
CREATE TABLE IF NOT EXISTS chat_projects (
  project_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  emoji TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  workspace_type TEXT NOT NULL DEFAULT 'project',
  workspace_path TEXT,
  creator TEXT NOT NULL DEFAULT 'guest',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_threads (
  thread_id TEXT PRIMARY KEY,
  parent_session_id TEXT NOT NULL,
  parent_message_id INTEGER NOT NULL,
  selected_text TEXT NOT NULL,
  creator TEXT NOT NULL DEFAULT 'guest',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_threads_session
  ON chat_threads (parent_session_id, parent_message_id);
CREATE TABLE IF NOT EXISTS conversation_meta (
  user_id TEXT NOT NULL,
  cid TEXT NOT NULL,
  title TEXT,
  persona_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, cid)
);
`;

interface SessionDbRow {
  session_id: string; display_name: string | null; platform_id: string;
  creator: string; is_group: number; project_id: string | null;
  created_at: number; updated_at: number;
}
interface ProjectDbRow {
  project_id: string; title: string; emoji: string; description: string;
  workspace_type: string; workspace_path: string | null; creator: string;
  created_at: number; updated_at: number;
}
interface ThreadDbRow {
  thread_id: string; parent_session_id: string; parent_message_id: number;
  selected_text: string; creator: string; created_at: number; updated_at: number;
}
interface MessageDbRow {
  id: number; session_id: string; content_json: string;
  sender_id: string | null; sender_name: string | null;
  turn_id: string | null; created_at: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function sessionOut(row: SessionDbRow): ChatSessionRow {
  return {
    session_id: row.session_id,
    display_name: row.display_name,
    platform_id: row.platform_id,
    creator: row.creator,
    is_group: row.is_group,
    project_id: row.project_id,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}
function projectOut(row: ProjectDbRow, dataDir: string): ChatProjectRow {
  return {
    project_id: row.project_id,
    title: row.title,
    emoji: row.emoji,
    description: row.description,
    workspace_type: (['session', 'project', 'custom'].includes(row.workspace_type)
      ? row.workspace_type : 'project') as ChatProjectRow['workspace_type'],
    workspace_path: row.workspace_path,
    // DATA_DIR-relative logical path of the managed root (never the
    // absolute host path; the dashboard only renders it as a label).
    // Null for session workspaces (root is per-session) and for
    // custom paths outside the managed tree (refused, not served).
    resolved_workspace_path: logicalWorkspacePath(dataDir, {
      project_id: row.project_id,
      workspace_type: row.workspace_type,
      workspace_path: row.workspace_path,
    }),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}
function threadOut(row: ThreadDbRow): ChatThreadRow {
  return {
    thread_id: row.thread_id,
    parent_session_id: row.parent_session_id,
    parent_message_id: row.parent_message_id,
    base_event_id: '',
    selected_text: row.selected_text,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}
function recordOut(row: MessageDbRow): ChatRecord {
  let content: Rec = {};
  try {
    content = rec(JSON.parse(row.content_json) as unknown);
  } catch {
    content = { type: 'bot', message: [{ type: 'plain', text: '' }] };
  }
  const message = Array.isArray(content.message) ? content.message : [];
  return {
    id: row.id,
    content: { ...content, type: str(content.type) || 'bot', message },
    created_at: iso(row.created_at),
    ...(row.sender_id ? { sender_id: row.sender_id } : {}),
    ...(row.sender_name ? { sender_name: row.sender_name } : {}),
    turn_id: row.turn_id,
  };
}

/** Plain text of a record's parts (for titles / keyword search / export). */
export function recordText(record: ChatRecord): string {
  return record.content.message
    .map((part) => {
      const p = rec(part);
      if (typeof p.text === 'string') return p.text;
      if (typeof p.content === 'string') return p.content;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * Pseudo-session key holding one side thread's turns in chat_messages.
 * Thread turns must never pollute the parent session history, and the
 * table has no thread column, so the streaming-runs package writes them
 * under this key (appendMessage does not require a session row).
 */
export function threadSessionKey(threadId: string): string {
  return `thread:${threadId}`;
}

/**
 * Normalise one incoming history entry into a stored record content.
 * Accepts the webchat record shape `{content:{type,message:[parts]}}`,
 * `{type, message:[parts]}` and the LLM-history shape
 * `{role:'user'|'assistant'|'system', content:'text'|parts}` used by the
 * conversations editor. Returns undefined for unusable entries.
 */
export function normalizeRecordContent(input: unknown): (Rec & { type: string; message: unknown[] }) | undefined {
  const entry = rec(input);
  const inner = rec(entry.content);
  const typeRaw = str(inner.type) || str(entry.type);
  const roleRaw = str(entry.role);
  let type = typeRaw;
  if (!type && roleRaw) type = roleRaw === 'user' ? 'user' : roleRaw === 'system' ? 'system' : 'bot';
  if (!type) type = 'user';
  if (!['user', 'bot', 'system'].includes(type)) return undefined;

  let message: unknown[] | undefined;
  if (Array.isArray(inner.message)) message = inner.message;
  else if (Array.isArray(entry.message)) message = entry.message;
  else if (typeof entry.content === 'string') message = [{ type: 'plain', text: entry.content }];
  else if (Array.isArray(entry.content)) message = entry.content;
  else if (typeof inner.text === 'string') message = [{ type: 'plain', text: inner.text }];
  if (!message) return undefined;
  for (const part of message) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return undefined;
    if (typeof rec(part).type !== 'string' || !str(rec(part).type)) return undefined;
  }
  const content: Rec & { type: string; message: unknown[] } = {
    ...(Object.keys(inner).length ? inner : {}),
    type,
    message,
  };
  return content;
}

export interface ChatStoreOptions {
  rootDir?: string;
  dataDir?: string;
  dbPath?: string;
  now?: () => number;
}

export class ChatStore {
  readonly dataDir: string;
  readonly #db: InstanceType<typeof Database>;
  readonly #now: () => number;

  constructor(opts: ChatStoreOptions = {}) {
    // Explicit dataDir > MOHO_DATA_DIR > <rootDir>/data (core/data-dir.ts).
    this.dataDir = resolveDataDir({ dataDir: opts.dataDir, rootDir: opts.rootDir });
    const dbPath = opts.dbPath ?? path.join(this.dataDir, 'chat', 'chat.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.#db = new Database(dbPath);
    this.#db.pragma('journal_mode = WAL');
    this.#db.pragma('synchronous = NORMAL');
    this.#db.exec(SCHEMA);
    this.#now = opts.now ?? Date.now;
  }

  close(): void {
    try {
      this.#db.close();
    } catch {
      /* closing twice is not an error worth propagating */
    }
  }

  /* ---------------- sessions ---------------- */

  createSession(input: { creator: string; platformId?: string }): ChatSessionRow {
    const now = this.#now();
    const row: SessionDbRow = {
      session_id: randomUUID(),
      display_name: null,
      platform_id: input.platformId || 'webchat',
      creator: input.creator || 'guest',
      is_group: 0,
      project_id: null,
      created_at: now,
      updated_at: now,
    };
    this.#db.prepare(
      `INSERT INTO chat_sessions
       (session_id, display_name, platform_id, creator, is_group, project_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.session_id, row.display_name, row.platform_id, row.creator,
      row.is_group, row.project_id, row.created_at, row.updated_at);
    return sessionOut(row);
  }

  getSession(sessionId: string): ChatSessionRow | undefined {
    const row = this.#db.prepare('SELECT * FROM chat_sessions WHERE session_id = ?')
      .get(sessionId) as SessionDbRow | undefined;
    return row ? sessionOut(row) : undefined;
  }

  listSessions(input: { creator?: string; limit: number; offset: number }):
    { sessions: ChatSessionRow[]; total: number } {
    const where = input.creator ? 'WHERE creator = ?' : '';
    const args = input.creator ? [input.creator] : [];
    const total = (this.#db.prepare(`SELECT COUNT(*) AS n FROM chat_sessions ${where}`)
      .get(...args) as { n: number }).n;
    const rows = this.#db.prepare(
      `SELECT * FROM chat_sessions ${where} ORDER BY updated_at DESC, session_id LIMIT ? OFFSET ?`,
    ).all(...args, input.limit, input.offset) as SessionDbRow[];
    return { sessions: rows.map(sessionOut), total };
  }

  allSessions(): ChatSessionRow[] {
    const rows = this.#db.prepare(
      'SELECT * FROM chat_sessions ORDER BY updated_at DESC, session_id',
    ).all() as SessionDbRow[];
    return rows.map(sessionOut);
  }

  updateSessionDisplayName(sessionId: string, displayName: string | null): ChatSessionRow | undefined {
    const info = this.#db.prepare(
      'UPDATE chat_sessions SET display_name = ?, updated_at = ? WHERE session_id = ?',
    ).run(displayName, this.#now(), sessionId);
    return info.changes ? this.getSession(sessionId) : undefined;
  }

  touchSession(sessionId: string): void {
    this.#db.prepare('UPDATE chat_sessions SET updated_at = ? WHERE session_id = ?')
      .run(this.#now(), sessionId);
  }

  deleteSession(sessionId: string): boolean {
    const tx = this.#db.transaction((id: string) => {
      this.#db.prepare('DELETE FROM chat_messages WHERE session_id = ?').run(id);
      this.#db.prepare('DELETE FROM chat_threads WHERE parent_session_id = ?').run(id);
      return this.#db.prepare('DELETE FROM chat_sessions WHERE session_id = ?').run(id).changes;
    });
    return tx(sessionId) > 0;
  }

  /* ---------------- messages ---------------- */

  /**
   * Append one record. This is the write path the streaming-runs package
   * will use for user/bot turns; nothing in this package fabricates turns.
   */
  appendMessage(sessionId: string, content: Rec & { type: string; message: unknown[] },
    extra: { senderId?: string; senderName?: string; turnId?: string; createdAt?: number } = {}): ChatRecord {
    const now = extra.createdAt ?? this.#now();
    const info = this.#db.prepare(
      `INSERT INTO chat_messages (session_id, content_json, sender_id, sender_name, turn_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(sessionId, JSON.stringify(content), extra.senderId ?? null,
      extra.senderName ?? null, extra.turnId ?? null, now);
    this.touchSession(sessionId);
    const row = this.#db.prepare('SELECT * FROM chat_messages WHERE id = ?')
      .get(Number(info.lastInsertRowid)) as MessageDbRow;
    return recordOut(row);
  }

  /**
   * History page: page 1 is the newest chunk in chronological order,
   * higher pages are older chunks (useMessages.loadEarlierMessages
   * prepends them).
   */
  listMessages(sessionId: string, page: number, pageSize: number):
    { records: ChatRecord[]; total: number; hasMore: boolean } {
    const total = (this.#db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?')
      .get(sessionId) as { n: number }).n;
    const offset = (page - 1) * pageSize;
    const rows = this.#db.prepare(
      'SELECT * FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT ? OFFSET ?',
    ).all(sessionId, pageSize, offset) as MessageDbRow[];
    return {
      records: rows.reverse().map(recordOut),
      total,
      hasMore: offset + rows.length < total,
    };
  }

  allMessages(sessionId: string): ChatRecord[] {
    const rows = this.#db.prepare(
      'SELECT * FROM chat_messages WHERE session_id = ? ORDER BY id',
    ).all(sessionId) as MessageDbRow[];
    return rows.map(recordOut);
  }

  getMessage(sessionId: string, messageId: number): ChatRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM chat_messages WHERE session_id = ? AND id = ?')
      .get(sessionId, messageId) as MessageDbRow | undefined;
    return row ? recordOut(row) : undefined;
  }

  /** Edit the latest user record (the only edit the frontend offers). */
  updateLatestUserMessage(sessionId: string, messageId: number,
    content: Rec & { type: string; message: unknown[] }): ChatRecord {
    const existing = this.getMessage(sessionId, messageId);
    if (!existing) throw new ChatStoreError(404, 'message not found');
    if (existing.content.type !== 'user') {
      throw new ChatStoreError(409, 'only user messages can be edited');
    }
    const latest = this.#db.prepare(
      `SELECT id, content_json FROM chat_messages WHERE session_id = ? ORDER BY id DESC`,
    ).all(sessionId) as Array<{ id: number; content_json: string }>;
    const latestUser = latest.find((row) => {
      try {
        return str(rec(JSON.parse(row.content_json) as unknown).type) === 'user';
      } catch {
        return false;
      }
    });
    if (!latestUser || latestUser.id !== messageId) {
      throw new ChatStoreError(409, 'only the latest user message can be edited');
    }
    this.#db.prepare('UPDATE chat_messages SET content_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...content, type: 'user' }), messageId);
    this.touchSession(sessionId);
    return this.getMessage(sessionId, messageId)!;
  }

  /**
   * Rewrite one record's content in place (regenerate replaces the bot
   * turn without changing its id, order or turn_id). Returns undefined
   * when the record no longer exists.
   */
  updateMessageContent(sessionId: string, messageId: number,
    content: Rec & { type: string; message: unknown[] }): ChatRecord | undefined {
    const info = this.#db.prepare(
      'UPDATE chat_messages SET content_json = ? WHERE session_id = ? AND id = ?',
    ).run(JSON.stringify(content), sessionId, messageId);
    if (!info.changes) return undefined;
    this.touchSession(sessionId);
    return this.getMessage(sessionId, messageId);
  }

  replaceMessages(sessionId: string,
    contents: Array<Rec & { type: string; message: unknown[] }>): ChatRecord[] {
    const tx = this.#db.transaction(() => {
      this.#db.prepare('DELETE FROM chat_messages WHERE session_id = ?').run(sessionId);
      const now = this.#now();
      const insert = this.#db.prepare(
        `INSERT INTO chat_messages (session_id, content_json, sender_id, sender_name, turn_id, created_at)
         VALUES (?, ?, NULL, NULL, NULL, ?)`,
      );
      contents.forEach((content, index) => {
        insert.run(sessionId, JSON.stringify(content), now + index);
      });
    });
    tx();
    this.touchSession(sessionId);
    return this.allMessages(sessionId);
  }

  /* ---------------- projects ---------------- */

  createProject(creator: string, input: {
    title: string; emoji?: string; description?: string;
    workspaceType?: string; workspacePath?: string | null;
  }): ChatProjectRow {
    const now = this.#now();
    const row: ProjectDbRow = {
      project_id: randomUUID(),
      title: input.title,
      emoji: input.emoji ?? '',
      description: input.description ?? '',
      workspace_type: input.workspaceType ?? 'project',
      workspace_path: input.workspacePath ?? null,
      creator,
      created_at: now,
      updated_at: now,
    };
    this.#db.prepare(
      `INSERT INTO chat_projects
       (project_id, title, emoji, description, workspace_type, workspace_path, creator, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.project_id, row.title, row.emoji, row.description, row.workspace_type,
      row.workspace_path, row.creator, row.created_at, row.updated_at);
    return projectOut(row, this.dataDir);
  }

  getProject(projectId: string): (ChatProjectRow & { creator: string }) | undefined {
    const row = this.#db.prepare('SELECT * FROM chat_projects WHERE project_id = ?')
      .get(projectId) as ProjectDbRow | undefined;
    return row ? { ...projectOut(row, this.dataDir), creator: row.creator } : undefined;
  }

  listProjects(creator?: string): ChatProjectRow[] {
    const rows = (creator
      ? this.#db.prepare('SELECT * FROM chat_projects WHERE creator = ? ORDER BY updated_at DESC, project_id').all(creator)
      : this.#db.prepare('SELECT * FROM chat_projects ORDER BY updated_at DESC, project_id').all()
    ) as ProjectDbRow[];
    return rows.map((row) => projectOut(row, this.dataDir));
  }

  updateProject(projectId: string, patch: {
    title?: string; emoji?: string; description?: string;
    workspaceType?: string; workspacePath?: string | null;
  }): ChatProjectRow | undefined {
    const existing = this.#db.prepare('SELECT * FROM chat_projects WHERE project_id = ?')
      .get(projectId) as ProjectDbRow | undefined;
    if (!existing) return undefined;
    const next: ProjectDbRow = {
      ...existing,
      title: patch.title ?? existing.title,
      emoji: patch.emoji ?? existing.emoji,
      description: patch.description ?? existing.description,
      workspace_type: patch.workspaceType ?? existing.workspace_type,
      workspace_path: patch.workspacePath !== undefined ? patch.workspacePath : existing.workspace_path,
      updated_at: this.#now(),
    };
    this.#db.prepare(
      `UPDATE chat_projects SET title = ?, emoji = ?, description = ?,
       workspace_type = ?, workspace_path = ?, updated_at = ? WHERE project_id = ?`,
    ).run(next.title, next.emoji, next.description, next.workspace_type,
      next.workspace_path, next.updated_at, projectId);
    return projectOut(next, this.dataDir);
  }

  /** Deleting a project unassigns its sessions; it never deletes them. */
  deleteProject(projectId: string): boolean {
    const tx = this.#db.transaction((id: string) => {
      this.#db.prepare('UPDATE chat_sessions SET project_id = NULL WHERE project_id = ?').run(id);
      return this.#db.prepare('DELETE FROM chat_projects WHERE project_id = ?').run(id).changes;
    });
    return tx(projectId) > 0;
  }

  listProjectSessions(projectId: string): ChatSessionRow[] {
    const rows = this.#db.prepare(
      'SELECT * FROM chat_sessions WHERE project_id = ? ORDER BY updated_at DESC, session_id',
    ).all(projectId) as SessionDbRow[];
    return rows.map(sessionOut);
  }

  setSessionProject(sessionId: string, projectId: string | null): boolean {
    const info = this.#db.prepare(
      'UPDATE chat_sessions SET project_id = ?, updated_at = ? WHERE session_id = ?',
    ).run(projectId, this.#now(), sessionId);
    return info.changes > 0;
  }

  /* ---------------- threads ---------------- */

  /** Create or reuse a side thread for the same parent message + selection. */
  createThread(creator: string, input: {
    sessionId: string; parentMessageId: number; selectedText: string;
  }): { thread: ChatThreadRow; created: boolean } {
    const existing = this.#db.prepare(
      `SELECT * FROM chat_threads
       WHERE parent_session_id = ? AND parent_message_id = ? AND selected_text = ?`,
    ).get(input.sessionId, input.parentMessageId, input.selectedText) as ThreadDbRow | undefined;
    if (existing) return { thread: threadOut(existing), created: false };
    const now = this.#now();
    const row: ThreadDbRow = {
      thread_id: randomUUID(),
      parent_session_id: input.sessionId,
      parent_message_id: input.parentMessageId,
      selected_text: input.selectedText,
      creator,
      created_at: now,
      updated_at: now,
    };
    this.#db.prepare(
      `INSERT INTO chat_threads
       (thread_id, parent_session_id, parent_message_id, selected_text, creator, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.thread_id, row.parent_session_id, row.parent_message_id,
      row.selected_text, row.creator, row.created_at, row.updated_at);
    return { thread: threadOut(row), created: true };
  }

  getThread(threadId: string): (ChatThreadRow & { creator: string }) | undefined {
    const row = this.#db.prepare('SELECT * FROM chat_threads WHERE thread_id = ?')
      .get(threadId) as ThreadDbRow | undefined;
    return row ? { ...threadOut(row), creator: row.creator } : undefined;
  }

  listThreadsForSession(sessionId: string): ChatThreadRow[] {
    const rows = this.#db.prepare(
      'SELECT * FROM chat_threads WHERE parent_session_id = ? ORDER BY created_at, thread_id',
    ).all(sessionId) as ThreadDbRow[];
    return rows.map(threadOut);
  }

  deleteThread(threadId: string): boolean {
    const tx = this.#db.transaction((id: string) => {
      this.#db.prepare('DELETE FROM chat_messages WHERE session_id = ?')
        .run(threadSessionKey(id));
      return this.#db.prepare('DELETE FROM chat_threads WHERE thread_id = ?')
        .run(id).changes;
    });
    return tx(threadId) > 0;
  }

  /* ---------------- conversation metadata ---------------- */

  getMeta(userId: string, cid: string): ConversationMeta | undefined {
    const row = this.#db.prepare(
      'SELECT user_id, cid, title, persona_id FROM conversation_meta WHERE user_id = ? AND cid = ?',
    ).get(userId, cid) as ConversationMeta | undefined;
    return row ?? undefined;
  }

  setMeta(userId: string, cid: string,
    patch: { title?: string | null; personaId?: string | null }): ConversationMeta {
    const existing = this.getMeta(userId, cid);
    const next: ConversationMeta = {
      user_id: userId,
      cid,
      title: patch.title !== undefined ? patch.title : existing?.title ?? null,
      persona_id: patch.personaId !== undefined ? patch.personaId : existing?.persona_id ?? null,
    };
    this.#db.prepare(
      `INSERT INTO conversation_meta (user_id, cid, title, persona_id, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, cid) DO UPDATE SET
         title = excluded.title, persona_id = excluded.persona_id,
         updated_at = excluded.updated_at`,
    ).run(next.user_id, next.cid, next.title, next.persona_id, this.#now());
    return next;
  }

  deleteMeta(userId: string, cid: string): void {
    this.#db.prepare('DELETE FROM conversation_meta WHERE user_id = ? AND cid = ?')
      .run(userId, cid);
  }
}
