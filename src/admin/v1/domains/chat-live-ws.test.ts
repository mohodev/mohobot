import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  LiveSpeechError, handleLiveWebSocket, liveWebSocketConnectionCount,
  type LiveSynthesizeInput, type LiveTranscribeInput,
} from './chat-live-ws.js';
import type { ChatRunner } from './chat-runs.js';
import { ChatStore } from './chat-store.js';

type Rec = Record<string, any>;
const WS = (globalThis as Rec).WebSocket as any;

let rootDir: string;
let store: ChatStore;
let server: http.Server;
let port: number;
let runner: ChatRunner;
let depsExtra: Rec;
let transcribeCalls: LiveTranscribeInput[];
let synthesizeCalls: LiveSynthesizeInput[];
const openSockets: any[] = [];

const FAKE_AUDIO = Buffer.alloc(200 * 1024, 7); // > one 128 KiB chunk

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-live-ws-test-'));
  store = new ChatStore({ rootDir });
  transcribeCalls = [];
  synthesizeCalls = [];
  runner = async (input) => {
    input.emit({ type: 'plain', data: 'hello ' });
    input.emit({ type: 'plain', data: 'live' });
    return { text: 'hello live' };
  };
  depsExtra = {
    liveTranscribe: async (input: LiveTranscribeInput) => {
      transcribeCalls.push(input);
      return { text: '你好世界', providerId: 'stt-1', model: 'whisper-x' };
    },
    liveSynthesize: async (input: LiveSynthesizeInput) => {
      synthesizeCalls.push(input);
      return {
        audio: FAKE_AUDIO, contentType: 'audio/mpeg', format: 'mp3',
        providerId: 'tts-1', model: 'tts-x', voice: 'alloy',
      };
    },
  };
  server = http.createServer((_req, res) => { res.writeHead(426); res.end(); });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    handleLiveWebSocket({
      deps: {
        chatStore: store, chatRunner: runner,
        rootDir, dataDir: path.join(rootDir, 'state'), env: {},
        ...depsExtra,
      },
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
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  store.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

async function connect(): Promise<{
  ws: any; frames: Rec[];
  waitFor: (pred: (f: Rec) => boolean) => Promise<Rec>;
}> {
  const ws = new WS(`ws://127.0.0.1:${port}/api/v1/live-chat/ws`, ['mohobot.bearer.test-token']);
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
        `timed out waiting for frame; got ${JSON.stringify(frames.map((f) => f.t))}`,
      )), 5000);
      waiters.push({ pred, resolve: (f) => { clearTimeout(timer); resolve(f); } });
    });
  };
  await waitFor((f) => f.t === 'connected');
  return { ws, frames, waitFor };
}

function newSession(): string {
  return store.createSession({ creator: 'alice' }).session_id;
}
function send(ws: any, frame: Rec): void {
  ws.send(JSON.stringify({ ct: 'live', ...frame }));
}

describe('live voice websocket', () => {
  it('audio in -> transcript -> pipeline text -> chunked audio out', async () => {
    const sessionId = newSession();
    const { ws, frames, waitFor } = await connect();
    expect(liveWebSocketConnectionCount()).toBe(1);
    expect(frames[0]).toMatchObject({ ct: 'live', t: 'connected' });
    expect(frames[0]!.data.protocol).toBe('live-chat/1');

    send(ws, { t: 'start', session_id: sessionId, message_id: 'v1' });
    const ready = await waitFor((f) => f.t === 'ready' && f.message_id === 'v1');
    expect(ready.data).toMatchObject({ format: 'webm', content_type: 'audio/webm' });
    expect(ready.data.max_audio_bytes).toBeGreaterThan(0);

    ws.send(new Uint8Array([1, 2, 3])); // binary chunk
    send(ws, { t: 'audio', data: Buffer.from([4, 5]).toString('base64') });
    send(ws, { t: 'end' });

    const end = await waitFor((f) => f.t === 'end' && f.message_id === 'v1');
    expect(end.data).toMatchObject({ status: 'completed', audio: true });
    const turn = frames.filter((f) => f.message_id === 'v1');
    expect(turn.map((f) => f.t)).toEqual([
      'ready', 'transcript', 'run_started', 'user_message_saved',
      'plain', 'plain', 'complete', 'message_saved', 'audio', 'audio', 'end',
    ]);
    expect(turn.every((f) => f.ct === 'live' && f.session_id === sessionId)).toBe(true);
    expect(turn[1]!.data).toMatchObject({ text: '你好世界', provider_id: 'stt-1' });
    expect(turn[6]!.data).toBe('hello live');

    // STT saw the concatenated chunks as one webm file; TTS saw the reply.
    expect(transcribeCalls).toHaveLength(1);
    expect([...transcribeCalls[0]!.audio]).toEqual([1, 2, 3, 4, 5]);
    expect(transcribeCalls[0]).toMatchObject({
      filename: 'live.webm', contentType: 'audio/webm',
    });
    expect(synthesizeCalls.map((c) => c.text)).toEqual(['hello live']);

    // Audio frames reassemble byte-for-byte, seq-ordered, final marked.
    const audioFrames = turn.filter((f) => f.t === 'audio');
    expect(audioFrames.map((f) => f.data.seq)).toEqual([0, 1]);
    expect(audioFrames[0]!.data.final).toBe(false);
    expect(audioFrames[1]!.data).toMatchObject({
      final: true, segment_final: true, format: 'mp3',
      content_type: 'audio/mpeg', provider_id: 'tts-1',
    });
    const reassembled = Buffer.concat(
      audioFrames.map((f) => Buffer.from(f.data.audio, 'base64')),
    );
    expect(reassembled.equals(FAKE_AUDIO)).toBe(true);

    // Turn persisted through the shared run handler.
    const history = store.allMessages(sessionId);
    expect(history.map((r) => r.content.type)).toEqual(['user', 'bot']);
    expect(JSON.stringify(history[0]!.content)).toContain('你好世界');
  });

  it('silence timeout commits; raw pcm is wrapped into WAV for STT', async () => {
    depsExtra.liveSilenceTimeoutMs = 80;
    const sessionId = newSession();
    const { ws, waitFor } = await connect();
    send(ws, {
      t: 'start', session_id: sessionId, message_id: 'pcm1',
      format: 'pcm', sample_rate: 16000, channels: 1,
    });
    await waitFor((f) => f.t === 'ready' && f.message_id === 'pcm1');
    ws.send(new Uint8Array([0, 0, 255, 127]));
    // No end frame: silence commits the utterance.
    const end = await waitFor((f) => f.t === 'end' && f.message_id === 'pcm1');
    expect(end.data).toMatchObject({ status: 'completed', audio: true });
    expect(transcribeCalls).toHaveLength(1);
    const wav = transcribeCalls[0]!.audio;
    expect(transcribeCalls[0]).toMatchObject({
      filename: 'live.wav', contentType: 'audio/wav',
    });
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect([...wav.subarray(44)]).toEqual([0, 0, 255, 127]);
  });

  it('unconfigured STT/TTS (production defaults) error explicitly; text still delivered', async () => {
    // No injected facades and an empty data dir: the real provider
    // resolution finds nothing configured.
    depsExtra = {};
    const sessionId = newSession();
    const { ws, frames, waitFor } = await connect();

    send(ws, { t: 'start', session_id: sessionId, message_id: 'u1' });
    await waitFor((f) => f.t === 'ready' && f.message_id === 'u1');
    ws.send(new Uint8Array([1, 2, 3]));
    send(ws, { t: 'end' });
    const sttError = await waitFor((f) => f.t === 'error' && f.message_id === 'u1');
    expect(sttError.data.code).toBe('stt_not_configured');
    expect(sttError.data.stage).toBe('stt');
    expect(sttError.data.message).toContain('speech_to_text');
    const u1End = await waitFor((f) => f.t === 'end' && f.message_id === 'u1');
    expect(u1End.data).toMatchObject({ status: 'failed', audio: false });
    // Nothing was faked into the session history.
    expect(store.allMessages(sessionId)).toHaveLength(0);

    // Socket stays open: a text turn runs, text is delivered, and
    // the missing TTS is an explicit error before a truthful end.
    send(ws, { t: 'text', session_id: sessionId, message_id: 'u2', text: 'hi' });
    const complete = await waitFor((f) => f.t === 'complete' && f.message_id === 'u2');
    expect(complete.data).toBe('hello live');
    const ttsError = await waitFor((f) => f.t === 'error' && f.message_id === 'u2');
    expect(ttsError.data.code).toBe('tts_not_configured');
    expect(ttsError.data.stage).toBe('tts');
    const u2End = await waitFor((f) => f.t === 'end' && f.message_id === 'u2');
    expect(u2End.data).toMatchObject({ status: 'completed', audio: false });
    expect(frames.some((f) => f.t === 'audio')).toBe(false);
    expect(store.allMessages(sessionId).map((r) => r.content.type))
      .toEqual(['user', 'bot']);
  });

  it('injected STT failure ends the turn; text mode keeps working after', async () => {
    depsExtra.liveTranscribe = async () => {
      throw new LiveSpeechError('stt_not_configured', 422, 'no stt here');
    };
    const sessionId = newSession();
    const { ws, waitFor } = await connect();
    send(ws, { t: 'start', session_id: sessionId, message_id: 'f1' });
    await waitFor((f) => f.t === 'ready' && f.message_id === 'f1');
    ws.send(new Uint8Array([9]));
    send(ws, { t: 'commit' });
    const error = await waitFor((f) => f.t === 'error' && f.message_id === 'f1');
    expect(error.data).toMatchObject({ code: 'stt_not_configured', stage: 'stt' });
    await waitFor((f) => f.t === 'end' && f.message_id === 'f1');

    send(ws, { t: 'text', session_id: sessionId, message_id: 'f2', text: 'again' });
    const end = await waitFor((f) => f.t === 'end' && f.message_id === 'f2');
    expect(end.data).toMatchObject({ status: 'completed', audio: true });
  });

  it('buffer/duration/connection caps reject explicitly and drop the utterance', async () => {
    depsExtra.liveMaxAudioBytes = 1024;
    depsExtra.liveMaxUtteranceMs = 150;
    depsExtra.liveSilenceTimeoutMs = 5000;
    const sessionId = newSession();
    const { ws, waitFor } = await connect();

    send(ws, { t: 'start', session_id: sessionId, message_id: 'cap1' });
    await waitFor((f) => f.t === 'ready' && f.message_id === 'cap1');
    ws.send(new Uint8Array(600));
    ws.send(new Uint8Array(600)); // 1200 > 1024
    const tooLarge = await waitFor((f) => f.t === 'error' && f.message_id === 'cap1');
    expect(tooLarge.data.code).toBe('audio_too_large');
    await waitFor((f) => f.t === 'end' && f.message_id === 'cap1');
    expect(transcribeCalls).toHaveLength(0);

    // Utterance was dropped: more audio is refused until a new start.
    ws.send(new Uint8Array([1]));
    const notStarted = await waitFor(
      (f) => f.t === 'error' && f.data?.code === 'live_not_started',
    );
    expect(notStarted.data.message).toContain('start');

    // Duration cap: first chunk starts the clock, deadline rejects.
    send(ws, { t: 'start', session_id: sessionId, message_id: 'cap2' });
    await waitFor((f) => f.t === 'ready' && f.message_id === 'cap2');
    ws.send(new Uint8Array([1, 2]));
    const tooLong = await waitFor((f) => f.t === 'error' && f.message_id === 'cap2');
    expect(tooLong.data.code).toBe('utterance_too_long');
    await waitFor((f) => f.t === 'end' && f.message_id === 'cap2');
    expect(transcribeCalls).toHaveLength(0);

    // A fresh start still works after rejections (cancel path).
    send(ws, { t: 'start', session_id: sessionId, message_id: 'cap3' });
    await waitFor((f) => f.t === 'ready' && f.message_id === 'cap3');
    ws.send(new Uint8Array([1, 2, 3]));
    send(ws, { t: 'cancel' });
    const cancelled = await waitFor((f) => f.t === 'cancelled');
    expect(cancelled.data.discarded_bytes).toBe(3);
  });

  it('connection cap refuses extra sockets with an upgrade failure', async () => {
    depsExtra.liveMaxConnections = 1;
    const first = await connect();
    expect(liveWebSocketConnectionCount()).toBe(1);
    const second = new WS(`ws://127.0.0.1:${port}/api/v1/live-chat/ws`);
    openSockets.push(second);
    await expect(new Promise<void>((resolve, reject) => {
      second.addEventListener('open', () => resolve(), { once: true });
      second.addEventListener('error', () => reject(new Error('refused')), { once: true });
    })).rejects.toThrow('refused');
    expect(liveWebSocketConnectionCount()).toBe(1);
    first.ws.close();
  });

  it('protocol errors are explicit frames, never fake turns', async () => {
    const sessionId = newSession();
    const { ws, frames, waitFor } = await connect();

    ws.send(new Uint8Array([1])); // audio before start
    await waitFor((f) => f.t === 'error' && f.data?.code === 'live_not_started');

    send(ws, { t: 'start', session_id: 'missing', message_id: 'p1' });
    const noSession = await waitFor((f) => f.t === 'error' && f.message_id === 'p1');
    expect(noSession.data.code).toBe('session_not_found');
    await waitFor((f) => f.t === 'end' && f.message_id === 'p1');

    send(ws, {
      t: 'start', session_id: sessionId, message_id: 'p2', format: 'amr',
    });
    const badFormat = await waitFor((f) => f.t === 'error' && f.message_id === 'p2');
    expect(badFormat.data.code).toBe('unsupported_audio_format');

    send(ws, { t: 'start', session_id: sessionId, message_id: 'p3' });
    await waitFor((f) => f.t === 'ready' && f.message_id === 'p3');
    send(ws, { t: 'audio', data: 'not!base64' });
    const badAudio = await waitFor((f) => f.t === 'error' && f.message_id === 'p3');
    expect(badAudio.data.code).toBe('invalid_audio');
    await waitFor((f) => f.t === 'end' && f.message_id === 'p3');
    expect(transcribeCalls).toHaveLength(0);

    send(ws, { t: 'bogus', message_id: 'p4' });
    const bogus = await waitFor((f) => f.t === 'error' && f.message_id === 'p4');
    expect(bogus.data.code).toBe('unsupported_frame');

    ws.send(JSON.stringify({ ct: 'chat', t: 'send', message_id: 'p5' }));
    const wrongChannel = await waitFor((f) => f.t === 'error' && f.message_id === 'p5');
    expect(wrongChannel.data.code).toBe('unsupported_channel');
    expect(wrongChannel.data.message).toContain('/api/v1/chat/ws');

    // Duplicate start with the collecting turn's own id: busy error
    // without an end frame, and the original utterance survives.
    send(ws, { t: 'start', session_id: sessionId, message_id: 'p6' });
    await waitFor((f) => f.t === 'ready' && f.message_id === 'p6');
    send(ws, { t: 'start', session_id: sessionId, message_id: 'p6' });
    const busy = await waitFor(
      (f) => f.t === 'error' && f.message_id === 'p6' && f.data?.code === 'live_busy',
    );
    expect(busy.data.code).toBe('live_busy');
    send(ws, { t: 'cancel' });
    const cancelled = await waitFor((f) => f.t === 'cancelled' && f.message_id === 'p6');
    expect(cancelled.data.discarded_bytes).toBe(0);
    expect(frames.some((f) => f.t === "end" && f.message_id === "p6")).toBe(false);

    send(ws, { t: 'ping' });
    await waitFor((f) => f.t === 'pong');
    expect(store.allMessages(sessionId)).toHaveLength(0);
  });

  it('disconnect aborts in-flight STT and frees the connection slot', async () => {
    let sttSignal: AbortSignal | undefined;
    let sttStarted!: () => void;
    const started = new Promise<void>((resolve) => { sttStarted = resolve; });
    depsExtra.liveTranscribe = async (input: LiveTranscribeInput) => {
      sttSignal = input.signal;
      sttStarted();
      await new Promise<void>((resolve) => {
        input.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new LiveSpeechError('aborted', 499, 'aborted');
    };
    const sessionId = newSession();
    const { ws, waitFor } = await connect();
    send(ws, { t: 'start', session_id: sessionId, message_id: 'd1' });
    await waitFor((f) => f.t === 'ready' && f.message_id === 'd1');
    ws.send(new Uint8Array([1, 2, 3]));
    send(ws, { t: 'end' });
    await started;
    ws.close();
    const deadline = Date.now() + 3000;
    while ((liveWebSocketConnectionCount() !== 0 || !sttSignal?.aborted)
      && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(liveWebSocketConnectionCount()).toBe(0);
    expect(sttSignal?.aborted).toBe(true);
  });
});
