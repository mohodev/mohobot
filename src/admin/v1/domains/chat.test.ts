import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// registry.ts 由框架包提供，尚未落地；defineRoute 在测试里是恒等函数。
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './chat.js';
import { ChatStore } from './chat-store.js';

type Rec = Record<string, any>;

let rootDir: string;
let store: ChatStore;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-chat-test-'));
  store = new ChatStore({ rootDir });
});
afterEach(() => {
  store.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function route(method: string, routePath: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === routePath);
  if (!found) throw new Error(`route not registered: ${method} ${routePath}`);
  return found;
}
async function call(method: string, routePath: string, ctx: Rec = {}): Promise<Rec> {
  return route(method, routePath).handler({
    deps: { chatStore: store },
    params: {}, query: {}, body: {}, principal: { id: 'alice' }, headers: {},
    ...ctx,
  });
}
async function newSession(ctx: Rec = {}): Promise<Rec> {
  const res = await call('GET', '/api/v1/chat/sessions/new', ctx);
  expect(res.status).toBe(200);
  expect(res.body.status).toBe('ok');
  return res.body.data;
}
function seedMessage(sessionId: string, type: string, text: string): Rec {
  return store.appendMessage(sessionId, { type, message: [{ type: 'plain', text }] }) as unknown as Rec;
}

describe('v1 chat domain registration', () => {
  it('registers the full generated-client chat surface', () => {
    const keys = (routes as unknown as Rec[]).map((r) => `${r.method} ${r.path}`);
    for (const expected of [
      'POST /api/v1/chat', 'POST /api/v1/chat/transcriptions', 'POST /api/v1/chat/tts',
      'GET /api/v1/chat/ws', 'GET /api/v1/live-chat/ws', 'GET /api/v1/unified-chat/ws',
      'GET /api/v1/chat/sessions', 'GET /api/v1/chat/sessions/new',
      'POST /api/v1/chat/sessions/batch-delete',
      'GET /api/v1/chat/sessions/{session_id}',
      'PATCH /api/v1/chat/sessions/{session_id}',
      'DELETE /api/v1/chat/sessions/{session_id}',
      'POST /api/v1/chat/sessions/{session_id}/stop',
      'GET /api/v1/chat/runs/{run_id}/stream',
      'PATCH /api/v1/chat/sessions/{session_id}/messages/{message_id}',
      'POST /api/v1/chat/sessions/{session_id}/messages/{message_id}/regenerate',
      'GET /api/v1/chat/configs',
      'POST /api/v1/chat/threads', 'GET /api/v1/chat/threads/{thread_id}',
      'DELETE /api/v1/chat/threads/{thread_id}',
      'POST /api/v1/chat/threads/{thread_id}/messages',
      'GET /api/v1/chat/projects', 'POST /api/v1/chat/projects',
      'GET /api/v1/chat/projects/{project_id}',
      'PATCH /api/v1/chat/projects/{project_id}',
      'DELETE /api/v1/chat/projects/{project_id}',
      'GET /api/v1/chat/projects/{project_id}/sessions',
      'GET /api/v1/chat/projects/{project_id}/workspace/files',
      'GET /api/v1/chat/projects/{project_id}/workspace/file',
      'GET /api/v1/chat/projects/{project_id}/workspace/file/download',
      'POST /api/v1/chat/projects/{project_id}/sessions/{session_id}',
      'DELETE /api/v1/chat/projects/sessions/{session_id}',
    ]) {
      expect(keys).toContain(expected);
    }
  });

  it('permissions and confirmation follow risk', () => {
    expect(route('GET', '/api/v1/chat/sessions')).toMatchObject({
      permission: 'chat.read', risk: 'read', confirmation: false, status: 'real',
    });
    expect(route('DELETE', '/api/v1/chat/sessions/{session_id}')).toMatchObject({
      permission: 'chat.write', risk: 'dangerous', confirmation: true,
    });
    expect(route('POST', '/api/v1/chat/sessions/batch-delete')).toMatchObject({
      risk: 'dangerous', confirmation: true,
    });
    expect(route('DELETE', '/api/v1/chat/projects/{project_id}')).toMatchObject({
      risk: 'dangerous', confirmation: true,
    });
    expect(route('PATCH', '/api/v1/chat/sessions/{session_id}')).toMatchObject({
      risk: 'reversible', confirmation: false,
    });
  });

  it('run/ws/workspace paths are real; live-chat stays explicit 501, never fake ok', async () => {
    expect(route('GET', '/api/v1/chat/runs/{run_id}/stream')).toMatchObject({
      status: 'real', transport: 'sse',
    });
    expect(route('POST', '/api/v1/chat')).toMatchObject({ status: 'real', transport: 'sse' });
    expect(route('POST', '/api/v1/chat/transcriptions')).toMatchObject({ status: 'real' });
    expect(route('GET', '/api/v1/chat/configs')).toMatchObject({ status: 'real' });
    // live-chat/ws stays degraded (no realtime voice pipeline) and
    // 501s explicitly; chat/unified websockets and workspace files
    // are real now (chat-ws.test.ts / chat-workspace.test.ts cover
    // the behaviour). A plain-HTTP hit on a ws route is a 426, and an
    // unknown project workspace is a 404 -- never a fake ok.
    expect(route('GET', '/api/v1/live-chat/ws')).toMatchObject({ status: 'degraded', transport: 'ws' });
    const live = await call('GET', '/api/v1/live-chat/ws');
    expect(live.status).toBe(501);
    expect(live.body.status).toBe('error');
    for (const routePath of ['/api/v1/chat/ws', '/api/v1/unified-chat/ws']) {
      expect(route('GET', routePath)).toMatchObject({ status: 'real', transport: 'ws' });
      expect(route('GET', routePath).wsHandler).toBeTypeOf('function');
      const res = await call('GET', routePath);
      expect(res.status, routePath).toBe(426);
      expect(res.body.status).toBe('error');
    }
    for (const routePath of [
      '/api/v1/chat/projects/{project_id}/workspace/files',
      '/api/v1/chat/projects/{project_id}/workspace/file',
      '/api/v1/chat/projects/{project_id}/workspace/file/download',
    ]) {
      expect(route('GET', routePath)).toMatchObject({ status: 'real' });
      const res = await call('GET', routePath, {
        params: { project_id: 'missing' },
        query: { path: 'a.txt' },
      });
      expect(res.status, routePath).toBe(404);
      expect(res.body.status).toBe('error');
    }
    // Configs are real via deps.chatConfigs; unwired is an explicit 501.
    expect((await call('GET', '/api/v1/chat/configs')).status).toBe(501);
    // Transcriptions without an audio file are a 400, not a fake ok.
    expect((await call('POST', '/api/v1/chat/transcriptions')).status).toBe(400);
    // Without a wired chat runner, sending streams an explicit error
    // event (never a fake reply); unknown run/session ids are 404.
    const session = await newSession();
    const sent = await call('POST', '/api/v1/chat', {
      body: { session_id: session.session_id, message: [{ type: 'plain', text: 'hi' }] },
    });
    expect(sent.status).toBe(200);
    const events: Rec[] = [];
    for await (const event of sent.body as AsyncIterable<Rec>) events.push(event);
    expect(events.map((e) => e.type)).toEqual(['run_started', 'user_message_saved', 'error', 'end']);
    expect(events[2]!.data.code).toBe('provider_unavailable');
    expect((await call('GET', '/api/v1/chat/runs/{run_id}/stream', {
      params: { run_id: 'missing' },
    })).status).toBe(404);
    expect((await call('POST', '/api/v1/chat/sessions/{session_id}/stop', {
      params: { session_id: 'missing' },
    })).status).toBe(404);
  });
});

describe('chat sessions CRUD (SQLite)', () => {
  it('creates, lists (paginated + legacy), renames, deletes; persists across reopen', async () => {
    const a = await newSession();
    const b = await newSession();
    expect(a).toMatchObject({ platform_id: 'webchat', creator: 'alice', display_name: null, is_group: 0 });
    expect(a.session_id).toBeTruthy();
    expect(a.created_at).toBeTruthy();

    const paged = await call('GET', '/api/v1/chat/sessions', { query: { page: 1, page_size: 1 } });
    expect(paged.body.data.total).toBe(2);
    expect(paged.body.data.sessions).toHaveLength(1);
    expect(paged.body.data.page_size).toBe(1);

    const legacy = await call('GET', '/api/v1/chat/sessions');
    expect(Array.isArray(legacy.body.data)).toBe(true);
    expect(legacy.body.data).toHaveLength(2);

    const renamed = await call('PATCH', '/api/v1/chat/sessions/{session_id}', {
      params: { session_id: a.session_id }, body: { display_name: '  hello  ' },
    });
    expect(renamed.body.data.display_name).toBe('hello');
    expect((await call('PATCH', '/api/v1/chat/sessions/{session_id}', {
      params: { session_id: a.session_id }, body: {},
    })).status).toBe(400);

    // Reopen the same database file: state is really persisted.
    store.close();
    store = new ChatStore({ rootDir });
    const after = await call('GET', '/api/v1/chat/sessions', { query: { page: 1, page_size: 30 } });
    expect(after.body.data.total).toBe(2);
    expect(after.body.data.sessions.map((s: Rec) => s.display_name)).toContain('hello');

    const deleted = await call('DELETE', '/api/v1/chat/sessions/{session_id}', {
      params: { session_id: b.session_id },
    });
    expect(deleted.body.data.deleted).toBe(true);
    expect((await call('GET', '/api/v1/chat/sessions/{session_id}', {
      params: { session_id: b.session_id },
    })).status).toBe(404);
  });

  it('scopes sessions to the principal and validates platform_id', async () => {
    const mine = await newSession();
    const other = await call('GET', '/api/v1/chat/sessions', {
      principal: { id: 'bob' }, query: { page: 1, page_size: 30 },
    });
    expect(other.body.data.total).toBe(0);
    expect((await call('GET', '/api/v1/chat/sessions/{session_id}', {
      principal: { id: 'bob' }, params: { session_id: mine.session_id },
    })).status).toBe(404);
    const scoped = await call('GET', '/api/v1/chat/sessions', {
      query: { page: 1, page_size: 30, username: 'bob' },
    });
    expect(scoped.body.data.total).toBe(0);
    expect((await call('GET', '/api/v1/chat/sessions/new', {
      query: { platform_id: 'bad platform!' },
    })).status).toBe(400);
    const custom = await newSession({ query: { platform_id: 'discord' } });
    expect(custom.platform_id).toBe('discord');
  });

  it('detail returns history pages (page 1 newest chunk), threads, project, active_runs', async () => {
    const session = await newSession();
    for (let i = 1; i <= 5; i += 1) seedMessage(session.session_id, i % 2 ? 'user' : 'bot', `m${i}`);
    const page1 = await call('GET', '/api/v1/chat/sessions/{session_id}', {
      params: { session_id: session.session_id }, query: { page: 1, page_size: 2 },
    });
    expect(page1.body.data.session.session_id).toBe(session.session_id);
    expect(page1.body.data.history.map((r: Rec) => r.content.message[0].text)).toEqual(['m4', 'm5']);
    expect(page1.body.data).toMatchObject({ total: 5, has_more: true, active_runs: [], project: null });
    const page3 = await call('GET', '/api/v1/chat/sessions/{session_id}', {
      params: { session_id: session.session_id }, query: { page: 3, page_size: 2 },
    });
    expect(page3.body.data.history.map((r: Rec) => r.content.message[0].text)).toEqual(['m1']);
    expect(page3.body.data.has_more).toBe(false);
  });

  it('batch delete reports deleted/failed items', async () => {
    const a = await newSession();
    const b = await newSession();
    const res = await call('POST', '/api/v1/chat/sessions/batch-delete', {
      body: { session_ids: [a.session_id, 'missing', b.session_id] },
    });
    expect(res.body.data).toMatchObject({ deleted_count: 2, failed_count: 1 });
    expect(res.body.data.failed_items[0].session_id).toBe('missing');
    expect((await call('POST', '/api/v1/chat/sessions/batch-delete', { body: {} })).status).toBe(400);
  });

  it('edits only the latest user message', async () => {
    const session = await newSession();
    const first = seedMessage(session.session_id, 'user', 'first');
    const bot = seedMessage(session.session_id, 'bot', 'reply');
    const latest = seedMessage(session.session_id, 'user', 'second');
    const edit = (id: number) => call(
      'PATCH', '/api/v1/chat/sessions/{session_id}/messages/{message_id}', {
        params: { session_id: session.session_id, message_id: String(id) },
        body: { content: { type: 'user', message: [{ type: 'plain', text: 'edited' }] } },
      },
    );
    expect((await edit(first.id)).status).toBe(409);
    expect((await edit(bot.id)).status).toBe(409);
    const okRes = await edit(latest.id);
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.message.content.message[0].text).toBe('edited');
    expect((await edit(99999)).status).toBe(404);
  });
});

describe('chat projects and threads CRUD', () => {
  it('project lifecycle with session assignment; delete unassigns sessions', async () => {
    const created = await call('POST', '/api/v1/chat/projects', {
      body: { title: 'Proj', emoji: '📁', description: 'd' },
    });
    expect(created.status).toBe(201);
    const project = created.body.data;
    expect(project).toMatchObject({ title: 'Proj', workspace_type: 'project', workspace_path: null });
    expect(project.project_id).toBeTruthy();

    expect((await call('POST', '/api/v1/chat/projects', { body: {} })).status).toBe(400);
    expect((await call('POST', '/api/v1/chat/projects', {
      body: { title: 'x', workspace_type: 'custom' },
    })).status).toBe(400);
    const custom = await call('POST', '/api/v1/chat/projects', {
      body: { title: 'c', workspace_type: 'custom', workspace_path: '/tmp/ws' },
    });
    expect(custom.body.data.workspace_path).toBe('/tmp/ws');

    const list = await call('GET', '/api/v1/chat/projects');
    expect(Array.isArray(list.body.data)).toBe(true);
    expect(list.body.data).toHaveLength(2);

    const session = await newSession();
    const added = await call('POST', '/api/v1/chat/projects/{project_id}/sessions/{session_id}', {
      params: { project_id: project.project_id, session_id: session.session_id },
    });
    expect(added.status).toBe(200);
    const inProject = await call('GET', '/api/v1/chat/projects/{project_id}/sessions', {
      params: { project_id: project.project_id },
    });
    expect(inProject.body.data.map((s: Rec) => s.session_id)).toEqual([session.session_id]);
    const detail = await call('GET', '/api/v1/chat/sessions/{session_id}', {
      params: { session_id: session.session_id },
    });
    expect(detail.body.data.project.project_id).toBe(project.project_id);

    const updated = await call('PATCH', '/api/v1/chat/projects/{project_id}', {
      params: { project_id: project.project_id }, body: { title: 'Renamed' },
    });
    expect(updated.body.data.title).toBe('Renamed');

    const removed = await call('DELETE', '/api/v1/chat/projects/sessions/{session_id}', {
      params: { session_id: session.session_id },
    });
    expect(removed.body.data).toMatchObject({ removed: true, project_id: project.project_id });

    await call('POST', '/api/v1/chat/projects/{project_id}/sessions/{session_id}', {
      params: { project_id: project.project_id, session_id: session.session_id },
    });
    const deleted = await call('DELETE', '/api/v1/chat/projects/{project_id}', {
      params: { project_id: project.project_id },
    });
    expect(deleted.body.data.deleted).toBe(true);
    // Session survives, unassigned.
    const after = await call('GET', '/api/v1/chat/sessions/{session_id}', {
      params: { session_id: session.session_id },
    });
    expect(after.status).toBe(200);
    expect(after.body.data.project).toBeNull();
    expect((await call('GET', '/api/v1/chat/projects/{project_id}', {
      params: { project_id: project.project_id },
    })).status).toBe(404);
    // Other principal cannot see the remaining project.
    const otherList = await call('GET', '/api/v1/chat/projects', { principal: { id: 'bob' } });
    expect(otherList.body.data).toHaveLength(0);
  });

  it('thread create-or-reuse, get, delete; parent message must exist', async () => {
    const session = await newSession();
    const message = seedMessage(session.session_id, 'bot', 'some answer text');
    const body = {
      session_id: session.session_id,
      parent_message_id: message.id,
      selected_text: 'answer',
    };
    const created = await call('POST', '/api/v1/chat/threads', { body });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      parent_session_id: session.session_id,
      parent_message_id: message.id,
      selected_text: 'answer',
      history: [],
    });
    const reused = await call('POST', '/api/v1/chat/threads', { body });
    expect(reused.status).toBe(200);
    expect(reused.body.data.thread_id).toBe(created.body.data.thread_id);

    expect((await call('POST', '/api/v1/chat/threads', {
      body: { ...body, parent_message_id: 424242 },
    })).status).toBe(404);
    expect((await call('POST', '/api/v1/chat/threads', {
      body: { ...body, selected_text: '  ' },
    })).status).toBe(400);

    const detail = await call('GET', '/api/v1/chat/sessions/{session_id}', {
      params: { session_id: session.session_id },
    });
    expect(detail.body.data.threads).toHaveLength(1);

    const threadId = created.body.data.thread_id;
    const got = await call('GET', '/api/v1/chat/threads/{thread_id}', {
      params: { thread_id: threadId },
    });
    expect(got.body.data.thread_id).toBe(threadId);
    const deleted = await call('DELETE', '/api/v1/chat/threads/{thread_id}', {
      params: { thread_id: threadId },
    });
    expect(deleted.body.data.deleted).toBe(true);
    expect((await call('GET', '/api/v1/chat/threads/{thread_id}', {
      params: { thread_id: threadId },
    })).status).toBe(404);
  });

  it('chat configs serve config profiles via deps.chatConfigs', async () => {
    expect(route('GET', '/api/v1/chat/configs')).toMatchObject({ status: 'real' });
    const wired = await call('GET', '/api/v1/chat/configs', {
      deps: {
        chatStore: store,
        chatConfigs: () => [{ id: 'default', conf_id: 'default', name: 'Default' }],
      },
    });
    expect(wired.status).toBe(200);
    expect(wired.body.data).toEqual([{ id: 'default', conf_id: 'default', name: 'Default' }]);
  });

  it('transcriptions call the configured STT provider (mock fetch)', async () => {
    fs.mkdirSync(path.join(rootDir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'data', 'config.json'), JSON.stringify({
      provider: [{
        id: 'whisper-1', provider_type: 'speech_to_text', type: 'openai_whisper_api',
        model: 'whisper-1', provider_source_id: 'openai', enable: true,
      }, {
        id: 'chat-1', provider_type: 'chat_completion', model: 'gpt-x',
        provider_source_id: 'openai', enable: true,
      }],
      provider_sources: [{
        id: 'openai', api_base: 'https://api.example.test/v1', key: ['${STT_KEY}'],
      }],
    }));
    const seen: Rec[] = [];
    const fetchImpl = async (url: string, init: Rec) => {
      seen.push({ url, init });
      return {
        ok: true, status: 200,
        json: async () => ({ text: '你好世界' }),
      };
    };
    const audioBody = (providerId: string): Rec => ({
      fields: { provider_id: providerId },
      files: [{
        name: 'file', filename: 'voice.webm', contentType: 'audio/webm',
        data: Buffer.from('fake-audio'),
      }],
    });
    const res = await call('POST', '/api/v1/chat/transcriptions', {
      deps: { chatStore: store, rootDir, env: { STT_KEY: 'test-key' }, fetchImpl },
      body: audioBody('whisper-1'),
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ text: '你好世界', provider_id: 'whisper-1', model: 'whisper-1' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('https://api.example.test/v1/audio/transcriptions');
    expect(seen[0]!.init.headers.authorization).toBe('Bearer test-key');
    const form = seen[0]!.init.body as FormData;
    expect(form.get('model')).toBe('whisper-1');
    expect((form.get('file') as File).name).toBe('voice.webm');

    // Wrong provider type, unknown provider and missing key env are
    // explicit errors; nothing is transcribed or faked.
    const wrongType = await call('POST', '/api/v1/chat/transcriptions', {
      deps: { chatStore: store, rootDir, env: { STT_KEY: 'test-key' }, fetchImpl },
      body: audioBody('chat-1'),
    });
    expect(wrongType.status).toBe(422);
    const unknown = await call('POST', '/api/v1/chat/transcriptions', {
      deps: { chatStore: store, rootDir, env: { STT_KEY: 'test-key' }, fetchImpl },
      body: audioBody('nope'),
    });
    expect(unknown.status).toBe(422);
    const noKey = await call('POST', '/api/v1/chat/transcriptions', {
      deps: { chatStore: store, rootDir, env: {}, fetchImpl },
      body: audioBody('whisper-1'),
    });
    expect(noKey.status).toBe(422);
    expect(noKey.body.message).toContain('STT_KEY');
    expect(seen).toHaveLength(1);
  });

  it('transcriptions without any STT provider are an explicit 422', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('must not be called'); });
    const res = await call('POST', '/api/v1/chat/transcriptions', {
      deps: { chatStore: store, rootDir, env: {}, fetchImpl },
      body: {
        fields: { provider_id: '' },
        files: [{
          name: 'file', filename: 'voice.webm', contentType: 'audio/webm',
          data: Buffer.from('fake-audio'),
        }],
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.message).toContain('speech_to_text');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('chat transcriptions (STT provider)', () => {
  function seedStt(): void {
    fs.mkdirSync(path.join(rootDir, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, 'data', 'config.json'),
      JSON.stringify({
        provider: [
          { id: 'whisper/whisper-1', enable: true, provider_source_id: 'openai', model: 'whisper-1', provider_type: 'speech_to_text' },
        ],
        provider_sources: [
          { id: 'openai', enable: true, api_base: 'https://api.openai.com/v1', key: ['${TEST_STT_KEY}'], provider_type: 'speech_to_text' },
        ],
        provider_settings: {},
      }),
      'utf8',
    );
  }
  const audioBody = {
    fields: { provider_id: 'whisper/whisper-1' },
    files: [{ name: 'file', field: 'file', filename: 'a.webm', contentType: 'audio/webm', data: Buffer.from('fake-audio') }],
  };

  it('calls the configured STT endpoint and returns text', async () => {
    seedStt();
    const calls: Rec[] = [];
    const fetchImpl = (async (url: string, init: Rec) => {
      calls.push({ url: String(url), init });
      return { status: 200, json: async () => ({ text: '你好世界' }) };
    }) as unknown as typeof fetch;
    const res = await call('POST', '/api/v1/chat/transcriptions', {
      deps: { chatStore: store, rootDir, env: { TEST_STT_KEY: 'stt-secret' }, fetchImpl },
      body: audioBody,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ text: '你好世界', provider_id: 'whisper/whisper-1', model: 'whisper-1' });
    expect(calls[0]!.url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(calls[0]!.init.headers.authorization).toBe('Bearer stt-secret');
    expect(JSON.stringify(res.body)).not.toContain('stt-secret');
  });

  it('no usable STT provider is an explicit 422, never fake text', async () => {
    const res = await call('POST', '/api/v1/chat/transcriptions', {
      deps: { chatStore: store, rootDir, env: {} },
      body: audioBody,
    });
    expect(res.status).toBe(422);
    expect(res.body.status).toBe('error');
    seedStt();
    const unsetEnv = await call('POST', '/api/v1/chat/transcriptions', {
      deps: { chatStore: store, rootDir, env: {} },
      body: audioBody,
    });
    expect(unsetEnv.status).toBe(422);
    expect(unsetEnv.body.message).toContain('TEST_STT_KEY is not set');
    const noFile = await call('POST', '/api/v1/chat/transcriptions', {
      deps: { chatStore: store, rootDir, env: { TEST_STT_KEY: 'x' } },
      body: { fields: {}, files: [] },
    });
    expect(noFile.status).toBe(400);
  });
});

describe('chat tts (text_to_speech provider, files delivery)', () => {
  function seedTts(): void {
    fs.mkdirSync(path.join(rootDir, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, 'data', 'config.json'),
      JSON.stringify({
        provider: [
          { id: 'tts/tts-1', enable: true, provider_source_id: 'openai', model: 'tts-1', provider_type: 'text_to_speech', voice: 'nova' },
          { id: 'chat-1', enable: true, provider_source_id: 'openai', model: 'gpt-x', provider_type: 'chat_completion' },
        ],
        provider_sources: [
          { id: 'openai', enable: true, api_base: 'https://api.example.test/v1', key: ['${TEST_TTS_KEY}'], provider_type: 'text_to_speech' },
        ],
        provider_settings: {},
      }),
      'utf8',
    );
  }
  const audioFetch = (calls: Rec[]) => (async (url: string, init: Rec) => {
    calls.push({ url: String(url), init });
    return {
      status: 200,
      headers: new Headers({ 'content-type': 'audio/mpeg' }),
      arrayBuffer: async () => new TextEncoder().encode('fake-mp3-bytes').buffer,
    };
  }) as unknown as typeof fetch;

  it('synthesizes via the configured TTS provider and stores audio in files', async () => {
    seedTts();
    const calls: Rec[] = [];
    const res = await call('POST', '/api/v1/chat/tts', {
      deps: { chatStore: store, rootDir, env: { TEST_TTS_KEY: 'tts-secret' }, fetchImpl: audioFetch(calls) },
      body: { text: '你好世界' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      type: 'record', content_type: 'audio/mpeg', size: 14,
      provider_id: 'tts/tts-1', model: 'tts-1', voice: 'nova', format: 'mp3',
    });
    expect(res.body.data.attachment_id).toBeTruthy();
    expect(res.body.data.url).toBe(`/api/v1/files/${res.body.data.attachment_id}/content`);
    expect(res.body.data.filename).toMatch(/\.mp3$/);
    expect(JSON.stringify(res.body)).not.toContain('tts-secret');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.example.test/v1/audio/speech');
    expect(calls[0]!.init.headers.authorization).toBe('Bearer tts-secret');
    expect(JSON.parse(calls[0]!.init.body)).toEqual({
      model: 'tts-1', input: '你好世界', voice: 'nova', response_format: 'mp3',
    });
    // Bytes really landed under the data dir files store.
    const objects = fs.readdirSync(path.join(rootDir, 'data', 'files', 'objects'));
    expect(objects).toEqual([res.body.data.filename]);
    expect(fs.readFileSync(path.join(rootDir, 'data', 'files', 'objects', objects[0]!), 'utf8'))
      .toBe('fake-mp3-bytes');
  });

  it('no usable TTS provider is an explicit degraded 422, never fake audio', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('must not be called'); });
    const none = await call('POST', '/api/v1/chat/tts', {
      deps: { chatStore: store, rootDir, env: {}, fetchImpl },
      body: { text: 'hi' },
    });
    expect(none.status).toBe(422);
    expect(none.body.message).toContain('degraded');
    expect(none.body.message).toContain('text_to_speech');
    seedTts();
    const unsetEnv = await call('POST', '/api/v1/chat/tts', {
      deps: { chatStore: store, rootDir, env: {}, fetchImpl },
      body: { text: 'hi' },
    });
    expect(unsetEnv.status).toBe(422);
    expect(unsetEnv.body.message).toContain('TEST_TTS_KEY is not set');
    const wrongType = await call('POST', '/api/v1/chat/tts', {
      deps: { chatStore: store, rootDir, env: { TEST_TTS_KEY: 'x' }, fetchImpl },
      body: { text: 'hi', provider_id: 'chat-1' },
    });
    expect(wrongType.status).toBe(422);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('validates text/format and reports upstream failure truthfully', async () => {
    seedTts();
    const deps = { chatStore: store, rootDir, env: { TEST_TTS_KEY: 'x' } };
    expect((await call('POST', '/api/v1/chat/tts', { deps, body: { text: ' ' } })).status).toBe(400);
    expect((await call('POST', '/api/v1/chat/tts', {
      deps, body: { text: 'x'.repeat(4097) },
    })).status).toBe(413);
    expect((await call('POST', '/api/v1/chat/tts', {
      deps, body: { text: 'hi', response_format: 'pcm' },
    })).status).toBe(400);
    const failing = (async () => ({
      status: 503,
      headers: new Headers({ 'content-type': 'application/json' }),
      arrayBuffer: async () => new ArrayBuffer(0),
    })) as unknown as typeof fetch;
    const res = await call('POST', '/api/v1/chat/tts', {
      deps: { ...deps, fetchImpl: failing },
      body: { text: 'hi' },
    });
    expect(res.status).toBe(502);
    expect(res.body.message).toContain('HTTP 503');
  });
});
