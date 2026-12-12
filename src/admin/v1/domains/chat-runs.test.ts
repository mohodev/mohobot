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
    expect(route('POST', '/api/v1/chat/transcriptions')).toMatchObject({ status: 'real', transport: 'multipart' });
    expect(route('GET', '/api/v1/chat/ws')).toMatchObject({ status: 'degraded', transport: 'ws' });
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

  it('unsupported attachment parts fail explicitly instead of being dropped', async () => {
    const sessionId = newSession();
    const runner = vi.fn(async () => ({ text: 'never' }));
    const events = await collect(await call('POST', '/api/v1/chat', {
      deps: { chatStore: store, chatRunner: runner },
      body: {
        session_id: sessionId,
        message: [{ type: 'image', attachment_id: 'a1', filename: 'x.png' }],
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
