import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ChatRunner } from './chat-runs.js';
import { ChatStore } from './chat-store.js';
import {
  WsFrameParser, WsProtocolError, chatWebSocketConnectionCount,
  encodeWsFrame, handleChatWebSocket,
} from './chat-ws.js';

type Rec = Record<string, any>;
const WS = (globalThis as Rec).WebSocket as any;

let rootDir: string;
let store: ChatStore;
let server: http.Server;
let port: number;
let runner: ChatRunner;
const openSockets: any[] = [];

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-chat-ws-test-'));
  store = new ChatStore({ rootDir });
  runner = async (input) => {
    input.emit({ type: 'plain', data: 'hello ' });
    input.emit({ type: 'plain', data: 'ws' });
    return { text: 'hello ws' };
  };
  server = http.createServer((_req, res) => { res.writeHead(426); res.end(); });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    handleChatWebSocket({
      deps: { chatStore: store, chatRunner: runner, dataDir: path.join(rootDir, 'state') },
      params: {}, query: url.searchParams, body: {},
      principal: { id: 'alice' } as never,
      headers: req.headers, method: 'GET', pathname: url.pathname, url,
      signal: new AbortController().signal,
    } as never, req, socket as never, head);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  for (const ws of openSockets.splice(0)) {
    try { ws.close(); } catch { /* already closed */ }
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
  store.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

async function connect(): Promise<{ ws: any; frames: Rec[]; waitFor: (pred: (f: Rec) => boolean) => Promise<Rec> }> {
  const ws = new WS(`ws://127.0.0.1:${port}/api/v1/unified-chat/ws`, ['mohobot.bearer.test-token']);
  openSockets.push(ws);
  const frames: Rec[] = [];
  const waiters: Array<{ pred: (f: Rec) => boolean; resolve: (f: Rec) => void }> = [];
  ws.addEventListener('message', (event: Rec) => {
    const frame = JSON.parse(String(event.data)) as Rec;
    frames.push(frame);
    for (const waiter of [...waiters]) {
      if (waiter.pred(frame)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(frame);
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', (e: unknown) => reject(e), { once: true });
  });
  const waitFor = (pred: (f: Rec) => boolean) => {
    const existing = frames.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise<Rec>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(
        `timed out waiting for frame; got ${JSON.stringify(frames.map((f) => f.t ?? f.type))}`,
      )), 5000);
      waiters.push({ pred, resolve: (f) => { clearTimeout(timer); resolve(f); } });
    });
  };
  return { ws, frames, waitFor };
}

function newSession(): string {
  return store.createSession({ creator: 'alice' }).session_id;
}

describe('chat websocket channel', () => {
  it('send frame streams the same run events as SSE, tagged with message_id', async () => {
    const sessionId = newSession();
    const { ws, frames, waitFor } = await connect();
    expect(chatWebSocketConnectionCount()).toBe(1);
    ws.send(JSON.stringify({
      ct: 'chat', t: 'send', session_id: sessionId, message_id: 'm1',
      message: [{ type: 'plain', text: 'hi' }],
      flags: { enable_streaming: true }, locale: 'zh-CN',
      selected_provider: '', selected_model: '',
    }));
    const end = await waitFor((f) => f.t === 'end' && f.message_id === 'm1');
    expect(end.data.status).toBe('completed');
    expect(frames.map((f) => f.t)).toEqual([
      'run_started', 'user_message_saved', 'plain', 'plain',
      'complete', 'message_saved', 'end',
    ]);
    expect(frames.every((f) => f.ct === 'chat' && f.message_id === 'm1'
      && f.session_id === sessionId)).toBe(true);
    expect(frames[4]!.data).toBe('hello ws');
    // Turn persisted through the shared run handler.
    const history = store.allMessages(sessionId);
    expect(history.map((r) => r.content.type)).toEqual(['user', 'bot']);
    // Socket stays usable for the next turn on the same connection.
    ws.send(JSON.stringify({
      ct: 'chat', t: 'send', session_id: sessionId, message_id: 'm2',
      message: [{ type: 'plain', text: 'again' }],
    }));
    await waitFor((f) => f.t === 'end' && f.message_id === 'm2');
  });

  it('unknown session, live frames and bad JSON get explicit error frames', async () => {
    const { ws, waitFor } = await connect();
    ws.send(JSON.stringify({
      ct: 'chat', t: 'send', session_id: 'missing', message_id: 'bad1',
      message: [{ type: 'plain', text: 'hi' }],
    }));
    const err = await waitFor((f) => f.t === 'error' && f.message_id === 'bad1');
    expect(err.data.code).toBe('session_not_found');
    await waitFor((f) => f.t === 'end' && f.message_id === 'bad1');

    ws.send(JSON.stringify({ ct: 'live', t: 'audio', message_id: 'live1' }));
    const live = await waitFor((f) => f.t === 'error' && f.message_id === 'live1');
    expect(live.data.code).toBe('live_not_available');
    await waitFor((f) => f.t === 'end' && f.message_id === 'live1');

    ws.send('not json');
    const bad = await waitFor((f) => f.t === 'error' && f.data?.code === 'invalid_json');
    expect(bad.data.message).toContain('JSON');

    ws.send(new Uint8Array([1, 2, 3]));
    await waitFor((f) => f.t === 'error' && f.data?.code === 'binary_not_supported');

    ws.send(JSON.stringify({ ct: 'chat', t: 'ping' }));
    await waitFor((f) => f.t === 'pong');
  });

  it('stop frame stops the running run and answers stop_result', async () => {
    runner = async (input) => {
      input.emit({ type: 'plain', data: 'partial' });
      await new Promise<void>((resolve) => {
        input.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { text: 'partial' };
    };
    const sessionId = newSession();
    const { ws, waitFor } = await connect();
    ws.send(JSON.stringify({
      ct: 'chat', t: 'send', session_id: sessionId, message_id: 's1',
      message: [{ type: 'plain', text: 'long' }],
    }));
    await waitFor((f) => f.t === 'plain' && f.message_id === 's1');
    ws.send(JSON.stringify({ ct: 'chat', t: 'stop', session_id: sessionId }));
    const stopped = await waitFor((f) => f.t === 'stop_result');
    expect(stopped.data.stopped).toBe(true);
    expect(stopped.data.run_ids).toHaveLength(1);
    const end = await waitFor((f) => f.t === 'end' && f.message_id === 's1');
    expect(end.data.status).toBe('stopped');
  });

  it('duplicate message_id on one socket is refused without ending the first turn', async () => {
    runner = async (input) => {
      await new Promise<void>((resolve) => {
        input.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { text: '' };
    };
    const sessionId = newSession();
    const { ws, waitFor } = await connect();
    const frame = JSON.stringify({
      ct: 'chat', t: 'send', session_id: sessionId, message_id: 'dup',
      message: [{ type: 'plain', text: 'hi' }],
    });
    ws.send(frame);
    await waitFor((f) => f.t === 'run_started' && f.message_id === 'dup');
    ws.send(frame);
    const err = await waitFor((f) => f.t === 'error' && f.data?.code === 'duplicate_message_id');
    expect(err.message_id).toBe('dup');
    ws.send(JSON.stringify({ ct: 'chat', t: 'stop', session_id: sessionId }));
    await waitFor((f) => f.t === 'end' && f.message_id === 'dup');
  });

  it('disconnect cleans up the connection slot', async () => {
    const { ws } = await connect();
    expect(chatWebSocketConnectionCount()).toBe(1);
    ws.close();
    const deadline = Date.now() + 3000;
    while (chatWebSocketConnectionCount() !== 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(chatWebSocketConnectionCount()).toBe(0);
  });
});

describe('websocket frame codec', () => {
  function maskedFrame(opcode: number, payload: Buffer, fin = true): Buffer {
    const mask = Buffer.from([1, 2, 3, 4]);
    const masked = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]!));
    const header = payload.length < 126
      ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | payload.length])
      : Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 126,
        (payload.length >> 8) & 0xff, payload.length & 0xff]);
    return Buffer.concat([header, mask, masked]);
  }

  it('parses masked client frames across chunk boundaries', () => {
    const parser = new WsFrameParser();
    const wire = maskedFrame(0x1, Buffer.from('{"ct":"chat"}'));
    expect(parser.push(wire.subarray(0, 3))).toEqual([]);
    const frames = parser.push(wire.subarray(3));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.opcode).toBe(0x1);
    expect(frames[0]!.payload.toString()).toBe('{"ct":"chat"}');
  });

  it('rejects unmasked client frames and oversized payloads', () => {
    const parser = new WsFrameParser(8);
    expect(() => parser.push(encodeWsFrame(0x1, 'hi')))
      .toThrowError(WsProtocolError);
    const small = new WsFrameParser(8);
    try {
      small.push(maskedFrame(0x1, Buffer.from('123456789')));
      expect.unreachable();
    } catch (error) {
      expect((error as WsProtocolError).closeCode).toBe(1009);
    }
  });

  it('encodes server frames with 16/64-bit lengths', () => {
    const medium = encodeWsFrame(0x1, Buffer.alloc(300));
    expect(medium[1]).toBe(126);
    expect(medium.readUInt16BE(2)).toBe(300);
    const large = encodeWsFrame(0x1, Buffer.alloc(70_000));
    expect(large[1]).toBe(127);
    expect(Number(large.readBigUInt64BE(2))).toBe(70_000);
  });
});
