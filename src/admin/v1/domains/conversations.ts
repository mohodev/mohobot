/**
 * AstrBot `/api/v1/conversations*` 域（第二波 15/18/19）。
 *
 * One admin history surface over three real sources, never fabricated:
 *  1. webchat sessions in {@link ChatStore} (cid = session_id,
 *     user_id = `webchat:FriendMessage:webchat!<creator>!<session_id>`,
 *     the UMO shape dashboard/src/utils/chatConfigBinding.ts builds);
 *  2. persisted pipeline sessions (`session:*` kv records) via
 *     deps.storage, decoded with session/codec.ts exactly like
 *     ops-control does (cid = session key, user_id =
 *     `<botId>:<GroupMessage|FriendMessage>:<channelId>`);
 *  3. chat_log channels, only when the wiring layer injects both
 *     deps.chatLogQuery and deps.chatLogChannels (chatlog.ts has no
 *     channel enumeration API) — read/export only, the log is append-only.
 * Without deps.storage, deps.ops (OpsControlFacade) still provides
 * list/delete for source 2; detail/replace then degrade explicitly.
 * Title/persona overrides live in ChatStore.conversation_meta (SQLite).
 *
 * Shapes mirror ConversationPage.vue / ConversationWorkspacePage.vue:
 * list `{conversations, pagination:{page,page_size,total,total_pages}}`,
 * item `{platform_id,user_id,cid,title,persona_id,created_at,updated_at,
 * umo_info}` with epoch-second timestamps, detail adds `history` as a
 * JSON string of LLM-style `{role,content}` entries (the old page
 * JSON.parse()s it; the workspace page accepts both) plus `messages`.
 * Export is a real binary download (JSONL or Markdown), batch delete
 * reports `{deleted_count,failed_count,failed_items}`.
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { decodePersistedSession } from '../../../session/codec.js';
import type { ChatMessage } from '../../../core/types.js';
import type { PersistedSession } from '../../../storage/types.js';
import {
  bodyOf, boolOf, csvOf, depsOf, err, intOf, normalizeRecordContent, ok,
  opsOf, paramsOf, queryOf, rec, recordText, snapshotsOf, storageOf,
  storeFor, str,
  type ChatRecord, type ChatStore, type Rec, type Result,
} from './chat-store.js';

export type { ChatDeps } from './chat-store.js';

type Source = 'webchat' | 'session' | 'chatlog' | 'ops';

interface Conversation {
  source: Source;
  platform_id: string;
  user_id: string;
  cid: string;
  title: string | null;
  persona_id: string | null;
  created_at: number; // epoch seconds
  updated_at: number; // epoch seconds
  message_type: string;
  session_id: string;
  /** 消息数（旧 ops sessions 的 messageCount 等价；未知时 undefined）。 */
  message_count?: number;
  /** LLM-style history, loaded lazily (undefined = not loaded). */
  history?: Array<{ role: string; content: unknown }>;
  /** Plain text for keyword search when history is already loaded. */
  searchText?: string;
}

const sec = (ms: number): number => Math.floor(ms / 1000);
const msOf = (iso: string): number => Date.parse(iso) || 0;

function webchatUmo(creator: string, sessionId: string): string {
  return `webchat:FriendMessage:webchat!${creator}!${sessionId}`;
}

function recordToHistory(record: ChatRecord): { role: string; content: unknown } {
  const role = record.content.type === 'user' ? 'user'
    : record.content.type === 'system' ? 'system' : 'assistant';
  const parts = record.content.message;
  const allPlain = parts.every((part) => {
    const p = rec(part);
    return (p.type === 'plain' || p.type === 'text') && typeof p.text === 'string';
  });
  return { role, content: allPlain ? recordText(record) : parts };
}

function sessionMessageToHistory(message: ChatMessage): { role: string; content: unknown } {
  return { role: message.role, content: message.content };
}

async function loadConversations(ctx: V1Context, withHistory: boolean): Promise<Conversation[]> {
  const deps = depsOf(ctx);
  const store = storeFor(ctx);
  const out: Conversation[] = [];

  for (const session of store.allSessions()) {
    const userId = webchatUmo(session.creator, session.session_id);
    const meta = store.getMeta(userId, session.session_id);
    const conv: Conversation = {
      source: 'webchat',
      platform_id: session.platform_id,
      user_id: userId,
      cid: session.session_id,
      title: meta?.title ?? session.display_name,
      persona_id: meta?.persona_id ?? null,
      created_at: sec(msOf(session.created_at)),
      updated_at: sec(msOf(session.updated_at)),
      message_type: session.is_group ? 'GroupMessage' : 'FriendMessage',
      session_id: `webchat!${session.creator}!${session.session_id}`,
      message_count: store.allMessages(session.session_id).length,
    };
    if (withHistory) {
      conv.history = store.allMessages(session.session_id).map(recordToHistory);
      conv.searchText = conv.history.map((h) => String(h.content ?? '')).join('\n');
    }
    out.push(conv);
  }

  const storage = storageOf(deps);
  if (storage) {
    const rows = await storage.query<unknown>({ prefix: 'session:' });
    for (const row of rows) {
      const decoded = decodePersistedSession(row.value, row.key);
      if (!decoded.ok) continue; // future/invalid records stay untouched
      const s = decoded.value;
      const messageType = s.userId ? 'FriendMessage' : 'GroupMessage';
      const userId = `${s.botId}:${messageType}:${s.channelId}`;
      const meta = store.getMeta(userId, row.key);
      const active = s.messages.filter((m) => !m.deleted);
      const firstUser = active.find((m) => m.role === 'user');
      const createdMs = active.reduce<number | undefined>(
        (min, m) => (m.createdAt !== undefined && (min === undefined || m.createdAt < min)
          ? m.createdAt : min),
        undefined,
      ) ?? s.updatedAt;
      const conv: Conversation = {
        source: 'session',
        platform_id: s.botId,
        user_id: userId,
        cid: row.key,
        title: meta?.title ?? (firstUser ? firstUser.content.slice(0, 80) : null),
        persona_id: meta?.persona_id ?? null,
        created_at: sec(createdMs),
        updated_at: sec(s.updatedAt),
        message_type: messageType,
        session_id: s.channelId,
        message_count: s.messages.length,
      };
      if (withHistory) {
        conv.history = active.map(sessionMessageToHistory);
        conv.searchText = active.map((m) => m.content).join('\n');
      }
      out.push(conv);
    }
  } else {
    const ops = opsOf(deps);
    if (ops) {
      // Ops fallback: summaries only (no message bodies), capped by the
      // facade's own page size. Detail/replace degrade below.
      const page = await ops.listSessions({ limit: 100, offset: 0 });
      for (const item of page.items) {
        const messageType = item.userId ? 'FriendMessage' : 'GroupMessage';
        const userId = `${item.botId}:${messageType}:${item.channelId}`;
        const meta = store.getMeta(userId, item.id);
        out.push({
          source: 'ops',
          platform_id: item.botId,
          user_id: userId,
          cid: item.id,
          title: meta?.title ?? null,
          persona_id: meta?.persona_id ?? null,
          created_at: sec(item.updatedAt),
          updated_at: sec(item.updatedAt),
          message_type: messageType,
          session_id: item.channelId,
        });
      }
    }
  }

  if (deps.chatLogQuery && deps.chatLogChannels) {
    for (const channelId of deps.chatLogChannels()) {
      if (!channelId) continue;
      const cid = `chatlog:${channelId}`;
      const userId = `discord:GroupMessage:${channelId}`;
      const meta = store.getMeta(userId, cid);
      const rows = deps.chatLogQuery(channelId, 500).slice().reverse();
      const conv: Conversation = {
        source: 'chatlog',
        platform_id: 'discord',
        user_id: userId,
        cid,
        title: meta?.title ?? channelId,
        persona_id: meta?.persona_id ?? null,
        created_at: rows.length ? sec(rows[0]!.created_at) : 0,
        updated_at: rows.length ? sec(rows[rows.length - 1]!.created_at) : 0,
        message_type: 'GroupMessage',
        session_id: channelId,
        message_count: rows.length,
      };
      if (withHistory) {
        conv.history = rows.map((row) => ({ role: 'user', content: row.content }));
        conv.searchText = rows.map((row) => row.content).join('\n');
      }
      out.push(conv);
    }
  }

  return out;
}

function view(conv: Conversation, includeHistory: boolean): Rec {
  return {
    platform_id: conv.platform_id,
    user_id: conv.user_id,
    cid: conv.cid,
    title: conv.title,
    persona_id: conv.persona_id,
    source: conv.source,
    message_count: conv.message_count ?? null,
    created_at: conv.created_at,
    updated_at: conv.updated_at,
    umo_info: {
      umo: conv.user_id,
      platform: conv.platform_id,
      message_type: conv.message_type,
      session_id: conv.session_id,
      auto_name: conv.title ?? '',
      user_alias: '',
      display_name: conv.title ?? conv.user_id,
    },
    ...(includeHistory && conv.history
      ? { history: JSON.stringify(conv.history), messages: conv.history }
      : {}),
  };
}

async function listConversations(ctx: V1Context): Promise<Result> {
  const query = queryOf(ctx);
  const pageRaw = intOf(query.page);
  const sizeRaw = intOf(query.page_size);
  if (query.page !== undefined && (pageRaw === undefined || pageRaw < 1)) {
    return err(400, 'invalid page');
  }
  if (query.page_size !== undefined && (sizeRaw === undefined || sizeRaw < 1)) {
    return err(400, 'invalid page_size');
  }
  const page = pageRaw ?? 1;
  const pageSize = Math.min(sizeRaw ?? 20, 100);
  const sortBy = str(query.sort_by) || 'updated_at';
  if (!['created_at', 'updated_at'].includes(sortBy)) return err(400, 'invalid sort_by');
  const sortOrder = str(query.sort_order) || 'desc';
  if (!['asc', 'desc'].includes(sortOrder)) return err(400, 'invalid sort_order');

  const keyword = (str(query.keyword) || str(query.search)).toLowerCase();
  const includeHistory = boolOf(query.include_history) ?? false;
  const groupBySession = boolOf(query.group_by_session) ?? false;
  const platforms = new Set([
    ...csvOf(query.platforms),
    ...(str(query.platform_id) ? [str(query.platform_id)] : []),
  ]);
  const excludePlatforms = new Set(csvOf(query.exclude_platforms));
  const excludeIds = new Set(csvOf(query.exclude_ids));
  const messageTypes = new Set(csvOf(query.message_types));
  const userId = str(query.user_id);
  const umo = str(query.umo);

  // Keyword search needs message text, so load history in that case too.
  let items = await loadConversations(ctx, includeHistory || Boolean(keyword));
  items = items.filter((conv) => {
    if (platforms.size && !platforms.has(conv.platform_id)) return false;
    if (excludePlatforms.has(conv.platform_id)) return false;
    if (excludeIds.has(conv.user_id) || excludeIds.has(conv.cid)) return false;
    if (messageTypes.size && !messageTypes.has(conv.message_type)) return false;
    if (userId && conv.user_id !== userId) return false;
    if (umo && conv.user_id !== umo) return false;
    if (keyword) {
      const haystack = `${conv.title ?? ''}\n${conv.user_id}\n${conv.searchText ?? ''}`.toLowerCase();
      if (!haystack.includes(keyword)) return false;
    }
    return true;
  });
  const dir = sortOrder === 'asc' ? 1 : -1;
  items.sort((a, b) => dir * ((a[sortBy as 'created_at' | 'updated_at']
    - b[sortBy as 'created_at' | 'updated_at'])
    || a.cid.localeCompare(b.cid)));

  let total: number;
  let pageItems: Conversation[];
  if (groupBySession) {
    // Paginate by UMO: pick this page of user_ids, return every
    // conversation belonging to them.
    const order: string[] = [];
    for (const conv of items) if (!order.includes(conv.user_id)) order.push(conv.user_id);
    total = order.length;
    const selected = new Set(order.slice((page - 1) * pageSize, page * pageSize));
    pageItems = items.filter((conv) => selected.has(conv.user_id));
  } else {
    total = items.length;
    pageItems = items.slice((page - 1) * pageSize, page * pageSize);
  }
  return ok({
    conversations: pageItems.map((conv) => view(conv, includeHistory)),
    pagination: {
      page,
      page_size: pageSize,
      total,
      total_pages: Math.max(1, Math.ceil(total / pageSize)),
    },
  });
}

async function filterOptions(ctx: V1Context): Promise<Result> {
  const bots = new Map<string, string>();
  bots.set('webchat', 'webchat');
  for (const bot of snapshotsOf(depsOf(ctx))) {
    if (bot.id) bots.set(bot.id, bot.adapter ?? 'discord');
  }
  for (const conv of await loadConversations(ctx, false)) {
    if (!bots.has(conv.platform_id)) {
      bots.set(conv.platform_id, conv.source === 'webchat' ? 'webchat' : 'discord');
    }
  }
  return ok({ bots: [...bots.entries()].map(([id, type]) => ({ id, type })) });
}

/** Resolve one conversation by (user_id, cid); user_id may be omitted for export-by-id. */
async function findConversation(ctx: V1Context, userId: string, cid: string,
  withHistory: boolean): Promise<Conversation | undefined> {
  const items = await loadConversations(ctx, withHistory);
  return items.find((conv) => conv.cid === cid && (!userId || conv.user_id === userId));
}

function requireRef(ctx: V1Context): { userId: string; cid: string } | Result {
  const cid = str(paramsOf(ctx).conversation_id);
  const userId = str(queryOf(ctx).user_id) || str(bodyOf(ctx).user_id);
  if (!cid) return err(400, 'conversation_id required');
  if (!userId) return err(400, 'user_id required');
  return { userId, cid };
}
function isResult(value: unknown): value is Result {
  return Boolean(value) && typeof value === 'object'
    && 'status' in (value as Rec) && 'body' in (value as Rec);
}

async function getConversation(ctx: V1Context): Promise<Result> {
  const ref = requireRef(ctx);
  if (isResult(ref)) return ref;
  const conv = await findConversation(ctx, ref.userId, ref.cid, true);
  if (!conv) return err(404, 'conversation not found');
  if (conv.source === 'ops') {
    return err(409, 'conversation detail requires deps.storage (ops facade exposes summaries only)');
  }
  return ok(view(conv, true));
}

async function updateConversation(ctx: V1Context): Promise<Result> {
  const ref = requireRef(ctx);
  if (isResult(ref)) return ref;
  const body = bodyOf(ctx);
  if (!('title' in body) && !('persona_id' in body)) {
    return err(400, 'title or persona_id required');
  }
  let title: string | null | undefined;
  if ('title' in body) {
    if (body.title !== null && typeof body.title !== 'string') return err(400, 'title must be a string');
    title = typeof body.title === 'string' ? body.title.trim() : null;
    if (title && title.length > 200) return err(400, 'title too long');
  }
  let personaId: string | null | undefined;
  if ('persona_id' in body) {
    if (body.persona_id !== null && typeof body.persona_id !== 'string') {
      return err(400, 'persona_id must be a string');
    }
    personaId = typeof body.persona_id === 'string' ? body.persona_id.trim() || null : null;
    if (personaId && personaId.length > 200) return err(400, 'persona_id too long');
  }
  const conv = await findConversation(ctx, ref.userId, ref.cid, false);
  if (!conv) return err(404, 'conversation not found');
  const store = storeFor(ctx);
  store.setMeta(ref.userId, ref.cid, { title, personaId });
  if (conv.source === 'webchat' && title !== undefined) {
    store.updateSessionDisplayName(conv.cid, title || null);
  }
  const fresh = await findConversation(ctx, ref.userId, ref.cid, false);
  return ok(view(fresh ?? conv, false));
}

/** Delete one conversation; returns a failure reason or undefined. */
async function deleteOne(ctx: V1Context, userId: string, cid: string): Promise<string | undefined> {
  const deps = depsOf(ctx);
  const store: ChatStore = storeFor(ctx);
  const conv = await findConversation(ctx, userId, cid, false);
  if (!conv) return 'conversation not found';
  if (conv.source === 'webchat') {
    store.deleteSession(cid);
  } else if (conv.source === 'session') {
    const storage = storageOf(deps);
    if (!storage) return 'deps.storage not wired';
    await storage.delete(cid);
    await deps.invalidateSession?.(cid);
  } else if (conv.source === 'ops') {
    const ops = opsOf(deps);
    if (!ops) return 'deps.ops not wired';
    try {
      await ops.deleteSession(cid);
    } catch {
      return 'ops delete failed';
    }
    await deps.invalidateSession?.(cid);
  } else {
    return 'chat_log conversations are append-only and cannot be deleted here';
  }
  store.deleteMeta(conv.user_id, cid);
  return undefined;
}

async function deleteConversation(ctx: V1Context): Promise<Result> {
  const ref = requireRef(ctx);
  if (isResult(ref)) return ref;
  const reason = await deleteOne(ctx, ref.userId, ref.cid);
  if (reason === 'conversation not found') return err(404, reason);
  if (reason) return err(409, reason);
  return ok({ deleted: true, user_id: ref.userId, cid: ref.cid });
}

function refsOf(body: Rec): Array<{ user_id: string; cid: string }> | undefined {
  if (!Array.isArray(body.conversations)) return undefined;
  const refs: Array<{ user_id: string; cid: string }> = [];
  for (const raw of body.conversations) {
    const item = rec(raw);
    refs.push({ user_id: str(item.user_id), cid: str(item.cid) });
  }
  return refs;
}

async function batchDelete(ctx: V1Context): Promise<Result> {
  const refs = refsOf(bodyOf(ctx));
  if (!refs) return err(400, 'conversations (array) required');
  if (refs.length > 500) return err(400, 'too many conversations');
  const failed: Array<{ user_id: string; cid: string; reason: string }> = [];
  let deleted = 0;
  for (const ref of refs) {
    if (!ref.cid || !ref.user_id) {
      failed.push({ ...ref, reason: 'user_id and cid required' });
      continue;
    }
    const reason = await deleteOne(ctx, ref.user_id, ref.cid);
    if (reason) failed.push({ ...ref, reason });
    else deleted += 1;
  }
  return ok({ deleted_count: deleted, failed_count: failed.length, failed_items: failed });
}

async function replaceMessages(ctx: V1Context): Promise<Result> {
  const ref = requireRef(ctx);
  if (isResult(ref)) return ref;
  const body = bodyOf(ctx);
  const raw = Array.isArray(body.history) ? body.history
    : Array.isArray(body.messages) ? body.messages : undefined;
  if (!raw) return err(400, 'history or messages (array) required');
  if (raw.length > 2000) return err(400, 'too many messages');
  const contents: Array<Rec & { type: string; message: unknown[] }> = [];
  for (const entry of raw) {
    const content = normalizeRecordContent(entry);
    if (!content) return err(400, 'invalid history entry (expected {role,content} or webchat record)');
    contents.push(content);
  }
  const conv = await findConversation(ctx, ref.userId, ref.cid, false);
  if (!conv) return err(404, 'conversation not found');
  const deps = depsOf(ctx);
  const store = storeFor(ctx);

  if (conv.source === 'webchat') {
    const records = store.replaceMessages(conv.cid, contents);
    const fresh = await findConversation(ctx, ref.userId, ref.cid, true);
    return ok({ ...(fresh ? view(fresh, true) : {}), replaced_count: records.length });
  }
  if (conv.source === 'session') {
    const storage = storageOf(deps);
    if (!storage) return err(409, 'deps.storage not wired');
    const existing = await storage.get<unknown>(conv.cid);
    const decoded = decodePersistedSession(existing, conv.cid);
    if (!decoded.ok) return err(409, 'persisted session record is not writable');
    const messages: ChatMessage[] = [];
    for (const content of contents) {
      const parts = content.message;
      const allPlain = parts.every((part) => {
        const p = rec(part);
        return (p.type === 'plain' || p.type === 'text') && typeof p.text === 'string';
      });
      if (!allPlain) {
        return err(400, 'persisted pipeline sessions only store plain-text messages; non-text parts cannot be represented');
      }
      messages.push({
        role: content.type === 'user' ? 'user' : content.type === 'system' ? 'system' : 'assistant',
        content: parts.map((part) => String(rec(part).text ?? '')).join('\n'),
      });
    }
    const next: PersistedSession = {
      kind: 'session',
      recordVersion: 1, // summary dropped: it described the old history
      key: decoded.value.key,
      botId: decoded.value.botId,
      channelId: decoded.value.channelId,
      ...(decoded.value.userId !== undefined ? { userId: decoded.value.userId } : {}),
      messages,
      updatedAt: Date.now(),
    };
    await storage.save(conv.cid, next);
    await deps.invalidateSession?.(conv.cid);
    const fresh = await findConversation(ctx, ref.userId, ref.cid, true);
    return ok({ ...(fresh ? view(fresh, true) : {}), replaced_count: messages.length });
  }
  if (conv.source === 'ops') {
    return err(409, 'replacing messages requires deps.storage (ops facade exposes summaries only)');
  }
  return err(409, 'chat_log conversations are append-only and cannot be replaced here');
}

async function exportConversations(ctx: V1Context): Promise<Result> {
  const body = bodyOf(ctx);
  const format = str(body.format) || 'json';
  if (!['json', 'markdown'].includes(format)) return err(400, `invalid format: ${format}`);
  const refs = refsOf(body);
  const ids = Array.isArray(body.conversation_ids)
    ? body.conversation_ids.map((v) => str(v)).filter(Boolean) : undefined;

  let items: Conversation[];
  if (refs?.length) {
    items = [];
    for (const ref of refs) {
      const conv = await findConversation(ctx, ref.user_id, ref.cid, true);
      if (conv && conv.source !== 'ops') items.push(conv);
    }
  } else if (ids?.length) {
    items = [];
    for (const cid of ids) {
      const conv = await findConversation(ctx, '', cid, true);
      if (conv && conv.source !== 'ops') items.push(conv);
    }
  } else {
    items = (await loadConversations(ctx, true)).filter((conv) => conv.source !== 'ops');
  }
  if (!items.length) return err(404, 'no exportable conversations found');
  if (items.length > 1000) items = items.slice(0, 1000);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (format === 'markdown') {
    const lines: string[] = [`# Conversations export`, ``, `Exported: ${new Date().toISOString()}`, ``];
    for (const conv of items) {
      lines.push(`## ${conv.title ?? conv.cid}`, ``);
      lines.push(`- user_id: ${conv.user_id}`, `- cid: ${conv.cid}`, `- platform: ${conv.platform_id}`, ``);
      for (const entry of conv.history ?? []) {
        const content = typeof entry.content === 'string'
          ? entry.content : JSON.stringify(entry.content);
        lines.push(`**${entry.role}**: ${content}`, ``);
      }
    }
    return {
      status: 200,
      headers: {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename="conversations_export_${stamp}.md"`,
      },
      body: lines.join('\n'),
    };
  }
  const jsonl = items.map((conv) => JSON.stringify({
    platform_id: conv.platform_id,
    user_id: conv.user_id,
    cid: conv.cid,
    title: conv.title,
    persona_id: conv.persona_id,
    created_at: conv.created_at,
    updated_at: conv.updated_at,
    history: conv.history ?? [],
  })).join('\n') + '\n';
  return {
    status: 200,
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'content-disposition': `attachment; filename="conversations_export_${stamp}.jsonl"`,
    },
    body: jsonl,
  };
}

const read = { permission: 'conversations.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json' } as const;
const writeReversible = { permission: 'conversations.write', risk: 'reversible', confirmation: false, auth: 'session', status: 'real', transport: 'json' } as const;
const writeDangerous = { permission: 'conversations.write', risk: 'dangerous', confirmation: true, auth: 'session', status: 'real', transport: 'json' } as const;

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/conversations', action: 'v1.conversations.list', ...read,
    handler: (ctx: V1Context) => listConversations(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/conversations/filter-options',
    action: 'v1.conversations.filter-options', ...read,
    handler: (ctx: V1Context) => filterOptions(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/conversations/batch-delete',
    action: 'v1.conversations.batch-delete', ...writeDangerous,
    handler: (ctx: V1Context) => batchDelete(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/conversations/{conversation_id}',
    action: 'v1.conversations.get', ...read,
    handler: (ctx: V1Context) => getConversation(ctx),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/conversations/{conversation_id}',
    action: 'v1.conversations.update', ...writeReversible,
    handler: (ctx: V1Context) => updateConversation(ctx),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/conversations/{conversation_id}',
    action: 'v1.conversations.delete', ...writeDangerous,
    handler: (ctx: V1Context) => deleteConversation(ctx),
  }),
  defineRoute({
    method: 'PUT', path: '/api/v1/conversations/{conversation_id}/messages',
    action: 'v1.conversations.messages.replace', ...writeDangerous,
    handler: (ctx: V1Context) => replaceMessages(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/conversations/export', action: 'v1.conversations.export',
    permission: 'conversations.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'binary',
    handler: (ctx: V1Context) => exportConversations(ctx),
  }),
];
