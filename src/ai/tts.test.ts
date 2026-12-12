import { describe, expect, it, vi } from 'vitest';
import {
  OpenAICompatibleTtsClient, TTS_MAX_INPUT_CHARS, TtsError,
} from './tts.js';

type Rec = Record<string, any>;

function client(fetchImpl: unknown, overrides: Rec = {}): OpenAICompatibleTtsClient {
  return new OpenAICompatibleTtsClient({
    baseUrl: 'https://tts.example.test/v1/',
    apiKey: 'tts-secret',
    model: 'tts-1',
    voice: 'nova',
    timeoutMs: 1000,
    fetchImpl: fetchImpl as typeof fetch,
    ...overrides,
  });
}

const audioResponse = (bytes = 'fake-mp3-bytes', contentType = 'audio/mpeg') => ({
  status: 200,
  headers: new Headers({ 'content-type': contentType }),
  arrayBuffer: async () => new TextEncoder().encode(bytes).buffer,
});

describe('OpenAICompatibleTtsClient', () => {
  it('synthesizes via /audio/speech with configured voice and returns audio bytes', async () => {
    const calls: Rec[] = [];
    const fetchImpl = vi.fn(async (url: string, init: Rec) => {
      calls.push({ url, init });
      return audioResponse();
    });
    const result = await client(fetchImpl).synthesize({ text: '你好世界' });
    expect(result.audio.toString()).toBe('fake-mp3-bytes');
    expect(result).toMatchObject({ contentType: 'audio/mpeg', format: 'mp3', voice: 'nova', model: 'tts-1' });
    expect(calls[0]!.url).toBe('https://tts.example.test/v1/audio/speech');
    expect(calls[0]!.init.headers.authorization).toBe('Bearer tts-secret');
    expect(JSON.parse(calls[0]!.init.body)).toEqual({
      model: 'tts-1', input: '你好世界', voice: 'nova', response_format: 'mp3',
    });
  });

  it('per-request voice/format/speed win; default voice falls back to alloy', async () => {
    const calls: Rec[] = [];
    const fetchImpl = vi.fn(async (url: string, init: Rec) => {
      calls.push({ url, init });
      return audioResponse('wav-bytes', 'audio/wav');
    });
    const result = await client(fetchImpl, { voice: undefined })
      .synthesize({ text: 'hi', responseFormat: 'wav', speed: 1.25 });
    expect(result.voice).toBe('alloy');
    expect(JSON.parse(calls[0]!.init.body)).toMatchObject({
      voice: 'alloy', response_format: 'wav', speed: 1.25,
    });
  });

  it('rejects empty and over-long text before any network call', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('must not be called'); });
    await expect(client(fetchImpl).synthesize({ text: '  ' }))
      .rejects.toMatchObject({ status: 400, code: 'tts_input_required' });
    await expect(client(fetchImpl).synthesize({ text: 'x'.repeat(TTS_MAX_INPUT_CHARS + 1) }))
      .rejects.toMatchObject({ status: 413, code: 'tts_input_too_long' });
    await expect(client(fetchImpl).synthesize({ text: 'hi', speed: 9 }))
      .rejects.toMatchObject({ status: 400, code: 'tts_speed_invalid' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('upstream HTTP failure is a 502 without leaking the key or body', async () => {
    const fetchImpl = vi.fn(async () => ({
      status: 401,
      headers: new Headers({ 'content-type': 'application/json' }),
      arrayBuffer: async () => new TextEncoder().encode('{"error":"bad key tts-secret"}').buffer,
    }));
    const error = await client(fetchImpl).synthesize({ text: 'hi' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TtsError);
    expect(error).toMatchObject({ status: 502, code: 'tts_upstream_failed' });
    expect((error as Error).message).toContain('HTTP 401');
    expect((error as Error).message).not.toContain('tts-secret');
  });

  it('non-audio and empty upstream payloads are refused, never stored as speech', async () => {
    const jsonFetch = vi.fn(async () => audioResponse('{"error":1}', 'application/json'));
    await expect(client(jsonFetch).synthesize({ text: 'hi' }))
      .rejects.toMatchObject({ status: 502, code: 'tts_upstream_not_audio' });
    const emptyFetch = vi.fn(async () => audioResponse(''));
    await expect(client(emptyFetch).synthesize({ text: 'hi' }))
      .rejects.toMatchObject({ status: 502, code: 'tts_upstream_empty' });
  });

  it('timeout is a 504', async () => {
    const fetchImpl = vi.fn((_url: string, init: Rec) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }));
    await expect(client(fetchImpl, { timeoutMs: 10 }).synthesize({ text: 'hi' }))
      .rejects.toMatchObject({ status: 504, code: 'tts_upstream_timeout' });
  });
});
