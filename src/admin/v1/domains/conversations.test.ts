import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// registry.ts 由框架包提供，尚未落地；defineRoute 在测试里是恒等函数。
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './conversations.js';
import { ChatStore } from './chat-store.js';
import type { Storage } from '../../../storage/types.js';

type Rec = Record<string, any>;

/** In-memory kv Storage stand-in with the real interface shape. */
class FakeStorage implements Storage {
  readonly map = new Map<string, unknown>();
  async init(): Promise<void> { /* noop */ }
  async save<T>(key: string, value: T): Promise<void> { this.map.set(key, value); }
  async get<T>(key: string): Promise<T | undefined> { return this.map.get(key) as T | undefined; }
  async delete(key: string): Promise<void> { this.map.delete(key); }
  async query<T>(filter: { prefix?: string }): Promise<Array<{ key: string; value: T; updatedAt: number }>> {
    return [...this.map.entries()]
      .filter(([key]) => !filter.prefix || key.startsWith(filter.prefix))
      .map(([key, value]) => ({ key, value: value as T, updatedAt: 0 }));
  }
  async purgeExpired(): Promise<number> { return 0; }
  async close(): Promise<void> { /* noop */ }
}

let rootDir: string;
let store: ChatStore;
let storage: FakeStorage;
let invalidated: string[];

const SESSION_KEY = 'session:main:chan-1:user-9';

function seedExternal(): void {
  storage.map.set(SESSION_KEY, {
    kind: 'session',
    recordVersion: 1,
    key: SESSION_KEY,
    botId: 'main',
    channelId: 'chan-1',
    userId: 'user-9',
    messages: [
      { role: 'user', content: 'hello discord', createdAt: 1_700_000_000_000 },
      { role: 'assistant', content: 'hi there', createdAt: 1_700_000_060_000 },
      { role: 'user', content: 'deleted turn', deleted: true },
    ],
    updatedAt: 1_700_000_120_000,
  });
  // Future-version record must be skipped, never touched.
  storage.map.set('session:main:future', {
    kind: 'session', recordVersion: 99, key: 'session:main:future',
    botId: 'main', channelId: 'future', messages: [], updatedAt: 1,
  });
}

function seedWebchat(): { sessionId: string; userId: string } {
  const session = store.createSession({ creator: 'alice' });
  store.updateSessionDisplayName(session.session_id, 'Web chat title');
  store.appendMessage(session.session_id, { type: 'user', message: [{ type: 'plain', text: 'hello web' }] });
  store.appendMessage(session.session_id, { type: 'bot', message: [{ type: 'plain', text: 'web reply' }] });
  return {
    sessionId: session.session_id,
    userId: `webchat:FriendMessage:webchat!alice!${session.session_id}`,
  };
}

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-conv-test-'));
  store = new ChatStore({ rootDir });
  storage = new FakeStorage();
  invalidated = [];
  seedExternal();
});
afterEach(() => {
  store.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function deps(extra: Rec = {}): Rec {
  return {
    chatStore: store,
    storage,
    snapshots: () => [{ id: 'main', adapter: 'discord' }],
    invalidateSession: (key: string) => { invalidated.push(key); },
    ...extra,
  };
}
function route(method: string, routePath: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === routePath);
  if (!found) throw new Error(`route not registered: ${method} ${routePath}`);
  return found;
}
async function call(method: string, routePath: string, ctx: Rec = {}): Promise<Rec> {
  return route(method, routePath).handler({
    deps: deps(), params: {}, query: {}, body: {}, principal: { id: 'alice' }, headers: {},
    ...ctx,
  });
}

describe('v1 conversations registration', () => {
  it('registers the generated-client surface with risk-based confirmation', () => {
    const keys = (routes as unknown as Rec[]).map((r) => `${r.method} ${r.path}`);
    for (const expected of [
      'GET /api/v1/conversations',
      'GET /api/v1/conversations/filter-options',
      'POST /api/v1/conversations/batch-delete',
      'GET /api/v1/conversations/{conversation_id}',
      'PATCH /api/v1/conversations/{conversation_id}',
      'DELETE /api/v1/conversations/{conversation_id}',
      'PUT /api/v1/conversations/{conversation_id}/messages',
      'POST /api/v1/conversations/export',
    ]) {
      expect(keys).toContain(expected);
    }
    expect(route('GET', '/api/v1/conversations')).toMatchObject({
      permission: 'conversations.read', risk: 'read', confirmation: false, status: 'real',
    });
    expect(route('DELETE', '/api/v1/conversations/{conversation_id}')).toMatchObject({
      permission: 'conversations.write', risk: 'dangerous', confirmation: true,
    });
    expect(route('PUT', '/api/v1/conversations/{conversation_id}/messages')).toMatchObject({
      risk: 'dangerous', confirmation: true,
    });
    expect(route('POST', '/api/v1/conversations/export')).toMatchObject({
      permission: 'conversations.read', transport: 'binary',
    });
  });
});

describe('conversations list/filter/detail', () => {
  it('merges webchat + persisted sessions, skips future records, paginates', async () => {
    const web = seedWebchat();
    const res = await call('GET', '/api/v1/conversations', { query: { page: 1, page_size: 20 } });
    expect(res.status).toBe(200);
    const items = res.body.data.conversations;
    expect(items).toHaveLength(2);
    expect(res.body.data.pagination).toMatchObject({ page: 1, page_size: 20, total: 2, total_pages: 1 });
    const webItem = items.find((c: Rec) => c.cid === web.sessionId);
    expect(webItem).toMatchObject({
      platform_id: 'webchat', user_id: web.userId, title: 'Web chat title',
      source: 'webchat', message_count: 2,
    });
    expect(webItem.umo_info).toMatchObject({ platform: 'webchat', message_type: 'FriendMessage' });
    const ext = items.find((c: Rec) => c.cid === SESSION_KEY);
    expect(ext).toMatchObject({
      platform_id: 'main',
      user_id: 'main:FriendMessage:chan-1',
      title: 'hello discord',
      updated_at: 1_700_000_120,
      source: 'session', message_count: 3,
    });
    expect(ext.history).toBeUndefined();
  });

  it('filters by platform, message type, keyword, exclude, sort, group_by_session', async () => {
    seedWebchat();
    const byPlatform = await call('GET', '/api/v1/conversations', { query: { platforms: 'webchat' } });
    expect(byPlatform.body.data.conversations).toHaveLength(1);
    expect(byPlatform.body.data.conversations[0].platform_id).toBe('webchat');

    const byKeyword = await call('GET', '/api/v1/conversations', { query: { keyword: 'discord' } });
    expect(byKeyword.body.data.conversations.map((c: Rec) => c.cid)).toEqual([SESSION_KEY]);

    const excluded = await call('GET', '/api/v1/conversations', { query: { exclude_platforms: 'main' } });
    expect(excluded.body.data.conversations).toHaveLength(1);

    const grouped = await call('GET', '/api/v1/conversations', {
      query: { group_by_session: 'true', page: 1, page_size: 1, sort_by: 'updated_at', sort_order: 'asc' },
    });
    // Oldest UMO first (external, 2023), one group per page.
    expect(grouped.body.data.pagination.total).toBe(2);
    expect(grouped.body.data.conversations.map((c: Rec) => c.cid)).toEqual([SESSION_KEY]);

    expect((await call('GET', '/api/v1/conversations', { query: { sort_by: 'nope' } })).status).toBe(400);
  });

  it('detail returns history JSON string without deleted turns; user_id required', async () => {
    const web = seedWebchat();
    const ext = await call('GET', '/api/v1/conversations/{conversation_id}', {
      params: { conversation_id: SESSION_KEY },
      query: { user_id: 'main:FriendMessage:chan-1' },
    });
    expect(ext.status).toBe(200);
    expect(JSON.parse(ext.body.data.history)).toEqual([
      { role: 'user', content: 'hello discord' },
      { role: 'assistant', content: 'hi there' },
    ]);
    const webDetail = await call('GET', '/api/v1/conversations/{conversation_id}', {
      params: { conversation_id: web.sessionId },
      query: { user_id: web.userId },
    });
    expect(JSON.parse(webDetail.body.data.history)).toEqual([
      { role: 'user', content: 'hello web' },
      { role: 'assistant', content: 'web reply' },
    ]);
    expect((await call('GET', '/api/v1/conversations/{conversation_id}', {
      params: { conversation_id: web.sessionId },
    })).status).toBe(400);
    expect((await call('GET', '/api/v1/conversations/{conversation_id}', {
      params: { conversation_id: 'nope' }, query: { user_id: 'x' },
    })).status).toBe(404);
  });

  it('filter-options lists webchat plus real bots', async () => {
    seedWebchat();
    const res = await call('GET', '/api/v1/conversations/filter-options');
    expect(res.body.data.bots).toEqual(expect.arrayContaining([
      { id: 'webchat', type: 'webchat' },
      { id: 'main', type: 'discord' },
    ]));
  });

  it('include_history embeds history in list items', async () => {
    seedWebchat();
    const res = await call('GET', '/api/v1/conversations', { query: { include_history: 'true' } });
    for (const item of res.body.data.conversations) {
      expect(typeof item.history).toBe('string');
      expect(Array.isArray(JSON.parse(item.history))).toBe(true);
    }
  });
});

describe('conversations write paths', () => {
  it('patch title/persona persists in meta and syncs webchat display_name', async () => {
    const web = seedWebchat();
    const patched = await call('PATCH', '/api/v1/conversations/{conversation_id}', {
      params: { conversation_id: SESSION_KEY },
      query: { user_id: 'main:FriendMessage:chan-1' },
      body: { title: 'Renamed ext', persona_id: 'persona-1' },
    });
    expect(patched.body.data).toMatchObject({ title: 'Renamed ext', persona_id: 'persona-1' });

    const webPatched = await call('PATCH', '/api/v1/conversations/{conversation_id}', {
      params: { conversation_id: web.sessionId },
      query: { user_id: web.userId },
      body: { title: 'New web title' },
    });
    expect(webPatched.body.data.title).toBe('New web title');
    expect(store.getSession(web.sessionId)?.display_name).toBe('New web title');

    const list = await call('GET', '/api/v1/conversations');
    expect(list.body.data.conversations.map((c: Rec) => c.title)).toContain('Renamed ext');
    expect((await call('PATCH', '/api/v1/conversations/{conversation_id}', {
      params: { conversation_id: SESSION_KEY },
      query: { user_id: 'main:FriendMessage:chan-1' },
      body: {},
    })).status).toBe(400);
  });

  it('replace messages: webchat and persisted session are real, invalidation fires', async () => {
    const web = seedWebchat();
    const webRes = await call('PUT', '/api/v1/conversations/{conversation_id}/messages', {
      params: { conversation_id: web.sessionId },
      query: { user_id: web.userId },
      body: { history: [{ role: 'user', content: 'replaced' }, { role: 'assistant', content: 'ok' }] },
    });
    expect(webRes.status).toBe(200);
    expect(webRes.body.data.replaced_count).toBe(2);
    expect(store.allMessages(web.sessionId).map((r) => r.content.message)).toEqual([
      [{ type: 'plain', text: 'replaced' }],
      [{ type: 'plain', text: 'ok' }],
    ]);

    const extRes = await call('PUT', '/api/v1/conversations/{conversation_id}/messages', {
      params: { conversation_id: SESSION_KEY },
      query: { user_id: 'main:FriendMessage:chan-1' },
      body: { messages: [{ role: 'user', content: 'new history' }] },
    });
    expect(extRes.status).toBe(200);
    const stored = storage.map.get(SESSION_KEY) as Rec;
    expect(stored.messages).toEqual([{ role: 'user', content: 'new history' }]);
    expect(stored.recordVersion).toBe(1);
    expect(invalidated).toContain(SESSION_KEY);

    // Non-text parts cannot be represented in a persisted pipeline session.
    const bad = await call('PUT', '/api/v1/conversations/{conversation_id}/messages', {
      params: { conversation_id: SESSION_KEY },
      query: { user_id: 'main:FriendMessage:chan-1' },
      body: { history: [{ role: 'user', content: [{ type: 'image', attachment_id: 'a1' }] }] },
    });
    expect(bad.status).toBe(400);
    expect((await call('PUT', '/api/v1/conversations/{conversation_id}/messages', {
      params: { conversation_id: SESSION_KEY },
      query: { user_id: 'main:FriendMessage:chan-1' },
      body: { history: [{ nope: true }] },
    })).status).toBe(400);
  });

  it('delete and batch-delete remove real data and report failures', async () => {
    const web = seedWebchat();
    const batch = await call('POST', '/api/v1/conversations/batch-delete', {
      body: {
        conversations: [
          { user_id: web.userId, cid: web.sessionId },
          { user_id: 'x', cid: 'missing' },
        ],
      },
    });
    expect(batch.body.data).toMatchObject({ deleted_count: 1, failed_count: 1 });
    expect(store.getSession(web.sessionId)).toBeUndefined();

    const deleted = await call('DELETE', '/api/v1/conversations/{conversation_id}', {
      params: { conversation_id: SESSION_KEY },
      query: { user_id: 'main:FriendMessage:chan-1' },
    });
    expect(deleted.body.data.deleted).toBe(true);
    expect(storage.map.has(SESSION_KEY)).toBe(false);
    expect(invalidated).toContain(SESSION_KEY);
    // Future record untouched throughout.
    expect(storage.map.has('session:main:future')).toBe(true);
    expect((await call('DELETE', '/api/v1/conversations/{conversation_id}', {
      params: { conversation_id: SESSION_KEY },
      query: { user_id: 'main:FriendMessage:chan-1' },
    })).status).toBe(404);
  });

  it('export produces real JSONL and Markdown downloads', async () => {
    const web = seedWebchat();
    const json = await call('POST', '/api/v1/conversations/export', {
      body: { conversations: [{ user_id: web.userId, cid: web.sessionId }] },
    });
    expect(json.status).toBe(200);
    expect(json.headers['content-type']).toContain('ndjson');
    expect(json.headers['content-disposition']).toContain('.jsonl');
    const line = JSON.parse(String(json.body).trim());
    expect(line).toMatchObject({ cid: web.sessionId, title: 'Web chat title' });
    expect(line.history).toEqual([
      { role: 'user', content: 'hello web' },
      { role: 'assistant', content: 'web reply' },
    ]);

    const md = await call('POST', '/api/v1/conversations/export', {
      body: { conversation_ids: [SESSION_KEY], format: 'markdown' },
    });
    expect(md.headers['content-type']).toContain('markdown');
    expect(String(md.body)).toContain('hello discord');

    const all = await call('POST', '/api/v1/conversations/export', { body: {} });
    expect(String(all.body).trim().split('\n')).toHaveLength(2);

    expect((await call('POST', '/api/v1/conversations/export', {
      body: { conversations: [{ user_id: 'x', cid: 'missing' }] },
    })).status).toBe(404);
    expect((await call('POST', '/api/v1/conversations/export', {
      body: { format: 'yaml' },
    })).status).toBe(400);
  });
});

describe('conversations degraded sources', () => {
  it('without storage/ops only webchat is listed; nothing is fabricated', async () => {
    seedWebchat();
    const res = await call('GET', '/api/v1/conversations', {
      deps: { chatStore: store },
    });
    expect(res.body.data.conversations).toHaveLength(1);
    expect(res.body.data.conversations[0].platform_id).toBe('webchat');
    const missing = await call('GET', '/api/v1/conversations/{conversation_id}', {
      deps: { chatStore: store },
      params: { conversation_id: SESSION_KEY },
      query: { user_id: 'main:FriendMessage:chan-1' },
    });
    expect(missing.status).toBe(404);
  });

  it('chat_log channels are read/export only when wired, delete/replace degrade', async () => {
    const chatDeps = deps({
      chatLogChannels: () => ['chan-9'],
      chatLogQuery: (channelId: string) => [{
        id: 2, channel_id: channelId, message_id: 'm2', author_id: 'u1',
        username: 'bob', content: 'second', mentions_bot: 0, bot_id: 'main',
        ts: '2023-11-14T22:13:20.000Z', created_at: 1_700_000_000_000,
      }, {
        id: 1, channel_id: channelId, message_id: 'm1', author_id: 'u1',
        username: 'bob', content: 'first', mentions_bot: 0, bot_id: 'main',
        ts: '2023-11-14T22:12:20.000Z', created_at: 1_699_999_940_000,
      }],
    });
    const list = await call('GET', '/api/v1/conversations', {
      deps: chatDeps, query: { platforms: 'discord' },
    });
    expect(list.body.data.conversations).toHaveLength(1);
    expect(list.body.data.conversations[0]).toMatchObject({
      cid: 'chatlog:chan-9', user_id: 'discord:GroupMessage:chan-9',
    });
    const detail = await call('GET', '/api/v1/conversations/{conversation_id}', {
      deps: chatDeps,
      params: { conversation_id: 'chatlog:chan-9' },
      query: { user_id: 'discord:GroupMessage:chan-9' },
    });
    expect(JSON.parse(detail.body.data.history)).toEqual([
      { role: 'user', content: 'first' },
      { role: 'user', content: 'second' },
    ]);
    const del = await call('DELETE', '/api/v1/conversations/{conversation_id}', {
      deps: chatDeps,
      params: { conversation_id: 'chatlog:chan-9' },
      query: { user_id: 'discord:GroupMessage:chan-9' },
    });
    expect(del.status).toBe(409);
    expect(del.body.message).toContain('append-only');
    const replace = await call('PUT', '/api/v1/conversations/{conversation_id}/messages', {
      deps: chatDeps,
      params: { conversation_id: 'chatlog:chan-9' },
      query: { user_id: 'discord:GroupMessage:chan-9' },
      body: { history: [] },
    });
    expect(replace.status).toBe(409);
  });
});
