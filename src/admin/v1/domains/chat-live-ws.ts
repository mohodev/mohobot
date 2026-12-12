/**
 * AstrBot live voice chat WebSocket (`GET /api/v1/live-chat/ws`,
 * registered in chat.ts; this module exports an empty `routes` array
 * like chat-ws.ts so the generated barrel never double-registers).
 *
 * Frontend shape, as found: no dashboard code opens this socket
 * (`chatApi.liveWebSocketUrl` in dashboard/src/api/v1.ts has no
 * caller; voice input there is MediaRecorder -> POST
 * /chat/transcriptions, see useChatVoice/useRecording) and the
 * generated client only types the upgrade query (`token`, which the
 * framework refuses -- auth is the Authorization header or the
 * `mohobot.bearer.<token>` subprotocol, exactly like chat/ws). So
 * the frame protocol below follows the chat domain's existing
 * `{ct, t, message_id, session_id, data}` convention (chat-ws.ts)
 * and the dashboard recorder's formats (webm/opus first):
 *
 * Client -> server (JSON text frames unless noted):
 * - `{ct:'live', t:'start', session_id, message_id?, format?,
 *   content_type?, sample_rate?, channels?, stt_provider_id?,
 *   tts_provider_id?, voice?, response_format?, locale?,
 *   selected_provider?, selected_model?, flags?}` opens one
 *   utterance; answered `{t:'ready', data:{format, content_type,
 *   max_audio_bytes, max_utterance_ms, silence_timeout_ms}}`.
 *   `format` is webm (default) | ogg | opus | mp4 | m4a | wav |
 *   mp3 | flac | pcm (raw s16le, wrapped into WAV server-side using
 *   sample_rate/channels, defaults 16000/1).
 * - Audio chunks: binary frames, or `{t:'audio', data:'<base64>'}`
 *   (`audio` accepted as the field name too). Each frame <= 1 MiB.
 * - `{t:'end'}` (aliases `commit`, `stop_audio`) finishes the
 *   utterance; silence (no chunk for the silence timeout) commits
 *   it too. `{t:'cancel'}` discards a collecting utterance.
 * - `{t:'text', session_id, message_id?, text}` (or `message` parts,
 *   `t:'send'` alias) is the text fallback turn: same pipeline and
 *   TTS reply, no STT. This is what stays usable when no STT
 *   provider is configured.
 * - `{t:'stop', session_id}` discards any collecting utterance for
 *   the session and stops its running run (REST stop handler).
 * - `{t:'ping'}` answers `{t:'pong'}`.
 *
 * Server -> client (`ct:'live'` on every frame):
 * - `{t:'connected', data:{protocol, limits...}}` on connect.
 * - `{t:'transcript', data:{text, provider_id?, model?}}` after STT.
 * - The chat run events verbatim (`run_started`, `plain`,
 *   `complete`, `message_saved`, ...), tagged message_id/session_id,
 *   from the same sendChatMessage handler as SSE/chat-ws: formal
 *   pipeline, synthetic DM, never isBotManager, shared persistence
 *   and stop semantics.
 * - `{t:'audio', data:{audio:'<base64 chunk>', seq, segment,
 *   segment_final, final, format, content_type, provider_id?,
 *   model?, voice?}}` -- TTS of the completed reply, chunked at
 *   128 KiB raw per frame; concatenate decoded chunks in seq order.
 *   Replies over the TTS input cap are split into <= 4 segments.
 * - `{t:'error', data:{code, message, stage?}}` -- explicit, never
 *   fake success. No STT provider: `stt_not_configured` and the turn
 *   ends, but the socket stays open for text turns. No TTS provider:
 *   the text reply is delivered first, then `tts_not_configured`.
 * - `{t:'end', data:{status, audio}}` closes every turn (the run's
 *   own end is held until TTS has been attempted, so `audio` tells
 *   the truth about whether speech followed the text).
 *
 * Speech goes through injectable facades (deps.liveTranscribe /
 * deps.liveSynthesize, tests) whose production defaults resolve the
 * configured speech_to_text / text_to_speech providers exactly like
 * POST /chat/transcriptions and POST /chat/tts ({api_base}/
 * audio/transcriptions, OpenAICompatibleTtsClient). Keys never leave
 * those calls and never appear in frames or logs.
 *
 * Resource bounds: 16 concurrent live sockets, one utterance/turn at
 * a time per socket, 12 MiB audio buffer and 60 s wall-clock per
 * utterance (over either: explicit error, buffer dropped, a fresh
 * `start` is required), 1 MiB per frame. Disconnect clears timers
 * and buffers and aborts in-flight STT/TTS; the chat run itself is
 * not cancelled (SSE/chat-ws parity, resumable via runs stream).
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

import {
  ProviderSelectionError, loadConfiguredProviders, resolveCapabilityEndpoint,
} from '../../../ai/configured-providers.js';
import {
  OpenAICompatibleTtsClient, TTS_MAX_INPUT_CHARS, TtsError,
  isTtsResponseFormat, type TtsResponseFormat,
} from '../../../ai/tts.js';
import type { V1Context, V1Route } from '../registry.js';
import { sendChatMessage, stopChatSession } from './chat-runs.js';
import {
  depsOf, principalIdOf, rec, storeFor, str, type Rec,
} from './chat-store.js';
import {
  WS_OP_BINARY, WS_OP_TEXT, chatWebSocketHttpHandler, refuseWsUpgrade,
  serveWsConnection, type WsConnection,
} from './chat-ws.js';

/** Empty on purpose; see the module header (chat.ts owns registration). */
export const routes: V1Route[] = [];

export const LIVE_WS_MAX_CONNECTIONS = 16;
export const LIVE_WS_MAX_AUDIO_BYTES = 12 * 1024 * 1024;
export const LIVE_WS_MAX_UTTERANCE_MS = 60_000;
export const LIVE_WS_SILENCE_TIMEOUT_MS = 1_500;
export const LIVE_WS_MAX_FRAME_BYTES = 1024 * 1024;
const AUDIO_CHUNK_BYTES = 128 * 1024;
const MAX_TTS_SEGMENTS = 4;
const MAX_ID_CHARS = 128;

/* ------------------------------------------------------------------ */
/* Speech facades (injection point; production defaults below)         */
/* ------------------------------------------------------------------ */

export interface LiveTranscribeInput {
  audio: Buffer;
  filename: string;
  contentType: string;
  providerId?: string;
  signal: AbortSignal;
}
export interface LiveTranscribeResult {
  text: string;
  providerId?: string;
  model?: string;
}
export interface LiveSynthesizeInput {
  text: string;
  providerId?: string;
  voice?: string;
  format?: TtsResponseFormat;
  signal: AbortSignal;
}
export interface LiveSynthesizeResult {
  audio: Buffer;
  contentType: string;
  format: string;
  providerId?: string;
  model?: string;
  voice?: string;
}

/** Speech failure carrying the wire error code; never fake audio/text. */
export class LiveSpeechError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'LiveSpeechError';
    this.code = code;
    this.status = status;
  }
}

interface LiveDeps {
  liveTranscribe?: (input: LiveTranscribeInput) => Promise<LiveTranscribeResult>;
  liveSynthesize?: (input: LiveSynthesizeInput) => Promise<LiveSynthesizeResult>;
  liveSilenceTimeoutMs?: number;
  liveMaxAudioBytes?: number;
  liveMaxUtteranceMs?: number;
  liveMaxConnections?: number;
  opts?: LiveDeps;
}

function liveDepsOf(ctx: V1Context): LiveDeps {
  const deps = depsOf(ctx) as LiveDeps;
  return { ...deps.opts, ...deps };
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
}

/**
 * Production STT: the configured speech_to_text provider, same wire
 * call as POST /chat/transcriptions. Unconfigured is an explicit
 * stt_not_configured; upstream bodies are never echoed (they can
 * carry request details).
 */
async function defaultTranscribe(
  ctx: V1Context, input: LiveTranscribeInput,
): Promise<LiveTranscribeResult> {
  const deps = depsOf(ctx);
  let endpoint;
  try {
    const store = await loadConfiguredProviders({
      rootDir: deps.rootDir ?? deps.opts?.rootDir ?? process.cwd(),
      dataDir: deps.dataDir ?? deps.opts?.dataDir,
      env: deps.env ?? deps.opts?.env,
    });
    endpoint = resolveCapabilityEndpoint(store, 'speech_to_text', input.providerId);
  } catch (error) {
    if (error instanceof ProviderSelectionError) {
      throw new LiveSpeechError('stt_not_configured', 422, error.message);
    }
    throw error;
  }
  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(input.audio)], { type: input.contentType }),
    input.filename,
  );
  form.append('model', endpoint.model);
  const fetchImpl = deps.fetchImpl ?? deps.opts?.fetchImpl ?? fetch;
  const timeoutMs = endpoint.timeoutMs ?? 60_000;
  try {
    const response = await fetchImpl(`${endpoint.apiBase}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${endpoint.apiKey}` },
      body: form,
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)]),
    });
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      json = undefined;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new LiveSpeechError(
        'stt_upstream_failed', 502,
        `transcription upstream failed: HTTP ${response.status} from ${endpoint.apiBase}/audio/transcriptions`,
      );
    }
    const text = rec(json)['text'];
    if (typeof text !== 'string') {
      throw new LiveSpeechError(
        'stt_upstream_failed', 502,
        'transcription upstream response did not contain text',
      );
    }
    return { text, providerId: endpoint.providerId, model: endpoint.model };
  } catch (error) {
    if (error instanceof LiveSpeechError) throw error;
    if (input.signal.aborted) {
      throw new LiveSpeechError('aborted', 499, 'transcription aborted (socket closed)');
    }
    const name = (error as Error).name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new LiveSpeechError(
        'stt_upstream_timeout', 504,
        `transcription upstream timed out after ${timeoutMs}ms`,
      );
    }
    throw new LiveSpeechError(
      'stt_upstream_failed', 502,
      `transcription upstream failed: ${error instanceof Error ? error.message : 'network error'}`,
    );
  }
}

/** Production TTS: the configured text_to_speech provider via src/ai/tts.ts. */
async function defaultSynthesize(
  ctx: V1Context, input: LiveSynthesizeInput,
): Promise<LiveSynthesizeResult> {
  const deps = depsOf(ctx);
  let endpoint;
  try {
    const store = await loadConfiguredProviders({
      rootDir: deps.rootDir ?? deps.opts?.rootDir ?? process.cwd(),
      dataDir: deps.dataDir ?? deps.opts?.dataDir,
      env: deps.env ?? deps.opts?.env,
    });
    endpoint = resolveCapabilityEndpoint(store, 'text_to_speech', input.providerId);
  } catch (error) {
    if (error instanceof ProviderSelectionError) {
      throw new LiveSpeechError('tts_not_configured', 422, error.message);
    }
    throw error;
  }
  const client = new OpenAICompatibleTtsClient({
    baseUrl: endpoint.apiBase,
    apiKey: endpoint.apiKey,
    model: endpoint.model,
    voice: endpoint.voice,
    timeoutMs: endpoint.timeoutMs ?? 60_000,
    fetchImpl: deps.fetchImpl ?? deps.opts?.fetchImpl ?? fetch,
  });
  try {
    const result = await client.synthesize({
      text: input.text,
      voice: input.voice,
      responseFormat: input.format,
      signal: input.signal,
    });
    return { ...result, providerId: endpoint.providerId };
  } catch (error) {
    if (error instanceof TtsError) {
      throw new LiveSpeechError(error.code, error.status, error.message);
    }
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Audio formats                                                       */
/* ------------------------------------------------------------------ */

interface AudioFormat {
  format: string;
  contentType: string;
  filename: string;
  rawPcm: boolean;
}

const AUDIO_FORMATS: Record<string, AudioFormat> = {
  webm: { format: 'webm', contentType: 'audio/webm', filename: 'live.webm', rawPcm: false },
  ogg: { format: 'ogg', contentType: 'audio/ogg', filename: 'live.ogg', rawPcm: false },
  opus: { format: 'opus', contentType: 'audio/ogg', filename: 'live.ogg', rawPcm: false },
  mp4: { format: 'mp4', contentType: 'audio/mp4', filename: 'live.m4a', rawPcm: false },
  m4a: { format: 'm4a', contentType: 'audio/mp4', filename: 'live.m4a', rawPcm: false },
  wav: { format: 'wav', contentType: 'audio/wav', filename: 'live.wav', rawPcm: false },
  mp3: { format: 'mp3', contentType: 'audio/mpeg', filename: 'live.mp3', rawPcm: false },
  mpeg: { format: 'mp3', contentType: 'audio/mpeg', filename: 'live.mp3', rawPcm: false },
  flac: { format: 'flac', contentType: 'audio/flac', filename: 'live.flac', rawPcm: false },
  // Raw s16le PCM is not a container STT endpoints accept; it is
  // wrapped into WAV at commit time (see wrapPcm16Wav).
  pcm: { format: 'pcm', contentType: 'audio/wav', filename: 'live.wav', rawPcm: true },
};

function formatOf(payload: Rec): AudioFormat | undefined {
  const named = str(payload.format).toLowerCase();
  if (named) return AUDIO_FORMATS[named];
  const mime = str(payload.content_type).toLowerCase().split(';')[0]!.trim();
  if (!mime) return AUDIO_FORMATS['webm'];
  return Object.values(AUDIO_FORMATS).find(
    (f) => !f.rawPcm && f.contentType === mime,
  ) ?? (mime === 'audio/pcm' || mime === 'audio/l16' ? AUDIO_FORMATS['pcm'] : undefined);
}

/** Wrap raw s16le PCM in a canonical 44-byte WAV header. */
function wrapPcm16Wav(pcm: Buffer, sampleRate: number, channels: number): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Split reply text into TTS-sized segments at whitespace when possible. */
function ttsSegments(text: string): string[] | undefined {
  if (text.length <= TTS_MAX_INPUT_CHARS) return [text];
  const segments: string[] = [];
  let rest = text;
  while (rest.length > TTS_MAX_INPUT_CHARS) {
    if (segments.length >= MAX_TTS_SEGMENTS - 1) return undefined;
    let cut = rest.lastIndexOf('\n', TTS_MAX_INPUT_CHARS);
    if (cut < TTS_MAX_INPUT_CHARS / 2) cut = rest.lastIndexOf(' ', TTS_MAX_INPUT_CHARS);
    if (cut < TTS_MAX_INPUT_CHARS / 2) cut = TTS_MAX_INPUT_CHARS;
    segments.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) segments.push(rest);
  return segments.filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Connection handler                                                  */
/* ------------------------------------------------------------------ */

const connections = new Set<object>();

/** Live voice websocket connections (ops/test introspection). */
export function liveWebSocketConnectionCount(): number {
  return connections.size;
}

/** Plain-HTTP hit on the live ws route: explicit 426 (shared wording). */
export const liveWebSocketHttpHandler = chatWebSocketHttpHandler;

interface TurnOptions {
  sessionId: string;
  messageId: string;
  ttsProviderId?: string;
  voice?: string;
  responseFormat?: TtsResponseFormat;
  locale?: string;
  selectedProvider?: string;
  selectedModel?: string;
  flags?: unknown;
}

interface Utterance extends TurnOptions {
  format: AudioFormat;
  sampleRate: number;
  channels: number;
  sttProviderId?: string;
  chunks: Buffer[];
  bytes: number;
  firstChunkAt?: number;
}

function idOf(value: unknown): string | undefined {
  const id = str(value);
  return id && id.length <= MAX_ID_CHARS ? id : undefined;
}

export function handleLiveWebSocket(
  ctx: V1Context,
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
): void {
  const deps = liveDepsOf(ctx);
  const maxConnections = clamp(deps.liveMaxConnections, LIVE_WS_MAX_CONNECTIONS, 1, 64);
  if (connections.size >= maxConnections) {
    refuseWsUpgrade(socket, 503, 'too many live websocket connections');
    return;
  }
  const maxAudioBytes = clamp(deps.liveMaxAudioBytes, LIVE_WS_MAX_AUDIO_BYTES, 1024, 25 * 1024 * 1024);
  const maxUtteranceMs = clamp(deps.liveMaxUtteranceMs, LIVE_WS_MAX_UTTERANCE_MS, 100, 120_000);
  const silenceMs = clamp(deps.liveSilenceTimeoutMs, LIVE_WS_SILENCE_TIMEOUT_MS, 50, 10_000);
  const transcribe = deps.liveTranscribe ?? ((input) => defaultTranscribe(ctx, input));
  const synthesize = deps.liveSynthesize ?? ((input) => defaultSynthesize(ctx, input));

  const marker = {};
  connections.add(marker);
  let conn: WsConnection | undefined;
  let utterance: Utterance | undefined;
  let processing = false;
  let processingMessageId: string | undefined;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

  const send = (frame: Rec): void => {
    conn?.sendJson({ ct: 'live', ...frame });
  };
  const sendError = (
    code: string, message: string,
    ids: { messageId?: string; sessionId?: string; stage?: string } = {},
    end = true,
  ): void => {
    send({
      t: 'error', type: 'error',
      ...(ids.messageId ? { message_id: ids.messageId } : {}),
      ...(ids.sessionId ? { session_id: ids.sessionId } : {}),
      data: { code, message, ...(ids.stage ? { stage: ids.stage } : {}) },
    });
    if (end && ids.messageId) {
      send({
        t: 'end', type: 'end', message_id: ids.messageId,
        ...(ids.sessionId ? { session_id: ids.sessionId } : {}),
        data: { status: 'failed', audio: false },
      });
    }
  };

  function clearTimers(): void {
    if (silenceTimer) clearTimeout(silenceTimer);
    if (deadlineTimer) clearTimeout(deadlineTimer);
    silenceTimer = undefined;
    deadlineTimer = undefined;
  }
  function dropUtterance(): void {
    clearTimers();
    utterance = undefined;
  }

  /** Session must exist and belong to this principal (no existence leak). */
  function sessionOwned(sessionId: string): boolean {
    const session = storeFor(ctx).getSession(sessionId);
    return !!session && session.creator === (principalIdOf(ctx) ?? 'guest');
  }

  function turnOptionsOf(payload: Rec): TurnOptions | { error: string } {
    const sessionId = idOf(payload.session_id);
    if (!sessionId) return { error: 'session_id is required' };
    const responseFormat = payload.response_format ?? payload.tts_format;
    if (responseFormat !== undefined && !isTtsResponseFormat(responseFormat)) {
      return { error: `unsupported tts response_format "${String(responseFormat)}"` };
    }
    return {
      sessionId,
      messageId: idOf(payload.message_id) ?? randomUUID(),
      ttsProviderId: idOf(payload.tts_provider_id),
      voice: idOf(payload.voice),
      responseFormat: responseFormat as TtsResponseFormat | undefined,
      locale: str(payload.locale) || undefined,
      selectedProvider: str(payload.selected_provider) || undefined,
      selectedModel: str(payload.selected_model) || undefined,
      flags: payload.flags,
    };
  }

  /** TTS the completed reply; returns whether any audio was sent. */
  async function speakReply(turn: TurnOptions, text: string): Promise<boolean> {
    const segments = ttsSegments(text);
    if (!segments) {
      sendError(
        'tts_input_too_long',
        `reply exceeds ${MAX_TTS_SEGMENTS * TTS_MAX_INPUT_CHARS} characters; `
        + 'text was delivered but not synthesized',
        { messageId: turn.messageId, sessionId: turn.sessionId, stage: 'tts' },
        false,
      );
      return false;
    }
    let seq = 0;
    let sentAny = false;
    for (let segment = 0; segment < segments.length; segment += 1) {
      let result: LiveSynthesizeResult;
      try {
        result = await synthesize({
          text: segments[segment]!,
          providerId: turn.ttsProviderId,
          voice: turn.voice,
          format: turn.responseFormat,
          signal: conn!.signal,
        });
      } catch (error) {
        if (conn?.closed) return sentAny;
        const code = error instanceof LiveSpeechError ? error.code : 'tts_failed';
        sendError(
          code,
          error instanceof Error ? error.message : 'speech synthesis failed',
          { messageId: turn.messageId, sessionId: turn.sessionId, stage: 'tts' },
          false,
        );
        return sentAny;
      }
      if (!result.audio || result.audio.length === 0) {
        sendError(
          'tts_upstream_empty', 'tts returned empty audio; refusing to fake speech',
          { messageId: turn.messageId, sessionId: turn.sessionId, stage: 'tts' },
          false,
        );
        return sentAny;
      }
      for (let offset = 0; offset < result.audio.length; offset += AUDIO_CHUNK_BYTES) {
        const chunk = result.audio.subarray(offset, offset + AUDIO_CHUNK_BYTES);
        const segmentFinal = offset + AUDIO_CHUNK_BYTES >= result.audio.length;
        send({
          t: 'audio', type: 'audio',
          message_id: turn.messageId, session_id: turn.sessionId,
          data: {
            audio: chunk.toString('base64'),
            seq: seq++,
            segment,
            segment_final: segmentFinal,
            final: segmentFinal && segment === segments.length - 1,
            format: result.format,
            content_type: result.contentType,
            ...(result.providerId ? { provider_id: result.providerId } : {}),
            ...(result.model ? { model: result.model } : {}),
            ...(result.voice ? { voice: result.voice } : {}),
          },
        });
        sentAny = true;
        if (conn?.closed) return sentAny;
      }
    }
    return sentAny;
  }

  /**
   * One chat turn through the formal pipeline (sendChatMessage, the
   * SSE/chat-ws handler), forwarding run events and holding the run's
   * `end` until TTS has been attempted.
   */
  async function runTurn(turn: TurnOptions, message: unknown): Promise<void> {
    let result;
    try {
      result = await sendChatMessage({
        ...ctx,
        body: {
          session_id: turn.sessionId,
          message,
          flags: turn.flags,
          locale: turn.locale,
          selected_provider: turn.selectedProvider,
          selected_model: turn.selectedModel,
        },
        signal: conn!.signal,
      });
    } catch (error) {
      if (!conn?.closed) {
        sendError(
          'chat_run_failed',
          error instanceof Error ? error.message : 'chat run failed',
          { messageId: turn.messageId, sessionId: turn.sessionId, stage: 'chat' },
        );
      }
      return;
    }
    const body = result.body as AsyncIterable<Rec> | undefined;
    if (result.status >= 400 || !body || typeof body[Symbol.asyncIterator] !== 'function') {
      sendError(
        result.status === 404 ? 'session_not_found' : 'chat_request_failed',
        str(rec(result.body).message) || 'chat request failed',
        { messageId: turn.messageId, sessionId: turn.sessionId, stage: 'chat' },
      );
      return;
    }
    let plain = '';
    let complete = '';
    let endEvent: Rec | undefined;
    for await (const event of body) {
      if (conn?.closed) return;
      const type = str(event.type) || 'message';
      if (type === 'plain' && typeof event.data === 'string') plain += event.data;
      if (type === 'complete' && typeof event.data === 'string') complete = event.data;
      if (type === 'end') {
        endEvent = event;
        continue;
      }
      send({ ...event, t: type, message_id: turn.messageId, session_id: turn.sessionId });
    }
    if (conn?.closed) return;
    const endData = rec(endEvent?.data);
    const status = str(endData.status) || (endEvent ? 'completed' : 'failed');
    const replyText = (complete || plain).trim();
    let audio = false;
    if (status === 'completed' && replyText) {
      audio = await speakReply(turn, replyText);
    } else if (status === 'completed' && !replyText) {
      sendError(
        'empty_reply', 'chat run completed without reply text; nothing to synthesize',
        { messageId: turn.messageId, sessionId: turn.sessionId, stage: 'tts' },
        false,
      );
    }
    if (conn?.closed) return;
    send({
      ...(endEvent ?? {}),
      t: 'end', type: 'end',
      message_id: turn.messageId, session_id: turn.sessionId,
      data: { ...endData, status, audio },
    });
  }

  async function processUtterance(done: Utterance): Promise<void> {
    const ids = { messageId: done.messageId, sessionId: done.sessionId };
    let audio: Buffer = Buffer.concat(done.chunks);
    done.chunks = [];
    if (done.format.rawPcm) {
      if (audio.length % 2 !== 0) {
        sendError(
          'invalid_audio', 'raw pcm audio must be s16le (even byte count)',
          { ...ids, stage: 'stt' },
        );
        return;
      }
      audio = wrapPcm16Wav(audio, done.sampleRate, done.channels);
    }
    let transcript: LiveTranscribeResult;
    try {
      transcript = await transcribe({
        audio,
        filename: done.format.filename,
        contentType: done.format.contentType,
        providerId: done.sttProviderId,
        signal: conn!.signal,
      });
    } catch (error) {
      if (conn?.closed) return;
      sendError(
        error instanceof LiveSpeechError ? error.code : 'stt_failed',
        error instanceof Error ? error.message : 'transcription failed',
        { ...ids, stage: 'stt' },
      );
      return;
    }
    if (conn?.closed) return;
    const text = typeof transcript.text === 'string' ? transcript.text.trim() : '';
    if (!text) {
      sendError(
        'empty_transcript', 'transcription returned no text; nothing was sent to chat',
        { ...ids, stage: 'stt' },
      );
      return;
    }
    send({
      t: 'transcript', type: 'transcript',
      message_id: done.messageId, session_id: done.sessionId,
      data: {
        text,
        ...(transcript.providerId ? { provider_id: transcript.providerId } : {}),
        ...(transcript.model ? { model: transcript.model } : {}),
      },
    });
    await runTurn(done, [{ type: 'plain', text }]);
  }

  function commitUtterance(): void {
    const done = utterance;
    if (!done || processing) return;
    dropUtterance();
    if (done.bytes === 0) {
      sendError(
        'empty_audio', 'utterance contained no audio chunks',
        { messageId: done.messageId, sessionId: done.sessionId, stage: 'stt' },
      );
      return;
    }
    processing = true;
    processingMessageId = done.messageId;
    void processUtterance(done)
      .catch(() => { /* processUtterance reports its own errors as frames */ })
      .finally(() => {
        processing = false;
        processingMessageId = undefined;
      });
  }

  function rejectUtterance(code: string, message: string): void {
    const done = utterance;
    dropUtterance();
    if (done) {
      sendError(code, message, {
        messageId: done.messageId, sessionId: done.sessionId, stage: 'stt',
      });
    }
  }

  function appendAudio(chunk: Buffer): void {
    if (!utterance) {
      sendError(
        'live_not_started',
        processing
          ? 'a live turn is already processing on this socket'
          : 'send a start frame before audio chunks',
        {}, false,
      );
      return;
    }
    if (chunk.length === 0) return;
    const now = Date.now();
    if (utterance.firstChunkAt === undefined) {
      utterance.firstChunkAt = now;
      deadlineTimer = setTimeout(() => {
        rejectUtterance(
          'utterance_too_long',
          `utterance exceeded ${maxUtteranceMs}ms; audio discarded, send a new start frame`,
        );
      }, maxUtteranceMs);
      deadlineTimer.unref?.();
    } else if (now - utterance.firstChunkAt > maxUtteranceMs) {
      rejectUtterance(
        'utterance_too_long',
        `utterance exceeded ${maxUtteranceMs}ms; audio discarded, send a new start frame`,
      );
      return;
    }
    if (utterance.bytes + chunk.length > maxAudioBytes) {
      rejectUtterance(
        'audio_too_large',
        `utterance exceeded ${maxAudioBytes} audio bytes; audio discarded, send a new start frame`,
      );
      return;
    }
    utterance.chunks.push(chunk);
    utterance.bytes += chunk.length;
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = setTimeout(commitUtterance, silenceMs);
    silenceTimer.unref?.();
  }

  function handleStart(payload: Rec): void {
    const turn = turnOptionsOf(payload);
    if ('error' in turn) {
      const messageId = idOf(payload.message_id);
      sendError('invalid_start', turn.error, { messageId }, !!messageId);
      return;
    }
    const ids = { messageId: turn.messageId, sessionId: turn.sessionId };
    if (utterance || processing) {
      // No end frame when the id is the active turn's own: it would
      // finish that turn in the client (chat-ws duplicate rule).
      const ownTurn = utterance?.messageId === turn.messageId
        || processingMessageId === turn.messageId;
      sendError(
        'live_busy', 'a live utterance/turn is already active on this socket',
        ids, !ownTurn,
      );
      return;
    }
    const format = formatOf(payload);
    if (!format) {
      sendError(
        'unsupported_audio_format',
        `unsupported audio format "${str(payload.format) || str(payload.content_type)}" `
        + `(supported: ${Object.keys(AUDIO_FORMATS).join(', ')})`,
        ids,
      );
      return;
    }
    const sampleRate = payload.sample_rate === undefined ? 16_000 : Number(payload.sample_rate);
    const channels = payload.channels === undefined ? 1 : Number(payload.channels);
    if (!Number.isInteger(sampleRate) || sampleRate < 8_000 || sampleRate > 48_000
      || (channels !== 1 && channels !== 2)) {
      sendError(
        'invalid_audio_params',
        'sample_rate must be an integer 8000-48000 and channels 1 or 2', ids,
      );
      return;
    }
    if (!sessionOwned(turn.sessionId)) {
      sendError('session_not_found', 'session not found', ids);
      return;
    }
    utterance = {
      ...turn, format, sampleRate, channels,
      sttProviderId: idOf(payload.stt_provider_id),
      chunks: [], bytes: 0,
    };
    send({
      t: 'ready', type: 'ready',
      message_id: turn.messageId, session_id: turn.sessionId,
      data: {
        format: format.format,
        content_type: format.contentType,
        max_audio_bytes: maxAudioBytes,
        max_utterance_ms: maxUtteranceMs,
        silence_timeout_ms: silenceMs,
        max_frame_bytes: LIVE_WS_MAX_FRAME_BYTES,
      },
    });
  }

  async function handleText(payload: Rec): Promise<void> {
    const turn = turnOptionsOf(payload);
    if ('error' in turn) {
      const messageId = idOf(payload.message_id);
      sendError('invalid_text', turn.error, { messageId }, !!messageId);
      return;
    }
    const ids = { messageId: turn.messageId, sessionId: turn.sessionId };
    if (utterance || processing) {
      const ownTurn = utterance?.messageId === turn.messageId
        || processingMessageId === turn.messageId;
      sendError(
        'live_busy', 'a live utterance/turn is already active on this socket',
        ids, !ownTurn,
      );
      return;
    }
    const text = str(payload.text);
    const message = Array.isArray(payload.message)
      ? payload.message
      : text ? [{ type: 'plain', text }] : undefined;
    if (!message) {
      sendError('invalid_text', 'text (or message parts) is required', ids);
      return;
    }
    if (!sessionOwned(turn.sessionId)) {
      sendError('session_not_found', 'session not found', ids);
      return;
    }
    processing = true;
    processingMessageId = turn.messageId;
    try {
      await runTurn(turn, message);
    } finally {
      processing = false;
      processingMessageId = undefined;
    }
  }

  async function handlePayload(payload: Rec): Promise<void> {
    const channel = str(payload.ct);
    const kind = str(payload.t) || str(payload.type);
    const messageId = idOf(payload.message_id);
    const sessionId = idOf(payload.session_id);
    if (channel && channel !== 'live') {
      sendError(
        'unsupported_channel',
        channel === 'chat'
          ? 'chat frames belong on /api/v1/chat/ws or /api/v1/unified-chat/ws'
          : `unsupported websocket channel: ${channel}`,
        { messageId, sessionId }, !!messageId,
      );
      return;
    }
    switch (kind) {
      case 'ping':
        send({ t: 'pong', type: 'pong', ...(messageId ? { message_id: messageId } : {}) });
        return;
      case 'start':
        handleStart(payload);
        return;
      case 'audio': {
        const encoded = typeof payload.data === 'string' ? payload.data
          : typeof payload.audio === 'string' ? payload.audio : '';
        if (!encoded || encoded.length % 4 !== 0
          || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
          if (utterance) {
            rejectUtterance(
              'invalid_audio', 'audio chunk is not valid base64; utterance discarded',
            );
          } else {
            sendError('invalid_audio', 'audio chunk is not valid base64', {}, false);
          }
          return;
        }
        appendAudio(Buffer.from(encoded, 'base64'));
        return;
      }
      case 'end':
      case 'commit':
      case 'stop_audio':
        if (!utterance) {
          sendError(
            'live_not_started', 'no collecting utterance to commit',
            { messageId, sessionId }, false,
          );
          return;
        }
        commitUtterance();
        return;
      case 'cancel': {
        const done = utterance;
        dropUtterance();
        send({
          t: 'cancelled', type: 'cancelled',
          ...(done ? { message_id: done.messageId, session_id: done.sessionId } : {}),
          data: { discarded_bytes: done?.bytes ?? 0 },
        });
        return;
      }
      case 'text':
      case 'send':
        await handleText(payload);
        return;
      case 'stop': {
        if (!sessionId) {
          sendError('session_required', 'session_id is required to stop a run',
            { messageId }, false);
          return;
        }
        if (utterance?.sessionId === sessionId) dropUtterance();
        const result = await stopChatSession({
          ...ctx,
          params: { session_id: sessionId },
          body: {},
          signal: conn?.signal ?? ctx.signal,
        });
        if (result.status >= 400) {
          sendError('session_not_found',
            str(rec(result.body).message) || 'session not found',
            { messageId, sessionId }, false);
          return;
        }
        send({
          t: 'stop_result', type: 'stop_result',
          ...(messageId ? { message_id: messageId } : {}),
          session_id: sessionId,
          data: rec(result.body).data ?? {},
        });
        return;
      }
      default:
        sendError(
          'unsupported_frame', `unsupported live websocket frame type: ${kind || '(none)'}`,
          { messageId, sessionId }, !!messageId,
        );
    }
  }

  function handleMessage(opcode: number, payload: Buffer, connection: WsConnection): void {
    conn = connection;
    if (opcode === WS_OP_BINARY) {
      appendAudio(payload);
      return;
    }
    if (opcode !== WS_OP_TEXT) return;
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
    } catch {
      connection.closeWith(1007, 'text frame is not valid UTF-8');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      sendError('invalid_json', 'websocket frame is not valid JSON', {}, false);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendError('invalid_frame', 'websocket frame must be a JSON object', {}, false);
      return;
    }
    void handlePayload(parsed as Rec).catch(() => {
      /* handlers report their own errors as frames */
    });
  }

  conn = serveWsConnection(ctx, req, socket, head, {
    maxMessageBytes: LIVE_WS_MAX_FRAME_BYTES,
    // Audio replies are chunked, but a slow reader may legitimately
    // have several MiB queued; past this the socket is not reading.
    maxBufferedBytes: 16 * 1024 * 1024,
    onMessage: handleMessage,
    onClose: () => {
      connections.delete(marker);
      dropUtterance();
    },
  });
  if (!conn) {
    connections.delete(marker);
    return;
  }
  send({
    t: 'connected', type: 'connected',
    data: {
      protocol: 'live-chat/1',
      max_audio_bytes: maxAudioBytes,
      max_utterance_ms: maxUtteranceMs,
      silence_timeout_ms: silenceMs,
      max_frame_bytes: LIVE_WS_MAX_FRAME_BYTES,
      formats: Object.keys(AUDIO_FORMATS),
    },
  });
}
