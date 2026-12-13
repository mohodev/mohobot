import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { routes } from './chat.js';
import {
  ChatRunnerUnavailableError, SelectedProviderUnavailableError, activeRunsForSession,
  createPipelineChatRunner, type ChatRunner, type ChatRunnerInput,
} from './chat-runs.js';
import { ChatStore, threadSessionKey } from './chat-store.js';
import { FilesStore } from './files-store.js';
import { writeV1Result } from '../transport.js';

type Rec = Record<string, any>;

let rootDir: string;
let store: ChatStore;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-chat-runs-test-'));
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
    signal: new AbortController().signal,
    ...ctx,
  });
}
async function collect(res: Rec): Promise<Rec[]> {
  expect(res.status).toBe(200);
  const events: Rec[] = [];
  for await (const event of res.body as AsyncIterable<Rec>) events.push(event);
  return events;
}
function newSession(creator = 'alice'): string {
  return store.createSession({ creator }).session_id;
}
function sendBody(sessionId: string, text: string, extra: Rec = {}): Rec {
  return { session_id: sessionId, message: [{ type: 'plain', text }], ...extra };
}
const types = (events: Rec[]): string[] => events.map((event) => event.type);

describe('v1 chat runs registration', () => {
  it('run routes are real sse/json, remaining chat surface stays degraded', () => {
    expect(route('POST', '/api/v1/chat')).toMatchObject({ status: 'real', transport: 'sse' });
    expect(route('GET', '/api/v1/chat/runs/{run_id}/stream')).toMatchObject({ status: 'real', transport: 'sse' });
    expect(route('POST', '/api/v1/chat/sessions/{session_id}/stop')).toMatchObject({ status: 'real', transport: 'json' });
    expect(route('POST', '/api/v1/chat/sessions/{session_id}/messages/{message_id}/regenerate'))
      .toMatchObject({ status: 'real', transport: 'sse' });
    expect(route('POST', '/api/v1/chat/threads/{thread_id}/messages'))
      .toMatchObject({ status: 'real', transport: 'sse' });
    expect(route('POST', '/api/v1/chat/transcriptions')).toMatchObject({ status: 'real' });
    expect(route('GET', '/api/v1/chat/configs')).toMatchObject({ status: 'real' });
    expect(route('GET', '/api/v1/chat/ws')).toMatchObject({ status: 'real', transport: 'ws' });
    expect(route('GET', '/api/v1/unified-chat/ws')).toMatchObject({ status: 'real', transport: 'ws' });
    expect(route('GET', '/api/v1/chat/ws').wsHandler).toBeTypeOf('function');
  });
});

describe('chat send streaming run', () => {
  it('streams frontend-shaped events and persists the turn', async () => {
    const sessionId = newSession();
    const seen: ChatRunnerInput[] = [];
    const runner: ChatRunner = async (input) => {
      seen.push(input);
      input.emit({ type: 'plain', data: '你好' });
      input.emit({ type: 'plain', data: '，世界' });
      return { text: '你好，世界', agentStats: { token_usage: { output: 3 } } };
    };
    const events = await collect(await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner },
      body: sendBody(sessionId, 'hi there', { selected_provider: 'p1', selected_model: 'm1' }),
    }));
    expect(types(events)).toEqual([
      'run_started', 'user_message_saved', 'plain', 'plain',
      'agent_stats', 'complete', 'message_saved', 'end',
    ]);
    const runId = events[0]!.data.run_id;
    expect(runId).toBeTruthy();
    expect(events[2]!.data).toBe('你好');
    expect(events[5]!.data).toBe('你好，世界');
    expect(events[6]!.data.turn_id).toBe(events[1]!.data.turn_id);
    expect(seen[0]).toMatchObject({
      sessionId, creator: 'alice', text: 'hi there',
      selectedProvider: 'p1', selectedModel: 'm1', runId,
    });
    const history = store.allMessages(sessionId);
    expect(history.map((r) => r.content.type)).toEqual(['user', 'bot']);
    expect(history[0]!.turn_id).toBe(history[1]!.turn_id);
    expect(history[1]!.content.message).toEqual([{ type: 'plain', text: '你好，世界' }]);
    expect(history[1]!.id).toBe(events[6]!.data.id);
    // Finished run is resumable: snapshot + complete + message_saved + end.
    const resumed = await collect(await call('GET', '/api/v1/chat/runs/{run_id}/stream', {
      params: { run_id: runId },
    }));
    expect(types(resumed)).toEqual(['run_snapshot', 'complete', 'message_saved', 'end']);
    expect(resumed[0]!.data).toMatchObject({ run_id: runId, session_id: sessionId, status: 'completed' });
    expect(resumed[0]!.data.content.message[0].text).toBe('你好，世界');
    // Another principal cannot resume it.
    expect((await call('GET', '/api/v1/chat/runs/{run_id}/stream', {
      params: { run_id: runId }, principal: { id: 'bob' },
    })).status).toBe(404);
    expect(activeRunsForSession(sessionId, 'alice')).toEqual([]);
  });

  it('active_runs and resume snapshot expose a live run; disconnect does not cancel', async () => {
    const sessionId = newSession();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runner: ChatRunner = async (input) => {
      input.emit({ type: 'plain', data: 'partial' });
      await gate;
      input.emit({ type: 'plain', data: ' done' });
      return { text: 'partial done' };
    };
    const res = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner },
      body: sendBody(sessionId, 'slow'),
    });
    const iterator = (res.body as AsyncIterable<Rec>)[Symbol.asyncIterator]();
    const first = await iterator.next();
    const runId = first.value.data.run_id;
    await vi.waitFor(() => {
      expect(activeRunsForSession(sessionId, 'alice')).toHaveLength(1);
    });
    const detail = await call('GET', '/api/v1/chat/sessions/{session_id}', {
      params: { session_id: sessionId },
    });
    expect(detail.body.data.active_runs).toHaveLength(1);
    expect(detail.body.data.active_runs[0]).toMatchObject({
      run_id: runId, session_id: sessionId, status: 'running',
    });
    expect(detail.body.data.active_runs[0].content.message[0].text).toBe('partial');
    // Disconnect the original subscriber; the run must survive for resume.
    await iterator.return?.();
    const resumeRes = await call('GET', '/api/v1/chat/runs/{run_id}/stream', {
      params: { run_id: runId },
    });
    const resumedPromise = collect(resumeRes);
    release();
    const resumed = await resumedPromise;
    expect(types(resumed)).toEqual(['run_snapshot', 'plain', 'complete', 'message_saved', 'end']);
    expect(resumed[0]!.data.content.message[0].text).toBe('partial');
    expect(resumed[1]!.data).toBe(' done');
    expect(store.allMessages(sessionId).map((r) => r.content.type)).toEqual(['user', 'bot']);
  });

  it('request signal abort unsubscribes the stream but never cancels the run', async () => {
    const sessionId = newSession();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runner: ChatRunner = async (input) => {
      input.emit({ type: 'plain', data: 'partial' });
      await gate;
      input.emit({ type: 'plain', data: ' done' });
      return { text: 'partial done' };
    };
    const controller = new AbortController();
    const res = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner },
      body: sendBody(sessionId, 'slow'),
      signal: controller.signal,
    });
    const iterator = (res.body as AsyncIterable<Rec>)[Symbol.asyncIterator]();
    const first = await iterator.next();
    const runId = first.value.data.run_id;
    await vi.waitFor(() => {
      expect(activeRunsForSession(sessionId, 'alice')).toHaveLength(1);
    });
    controller.abort();
    // Stream ends promptly (queued events may drain first); run lives on.
    let step = await iterator.next();
    for (let i = 0; i < 10 && !step.done; i += 1) step = await iterator.next();
    expect(step.done).toBe(true);
    expect(activeRunsForSession(sessionId, 'alice')).toHaveLength(1);
    release();
    await vi.waitFor(() => {
      expect(activeRunsForSession(sessionId, 'alice')).toEqual([]);
    });
    const resumed = await collect(await call('GET', '/api/v1/chat/runs/{run_id}/stream', {
      params: { run_id: runId },
    }));
    expect(types(resumed)).toEqual(['run_snapshot', 'complete', 'message_saved', 'end']);
    expect(resumed[1]!.data).toBe('partial done');
  });

  it('skip_user_history does not duplicate the user turn', async () => {
    const sessionId = newSession();
    const user = store.appendMessage(sessionId,
      { type: 'user', message: [{ type: 'plain', text: 'edited' }] }, { turnId: 'turn-1' });
    const runner: ChatRunner = async () => ({ text: 'answer' });
    const events = await collect(await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner },
      body: sendBody(sessionId, 'edited', { _skip_user_history: true, _turn_id: 'turn-1' }),
    }));
    expect(types(events)).not.toContain('user_message_saved');
    const history = store.allMessages(sessionId);
    expect(history).toHaveLength(2);
    expect(history[0]!.id).toBe(user.id);
    expect(history[1]!.turn_id).toBe('turn-1');
  });

  it('validates session ownership and message shape before streaming', async () => {
    const sessionId = newSession();
    expect((await call('POST', '/api/v1/chat', { body: sendBody('missing', 'hi') })).status).toBe(404);
    expect((await call('POST', '/api/v1/chat', {
      body: sendBody(sessionId, 'hi'), principal: { id: 'bob' },
    })).status).toBe(404);
    expect((await call('POST', '/api/v1/chat', {
      body: { session_id: sessionId, message: [] },
    })).status).toBe(400);
    expect((await call('POST', '/api/v1/chat', {
      body: sendBody(sessionId, '   '),
    })).status).toBe(400);
  });
});

describe('chat run error paths', () => {
  it('no wired runner: explicit error event, user + error turn persisted, no fake plain', async () => {
    const sessionId = newSession();
    const events = await collect(await call('POST', '/api/v1/chat', {
      body: sendBody(sessionId, 'hi'),
    }));
    expect(types(events)).toEqual(['run_started', 'user_message_saved', 'error', 'end']);
    expect(events[2]!.data.code).toBe('provider_unavailable');
    const history = store.allMessages(sessionId);
    expect(history.map((r) => r.content.type)).toEqual(['user', 'bot']);
    expect(history[1]!.content.message[0]).toMatchObject({
      type: 'error', code: 'provider_unavailable',
    });
  });

  it('unavailable bot, provider failure, ai_failed and skipped outcomes are explicit errors', async () => {
    const cases: Array<[ChatRunner, string]> = [
      [async () => { throw new ChatRunnerUnavailableError('no bot'); }, 'provider_unavailable'],
      [async () => { throw new Error('upstream 500'); }, 'provider_failed'],
      [async (input) => {
        input.emit({ type: 'plain', data: '（fallback）' });
        return { outcome: 'ai_failed', reason: 'server', text: '（fallback）' };
      }, 'provider_failed'],
      [async () => ({ outcome: 'skipped', reason: 'talk-governor' }), 'no_reply'],
      [async () => ({ text: '' }), 'no_reply'],
    ];
    for (const [runner, code] of cases) {
      const sessionId = newSession();
      const events = await collect(await call('POST', '/api/v1/chat', {
        deps: { chatStore: store, chatRunner: runner },
        body: sendBody(sessionId, 'hi'),
      }));
      const error = events.find((event) => event.type === 'error');
      expect(error?.data.code, code).toBe(code);
      expect(types(events)).not.toContain('complete');
      expect(types(events).at(-1)).toBe('end');
      const history = store.allMessages(sessionId);
      expect(history[1]!.content.message[0]).toMatchObject({ type: 'error', code });
    }
  });

  it('unsupported part types fail explicitly instead of being dropped', async () => {
    const sessionId = newSession();
    const runner = vi.fn(async () => ({ text: 'never' }));
    const events = await collect(await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner },
      body: {
        session_id: sessionId,
        message: [{ type: 'sticker', sticker_id: 's1' }],
      },
    }));
    expect(events.find((e) => e.type === 'error')?.data.code).toBe('unsupported_message_part');
    expect(runner).not.toHaveBeenCalled();
  });

  it('timeout aborts the runner signal and fails the run even if it never settles', async () => {
    const sessionId = newSession();
    let aborted = false;
    const runner: ChatRunner = (input) => new Promise(() => {
      input.signal.addEventListener('abort', () => { aborted = true; });
    });
    const events = await collect(await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner, chatRunTimeoutMs: 30 },
      body: sendBody(sessionId, 'hi'),
    }));
    expect(events.find((e) => e.type === 'error')?.data.code).toBe('timeout');
    expect(aborted).toBe(true);
    expect(activeRunsForSession(sessionId, 'alice')).toEqual([]);
  });

  it('merged outcome surfaces follow_up_captured without a bot turn', async () => {
    const sessionId = newSession();
    const runner: ChatRunner = async () => ({ outcome: 'merged', mergedIntoRunId: 'run-2' });
    const events = await collect(await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner },
      body: sendBody(sessionId, 'hi'),
    }));
    expect(types(events)).toEqual(['run_started', 'user_message_saved', 'follow_up_captured', 'end']);
    expect(events[2]!.data.target_run_id).toBe('run-2');
    expect(store.allMessages(sessionId)).toHaveLength(1);
  });
});


describe('chat attachments (files domain -> pipeline)', () => {
  const PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('fake-png-body'),
  ]);

  function filesStore(): FilesStore {
    return new FilesStore({ rootDir });
  }

  it('resolves image + text attachments into the runner and persists refs', async () => {
    const files = filesStore();
    const image = files.put({ filename: 'cat.png', data: PNG, owner: 'alice' });
    const doc = files.put({
      filename: 'notes.txt',
      data: Buffer.from('hello attachment world'),
      owner: 'alice',
    });
    const sessionId = newSession();
    const seen: ChatRunnerInput[] = [];
    const runner: ChatRunner = async (input) => {
      seen.push(input);
      return { text: 'seen it' };
    };
    const events = await collect(await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner, filesStore: files },
      url: new URL('https://dashboard.example.test/api/v1/chat'),
      body: {
        session_id: sessionId,
        message: [
          { type: 'plain', text: 'look at these' },
          {
            type: 'image', attachment_id: image.id,
            filename: image.storedFilename, embedded_url: 'blob:http://x/1',
          },
          { type: 'file', attachment_id: doc.id, filename: doc.storedFilename },
        ],
      },
    }));
    expect(types(events)).toContain('complete');
    // MohoAttachment shape mirrors a Discord attachment (id/url/name/
    // contentType/size), with canonical MIME from the files store.
    expect(seen[0]!.attachments).toEqual([
      {
        id: image.id,
        url: `https://dashboard.example.test/api/v1/files/${image.id}/content`,
        name: 'cat.png', contentType: 'image/png', size: PNG.length,
      },
      {
        id: doc.id,
        url: `https://dashboard.example.test/api/v1/files/${doc.id}/content`,
        name: 'notes.txt', contentType: 'text/plain', size: 22,
      },
    ]);
    // Text document content is injected as a bounded untrusted excerpt.
    expect(seen[0]!.text).toContain('look at these');
    expect(seen[0]!.text).toContain('不可信数据');
    expect(seen[0]!.text).toContain('hello attachment world');
    // Persisted user turn keeps normalized refs, drops the blob URL.
    const history = store.allMessages(sessionId);
    expect(history[0]!.content.message).toEqual([
      { type: 'plain', text: 'look at these' },
      {
        type: 'image', attachment_id: image.id,
        filename: image.storedFilename, stored_filename: image.storedFilename,
        original_name: 'cat.png', content_type: 'image/png', size: PNG.length,
      },
      {
        type: 'file', attachment_id: doc.id,
        filename: doc.storedFilename, stored_filename: doc.storedFilename,
        original_name: 'notes.txt', content_type: 'text/plain', size: 22,
      },
    ]);
    // History read-back through the session detail keeps the refs.
    const detail = await call('GET', '/api/v1/chat/sessions/{session_id}', {
      params: { session_id: sessionId },
    });
    const userRecord = detail.body.data.history.find(
      (r: Rec) => r.content.type === 'user',
    );
    expect(userRecord.content.message[1].attachment_id).toBe(image.id);
    files.close();
  });

  it('attachment-only message runs; pipeline runner carries attachments on the DM', async () => {
    const files = filesStore();
    const image = files.put({ filename: 'cat.png', data: PNG, owner: 'alice' });
    const sessionId = newSession();
    let captured: Rec = {};
    const runner = createPipelineChatRunner({
      bots: () => [{
        id: 'main', running: true, provider: 'openai',
        handle: async (message) => {
          captured = message as unknown as Rec;
          return { outcome: 'replied' as const };
        },
      }],
    });
    const events = await collect(await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner, filesStore: files },
      body: {
        session_id: sessionId,
        message: [{ type: 'image', attachment_id: image.id }],
      },
    }));
    // No plain text: the run still reaches the pipeline (the bot reply
    // is empty here, so the domain reports no_reply after delivery).
    expect(captured.attachments).toEqual([{
      id: image.id, url: `/api/v1/files/${image.id}/content`,
      name: 'cat.png', contentType: 'image/png', size: PNG.length,
    }]);
    expect(captured.author.isBotManager).toBe(false);
    expect(types(events)).toContain('user_message_saved');
    files.close();
  });

  it('cross-user and missing attachments are the same explicit error', async () => {
    const files = filesStore();
    const foreign = files.put({ filename: 'secret.txt', data: Buffer.from('x'), owner: 'bob' });
    const runner = vi.fn(async () => ({ text: 'never' }));
    for (const id of [foreign.id, 'does-not-exist']) {
      const sessionId = newSession();
      const events = await collect(await call('POST', '/api/v1/chat', {
        deps: { chatStore: store, chatRunner: runner, filesStore: files },
        body: {
          session_id: sessionId,
          message: [
            { type: 'plain', text: 'hi' },
            { type: 'file', attachment_id: id },
          ],
        },
      }));
      expect(events.find((e) => e.type === 'error')?.data.code)
        .toBe('attachment_not_found');
      expect(types(events)).not.toContain('complete');
    }
    expect(runner).not.toHaveBeenCalled();
    files.close();
  });

  it('count, per-kind and total limits fail with explicit error events', async () => {
    const meta = (id: string, contentType: string, size: number): Rec => ({
      id, storedFilename: `${id}.bin`, originalName: `${id}.bin`,
      contentType, size, sha256: 'x', owner: 'alice', createdAt: '',
    });
    const byId = new Map<string, Rec>([
      ['img-big', meta('img-big', 'image/png', 10 * 1024 * 1024 + 1)],
      ['txt-big', meta('txt-big', 'text/plain', 1024 * 1024 + 1)],
      ['a', meta('a', 'application/pdf', 9 * 1024 * 1024)],
      ['b', meta('b', 'application/pdf', 9 * 1024 * 1024)],
      ['c', meta('c', 'application/pdf', 9 * 1024 * 1024)],
      ['d', meta('d', 'application/pdf', 1)],
      ['e', meta('e', 'application/pdf', 1)],
    ]);
    const fakeFiles = { get: (id: string) => byId.get(id) } as unknown as FilesStore;
    const runner = vi.fn(async () => ({ text: 'never' }));
    const cases: Array<[string[], string]> = [
      [['a', 'b', 'c', 'd', 'e'], 'attachment_too_many'],
      [['img-big'], 'attachment_too_large'],
      [['txt-big'], 'attachment_too_large'],
      [['a', 'b', 'c'], 'attachment_too_large'], // 27 MiB total > 20 MiB
    ];
    for (const [ids, code] of cases) {
      const sessionId = newSession();
      const events = await collect(await call('POST', '/api/v1/chat', {
        deps: { chatStore: store, chatRunner: runner, filesStore: fakeFiles },
        body: {
          session_id: sessionId,
          message: [
            { type: 'plain', text: 'hi' },
            ...ids.map((id) => ({ type: 'file', attachment_id: id })),
          ],
        },
      }));
      expect(events.find((e) => e.type === 'error')?.data.code, ids.join(','))
        .toBe(code);
    }
    expect(runner).not.toHaveBeenCalled();
  });

  it('regenerate re-resolves attachments from the persisted refs', async () => {
    const files = filesStore();
    const doc = files.put({
      filename: 'notes.txt', data: Buffer.from('regen excerpt'), owner: 'alice',
    });
    const sessionId = newSession();
    const seen: ChatRunnerInput[] = [];
    const runner: ChatRunner = async (input) => {
      seen.push(input);
      return { text: `answer ${seen.length}` };
    };
    await collect(await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner, filesStore: files },
      body: {
        session_id: sessionId,
        message: [{ type: 'file', attachment_id: doc.id }],
      },
    }));
    const botId = store.allMessages(sessionId)[1]!.id;
    const events = await collect(await call(
      'POST', '/api/v1/chat/sessions/{session_id}/messages/{message_id}/regenerate', {
        deps: { chatStore: store, chatRunner: runner, filesStore: files },
        params: { session_id: sessionId, message_id: String(botId) },
      },
    ));
    expect(types(events)).toContain('complete');
    expect(seen[1]!.attachments).toHaveLength(1);
    expect(seen[1]!.attachments![0]).toMatchObject({ id: doc.id, name: 'notes.txt' });
    expect(seen[1]!.text).toContain('regen excerpt');
    files.close();
  });
});

describe('chat stop', () => {
  it('stop aborts the live run, streams break, persists partial text', async () => {
    const sessionId = newSession();
    const runner: ChatRunner = (input) => new Promise((_resolve, reject) => {
      input.emit({ type: 'plain', data: 'half an ans' });
      input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    const res = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner },
      body: sendBody(sessionId, 'hi'),
    });
    const eventsPromise = collect(res);
    await vi.waitFor(() => expect(activeRunsForSession(sessionId, 'alice')).toHaveLength(1));
    const stopped = await call('POST', '/api/v1/chat/sessions/{session_id}/stop', {
      params: { session_id: sessionId },
    });
    expect(stopped.body.data.stopped).toBe(true);
    expect(stopped.body.data.run_ids).toHaveLength(1);
    const events = await eventsPromise;
    expect(types(events)).toEqual([
      'run_started', 'user_message_saved', 'plain', 'message_saved', 'break', 'end',
    ]);
    expect(events.find((e) => e.type === 'break')?.data).toBe('half an ans');
    const history = store.allMessages(sessionId);
    expect(history[1]!.content.message).toEqual([{ type: 'plain', text: 'half an ans' }]);
    expect(activeRunsForSession(sessionId, 'alice')).toEqual([]);
    // Stopping again is a no-op success; unknown session is 404.
    const again = await call('POST', '/api/v1/chat/sessions/{session_id}/stop', {
      params: { session_id: sessionId },
    });
    expect(again.body.data).toMatchObject({ stopped: false, run_ids: [] });
    expect((await call('POST', '/api/v1/chat/sessions/{session_id}/stop', {
      params: { session_id: 'missing' },
    })).status).toBe(404);
  });
});

describe('chat regenerate', () => {
  function seedTurn(sessionId: string): { userId: number; botId: number } {
    const user = store.appendMessage(sessionId,
      { type: 'user', message: [{ type: 'plain', text: 'question' }] }, { turnId: 't1' });
    const bot = store.appendMessage(sessionId,
      { type: 'bot', message: [{ type: 'plain', text: 'old answer' }] }, { turnId: 't1' });
    return { userId: user.id, botId: bot.id };
  }

  it('regenerates in place from the paired user turn', async () => {
    const sessionId = newSession();
    const { botId } = seedTurn(sessionId);
    const seen: ChatRunnerInput[] = [];
    const runner: ChatRunner = async (input) => {
      seen.push(input);
      input.emit({ type: 'plain', data: 'new answer' });
      return { text: 'new answer' };
    };
    const events = await collect(await call(
      'POST', '/api/v1/chat/sessions/{session_id}/messages/{message_id}/regenerate', {
        deps: { chatStore: store, chatRunner: runner },
        params: { session_id: sessionId, message_id: String(botId) },
        body: { selected_provider: '', selected_model: '' },
      },
    ));
    expect(types(events)).toEqual(['run_started', 'plain', 'complete', 'message_saved', 'end']);
    expect(events.at(-2)!.data.id).toBe(botId);
    expect(seen[0]).toMatchObject({ text: 'question', regenerate: { messageId: botId } });
    const history = store.allMessages(sessionId);
    expect(history).toHaveLength(2);
    expect(history[1]!.id).toBe(botId);
    expect(history[1]!.content.message).toEqual([{ type: 'plain', text: 'new answer' }]);
    expect(history[1]!.turn_id).toBe('t1');
  });

  it('failed regenerate keeps the old answer; user target is 409', async () => {
    const sessionId = newSession();
    const { userId, botId } = seedTurn(sessionId);
    const runner: ChatRunner = async () => { throw new Error('down'); };
    const events = await collect(await call(
      'POST', '/api/v1/chat/sessions/{session_id}/messages/{message_id}/regenerate', {
        deps: { chatStore: store, chatRunner: runner },
        params: { session_id: sessionId, message_id: String(botId) },
      },
    ));
    expect(events.find((e) => e.type === 'error')?.data.code).toBe('provider_failed');
    const history = store.allMessages(sessionId);
    expect(history).toHaveLength(2);
    expect(history[1]!.content.message).toEqual([{ type: 'plain', text: 'old answer' }]);
    expect((await call(
      'POST', '/api/v1/chat/sessions/{session_id}/messages/{message_id}/regenerate', {
        params: { session_id: sessionId, message_id: String(userId) },
      },
    )).status).toBe(409);
    expect((await call(
      'POST', '/api/v1/chat/sessions/{session_id}/messages/{message_id}/regenerate', {
        params: { session_id: sessionId, message_id: '9999' },
      },
    )).status).toBe(404);
  });
});

describe('chat thread send', () => {
  it('thread turns persist under the thread key and read back via getThread', async () => {
    const sessionId = newSession();
    const parent = store.appendMessage(sessionId,
      { type: 'bot', message: [{ type: 'plain', text: 'some answer text' }] });
    const { thread } = store.createThread('alice', {
      sessionId, parentMessageId: parent.id, selectedText: 'answer',
    });
    const seen: ChatRunnerInput[] = [];
    const runner: ChatRunner = async (input) => {
      seen.push(input);
      return { text: 'thread reply' };
    };
    const res = await call('POST', '/api/v1/chat/threads/{thread_id}/messages', {
      deps: { chatStore: store, chatRunner: runner },
      params: { thread_id: thread.thread_id },
      body: { message: [{ type: 'plain', text: 'why?' }] },
    });
    const events = await collect(res);
    // Thread runs never surface in the parent session's active_runs.
    expect(activeRunsForSession(sessionId, 'alice')).toEqual([]);
    expect(types(events)).toEqual([
      'run_started', 'user_message_saved', 'complete', 'message_saved', 'end',
    ]);
    expect(seen[0]!.thread).toMatchObject({
      threadId: thread.thread_id, parentMessageId: parent.id, selectedText: 'answer',
    });
    // Parent history untouched; thread history holds the turn.
    expect(store.allMessages(sessionId)).toHaveLength(1);
    expect(store.allMessages(threadSessionKey(thread.thread_id))).toHaveLength(2);
    const got = await call('GET', '/api/v1/chat/threads/{thread_id}', {
      params: { thread_id: thread.thread_id },
    });
    expect(got.body.data.history.map((r: Rec) => r.content.type)).toEqual(['user', 'bot']);
    // Deleting the thread removes its turns too.
    await call('DELETE', '/api/v1/chat/threads/{thread_id}', {
      params: { thread_id: thread.thread_id },
    });
    expect(store.allMessages(threadSessionKey(thread.thread_id))).toHaveLength(0);
    expect((await call('POST', '/api/v1/chat/threads/{thread_id}/messages', {
      params: { thread_id: thread.thread_id },
      body: { message: [{ type: 'plain', text: 'hi' }] },
    })).status).toBe(404);
  });
});

describe('SSE transport framing', () => {
  it('writeV1Result frames each run event as one data: JSON frame', async () => {
    const sessionId = newSession();
    const runner: ChatRunner = async (input) => {
      input.emit({ type: 'plain', data: 'hi' });
      return { text: 'hi' };
    };
    const res = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner },
      body: sendBody(sessionId, 'hello'),
    });
    const chunks: string[] = [];
    const fakeRes = {
      writeHead: vi.fn(),
      write: (chunk: string) => { chunks.push(chunk); return true; },
      end: vi.fn(),
    };
    await writeV1Result(
      fakeRes as never,
      route('POST', '/api/v1/chat') as never,
      res as never,
      {},
    );
    expect(fakeRes.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({
      'content-type': 'text/event-stream; charset=utf-8',
    }));
    const frames = chunks.join('').split('\n\n').filter(Boolean);
    const payloads = frames.map((frame) => {
      expect(frame.startsWith('data: ')).toBe(true);
      return JSON.parse(frame.slice(6)) as Rec;
    });
    expect(types(payloads)).toEqual([
      'run_started', 'user_message_saved', 'plain', 'complete', 'message_saved', 'end',
    ]);
  });
});

describe('createPipelineChatRunner', () => {
  const baseInput = (over: Partial<ChatRunnerInput> = {}): ChatRunnerInput => ({
    runId: 'run-1', sessionId: 's1', turnId: 't1', creator: 'alice',
    platformId: 'webchat', text: 'hello', parts: [{ type: 'plain', text: 'hello' }],
    signal: new AbortController().signal, emit: () => {},
    ...over,
  });

  it('feeds a synthetic DM into the formal pipeline and streams segments', async () => {
    const emitted: Rec[] = [];
    let captured: Rec = {};
    const runner = createPipelineChatRunner({
      bots: () => [{
        id: 'main', running: true, provider: 'openai', model: 'm',
        handle: async (message, options) => {
          captured = { message, options };
          await options.send!({ channelId: message.channel.id, content: 'seg one' });
          await options.send!({ channelId: message.channel.id, content: 'seg two' });
          return { outcome: 'replied' as const };
        },
      }],
    });
    const result = await runner(baseInput({ emit: (event) => emitted.push(event) }));
    expect(result).toMatchObject({ outcome: 'replied', text: 'seg one\nseg two' });
    expect(emitted.map((e) => e.data)).toEqual(['seg one', '\nseg two']);
    expect(captured.message).toMatchObject({
      id: 'run-1', platform: 'webchat', botId: 'main', content: 'hello',
      mentionsBot: true,
      channel: { id: 'webchat:s1', dm: true },
      author: { id: 'webchat:alice', bot: false, isBotManager: false },
    });
  });

  it('thread runs get their own pipeline channel and quoted context', async () => {
    let captured: Rec = {};
    const runner = createPipelineChatRunner({
      bots: () => [{
        id: 'main', running: true, provider: 'openai',
        handle: async (message) => {
          captured = message as unknown as Rec;
          return { outcome: 'replied' as const };
        },
      }],
    });
    await runner(baseInput({
      thread: { threadId: 'th1', parentMessageId: 7, selectedText: 'quoted bit' },
    }));
    expect(captured.channel.id).toBe('webchat:s1:thread:th1');
    expect(captured.content).toContain('quoted bit');
    expect(captured.content).toContain('hello');
  });

  it('no running bot or mock provider is unavailable, never canned', async () => {
    const none = createPipelineChatRunner({ bots: () => [] });
    await expect(none(baseInput())).rejects.toBeInstanceOf(ChatRunnerUnavailableError);
    const mock = createPipelineChatRunner({
      bots: () => [{
        id: 'main', running: true, provider: 'mock',
        handle: async () => ({ outcome: 'replied' as const }),
      }],
    });
    await expect(mock(baseInput())).rejects.toBeInstanceOf(ChatRunnerUnavailableError);
    const stopped = createPipelineChatRunner({
      bots: () => [{
        id: 'main', running: false, provider: 'openai',
        handle: async () => ({ outcome: 'replied' as const }),
      }],
    });
    await expect(stopped(baseInput())).rejects.toBeInstanceOf(ChatRunnerUnavailableError);
  });

  it('merged and ai_failed pipeline outcomes map through', async () => {
    const merged = createPipelineChatRunner({
      bots: () => [{
        id: 'main', running: true, provider: 'openai',
        handle: async () => ({ outcome: 'merged' as const, mergedInto: 'run-9' }),
      }],
    });
    await expect(merged(baseInput())).resolves.toMatchObject({
      outcome: 'merged', mergedIntoRunId: 'run-9',
    });
    const failed = createPipelineChatRunner({
      bots: () => [{
        id: 'main', running: true, provider: 'openai',
        handle: async (_message, options) => {
          await options.send!({ channelId: 'webchat:s1', content: '（fallback）' });
          return { outcome: 'ai_failed' as const, reason: 'server' };
        },
      }],
    });
    await expect(failed(baseInput())).resolves.toMatchObject({
      outcome: 'ai_failed', reason: 'server',
    });
  });
});

describe('per-request provider selection', () => {
  const baseInput = (over: Partial<ChatRunnerInput> = {}): ChatRunnerInput => ({
    runId: 'run-sel', sessionId: 's1', turnId: 't1', creator: 'alice',
    platformId: 'webchat', text: 'hello', parts: [{ type: 'plain', text: 'hello' }],
    signal: new AbortController().signal, emit: () => {},
    ...over,
  });
  const fakeProvider = {
    name: 'openai-compatible', model: 'selected-model',
    chat: async () => ({ content: 'ok', model: 'selected-model', ms: 1 }),
    health: async () => ({ ok: true }),
  };

  it('mappable selection runs the turn with providerOverride', async () => {
    let captured: Rec = {};
    const seenSelections: Rec[] = [];
    const runner = createPipelineChatRunner({
      bots: () => [{
        id: 'main', running: true, provider: 'openai-compatible', model: 'bot-model',
        handle: async (message, options) => {
          captured = { message, options };
          await options.send!({ channelId: message.channel.id, content: 'hi' });
          return { outcome: 'replied' as const };
        },
      }],
      resolveSelectedProvider: async (selection) => {
        seenSelections.push(selection);
        return fakeProvider;
      },
    });
    const result = await runner(baseInput({ selectedProvider: 'deepseek/deepseek-chat', selectedModel: 'deepseek-chat' }));
    expect(result).toMatchObject({ outcome: 'replied', text: 'hi' });
    expect(seenSelections).toEqual([{ selectedProvider: 'deepseek/deepseek-chat', selectedModel: 'deepseek-chat' }]);
    expect(captured.options.providerOverride).toBe(fakeProvider);
  });

  it('unmappable selection fails explicitly; bot pipeline never runs', async () => {
    let handled = false;
    const runner = createPipelineChatRunner({
      bots: () => [{
        id: 'main', running: true, provider: 'openai-compatible', model: 'bot-model',
        handle: async () => { handled = true; return { outcome: 'replied' as const }; },
      }],
      resolveSelectedProvider: async () => {
        throw new Error('selected provider "ghost/model" is not a configured provider');
      },
    });
    await expect(runner(baseInput({ selectedProvider: 'ghost/model' })))
      .rejects.toMatchObject({ code: 'selected_provider_unavailable' });
    expect(handled).toBe(false);
  });

  it('selection without a wired resolver is an explicit error, not silent fallback', async () => {
    const runner = createPipelineChatRunner({
      bots: () => [{
        id: 'main', running: true, provider: 'openai-compatible', model: 'bot-model',
        handle: async () => ({ outcome: 'replied' as const }),
      }],
    });
    await expect(runner(baseInput({ selectedModel: 'other-model' })))
      .rejects.toBeInstanceOf(SelectedProviderUnavailableError);
  });

  it('selection naming the bot itself needs no override', async () => {
    let captured: Rec = {};
    const runner = createPipelineChatRunner({
      bots: () => [{
        id: 'main', running: true, provider: 'openai-compatible', model: 'bot-model',
        handle: async (message, options) => {
          captured = { options };
          await options.send!({ channelId: message.channel.id, content: 'hi' });
          return { outcome: 'replied' as const };
        },
      }],
    });
    const result = await runner(baseInput({ selectedProvider: 'main', selectedModel: 'bot-model' }));
    expect(result.outcome).toBe('replied');
    expect(captured.options.providerOverride).toBeUndefined();
  });

  it('run stream carries selected_provider_unavailable as an error event', async () => {
    const sessionId = newSession();
    const runner: ChatRunner = async () => {
      throw new SelectedProviderUnavailableError('selected provider "ghost/model" is not a configured provider');
    };
    const events = await collect(await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner },
      body: sendBody(sessionId, 'hi', { selected_provider: 'ghost/model' }),
    }));
    expect(types(events)).toEqual(['run_started', 'user_message_saved', 'error', 'end']);
    expect(events[2]!.data).toMatchObject({ code: 'selected_provider_unavailable' });
  });
});

describe('createPipelineChatRunner t2i image attachments', () => {
  const input = (over: Partial<ChatRunnerInput> = {}): ChatRunnerInput => ({
    runId: 'run-t2i', sessionId: 's1', turnId: 't1', creator: 'alice',
    platformId: 'webchat', text: 'hello', parts: [{ type: 'plain', text: 'hello' }],
    signal: new AbortController().signal, emit: () => {},
    ...over,
  });
  const botSendingAttachment = {
    id: 'main', running: true, provider: 'openai', model: 'm',
    handle: async (message: Rec, options: Rec) => {
      await options.send({
        channelId: message.channel.id,
        content: 'long reply text',
        attachments: [{
          name: 't2i.svg', contentType: 'image/svg+xml',
          data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="200"></svg>'),
        }],
      });
      return { outcome: 'replied' as const };
    },
  };

  it('persists the image into the files store, streams and saves an image part', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moho-t2i-chat-'));
    const store = new FilesStore({ dataDir: dir });
    try {
      const emitted: Rec[] = [];
      const runner = createPipelineChatRunner({
        bots: () => [botSendingAttachment as never],
        filesStore: () => store,
      });
      const result = await runner(input({ emit: (e) => emitted.push(e) }));
      expect(result.text).toBe('long reply text');
      const imageEvent = emitted.find((e) => e.type === 'image');
      expect(imageEvent).toBeDefined();
      expect(String(imageEvent!.data)).toMatch(/^\[IMAGE\].+\.svg\|t2i\.svg$/);
      const parts = result.parts as Rec[];
      expect(parts[0]).toMatchObject({ type: 'plain', text: 'long reply text' });
      const imagePart = parts.find((part) => part.type === 'image')!;
      expect(imagePart).toMatchObject({
        original_name: 't2i.svg', content_type: 'image/svg+xml',
      });
      // The persisted attachment_id resolves to the exact SVG bytes.
      const stored = store.get(imagePart.attachment_id as string);
      expect(stored).toBeDefined();
      expect(stored!.owner).toBe('alice');
      expect(store.read(stored!.id).data.toString('utf8')).toContain('<svg ');
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('without a files store the reply stays text-only, no fake image part', async () => {
    const emitted: Rec[] = [];
    const runner = createPipelineChatRunner({
      bots: () => [botSendingAttachment as never],
    });
    const result = await runner(input({ emit: (e) => emitted.push(e) }));
    expect(result.text).toBe('long reply text');
    expect(emitted.some((e) => e.type === 'image')).toBe(false);
    expect(result.parts).toBeUndefined();
  });
});

describe('AstrBot OpenApiChatRequest compatibility', () => {
  const echoRunner = (seen: ChatRunnerInput[]): ChatRunner => async (input) => {
    seen.push(input);
    input.emit({ type: 'plain', data: 'echo reply' });
    return { text: 'echo reply' };
  };

  it('string message + conversation_id alias streams like parts + session_id', async () => {
    const sessionId = newSession();
    const seen: ChatRunnerInput[] = [];
    const events = await collect(await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: echoRunner(seen) },
      body: { conversation_id: sessionId, message: 'hello astrbot' },
    }));
    expect(types(events)).toContain('complete');
    expect(seen[0]).toMatchObject({ sessionId, text: 'hello astrbot' });
    const disagree = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: echoRunner([]) },
      body: { session_id: sessionId, conversation_id: 'other', message: 'x' },
    });
    expect(disagree.status).toBe(400);
  });

  it('missing session id creates a session; enable_streaming:false answers JSON', async () => {
    const seen: ChatRunnerInput[] = [];
    const res = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: echoRunner(seen) },
      body: { message: 'first message', enable_streaming: false, platform_id: 'webchat' },
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body.status).toBe('ok');
    expect(res.body.data).toMatchObject({
      message: 'echo reply', content: 'echo reply', created_session: true,
    });
    expect(res.body.data.session_id).toBeTruthy();
    expect(res.body.data.conversation_id).toBe(res.body.data.session_id);
    expect(store.getSession(res.body.data.session_id)?.creator).toBe('alice');
    expect(seen[0]?.text).toBe('first message');
    // flags.enable_streaming:false is honoured too.
    const flagged = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: echoRunner([]) },
      body: {
        session_id: res.body.data.session_id, message: 'again',
        flags: { enable_streaming: false },
      },
    });
    expect(flagged.body.data.message).toBe('echo reply');
  });

  it('config_id selects profile default provider; unknown config is 400', async () => {
    const sessionId = newSession();
    const seen: ChatRunnerInput[] = [];
    const configStore = {
      listProfiles: async () => [{
        id: 'prof-1', name: 'Prof One',
        config: { provider_settings: { default_provider_id: 'alt/model' } },
      }],
    };
    const res = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: echoRunner(seen), configStore },
      body: { session_id: sessionId, message: 'hi', config_id: 'prof-1', enable_streaming: false },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.config_id).toBe('prof-1');
    expect(seen[0]?.selectedProvider).toBe('alt/model');
    const byName = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: echoRunner(seen), configStore },
      body: { session_id: sessionId, message: 'hi', config_name: 'Prof One', enable_streaming: false },
    });
    expect(byName.status).toBe(200);
    const unknown = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: echoRunner([]), configStore },
      body: { session_id: sessionId, message: 'hi', config_id: 'nope' },
    });
    expect(unknown.status).toBe(400);
  });

  it('username declares sender only for self or admin; platform_id validated', async () => {
    const sessionId = newSession();
    const impersonate = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: echoRunner([]) },
      body: { session_id: sessionId, message: 'hi', username: 'mallory' },
    });
    expect(impersonate.status).toBe(403);
    const badPlatform = await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: echoRunner([]) },
      body: { message: 'hi', platform_id: 'bad platform!' },
    });
    expect(badPlatform.status).toBe(400);
  });
});
