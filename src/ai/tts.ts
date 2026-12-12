/**
 * OpenAI-compatible text-to-speech client (`POST {baseUrl}/audio/speech`).
 *
 * Mirrors the rerank/STT style: the caller resolves baseUrl/apiKey/model
 * from the configured providers store (env-placeholder secrets only, never
 * logged or returned), this client owns the wire call, input limits,
 * timeout and truthful error reporting. It never fabricates audio: an
 * upstream failure, a non-audio payload or an empty body is an error.
 */

import type { Logger } from '../core/logger.js';

/** OpenAI speech input cap; longer text is rejected before any call. */
export const TTS_MAX_INPUT_CHARS = 4096;
/** Hard cap on synthesized audio kept in memory / handed to files store. */
export const TTS_MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const TTS_DEFAULT_VOICE = 'alloy';
export const TTS_DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Response formats this delivery surface accepts. `pcm` is deliberately
 * excluded: the files domain has no raw-PCM type, so storing it would
 * mislabel the bytes. Every format here maps to a files-store extension.
 */
export const TTS_RESPONSE_FORMATS = ['mp3', 'opus', 'aac', 'flac', 'wav'] as const;
export type TtsResponseFormat = (typeof TTS_RESPONSE_FORMATS)[number];

export const TTS_CONTENT_TYPES: Record<TtsResponseFormat, string> = {
  mp3: 'audio/mpeg',
  opus: 'audio/opus',
  aac: 'audio/aac',
  flac: 'audio/flac',
  wav: 'audio/wav',
};

export function isTtsResponseFormat(value: unknown): value is TtsResponseFormat {
  return typeof value === 'string'
    && (TTS_RESPONSE_FORMATS as readonly string[]).includes(value);
}

export interface TtsConfig {
  baseUrl: string;
  /** Resolved secret, internal only: never log or return it. */
  apiKey?: string;
  model: string;
  /** Configured default voice; per-request voice wins. */
  voice?: string;
  timeoutMs?: number;
  /** Injectable fetch (tests); defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export interface TtsRequest {
  text: string;
  voice?: string;
  responseFormat?: TtsResponseFormat;
  /** OpenAI speed range 0.25-4.0. */
  speed?: number;
  /** Optional style instructions (gpt-4o-mini-tts style models). */
  instructions?: string;
  signal?: AbortSignal;
}

export interface TtsResult {
  audio: Buffer;
  contentType: string;
  format: TtsResponseFormat;
  voice: string;
  model: string;
}

/** TTS failure with the HTTP status the delivery route should report. */
export class TtsError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'TtsError';
    this.status = status;
    this.code = code;
  }
}

export class OpenAICompatibleTtsClient {
  readonly name = 'openai-compatible-tts';
  readonly #config: TtsConfig;
  readonly #logger?: Logger;

  constructor(config: TtsConfig, logger?: Logger) {
    this.#config = config;
    this.#logger = logger?.child({ component: 'tts', model: config.model });
  }

  async synthesize(request: TtsRequest): Promise<TtsResult> {
    const text = typeof request.text === 'string' ? request.text : '';
    if (!text.trim()) {
      throw new TtsError(400, 'tts_input_required', 'tts text is required');
    }
    if (text.length > TTS_MAX_INPUT_CHARS) {
      throw new TtsError(
        413,
        'tts_input_too_long',
        `tts text exceeds ${TTS_MAX_INPUT_CHARS} characters (got ${text.length}); split it into shorter segments`,
      );
    }
    const format = request.responseFormat ?? 'mp3';
    if (!isTtsResponseFormat(format)) {
      throw new TtsError(
        400,
        'tts_format_unsupported',
        `unsupported tts response_format "${String(format)}" (supported: ${TTS_RESPONSE_FORMATS.join(', ')})`,
      );
    }
    if (request.speed !== undefined
      && (typeof request.speed !== 'number' || !Number.isFinite(request.speed)
        || request.speed < 0.25 || request.speed > 4)) {
      throw new TtsError(400, 'tts_speed_invalid', 'tts speed must be a number between 0.25 and 4');
    }
    const voice = request.voice?.trim() || this.#config.voice?.trim() || TTS_DEFAULT_VOICE;
    const baseUrl = this.#config.baseUrl.replace(/\/+$/, '');
    const fetchImpl = this.#config.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timeoutMs = this.#config.timeoutMs ?? TTS_DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = request.signal
      ? AbortSignal.any([controller.signal, request.signal])
      : controller.signal;
    try {
      const response = await fetchImpl(`${baseUrl}/audio/speech`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'audio/*',
          ...(this.#config.apiKey ? { authorization: `Bearer ${this.#config.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.#config.model,
          input: text,
          voice,
          response_format: format,
          ...(request.speed !== undefined ? { speed: request.speed } : {}),
          ...(request.instructions?.trim() ? { instructions: request.instructions.trim() } : {}),
        }),
        signal,
      });
      if (response.status < 200 || response.status >= 300) {
        // Status only: upstream bodies can echo request details and must
        // never carry the key back into logs/responses.
        throw new TtsError(
          502,
          'tts_upstream_failed',
          `tts upstream failed: HTTP ${response.status} from ${baseUrl}/audio/speech`,
        );
      }
      const upstreamType = (response.headers.get('content-type') ?? '')
        .split(';')[0]!.trim().toLowerCase();
      if (upstreamType && !upstreamType.startsWith('audio/')
        && upstreamType !== 'application/octet-stream') {
        throw new TtsError(
          502,
          'tts_upstream_not_audio',
          `tts upstream returned non-audio content-type "${upstreamType}"; refusing to store it as speech`,
        );
      }
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > TTS_MAX_AUDIO_BYTES) {
        throw new TtsError(
          502,
          'tts_audio_too_large',
          `tts upstream audio exceeds ${TTS_MAX_AUDIO_BYTES} bytes`,
        );
      }
      const audio = Buffer.from(await response.arrayBuffer());
      if (audio.length === 0) {
        throw new TtsError(502, 'tts_upstream_empty', 'tts upstream returned empty audio');
      }
      if (audio.length > TTS_MAX_AUDIO_BYTES) {
        throw new TtsError(
          502,
          'tts_audio_too_large',
          `tts upstream audio exceeds ${TTS_MAX_AUDIO_BYTES} bytes`,
        );
      }
      return {
        audio,
        contentType: upstreamType.startsWith('audio/') ? upstreamType : TTS_CONTENT_TYPES[format],
        format,
        voice,
        model: this.#config.model,
      };
    } catch (error) {
      if (error instanceof TtsError) throw error;
      if ((error as Error).name === 'AbortError') {
        if (request.signal?.aborted) {
          throw new TtsError(499, 'tts_aborted', 'tts request aborted by caller');
        }
        throw new TtsError(504, 'tts_upstream_timeout', `tts upstream timed out after ${timeoutMs}ms`);
      }
      this.#logger?.debug({ err: error }, 'tts request failed');
      throw new TtsError(
        502,
        'tts_upstream_failed',
        `tts upstream failed: ${error instanceof Error ? error.message : 'network error'}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
