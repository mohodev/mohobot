/**
 * Unit tests for the duck provider. Every test injects a fake fetch and a
 * fake challenge solver - nothing touches the network or jsdom.
 *
 *   npx vitest run --config plugins/duck-provider/vitest.config.ts
 */

import { describe, expect, it, vi } from 'vitest';

import { AIError } from '../../src/ai/types.js';
import { AIConfigSchema } from '../../src/config/schema.js';
import { createNullLogger } from '../../src/core/logger.js';
import { createRegistries } from '../../src/core/registries.js';
import type { ChatMessage } from '../../src/core/types.js';
import type { PluginContext } from '../../src/plugins/types.js';
import plugin from './index.js';
import {
  DUCK_DEFAULT_MODEL,
  DUCK_DEFAULT_USER_AGENT,
  DuckProvider,
  extractDuckDelta,
  resolveDuckSettings,
  toDuckMessages,
  type DuckSettings,
} from './provider.js';

function settings(overrides: Partial<DuckSettings> = {}): DuckSettings {
  return {
    baseUrl: 'https://duck.ai',
    model: DUCK_DEFAULT_MODEL,
    timeoutMs: 5000,
    stream: true,
    userAgent: DUCK_DEFAULT_USER_AGENT,
    maxChallengeAttempts: 6,
    maxChars: 16000,
    ...overrides,
  };
}

const HOME_HTML =
  '<html data-version-tag="serp_test_ET" data-version-sha="abc123"><head><title>Duck.ai</title></head></html>';

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function okSse(text = 'pong'): Response {
  return sseResponse([
    'data: [PING]\n\n',
    `data: ${JSON.stringify({ role: 'assistant', message: text.slice(0, 2) })}\n\n`,
    `data: ${JSON.stringify({ role: 'assistant', type: 'reasoning', message: 'thinking…' })}\n\n`,
    `data: ${JSON.stringify({ role: 'assistant', message: text.slice(2) })}\n\n`,
    'data: [CHAT_TITLE:{"title":"x"}]\n\n',
    'data: [DONE]\n\n',
  ]);
}

interface RecordedCall {
  url: string;
  init?: RequestInit;
}

/** Routes homepage/status/chat; chat responses are consumed in order. */
function duckFetch(chatResponses: Response[]): {
  fetchImpl: typeof fetch;
  calls: RecordedCall[];
  count: (part: string) => number;
} {
  const calls: RecordedCall[] = [];
  let chatIndex = 0;
  const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith('/duckchat/v1/status')) {
      return new Response('{"status":"0"}', {
        status: 200,
        headers: { 'x-vqd-hash-1': Buffer.from('challenge-js').toString('base64') },
      });
    }
    if (url.endsWith('/duckchat/v1/chat')) {
      const res = chatResponses[Math.min(chatIndex, chatResponses.length - 1)];
      chatIndex += 1;
      if (!res) throw new Error('no queued chat response');
      return res;
    }
    return new Response(HOME_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
  });
  return {
    fetchImpl: fetchImpl as unknown as typeof fetch,
    calls,
    count: (part) => calls.filter((c) => c.url.includes(part)).length,
  };
}

function makeProvider(
  chatResponses: Response[],
  overrides: Partial<DuckSettings> = {},
): { provider: DuckProvider; net: ReturnType<typeof duckFetch>; solverCtx: unknown[] } {
  const net = duckFetch(chatResponses);
  const solverCtx: unknown[] = [];
  const provider = new DuckProvider(settings(overrides), {
    logger: createNullLogger(),
    fetchImpl: net.fetchImpl,
    solveChallengeImpl: async (_challenge, ctx) => {
      solverCtx.push(ctx);
      return 'solved-header-value';
    },
  });
  return { provider, net, solverCtx };
}

const messages: ChatMessage[] = [{ role: 'user', content: 'Reply with exactly: pong' }];

async function captureError(promise: Promise<unknown>): Promise<AIError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AIError);
    return error as AIError;
  }
  throw new Error('expected chat() to throw');
}

describe('duck provider chat', () => {
  it('streams SSE deltas, skips ping/title/reasoning frames, resolves full text', async () => {
    const { provider, net, solverCtx } = makeProvider([okSse('pong')]);
    const deltas: string[] = [];
    const res = await provider.chat(messages, {
      stream: true,
      onDelta: (d) => deltas.push(d),
    });
    expect(res.content).toBe('pong');
    expect(res.model).toBe(DUCK_DEFAULT_MODEL);
    expect(res.finishReason).toBe('stop');
    expect(deltas).toEqual(['po', 'ng']);
    expect(solverCtx[0]).toMatchObject({ userAgent: DUCK_DEFAULT_USER_AGENT });

    const chatCall = net.calls.find((c) => c.url.endsWith('/duckchat/v1/chat'));
    const headers = chatCall?.init?.headers as Record<string, string>;
    expect(headers['X-Vqd-Hash-1']).toBe('solved-header-value');
    expect(headers['User-Agent']).toBe(DUCK_DEFAULT_USER_AGENT);
    expect(headers['Origin']).toBe('https://duck.ai');
    expect(headers['x-fe-version']).toBe('serp_test_ET-abc123');
    const signals = JSON.parse(Buffer.from(headers['x-fe-signals']!, 'base64').toString());
    expect(signals).toMatchObject({ start: 0, end: 1500 });
    const body = JSON.parse(String(chatCall?.init?.body));
    expect(body).toMatchObject({
      model: DUCK_DEFAULT_MODEL,
      canUseTools: false,
      reasoningEffort: 'none',
      canUseApproxLocation: null,
      canDelegateImageGeneration: null,
      canShowGreeting: false,
    });
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Reply with exactly: pong' }] },
    ]);
  });

  it('non-streaming still resolves the full SSE text without onDelta', async () => {
    const { provider } = makeProvider([okSse('hello')]);
    const res = await provider.chat(messages, { stream: false });
    expect(res.content).toBe('hello');
  });

  it('uses reasoningEffort low for gpt-oss', async () => {
    const { provider, net } = makeProvider([okSse('ok')], { model: 'tinfoil/gpt-oss-120b' });
    await provider.chat(messages);
    const body = JSON.parse(String(net.calls.find((c) => c.url.endsWith('/chat'))?.init?.body));
    expect(body.reasoningEffort).toBe('low');
  });

  it('418 ERR_CHALLENGE re-fetches a fresh challenge and retries', async () => {
    const challenge418 = new Response(
      JSON.stringify({ action: 'error', status: 418, type: 'ERR_CHALLENGE' }),
      { status: 418, headers: { 'content-type': 'application/json' } },
    );
    const { provider, net } = makeProvider([challenge418, okSse('pong')]);
    const res = await provider.chat(messages);
    expect(res.content).toBe('pong');
    expect(net.count('/duckchat/v1/status')).toBe(2);
    expect(net.count('/duckchat/v1/chat')).toBe(2);
  });

  it('418 exhaustion throws AIError after the attempt cap', async () => {
    const mk418 = () =>
      new Response(JSON.stringify({ status: 418, type: 'ERR_CHALLENGE' }), { status: 418 });
    const { provider, net } = makeProvider([mk418(), mk418(), mk418()], {
      maxChallengeAttempts: 3,
    });
    const err = await captureError(provider.chat(messages));
    expect(err.kind).toBe('auth');
    expect(err.status).toBe(418);
    expect(err.attempts).toBe(3);
    expect(net.count('/duckchat/v1/chat')).toBe(3);
  });

  it('418 ERR_BN_LIMIT maps to rate_limit', async () => {
    const bn = new Response(JSON.stringify({ status: 418, type: 'ERR_BN_LIMIT' }), { status: 418 });
    const { provider } = makeProvider([bn], { maxChallengeAttempts: 1 });
    const err = await captureError(provider.chat(messages));
    expect(err.kind).toBe('rate_limit');
    expect(err.message).toContain('ERR_BN_LIMIT');
  });

  it('429 ERR_RATE_LIMIT maps to rate_limit without blind retry', async () => {
    const limited = new Response(JSON.stringify({ status: 429, type: 'ERR_RATE_LIMIT' }), {
      status: 429,
    });
    const { provider, net } = makeProvider([limited, okSse('pong')]);
    const err = await captureError(provider.chat(messages));
    expect(err.kind).toBe('rate_limit');
    expect(err.status).toBe(429);
    expect(net.count('/duckchat/v1/chat')).toBe(1);
  });

  it('404 maps to bad_request and lists models', async () => {
    const notFound = new Response(JSON.stringify({ status: 404, type: 'ERR_MODEL' }), {
      status: 404,
    });
    const { provider } = makeProvider([notFound]);
    const err = await captureError(provider.chat(messages));
    expect(err.kind).toBe('bad_request');
    expect(err.message).toContain('gpt-6-luna');
  });

  it('unknown model is rejected before any network call', async () => {
    const { provider, net } = makeProvider([okSse()], { model: 'gpt-4o' });
    const err = await captureError(provider.chat(messages));
    expect(err.kind).toBe('bad_request');
    expect(err.message).toContain('claude-haiku-5-5');
    expect(net.calls).toHaveLength(0);
  });

  it('health reports reachable + challenge without chatting', async () => {
    const { provider, net } = makeProvider([]);
    const health = await provider.health();
    expect(health.ok).toBe(true);
    expect(health.detail).toContain('keyless');
    expect(net.count('/duckchat/v1/chat')).toBe(0);
  });
});

describe('toDuckMessages', () => {
  it('folds system into the first user message and shapes assistant parts', () => {
    const { messages: wire, truncated } = toDuckMessages([
      { role: 'system', content: 'You are Moa.' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'again' },
    ]);
    expect(truncated).toBe(false);
    expect(wire).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'You are Moa.\n\nhi' }] },
      { role: 'assistant', content: '', parts: [{ type: 'text', text: 'hello' }] },
      { role: 'user', content: [{ type: 'text', text: 'again' }] },
    ]);
  });

  it('system-only becomes a standalone first user message', () => {
    const { messages: wire } = toDuckMessages([{ role: 'system', content: 'Be brief.' }]);
    expect(wire).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Be brief.' }] }]);
  });

  it('truncates earliest history over the char cap and notes it', () => {
    const long = 'x'.repeat(9000);
    const { messages: wire, truncated } = toDuckMessages(
      [
        { role: 'user', content: long },
        { role: 'assistant', content: long },
        { role: 'user', content: 'latest question' },
      ],
      16000,
    );
    expect(truncated).toBe(true);
    expect(wire).toHaveLength(2);
    const first = wire[0]!;
    expect(first.role).toBe('user');
    if (first.role === 'user') expect(first.content[0]!.text).toContain('truncated');
    expect(JSON.stringify(wire)).toContain('latest question');
  });
});

describe('extractDuckDelta', () => {
  it('skips sentinel and non-assistant frames', () => {
    expect(extractDuckDelta('[DONE]')).toBeUndefined();
    expect(extractDuckDelta('[PING]')).toBeUndefined();
    expect(extractDuckDelta('[CHAT_TITLE:{"title":"x"}]')).toBeUndefined();
    expect(extractDuckDelta('not json')).toBeUndefined();
    expect(extractDuckDelta(JSON.stringify({ role: 'user', message: 'hi' }))).toBeUndefined();
    expect(
      extractDuckDelta(JSON.stringify({ role: 'assistant', type: 'ui', message: 'x' })),
    ).toBeUndefined();
    expect(extractDuckDelta(JSON.stringify({ role: 'assistant', message: 'yo' }))).toBe('yo');
  });
});

describe('resolveDuckSettings', () => {
  const pluginConfig = { defaultModel: 'gpt-6-luna', timeoutMs: 90000 };

  it('ai.options wins over ai.model wins over plugin default', () => {
    const base = AIConfigSchema.parse({ provider: 'duck', model: 'claude-haiku-5-5' });
    expect(resolveDuckSettings(base, pluginConfig).model).toBe('claude-haiku-5-5');
    const withOptions = AIConfigSchema.parse({
      provider: 'duck',
      model: 'claude-haiku-5-5',
      options: { model: 'mistral-small-2603' },
    });
    expect(resolveDuckSettings(withOptions, pluginConfig).model).toBe('mistral-small-2603');
  });

  it('framework sentinel model gpt-4o-mini falls through to plugin default', () => {
    const cfg = AIConfigSchema.parse({ provider: 'duck' });
    expect(cfg.model).toBe('gpt-4o-mini');
    expect(resolveDuckSettings(cfg, pluginConfig).model).toBe('gpt-6-luna');
    expect(resolveDuckSettings(undefined, {}).model).toBe(DUCK_DEFAULT_MODEL);
  });
});

describe('plugin registration', () => {
  it('registers duck with needsKey false so keyless bots do not degrade to mock', async () => {
    const registries = createRegistries();
    const ctx = {
      pluginId: 'duck-provider',
      logger: createNullLogger(),
      config: { defaultModel: DUCK_DEFAULT_MODEL },
      botConfig: { ai: { apiKey: '' } },
      registry: registries,
    } as unknown as PluginContext;

    await plugin.onLoad?.(ctx);

    expect(registries.providers.has('duck')).toBe(true);
    const cfg = AIConfigSchema.parse({ provider: 'duck', apiKey: '' });
    expect(registries.providers.needsKey('duck', cfg)).toBe(false);
    const factory = registries.providers.require('duck');
    const provider = factory(cfg, { logger: createNullLogger() });
    expect(provider.name).toBe('duck');
    expect(provider.model).toBe(DUCK_DEFAULT_MODEL);
    await plugin.onUnload?.(ctx);
  });
});

describe('duckduckgo search', () => {
  const HTML_SAMPLE = [
    '<div class="result results_links">',
    '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=x">Example &amp; Title</a>',
    '<a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">First <b>snippet</b> text</a>',
    '</div>',
    '<div class="result results_links">',
    '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fb&amp;rut=y">Second</a>',
    '<a class="result__snippet" href="#">Second snippet</a>',
    '</div>',
  ].join('\n');
  const LITE_SAMPLE = [
    "<a rel=\"nofollow\" href=\"//duckduckgo.com/l/?uddg=https%3A%2F%2Flite.example%2Fc&amp;rut=z\" class='result-link'>Lite Title</a>",
    "<td class='result-snippet'>Lite snippet</td>",
  ].join('\n');

  it('parses html results with uddg unwrap, entities and snippets', async () => {
    const { parseDuckDuckGoResults } = await import('./search.js');
    const results = parseDuckDuckGoResults(HTML_SAMPLE, 5);
    expect(results).toEqual([
      { title: 'Example & Title', snippet: 'First snippet text', url: 'https://example.com/a', source: 'duckduckgo' },
      { title: 'Second', snippet: 'Second snippet', url: 'https://example.org/b', source: 'duckduckgo' },
    ]);
    expect(parseDuckDuckGoResults(LITE_SAMPLE, 5)).toEqual([
      { title: 'Lite Title', snippet: 'Lite snippet', url: 'https://lite.example/c', source: 'duckduckgo' },
    ]);
  });

  it('falls back html -> lite when html is challenged', async () => {
    const { searchDuckDuckGo } = await import('./search.js');
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('html.duckduckgo.com')) {
        return new Response('<div class="anomaly-modal">challenge</div>', { status: 202 });
      }
      return new Response(LITE_SAMPLE, { status: 200 });
    });
    const results = await searchDuckDuckGo('test query', {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      minIntervalMs: 0,
    });
    expect(results).toHaveLength(1);
    expect(results[0]?.url).toBe('https://lite.example/c');
    expect(urls[0]).toContain('q=test%20query');
  });

  it('429 on both endpoints throws an honest rate_limit error', async () => {
    const { searchDuckDuckGo, DuckSearchError } = await import('./search.js');
    const fetchImpl = vi.fn(async () => new Response('slow down', { status: 429 }));
    await expect(
      searchDuckDuckGo('q', { fetchImpl: fetchImpl as unknown as typeof fetch, minIntervalMs: 0 }),
    ).rejects.toMatchObject({ kind: 'rate_limit', status: 429 });
    await expect(
      searchDuckDuckGo('  ', { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toBeInstanceOf(DuckSearchError);
  });

  it('timeout maps to kind timeout', async () => {
    const { searchDuckDuckGo } = await import('./search.js');
    const hanging = vi.fn(
      (_input: unknown, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
    );
    await expect(
      searchDuckDuckGo('q', {
        fetchImpl: hanging as unknown as typeof fetch,
        timeoutMs: 1000,
        minIntervalMs: 0,
        endpoints: ['https://html.duckduckgo.com/html/'],
      }),
    ).rejects.toMatchObject({ kind: 'timeout' });
  }, 5000);

  it('chat tool handler returns results and honest rate-limit errors', async () => {
    const { createDuckDuckGoSearchTool } = await import('./search.js');
    const okFetch = vi.fn(async () => new Response(HTML_SAMPLE, { status: 200 }));
    const tool = createDuckDuckGoSearchTool({}, { fetchImpl: okFetch as unknown as typeof fetch });
    expect(tool.definition.function.name).toBe('duckduckgo_search');
    const out = (await tool.handler({ query: 'example' }, {} as never)) as {
      results: Array<{ title: string }>;
    };
    expect(out.results[0]?.title).toBe('Example & Title');

    const limitedFetch = vi.fn(async () => new Response('slow down', { status: 429 }));
    const limitedTool = createDuckDuckGoSearchTool(
      {},
      { fetchImpl: limitedFetch as unknown as typeof fetch },
    );
    const errOut = (await limitedTool.handler({ query: 'example' }, {} as never)) as {
      error: string;
      kind: string;
    };
    expect(errOut.kind).toBe('rate_limit');
    expect(errOut.error).toContain('rate limited');
  });

  it('plugin registers the search tool and parses ddg搜索 trigger', async () => {
    const { parseDuckSearchCommand } = await import('./index.js');
    expect(parseDuckSearchCommand('ddg搜索 洛天依 新歌')).toBe('洛天依 新歌');
    expect(parseDuckSearchCommand('duck搜索：test')).toBe('test');
    expect(parseDuckSearchCommand('搜索 洛天依')).toBeNull();
    expect(parseDuckSearchCommand('ddg搜索')).toBe('');

    const registries = createRegistries();
    const tools: unknown[] = [];
    const ctx = {
      pluginId: 'duck-provider',
      logger: createNullLogger(),
      config: { defaultModel: DUCK_DEFAULT_MODEL },
      botConfig: { ai: { apiKey: '' } },
      registry: registries,
      registerChatTool: (tool: unknown) => tools.push(tool),
      registerCommand: () => {},
    } as unknown as PluginContext;
    await plugin.onLoad?.(ctx);
    expect(tools).toHaveLength(1);
    expect((tools[0] as { definition: { function: { name: string } } }).definition.function.name).toBe(
      'duckduckgo_search',
    );
    await plugin.onUnload?.(ctx);
  });
});
