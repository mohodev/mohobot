/**
 * Decision-model client for configured `decision` providers.
 *
 * Two wire flavors exist in the AstrBot provider catalog, selected by the
 * entry/source legacy `type`:
 *  - `system_one_decision`: TypeSafe System One (`POST {base}/systemone`,
 *    `{model, state, questions:{id:{type,instructions,criteria}}}` ->
 *    `{answers:{id:{type, noul|choice|score, probabilities, confidence}}}`).
 *    `/systemone` is appended unless the base already ends with it.
 *  - `openai_decision`: OpenAI Decisions (`POST {base}/decisions`,
 *    `{model, input, questions:[{type:'predicate'|'choice'|'score', name,
 *    instructions, choices|levels}]}` -> `{answers:[{type, name,
 *    probability|choice|score, probabilities, confidence}]}`).
 *    `/decisions` is appended unless the base already ends with it.
 * An entry with only `provider_type: 'decision'` (no legacy type) is
 * inferred from the api_base suffix, defaulting to System One.
 *
 * The caller resolves baseUrl/apiKey/model from the configured providers
 * store (env-placeholder secrets only, never logged or returned); this
 * client owns the wire call, input caps, timeout, the configured
 * concurrency cap, and strict output validation. Any failure — HTTP
 * error, timeout, malformed or out-of-range answer — throws; callers own
 * the fallback and must never treat a throw as a decision.
 */

import type { Logger } from '../core/logger.js';

export type DecisionFlavor = 'system-one' | 'openai-decisions';

/** Hard cap on the state text sent to a decision endpoint. */
export const DECISION_MAX_STATE_CHARS = 8_000;
/** Default per-request timeout when the provider sets none (AstrBot: 5s). */
export const DECISION_DEFAULT_TIMEOUT_MS = 5_000;
/** Default concurrency cap when the provider sets none (AstrBot: 4). */
export const DECISION_DEFAULT_MAX_CONCURRENCY = 4;

export type DecisionQuestion =
  | {
      type: 'noul';
      instructions: string;
      /** What yes / no mean; some compatible endpoints require these. */
      criteria?: { true: string; false: string };
    }
  | {
      type: 'choice';
      instructions: string;
      /** Option id -> description (null = no detail). */
      criteria: Record<string, string | null>;
    }
  | {
      type: 'score';
      instructions: string;
      /** Ordered level descriptions, lowest to highest (2-10). */
      criteria: string[];
    };

export type DecisionAnswer =
  | { type: 'noul'; /** Probability the answer is yes, 0..1. */ probability: number }
  | {
      type: 'choice';
      choice: string;
      probabilities?: Record<string, number>;
      confidence?: number;
    }
  | {
      type: 'score';
      /** Probability-weighted level index, 0..levels-1. */
      score: number;
      probabilities?: Record<string, number>;
      confidence?: number;
    };

export interface DecisionConfig {
  baseUrl: string;
  /** Resolved secret, internal only: never log or return it. */
  apiKey?: string;
  model: string;
  flavor: DecisionFlavor;
  timeoutMs?: number;
  maxConcurrency?: number;
  /** Extra headers from provider config; Authorization always wins. */
  customHeaders?: Record<string, string>;
  /** Injectable fetch (tests); defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export interface DecisionRequest {
  /** Text state to evaluate; truncated to DECISION_MAX_STATE_CHARS. */
  state: string;
  questions: Record<string, DecisionQuestion>;
  /** Per-call timeout cap; the configured timeout still applies if lower. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Pick the wire flavor from the legacy type, else the api_base suffix. */
export function decisionFlavorFor(legacyType: string | undefined, apiBase: string): DecisionFlavor {
  if (legacyType === 'openai_decision') return 'openai-decisions';
  if (legacyType === 'system_one_decision') return 'system-one';
  const base = apiBase.replace(/\/+$/, '');
  if (base.endsWith('/decisions')) return 'openai-decisions';
  return 'system-one';
}

/** Endpoint URL for a flavor: append the path unless already present. */
export function decisionEndpointUrl(baseUrl: string, flavor: DecisionFlavor): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = flavor === 'openai-decisions' ? '/decisions' : '/systemone';
  return base.endsWith(suffix) ? base : `${base}${suffix}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unitInterval(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : undefined;
}

function validateProbabilities(
  raw: unknown,
  allowedKeys: Set<string> | undefined,
  questionId: string,
): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  const out: Record<string, number> = {};
  if (Array.isArray(raw)) {
    // OpenAI Decisions: [{value, probability}] (score adds label).
    for (const item of raw) {
      if (!isRecord(item)) throw new Error(`decision answer "${questionId}" has malformed probabilities`);
      const key = item['value'];
      const probability = unitInterval(item['probability']);
      if ((typeof key !== 'string' && typeof key !== 'number') || probability === undefined) {
        throw new Error(`decision answer "${questionId}" has malformed probabilities`);
      }
      out[String(key)] = probability;
    }
  } else if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      const probability = unitInterval(value);
      if (probability === undefined) {
        throw new Error(`decision answer "${questionId}" has malformed probabilities`);
      }
      out[key] = probability;
    }
  } else {
    throw new Error(`decision answer "${questionId}" has malformed probabilities`);
  }
  if (allowedKeys) {
    for (const key of Object.keys(out)) {
      if (!allowedKeys.has(key)) {
        throw new Error(`decision answer "${questionId}" reports unknown option "${key}"`);
      }
    }
  }
  return out;
}

function validateAnswer(
  questionId: string,
  question: DecisionQuestion,
  raw: unknown,
): DecisionAnswer {
  if (!isRecord(raw)) throw new Error(`decision response is missing answer "${questionId}"`);
  const rawType = raw['type'];
  if (question.type === 'noul') {
    if (rawType !== undefined && rawType !== 'noul' && rawType !== 'predicate') {
      throw new Error(`decision answer "${questionId}" has unexpected type "${String(rawType)}"`);
    }
    const probability = unitInterval(raw['noul'] ?? raw['probability']);
    if (probability === undefined) {
      throw new Error(`decision answer "${questionId}" has no probability in [0,1]`);
    }
    return { type: 'noul', probability };
  }
  if (rawType !== undefined && rawType !== question.type) {
    throw new Error(`decision answer "${questionId}" has unexpected type "${String(rawType)}"`);
  }
  const confidence = raw['confidence'] === undefined ? undefined : unitInterval(raw['confidence']);
  if (raw['confidence'] !== undefined && confidence === undefined) {
    throw new Error(`decision answer "${questionId}" has confidence outside [0,1]`);
  }
  if (question.type === 'choice') {
    const options = new Set(Object.keys(question.criteria));
    const choice = raw['choice'];
    if (typeof choice !== 'string' || !options.has(choice)) {
      throw new Error(`decision answer "${questionId}" picked an unknown option`);
    }
    const probabilities = validateProbabilities(raw['probabilities'], options, questionId);
    return {
      type: 'choice',
      choice,
      ...(probabilities ? { probabilities } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
    };
  }
  const levels = question.criteria.length;
  const score = raw['score'];
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > levels - 1) {
    throw new Error(`decision answer "${questionId}" has score outside [0,${levels - 1}]`);
  }
  const levelKeys = new Set(question.criteria.map((_, index) => String(index)));
  const probabilities = validateProbabilities(raw['probabilities'], levelKeys, questionId);
  return {
    type: 'score',
    score,
    ...(probabilities ? { probabilities } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
  };
}

function validateQuestions(questions: Record<string, DecisionQuestion>): void {
  const entries = Object.entries(questions);
  if (entries.length === 0) throw new Error('decision request needs at least one question');
  for (const [id, question] of entries) {
    if (!question.instructions.trim()) throw new Error(`decision question "${id}" has no instructions`);
    if (question.type === 'choice' && Object.keys(question.criteria).length < 2) {
      throw new Error(`decision question "${id}" needs at least two options`);
    }
    if (question.type === 'score' && (question.criteria.length < 2 || question.criteria.length > 10)) {
      throw new Error(`decision question "${id}" needs 2-10 score levels`);
    }
  }
}

export class DecisionProvider {
  readonly name = 'decision';
  readonly #config: DecisionConfig;
  readonly #logger: Logger;
  #inFlight = 0;
  readonly #waiters: Array<() => void> = [];

  constructor(config: DecisionConfig, logger?: Logger) {
    this.#config = config;
    const noop = () => {};
    const base: Logger = logger ?? ({
      trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop,
      child: () => base,
    } as unknown as Logger);
    this.#logger = base.child({ component: 'decision', model: config.model, flavor: config.flavor });
  }

  async decide(request: DecisionRequest): Promise<Record<string, DecisionAnswer>> {
    validateQuestions(request.questions);
    const state = request.state.slice(0, DECISION_MAX_STATE_CHARS);
    if (!state.trim()) throw new Error('decision state must not be empty');
    // total_timeout covers the concurrency-slot wait too (AstrBot
    // semantics), so one deadline spans acquire + call.
    const configured = this.#config.timeoutMs ?? DECISION_DEFAULT_TIMEOUT_MS;
    const timeoutMs = Math.max(1, Math.min(configured, request.timeoutMs ?? configured));
    const deadline = Date.now() + timeoutMs;
    await this.#acquire(request.signal, deadline, timeoutMs);
    try {
      return await this.#call(state, request, Math.max(1, deadline - Date.now()), timeoutMs);
    } finally {
      this.#release();
    }
  }

  async #acquire(signal: AbortSignal | undefined, deadline: number, timeoutMs: number): Promise<void> {
    const cap = Math.max(1, Math.floor(this.#config.maxConcurrency ?? DECISION_DEFAULT_MAX_CONCURRENCY));
    if (this.#inFlight < cap) {
      this.#inFlight += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(`decision request timed out after ${timeoutMs}ms waiting for a concurrency slot`));
      }, Math.max(1, deadline - Date.now()));
      const onAbort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        clearTimeout(timer);
        reject(new Error('decision request aborted while waiting for a concurrency slot'));
      };
      const waiter = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      if (signal?.aborted) {
        reject(new Error('decision request aborted while waiting for a concurrency slot'));
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#waiters.push(waiter);
    });
    // Slot handed over by #release without decrementing: already counted.
  }

  #release(): void {
    const next = this.#waiters.shift();
    if (next) next();
    else this.#inFlight -= 1;
  }

  async #call(
    state: string,
    request: DecisionRequest,
    remainingMs: number,
    timeoutMs: number,
  ): Promise<Record<string, DecisionAnswer>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    const onAbort = () => controller.abort();
    if (request.signal?.aborted) controller.abort();
    else request.signal?.addEventListener('abort', onAbort, { once: true });
    const url = decisionEndpointUrl(this.#config.baseUrl, this.#config.flavor);
    try {
      const fetchImpl = this.#config.fetchImpl ?? fetch;
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          ...(this.#config.customHeaders ?? {}),
          'content-type': 'application/json',
          ...(this.#config.apiKey ? { authorization: `Bearer ${this.#config.apiKey}` } : {}),
        },
        body: JSON.stringify(this.#body(state, request.questions)),
        signal: controller.signal,
      });
      if (!response.ok) {
        // Status only: an upstream error body may echo request content.
        throw new Error(`decision request failed: HTTP ${response.status} from ${url}`);
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new Error('decision response is not valid JSON');
      }
      return this.#parse(payload, request.questions);
    } catch (error) {
      if (controller.signal.aborted && !request.signal?.aborted) {
        throw new Error(`decision request timed out after ${timeoutMs}ms`);
      }
      this.#logger.debug(
        { err: error instanceof Error ? error.message : String(error) },
        'decision request failed',
      );
      throw error;
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
    }
  }

  #body(state: string, questions: Record<string, DecisionQuestion>): Record<string, unknown> {
    if (this.#config.flavor === 'system-one') {
      return { model: this.#config.model, state, questions };
    }
    return {
      model: this.#config.model,
      input: state,
      questions: Object.entries(questions).map(([name, question]) => {
        if (question.type === 'noul') {
          const criteria = question.criteria
            ? ` True means: ${question.criteria.true} False means: ${question.criteria.false}`
            : '';
          return { type: 'predicate', name, instructions: `${question.instructions}${criteria}` };
        }
        if (question.type === 'choice') {
          return {
            type: 'choice',
            name,
            instructions: question.instructions,
            choices: Object.entries(question.criteria).map(([value, description]) => ({
              value,
              ...(description ? { description } : {}),
            })),
          };
        }
        return {
          type: 'score',
          name,
          instructions: question.instructions,
          levels: question.criteria.map((description) => ({ label: description, description })),
        };
      }),
    };
  }

  #parse(payload: unknown, questions: Record<string, DecisionQuestion>): Record<string, DecisionAnswer> {
    if (!isRecord(payload)) throw new Error('decision response is not an object');
    const rawAnswers = payload['answers'];
    const byId = new Map<string, unknown>();
    if (Array.isArray(rawAnswers)) {
      for (const item of rawAnswers) {
        if (isRecord(item) && typeof item['name'] === 'string') byId.set(item['name'], item);
      }
    } else if (isRecord(rawAnswers)) {
      for (const [id, value] of Object.entries(rawAnswers)) byId.set(id, value);
    } else {
      throw new Error('decision response is missing answers');
    }
    const out: Record<string, DecisionAnswer> = {};
    for (const [id, question] of Object.entries(questions)) {
      out[id] = validateAnswer(id, question, byId.get(id));
    }
    return out;
  }
}
