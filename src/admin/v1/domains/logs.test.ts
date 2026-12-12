import { describe, expect, it, vi } from 'vitest';

// registry.ts 由框架包提供，尚未落地；defineRoute 在测试里是恒等函数。
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { formatSseLogEvent, routes } from './logs.js';
import { LogBuffer } from '../../../core/log-buffer.js';

type Rec = Record<string, any>;

function route(method: string, path: string): Rec {
  const found = (routes as unknown as Rec[]).find((r) => r.method === method && r.path === path);
  if (!found) throw new Error(`route not registered: ${method} ${path}`);
  return found;
}

async function call(method: string, path: string, ctx: Rec): Promise<Rec> {
  return route(method, path).handler({
    params: {}, query: {}, body: {}, headers: {},
    signal: new AbortController().signal,
    ...ctx,
  });
}

function filledBuffer(): LogBuffer {
  const buffer = new LogBuffer({ capacity: 100 });
  buffer.write({ level: 'info', time: 1_700_000_000_000, bindings: { component: 'gateway' }, message: 'connected' });
  buffer.write({ level: 'warn', time: 1_700_000_001_000, bindings: { component: 'gateway' }, message: 'slow heartbeat', data: { ping: 900 } });
  buffer.write({ level: 'error', time: 1_700_000_002_000, bindings: { component: 'pipeline' }, message: 'provider failed' });
  return buffer;
}

describe('v1 logs domain', () => {
  it('history returns real LogBuffer entries in ConsoleDisplayer shape', async () => {
    const deps = { opts: { logs: filledBuffer() } };
    const res = await call('GET', '/api/v1/logs/history', { deps });
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(3);
    expect(res.body.data.logs[0]).toMatchObject({
      time: 1_700_000_000,
      level: 'INFO',
      component: 'gateway',
      message: 'connected',
    });
    expect(res.body.data.logs[0].data).toContain('[gateway] connected');
    expect(res.body.data.logs[1].level).toBe('WARNING');
    expect(res.body.data.logs[2].level).toBe('ERROR');
    expect(res.body.data.latest_seq).toBe(3);
  });

  it('history supports level/component/after/limit filtering', async () => {
    const deps = { opts: { logs: filledBuffer() } };
    const errors = await call('GET', '/api/v1/logs/history', { deps, query: { level: 'ERROR' } });
    expect(errors.body.data.logs.map((l: Rec) => l.message)).toEqual(['provider failed']);

    const byComponent = await call('GET', '/api/v1/logs/history', { deps, query: { component: 'gateway' } });
    expect(byComponent.body.data.total).toBe(2);

    const paged = await call('GET', '/api/v1/logs/history', { deps, query: { after: '1', limit: '1' } });
    expect(paged.body.data.logs).toHaveLength(1);
    expect(paged.body.data.logs[0].seq).toBe(2);
    expect(paged.body.data.next_seq).toBe(2);

    expect((await call('GET', '/api/v1/logs/history', { deps, query: { level: 'bogus' } })).status).toBe(400);
    expect((await call('GET', '/api/v1/logs/history', { deps, query: { limit: '9999' } })).status).toBe(400);
  });

  it('history without a wired buffer is an explicit 409, not empty fake data', async () => {
    const res = await call('GET', '/api/v1/logs/history', { deps: {} });
    expect(res.status).toBe(409);
    expect(res.body.status).toBe('error');
  });

  it('history source=chat uses injected chatLogQuery and requires channel_id', async () => {
    const chatLogQuery = vi.fn(() => [
      {
        id: 7, channel_id: 'chan-1', message_id: 'm1', author_id: 'u1', username: 'alice',
        content: 'hello', mentions_bot: 1, bot_id: 'main',
        ts: '2023-11-14T22:13:20.000Z', created_at: 1_700_000_000_000,
      },
    ]);
    const deps = { opts: { logs: filledBuffer() }, chatLogQuery };
    const res = await call('GET', '/api/v1/logs/history', { deps, query: { source: 'chat', channel_id: 'chan-1' } });
    expect(chatLogQuery).toHaveBeenCalledWith('chan-1', 500, undefined);
    expect(res.body.data.logs[0]).toMatchObject({ username: 'alice', mentions_bot: true, component: 'chat' });
    expect(res.body.data.logs[0].data).toContain('alice: hello');

    expect((await call('GET', '/api/v1/logs/history', { deps, query: { source: 'chat' } })).status).toBe(400);
    const unwired = await call('GET', '/api/v1/logs/history', {
      deps: { opts: { logs: filledBuffer() } },
      query: { source: 'chat', channel_id: 'chan-1' },
    });
    expect(unwired.status).toBe(409);
  });

  it('export returns a real downloadable file body, never { url: null }', async () => {
    const deps = { opts: { logs: filledBuffer() } };
    const res = await call('GET', '/api/v1/logs/export', { deps });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="mohobot-logs-.*\.log"/);
    expect(typeof res.body).toBe('string');
    expect(res.body).toContain('# MohoBot diagnostic log export');
    expect(res.body).toContain('connected');
    expect(res.body).toContain('provider failed');
    expect(res.body).not.toContain('"url":null');
    expect(route('GET', '/api/v1/logs/export').transport).toBe('binary');
  });

  it('export honors the time window and validates it', async () => {
    const deps = { opts: { logs: filledBuffer() } };
    const windowed = await call('GET', '/api/v1/logs/export', {
      deps,
      query: { start_time: '1700000001', end_time: '1700000001' },
    });
    expect(windowed.body).toContain('slow heartbeat');
    expect(windowed.body).not.toContain('provider failed');
    expect(windowed.body).toContain('# entries: 1');

    const bad = await call('GET', '/api/v1/logs/export', {
      deps,
      query: { start_time: '1700000010', end_time: '1700000000' },
    });
    expect(bad.status).toBe(400);

    const noBuffer = await call('GET', '/api/v1/logs/export', { deps: {} });
    expect(noBuffer.status).toBe(409);
  });

  it('live is real SSE: replays backlog after cursor, pushes new entries, abort unsubscribes', async () => {
    expect(route('GET', '/api/v1/logs/live')).toMatchObject({
      status: 'real', transport: 'sse', permission: 'logs.read',
    });
    const buffer = filledBuffer();
    const controller = new AbortController();
    const res = await call('GET', '/api/v1/logs/live', {
      deps: { opts: { logs: buffer } },
      query: { after: '1' },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const iterator = (res.body as AsyncIterable<string>)[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(first.value).toContain('id: 2');
    expect(first.value).toContain('slow heartbeat');
    const second = await iterator.next();
    expect(second.value).toContain('id: 3');
    // New entries are pushed live (poll interval is 250ms).
    buffer.write({ level: 'info', bindings: { component: 'gateway' }, message: 'reconnected' });
    const third = await iterator.next();
    expect(third.value).toContain('id: 4');
    expect(third.value).toContain('reconnected');
    // Disconnect (signal abort) ends the stream and unsubscribes.
    controller.abort();
    const done = await iterator.next();
    expect(done.done).toBe(true);
    buffer.write({ level: 'info', bindings: { component: 'gateway' }, message: 'after disconnect' });
    expect((await iterator.next()).done).toBe(true);
  });

  it('live without cursor only pushes entries arriving after connect', async () => {
    const buffer = filledBuffer();
    const controller = new AbortController();
    const res = await call('GET', '/api/v1/logs/live', {
      deps: { logs: buffer },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const iterator = (res.body as AsyncIterable<string>)[Symbol.asyncIterator]();
    const pending = iterator.next();
    buffer.write({ level: 'warn', bindings: { component: 'core' }, message: 'fresh entry' });
    const frame = await pending;
    expect(frame.value).toContain('id: 4');
    expect(frame.value).toContain('fresh entry');
    controller.abort();
    expect((await iterator.next()).done).toBe(true);
  });

  it('live without a wired buffer is an explicit 501, never a fake stream', async () => {
    const res = await call('GET', '/api/v1/logs/live', { deps: {} });
    expect(res.status).toBe(501);
    expect(res.body.status).toBe('error');
    const badCursor = await call('GET', '/api/v1/logs/live', {
      deps: { opts: { logs: filledBuffer() } },
      query: { after: 'bogus' },
    });
    expect(badCursor.status).toBe(400);
  });

  it('formatSseLogEvent produces id+data frames for the transport package', () => {
    const frame = formatSseLogEvent({ seq: 9, time: 1_700_000_000_000, level: 'info', component: 'core', message: 'hi' });
    expect(frame.startsWith('id: 9\ndata: ')).toBe(true);
    expect(frame.endsWith('\n\n')).toBe(true);
    const payload = JSON.parse(frame.split('\n')[1]!.slice('data: '.length)) as Rec;
    expect(payload).toMatchObject({ level: 'INFO', message: 'hi', seq: 9 });
  });
});
