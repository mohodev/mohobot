import { describe, expect, it, vi } from 'vitest';
import {
  DecisionProvider,
  decisionEndpointUrl,
  decisionFlavorFor,
  DECISION_MAX_STATE_CHARS,
} from './decision.js';

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; json: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const { status, json } = handler(String(url), init);
    return { status, ok: status >= 200 && status < 300, json: async () => json };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const noulQuestion = {
  should_reply: {
    type: 'noul' as const,
    instructions: 'Should the bot reply?',
    criteria: { true: 'worth replying', false: 'ignore' },
  },
};

describe('decisionFlavorFor / decisionEndpointUrl', () => {
  it('maps legacy types and infers from api_base suffix', () => {
    expect(decisionFlavorFor('system_one_decision', 'https://api.typesafe.ai/v1')).toBe('system-one');
    expect(decisionFlavorFor('openai_decision', 'https://api.openai.com/v1')).toBe('openai-decisions');
    expect(decisionFlavorFor(undefined, 'https://api.openai.com/v1/decisions')).toBe('openai-decisions');
    expect(decisionFlavorFor(undefined, 'https://example.com/v1')).toBe('system-one');
  });

  it('appends the flavor path unless already present', () => {
    expect(decisionEndpointUrl('https://api.typesafe.ai/v1', 'system-one')).toBe('https://api.typesafe.ai/v1/systemone');
    expect(decisionEndpointUrl('https://api.typesafe.ai/v1/systemone/', 'system-one')).toBe('https://api.typesafe.ai/v1/systemone');
    expect(decisionEndpointUrl('https://api.openai.com/v1', 'openai-decisions')).toBe('https://api.openai.com/v1/decisions');
    expect(decisionEndpointUrl('https://api.openai.com/v1/decisions', 'openai-decisions')).toBe('https://api.openai.com/v1/decisions');
  });
});

describe('DecisionProvider system-one', () => {
  it('posts state+questions and validates noul/choice/score answers', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 200,
      json: {
        model: 'jev-1.13.0',
        answers: {
          should_reply: { type: 'noul', noul: 0.82 },
          route: { type: 'choice', choice: 'reply', probabilities: { reply: 0.8, ignore: 0.2 }, confidence: 0.6 },
          urgency: { type: 'score', score: 1.12, probabilities: { '0': 0.03, '1': 0.82, '2': 0.15 }, confidence: 0.71 },
        },
      },
    }));
    const provider = new DecisionProvider({
      baseUrl: 'https://api.typesafe.ai/v1',
      apiKey: 'secret-key',
      model: 'jev-latest',
      flavor: 'system-one',
      customHeaders: { 'x-team': 'moho', authorization: 'Bearer override-attempt' },
      fetchImpl,
    });
    const answers = await provider.decide({
      state: 'hello?',
      questions: {
        ...noulQuestion,
        route: { type: 'choice', instructions: 'Route?', criteria: { reply: null, ignore: null } },
        urgency: { type: 'score', instructions: 'Urgency?', criteria: ['low', 'mid', 'high'] },
      },
    });
    expect(answers['should_reply']).toEqual({ type: 'noul', probability: 0.82 });
    expect(answers['route']).toMatchObject({ type: 'choice', choice: 'reply', confidence: 0.6 });
    expect(answers['urgency']).toMatchObject({ type: 'score', score: 1.12 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.typesafe.ai/v1/systemone');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer secret-key');
    expect(headers['x-team']).toBe('moho');
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body['model']).toBe('jev-latest');
    expect(body['state']).toBe('hello?');
    expect(Object.keys(body['questions'] as object)).toEqual(['should_reply', 'route', 'urgency']);
  });

  it('truncates oversized state before sending', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 200,
      json: { answers: { should_reply: { type: 'noul', noul: 0.1 } } },
    }));
    const provider = new DecisionProvider({
      baseUrl: 'https://example.com/v1', model: 'm', flavor: 'system-one', fetchImpl,
    });
    await provider.decide({ state: 'x'.repeat(DECISION_MAX_STATE_CHARS + 5000), questions: noulQuestion });
    const body = JSON.parse(String(calls[0]!.init.body)) as { state: string };
    expect(body.state).toHaveLength(DECISION_MAX_STATE_CHARS);
  });

  it('rejects invalid answers instead of fabricating a decision', async () => {
    const cases: unknown[] = [
      { answers: { should_reply: { type: 'noul', noul: 1.5 } } },
      { answers: { should_reply: { type: 'noul', noul: 'yes' } } },
      { answers: {} },
      { answers: { should_reply: { type: 'choice', choice: 'reply' } } },
      { no_answers: true },
    ];
    for (const json of cases) {
      const { fetchImpl } = fakeFetch(() => ({ status: 200, json }));
      const provider = new DecisionProvider({
        baseUrl: 'https://example.com/v1', model: 'm', flavor: 'system-one', fetchImpl,
      });
      await expect(provider.decide({ state: 'hi', questions: noulQuestion })).rejects.toThrow(/decision/);
    }
  });

  it('rejects unknown choice options and out-of-range scores', async () => {
    const { fetchImpl } = fakeFetch(() => ({
      status: 200,
      json: { answers: { route: { type: 'choice', choice: 'explode' } } },
    }));
    const provider = new DecisionProvider({
      baseUrl: 'https://example.com/v1', model: 'm', flavor: 'system-one', fetchImpl,
    });
    await expect(provider.decide({
      state: 'hi',
      questions: { route: { type: 'choice', instructions: 'Route?', criteria: { reply: null, ignore: null } } },
    })).rejects.toThrow(/unknown option/);

    const bad = fakeFetch(() => ({
      status: 200,
      json: { answers: { urgency: { type: 'score', score: 7 } } },
    }));
    const provider2 = new DecisionProvider({
      baseUrl: 'https://example.com/v1', model: 'm', flavor: 'system-one', fetchImpl: bad.fetchImpl,
    });
    await expect(provider2.decide({
      state: 'hi',
      questions: { urgency: { type: 'score', instructions: 'Urgency?', criteria: ['low', 'high'] } },
    })).rejects.toThrow(/outside/);
  });

  it('throws on HTTP error without leaking the key or body', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 500, json: { error: 'secret-key echoed' } }));
    const provider = new DecisionProvider({
      baseUrl: 'https://example.com/v1', apiKey: 'secret-key', model: 'm', flavor: 'system-one', fetchImpl,
    });
    await expect(provider.decide({ state: 'hi', questions: noulQuestion }))
      .rejects.toThrow('decision request failed: HTTP 500 from https://example.com/v1/systemone');
  });

  it('times out a hung request', async () => {
    const fetchImpl = ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as unknown as typeof fetch;
    const provider = new DecisionProvider({
      baseUrl: 'https://example.com/v1', model: 'm', flavor: 'system-one', timeoutMs: 20, fetchImpl,
    });
    await expect(provider.decide({ state: 'hi', questions: noulQuestion })).rejects.toThrow(/timed out after 20ms/);
  });

  it('caps concurrency at maxConcurrency', async () => {
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = (async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return { status: 200, ok: true, json: async () => ({ answers: { should_reply: { type: 'noul', noul: 0.5 } } }) };
    }) as unknown as typeof fetch;
    const provider = new DecisionProvider({
      baseUrl: 'https://example.com/v1', model: 'm', flavor: 'system-one', maxConcurrency: 2, fetchImpl,
    });
    await Promise.all(Array.from({ length: 6 }, () => provider.decide({ state: 'hi', questions: noulQuestion })));
    expect(peak).toBe(2);
  });

  it('total timeout covers waiting for a concurrency slot', async () => {
    const fetchImpl = (async () => {
      await new Promise((r) => setTimeout(r, 60));
      return { status: 200, ok: true, json: async () => ({ answers: { should_reply: { type: 'noul', noul: 0.5 } } }) };
    }) as unknown as typeof fetch;
    const provider = new DecisionProvider({
      baseUrl: 'https://example.com/v1', model: 'm', flavor: 'system-one', maxConcurrency: 1, fetchImpl,
    });
    const first = provider.decide({ state: 'hi', questions: noulQuestion });
    await expect(provider.decide({ state: 'hi', questions: noulQuestion, timeoutMs: 15 }))
      .rejects.toThrow(/timed out after 15ms waiting for a concurrency slot/);
    await expect(first).resolves.toMatchObject({ should_reply: { type: 'noul', probability: 0.5 } });
  });
});

describe('DecisionProvider openai-decisions', () => {
  it('translates noul to predicate and parses array answers', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 200,
      json: {
        model: 'gpt-6-luna',
        answers: [
          { type: 'predicate', name: 'should_reply', probability: 0.93 },
          {
            type: 'choice', name: 'route', choice: 'ignore', confidence: 0.9,
            probabilities: [{ value: 'reply', probability: 0.05 }, { value: 'ignore', probability: 0.95 }],
          },
        ],
      },
    }));
    const provider = new DecisionProvider({
      baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-6-luna',
      flavor: 'openai-decisions', fetchImpl,
    });
    const answers = await provider.decide({
      state: 'spam',
      questions: {
        ...noulQuestion,
        route: { type: 'choice', instructions: 'Route?', criteria: { reply: 'answer it', ignore: 'skip it' } },
      },
    });
    expect(answers['should_reply']).toEqual({ type: 'noul', probability: 0.93 });
    expect(answers['route']).toMatchObject({
      type: 'choice', choice: 'ignore', probabilities: { reply: 0.05, ignore: 0.95 },
    });
    expect(calls[0]!.url).toBe('https://api.openai.com/v1/decisions');
    const body = JSON.parse(String(calls[0]!.init.body)) as {
      input: string;
      questions: Array<Record<string, unknown>>;
    };
    expect(body.input).toBe('spam');
    expect(body.questions[0]).toMatchObject({ type: 'predicate', name: 'should_reply' });
    expect(String(body.questions[0]!['instructions'])).toContain('True means: worth replying');
    expect(body.questions[1]).toMatchObject({
      type: 'choice',
      choices: [{ value: 'reply', description: 'answer it' }, { value: 'ignore', description: 'skip it' }],
    });
  });

  it('does not call fetch for empty state or questions', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('must not be called'); }) as unknown as typeof fetch;
    const provider = new DecisionProvider({
      baseUrl: 'https://example.com/v1', model: 'm', flavor: 'openai-decisions', fetchImpl,
    });
    await expect(provider.decide({ state: '  ', questions: noulQuestion })).rejects.toThrow(/empty/);
    await expect(provider.decide({ state: 'hi', questions: {} })).rejects.toThrow(/at least one/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
