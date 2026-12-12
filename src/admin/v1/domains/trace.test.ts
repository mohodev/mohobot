import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { MaritimeChatService } from '../../maritime.js';
import { routes as chatRoutes } from './chat.js';
import { ChatStore } from './chat-store.js';
import type { ChatRunner } from './chat-runs.js';
import { routes as miscRoutes } from './misc.js';
import {
  TraceStore, fingerprint, redactErrorSummary, recordTraceSafe, tokensFromAgentStats,
} from './trace-store.js';

type Rec = Record<string, any>;

const tmpDirs: string[] = [];
const stores: TraceStore[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moho-trace-'));
  tmpDirs.push(dir);
  return dir;
}
function makeStore(now?: () => number): TraceStore {
  const store = new TraceStore({ dataDir: tmpDir(), now });
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function route(routes: unknown, method: string, routePath: string): Rec {
  const found = (routes as Rec[]).find((r) => r.method === method && r.path === routePath);
  if (!found) throw new Error(`route not registered: ${method} ${routePath}`);
  return found;
}
async function callMisc(method: string, routePath: string, ctx: Rec = {}): Promise<Rec> {
  return route(miscRoutes, method, routePath).handler({
    params: {}, query: {}, body: {}, principal: { id: 'admin-1' }, ...ctx,
  });
}

const T0 = Date.parse('2026-12-12T00:00:00Z');

describe('trace store recording', () => {
  it('records a desensitized summary: lengths and hashes, never bodies', () => {
    const store = makeStore(() => T0);
    const secretBody = 'my private message with hunter2 inside';
    const record = store.record({
      id: 'run-1',
      source: 'chat',
      status: 'ok',
      outcome: 'completed',
      startedAt: T0,
      finishedAt: T0 + 1500,
      botId: 'main',
      sessionId: 'sess-1',
      actorId: 'alice',
      provider: 'openai',
      model: 'gpt-x',
      inputText: secretBody,
      outputText: 'a reply',
      inputTokens: 10,
      outputTokens: 4,
      cachedInputTokens: 2,
      toolCalls: 1,
    });
    expect(record).toMatchObject({
      trace_id: 'run-1',
      source: 'chat',
      status: 'ok',
      duration_ms: 1500,
      bot_id: 'main',
      session_id: 'sess-1',
      provider: 'openai',
      model: 'gpt-x',
      input_chars: secretBody.length,
      input_hash: fingerprint(secretBody).hash,
      output_chars: 7,
      total_tokens: 16,
      has_error: false,
      has_model: true,
    });
    const listed = store.list();
    expect(listed.total).toBe(1);
    expect(JSON.stringify(listed)).not.toContain('hunter2');
    expect(JSON.stringify(listed)).not.toContain('private message');
    // The raw db file must not contain the body either.
    const dbBytes = fs.readFileSync(path.join(store.dataDir, 'trace', 'trace.db'));
    expect(dbBytes.includes(Buffer.from('hunter2'))).toBe(false);
  });

  it('redacts credential-shaped error summaries', () => {
    const store = makeStore(() => T0);
    const record = store.record({
      source: 'maritime',
      status: 'error',
      startedAt: T0,
      errorCode: 'provider_failed',
      errorSummary: 'upstream 401 Bearer abc.def.ghi api_key=sk-1234567890abcdef '
        + 'see https://user:pass@example.com/x password=hunter2',
    });
    expect(record?.error_summary).not.toContain('abc.def.ghi');
    expect(record?.error_summary).not.toContain('sk-1234567890abcdef');
    expect(record?.error_summary).not.toContain('user:pass');
    expect(record?.error_summary).not.toContain('hunter2');
    expect(record?.error_summary).toContain('[redacted]');
    expect(redactErrorSummary('plain failure')).toBe('plain failure');
    expect(redactErrorSummary('')).toBeNull();
  });

  it('extracts token usage from agentStats shapes, null when absent', () => {
    expect(tokensFromAgentStats({ token_usage: { input_other: 3, input_cached: 2, output: 5 } }))
      .toEqual({ inputTokens: 3, outputTokens: 5, cachedInputTokens: 2 });
    expect(tokensFromAgentStats({ input_tokens: 7, output_tokens: 8 }))
      .toEqual({ inputTokens: 7, outputTokens: 8, cachedInputTokens: null });
    expect(tokensFromAgentStats(undefined))
      .toEqual({ inputTokens: null, outputTokens: null, cachedInputTokens: null });
    expect(tokensFromAgentStats({ token_usage: { output: 'x' } }).outputTokens).toBeNull();
  });
});

describe('trace store query', () => {
  function seed(store: TraceStore): void {
    for (let i = 0; i < 5; i += 1) {
      store.record({
        id: `t-${i}`,
        source: i % 2 ? 'maritime' : 'chat',
        status: i === 3 ? 'error' : 'ok',
        startedAt: T0 + i * 1000,
        finishedAt: T0 + i * 1000 + 10,
        botId: 'main',
        sessionId: `sess-${i % 2}`,
        provider: i < 3 ? 'openai' : null,
        model: i < 3 ? 'gpt-x' : null,
        pluginCalls: i === 4 ? 2 : 0,
        errorCode: i === 3 ? 'timeout' : null,
        errorSummary: i === 3 ? 'chat run timed out' : null,
      });
    }
  }

  it('paginates newest-first with total and cursor', () => {
    const store = makeStore(() => T0 + 60_000);
    seed(store);
    const page1 = store.list({ page: 1, limit: 2 });
    expect(page1.traces.map((t) => t.id)).toEqual(['t-4', 't-3']);
    expect(page1.total).toBe(5);
    expect(page1.has_more).toBe(true);
    const page2 = store.list({ page: 2, limit: 2 });
    expect(page2.traces.map((t) => t.id)).toEqual(['t-2', 't-1']);
    const viaCursor = store.list({ cursor: page1.next_cursor!, limit: 2 });
    expect(viaCursor.traces.map((t) => t.id)).toEqual(['t-2', 't-1']);
    expect(() => store.list({ cursor: 'not-a-cursor!!' })).toThrowError(/invalid cursor/);
  });

  it('filters errors/models/plugins/source/session/query', () => {
    const store = makeStore(() => T0 + 60_000);
    seed(store);
    expect(store.list({ errors: true }).traces.map((t) => t.id)).toEqual(['t-3']);
    expect(store.list({ models: true }).total).toBe(3);
    expect(store.list({ plugins: true }).traces.map((t) => t.id)).toEqual(['t-4']);
    expect(store.list({ source: 'maritime' }).total).toBe(2);
    expect(store.list({ sessionId: 'sess-1' }).total).toBe(2);
    expect(store.list({ query: 'timed out' }).traces.map((t) => t.id)).toEqual(['t-3']);
    expect(store.list({ query: 'gpt-x' }).total).toBe(3);
    expect(store.list({ errors: true, models: true }).total).toBe(0);
    expect(() => store.list({ source: 'nope' })).toThrowError(/invalid source/);
    expect(store.get('t-3')?.error_code).toBe('timeout');
    expect(store.get('missing')).toBeUndefined();
  });
});

describe('trace settings and retention', () => {
  it('enabled=false records nothing; level=error records failures only', () => {
    const store = makeStore(() => T0);
    expect(store.getSettings()).toMatchObject({ enabled: true, level: 'info' });
    store.updateSettings({ enabled: false });
    expect(store.record({ source: 'chat', status: 'error', startedAt: T0 })).toBeNull();
    expect(store.count()).toBe(0);
    store.updateSettings({ enabled: true, level: 'error' });
    expect(store.record({ source: 'chat', status: 'ok', startedAt: T0 })).toBeNull();
    expect(store.record({ source: 'chat', status: 'error', startedAt: T0 })).not.toBeNull();
    expect(store.count()).toBe(1);
    // Settings persist across store instances on the same dataDir.
    const reopened = new TraceStore({ dataDir: store.dataDir });
    stores.push(reopened);
    expect(reopened.getSettings()).toMatchObject({ enabled: true, level: 'error' });
    expect(reopened.count()).toBe(1);
  });

  it('validates settings patches', () => {
    const store = makeStore(() => T0);
    expect(() => store.updateSettings({ enabled: 'yes' })).toThrowError(/enabled/);
    expect(() => store.updateSettings({ level: 'loud' })).toThrowError(/level/);
    expect(() => store.updateSettings({ retention_days: 0 })).toThrowError(/retention_days/);
    expect(() => store.updateSettings({ max_entries: 3 })).toThrowError(/max_entries/);
    expect(store.updateSettings({ level: 'warn' }).level).toBe('error');
    expect(store.updateSettings({ unknown_key: 1 }).level).toBe('error');
  });

  it('prunes by age and by entry cap, counting dropped', () => {
    let now = T0;
    const store = makeStore(() => now);
    store.updateSettings({ retention_days: 7, max_entries: 10 });
    store.record({ id: 'old', source: 'chat', status: 'ok', startedAt: T0 });
    now = T0 + 8 * 86_400_000;
    // Age pruning is enforced on read even without new recordings.
    expect(store.list().total).toBe(0);
    expect(store.storageInfo().dropped).toBe(1);
    for (let i = 0; i < 12; i += 1) {
      store.record({ id: `n-${i}`, source: 'chat', status: 'ok', startedAt: now + i });
    }
    expect(store.count()).toBe(10);
    expect(store.get('n-0')).toBeUndefined();
    expect(store.get('n-11')).toBeDefined();
    expect(store.storageInfo().dropped).toBe(3);
    // Shrinking the cap via settings prunes immediately.
    store.updateSettings({ max_entries: 10, retention_days: 3650 });
    store.record({ id: 'extra', source: 'chat', status: 'ok', startedAt: now + 100 });
    expect(store.count()).toBe(10);
  });

  it('recordTraceSafe never throws and skips unwired deps', () => {
    expect(recordTraceSafe(undefined, { source: 'chat', status: 'ok', startedAt: T0 })).toBeNull();
    expect(recordTraceSafe({}, { source: 'chat', status: 'ok', startedAt: T0 })).toBeNull();
    const broken = { record: () => { throw new Error('disk full'); } } as unknown as TraceStore;
    expect(recordTraceSafe(broken, { source: 'chat', status: 'ok', startedAt: T0 })).toBeNull();
  });
});

describe('trace routes (misc domain)', () => {
  it('history/detail/settings are real with trace permissions', async () => {
    const store = makeStore(() => Date.now());
    const deps = { traceStore: store, opts: { dataDir: store.dataDir } };
    expect(route(miscRoutes, 'GET', '/api/v1/trace/history'))
      .toMatchObject({ status: 'real', permission: 'trace.read', risk: 'read' });
    expect(route(miscRoutes, 'PUT', '/api/v1/trace/settings'))
      .toMatchObject({ status: 'real', permission: 'trace.write', confirmation: true });

    store.record({
      id: 'route-1', source: 'chat', status: 'error', startedAt: Date.now(),
      provider: 'openai', model: 'gpt-x', errorCode: 'timeout', errorSummary: 'timed out',
    });
    const history = await callMisc('GET', '/api/v1/trace/history', {
      deps, query: { errors: 'true', page: '1', limit: '10' },
    });
    expect(history.status).toBe(200);
    expect(history.body.data.total).toBe(1);
    expect(history.body.data.traces[0]).toMatchObject({ trace_id: 'route-1', has_error: true });
    expect(history.body.data.degraded).toBeUndefined();
    expect(history.body.data.storage.entries).toBe(1);

    const detail = await callMisc('GET', '/api/v1/trace/{trace_id}', {
      deps, params: { trace_id: 'route-1' },
    });
    expect(detail.status).toBe(200);
    expect(detail.body.data.spans).toHaveLength(1);
    expect(detail.body.data.events.map((e: Rec) => e.type))
      .toEqual(['trace.started', 'trace.error']);
    expect((await callMisc('GET', '/api/v1/trace/{trace_id}', {
      deps, params: { trace_id: 'nope' },
    })).status).toBe(404);

    const settings = await callMisc('GET', '/api/v1/trace/settings', { deps });
    expect(settings.body.data).toMatchObject({ enabled: true, level: 'info', retention_days: 30 });
    const updated = await callMisc('PUT', '/api/v1/trace/settings', {
      deps, body: { enabled: false, retention_days: 7, max_entries: 100 },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ enabled: false, retention_days: 7, max_entries: 100 });
    expect(store.record({ source: 'chat', status: 'ok', startedAt: Date.now() })).toBeNull();
    const invalid = await callMisc('PUT', '/api/v1/trace/settings', {
      deps, body: { retention_days: -1 },
    });
    expect(invalid.status).toBe(400);
  });
});

describe('chat-runs trace recording', () => {
  async function runChat(runner: ChatRunner, store: TraceStore): Promise<Rec[]> {
    const chatStore = new ChatStore({ dataDir: tmpDir() });
    try {
      const sessionId = chatStore.createSession({ creator: 'alice' }).session_id;
      const res = await route(chatRoutes, 'POST', '/api/v1/chat').handler({
        deps: { chatStore, chatRunner: runner, traceStore: store },
        params: {}, query: {}, principal: { id: 'alice' }, headers: {},
        signal: new AbortController().signal,
        body: {
          session_id: sessionId,
          message: [{ type: 'plain', text: 'secret question body' }],
          selected_provider: 'sel-p',
          selected_model: 'sel-m',
        },
      });
      const events: Rec[] = [];
      for await (const event of res.body as AsyncIterable<Rec>) events.push(event);
      return events;
    } finally {
      chatStore.close();
    }
  }

  it('records completed runs with provider/model/tokens, body fingerprinted', async () => {
    const store = makeStore();
    const events = await runChat(async (input) => {
      input.emit({ type: 'plain', data: 'answer text' });
      input.emit({ type: 'tool_call', data: { name: 'search' } });
      return {
        text: 'answer text',
        botId: 'main',
        provider: 'openai',
        model: 'gpt-x',
        agentStats: { token_usage: { input_other: 11, input_cached: 3, output: 6 } },
      };
    }, store);
    const runId = events[0]!.data.run_id;
    const record = store.get(runId);
    expect(record).toMatchObject({
      source: 'chat',
      status: 'ok',
      outcome: 'completed',
      bot_id: 'main',
      provider: 'openai',
      model: 'gpt-x',
      actor_id: 'alice',
      input_chars: 'secret question body'.length,
      output_chars: 'answer text'.length,
      input_tokens: 11,
      output_tokens: 6,
      cached_input_tokens: 3,
      tool_calls: 1,
    });
    expect(JSON.stringify(store.list())).not.toContain('secret question');
  });

  it('records failed runs as errors and respects the enabled switch', async () => {
    const store = makeStore();
    const events = await runChat(async () => {
      throw new Error('upstream Bearer leaked-token-value failed');
    }, store);
    const record = store.get(events[0]!.data.run_id);
    expect(record).toMatchObject({ status: 'error', outcome: 'failed', provider: 'sel-p' });
    expect(record?.error_summary).not.toContain('leaked-token-value');

    store.updateSettings({ enabled: false });
    const before = store.count();
    await runChat(async () => ({ text: 'ok' }), store);
    expect(store.count()).toBe(before);
  });
});

describe('maritime trace recording', () => {
  it('records ok and error turns via the onTrace callback', async () => {
    const store = makeStore();
    const onTrace = (event: Rec) => {
      recordTraceSafe(store, {
        source: 'maritime',
        status: event.status,
        startedAt: event.startedAt,
        finishedAt: event.finishedAt,
        durationMs: event.durationMs,
        sessionId: event.conversationId,
        actorId: event.source,
        inputChars: event.inputChars,
        inputHash: event.inputHash,
        outputChars: event.outputChars,
        outputHash: event.outputHash,
        errorSummary: event.errorSummary,
      });
    };
    const okService = new MaritimeChatService(async () => 'maritime reply', { onTrace });
    await okService.submit({ message: 'hello maritime secret', source: 'app', conversationId: 'c1' });
    const failService = new MaritimeChatService(
      async () => { throw new Error('pipeline exploded'); },
      { onTrace },
    );
    await failService.submit({ message: 'boom please', source: 'app', conversationId: 'c2' });

    const listed = store.list({ source: 'maritime' });
    expect(listed.total).toBe(2);
    const bySession = Object.fromEntries(listed.traces.map((t) => [t.session_id, t]));
    expect(bySession['c1']).toMatchObject({
      status: 'ok', actor_id: 'app',
      input_chars: 'hello maritime secret'.length,
      output_chars: 'maritime reply'.length,
    });
    expect(bySession['c2']).toMatchObject({ status: 'error' });
    expect(bySession['c2']?.error_summary).toContain('pipeline exploded');
    expect(JSON.stringify(listed)).not.toContain('hello maritime secret');

    // A throwing recorder never breaks the reply.
    const noisy = new MaritimeChatService(async () => 'fine', {
      onTrace: () => { throw new Error('recorder down'); },
    });
    await expect(noisy.submit({ message: 'x', source: 's', conversationId: 'c3' }))
      .resolves.toMatchObject({ response: 'fine' });
  });
});
