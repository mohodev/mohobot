/**
 * Duck.ai provider (keyless free models), shipped as a PLUGIN.
 *
 * PERSONAL / TESTING USE ONLY. This talks to the duck.ai web chat backend the
 * same way the duck.ai page itself does - there is no API key and no account.
 * Respect duck.ai's terms and rate limits: calls are serialised process-wide,
 * a 429 is surfaced immediately (never blindly retried), and the anti-bot
 * challenge is only re-solved a bounded number of times. Do not use this to
 * hammer the service or to serve third parties at scale.
 *
 * Protocol (measured against duck.ai, 2026-12-19):
 *   1. GET  https://duck.ai/                      -> data-version-tag/-sha
 *      in the HTML; `x-fe-version` is "<tag>-<sha>" (cached, best-effort).
 *   2. GET  https://duck.ai/duckchat/v1/status    -> response header
 *      `x-vqd-hash-1`: a base64 JS challenge. The 418 chat response does NOT
 *      carry a fresh challenge, so every retry re-runs this step.
 *   3. Solve the challenge in jsdom (pretendToBeVisual, layout metrics
 *      patched, #jsa iframe, __DDG_BE_VERSION__/__DDG_FE_CHAT_HASH__ set,
 *      client_hashes[0] forced to the request UA, every client_hash sha256
 *      base64, meta origin/stack/duration added). The whole JSON, base64'd,
 *      becomes the `X-Vqd-Hash-1` request header. jsdom is a production
 *      dependency, loaded dynamically; if it is missing chat() fails with a
 *      clear AIError instead of pretending.
 *   4. POST https://duck.ai/duckchat/v1/chat      -> SSE stream of
 *      `data: {json}` frames; assistant text is the `message` field of
 *      role=assistant frames. [DONE]/[PING]/[CHAT_TITLE...] and
 *      reasoning/ui frames are skipped.
 *
 * Errors: 418 ERR_CHALLENGE re-solves a fresh challenge (max 6 attempts,
 * serial); 418 ERR_BN_LIMIT (IP-level botnet limit) and 429 ERR_RATE_LIMIT
 * map to AIError rate_limit; 404 (unknown model upstream) maps to
 * bad_request. Only AIError ever escapes chat(); health() never throws.
 * No credentials exist anywhere in this provider.
 */

import { createHash } from 'node:crypto';

import type { AIConfig } from '../../src/config/schema.js';
import type { EventBus } from '../../src/core/event.js';
import type { Logger } from '../../src/core/logger.js';
import type { ProviderFactory } from '../../src/core/registries.js';
import type { ChatMessage } from '../../src/core/types.js';
import {
  AIError,
  type AIErrorKind,
  type AIProvider,
  type AIResponse,
  type ChatOptions,
} from '../../src/ai/types.js';

export const DUCK_PROVIDER_NAME = 'duck';
export const DUCK_DEFAULT_BASE_URL = 'https://duck.ai';
export const DUCK_DEFAULT_MODEL = 'gpt-6-luna';
/** Free models offered by duck.ai at measurement time. */
export const DUCK_MODELS = [
  'gpt-6-luna',
  'gpt-5.4-mini',
  'claude-haiku-5-5',
  'mistral-small-2603',
  'tinfoil/gpt-oss-120b',
  'tinfoil/gemma4-31b',
] as const;

export const DUCK_DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** What AIConfigSchema falls back to when a bot yaml stays silent. */
const FRAMEWORK_DEFAULTS = { model: 'gpt-4o-mini', timeoutMs: 120_000 } as const;

const MAX_CHALLENGE_ATTEMPTS_CAP = 6;
const FE_VERSION_TTL_MS = 10 * 60_000;
const HEALTH_TIMEOUT_MS = 5_000;
const ERROR_BODY_LIMIT = 300;
const TRUNCATION_NOTE = '[Earlier conversation truncated to fit the duck.ai length limit.]\n\n';

/* ------------------------------------------------------------------ types */

export interface DuckSettings {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  stream: boolean;
  userAgent: string;
  maxChallengeAttempts: number;
  maxChars: number;
}

export interface DuckChallengeContext {
  userAgent: string;
  beVersion: string;
  feHash: string;
}

/** Solves a base64 challenge, returning the X-Vqd-Hash-1 header value. */
export type DuckChallengeSolver = (
  challengeB64: string,
  ctx: DuckChallengeContext,
) => Promise<string>;

export interface DuckProviderDeps {
  logger: Logger;
  events?: EventBus;
  botId?: string;
  /** Injectable fetch so tests never touch the network. */
  fetchImpl?: typeof fetch;
  /** Injectable challenge solver so tests never need jsdom. */
  solveChallengeImpl?: DuckChallengeSolver;
}

export type DuckWireMessage =
  | { role: 'user'; content: Array<{ type: 'text'; text: string }> }
  | { role: 'assistant'; content: ''; parts: Array<{ type: 'text'; text: string }> };

/* -------------------------------------------------------------- utilities */

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

export function isDuckModel(model: string): boolean {
  return (DUCK_MODELS as readonly string[]).includes(model);
}

export function unknownModelError(model: string, attempts = 0): AIError {
  return new AIError(
    `duck: unknown model "${model}". Available free models: ${DUCK_MODELS.join(', ')}`,
    { kind: 'bad_request', attempts, retryable: false },
  );
}

/* ------------------------------------------------------------- settings */

/**
 * Resolve effective settings. Precedence, highest first:
 *   1. `ai.options.<key>` - passthrough block, always explicit
 *   2. `ai.<key>`         - only when it differs from the framework default
 *                           (model 'gpt-4o-mini' is a sentinel, not a choice)
 *   3. `plugin.json` -> config.defaultModel etc.
 *   4. the built-in duck defaults
 * There is no API key to resolve: duck.ai chat is keyless.
 */
export function resolveDuckSettings(
  cfg?: Partial<AIConfig>,
  pluginConfig: Record<string, unknown> = {},
): DuckSettings {
  const opt = (cfg?.options ?? {}) as Record<string, unknown>;
  const pc = pluginConfig;

  const model =
    asString(opt.model) ??
    (asString(cfg?.model) !== undefined && asString(cfg?.model) !== FRAMEWORK_DEFAULTS.model
      ? asString(cfg?.model)
      : undefined) ??
    asString(pc.defaultModel) ??
    asString(pc.model) ??
    DUCK_DEFAULT_MODEL;

  const timeoutMs =
    asNumber(opt.timeoutMs) ??
    (asNumber(cfg?.timeoutMs) !== undefined && asNumber(cfg?.timeoutMs) !== FRAMEWORK_DEFAULTS.timeoutMs
      ? asNumber(cfg?.timeoutMs)
      : undefined) ??
    asNumber(pc.timeoutMs) ??
    90_000;

  // ai.baseUrl is only honoured when it actually points at duck.ai (the
  // dashboard projection copies the source api_base in); anything else is a
  // leftover OpenAI-compatible endpoint and must not redirect duck traffic.
  const cfgBase = asString(cfg?.baseUrl);
  const baseUrl =
    asString(opt.baseUrl) ??
    (cfgBase !== undefined && /^https:\/\/duck\.ai(\/|$)/.test(cfgBase) ? cfgBase : undefined) ??
    asString(pc.baseUrl) ??
    DUCK_DEFAULT_BASE_URL;

  const attempts =
    asNumber(opt.maxChallengeAttempts) ?? asNumber(pc.maxChallengeAttempts) ?? MAX_CHALLENGE_ATTEMPTS_CAP;

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    model,
    timeoutMs: Math.max(1_000, Math.trunc(timeoutMs)),
    stream: asBoolean(opt.stream) ?? asBoolean(cfg?.stream) ?? asBoolean(pc.stream) ?? true,
    userAgent: asString(opt.userAgent) ?? asString(pc.userAgent) ?? DUCK_DEFAULT_USER_AGENT,
    maxChallengeAttempts: Math.min(MAX_CHALLENGE_ATTEMPTS_CAP, Math.max(1, Math.trunc(attempts))),
    maxChars: Math.max(1_000, Math.trunc(asNumber(opt.maxChars) ?? asNumber(pc.maxChars) ?? 16_000)),
  };
}

/* ---------------------------------------------------------- wire format */

/**
 * Convert framework messages to the duck.ai wire shape:
 *   user      { role:'user',      content:[{type:'text',text}] }
 *   assistant { role:'assistant', content:'', parts:[{type:'text',text}] }
 * System text is folded into a prefix of the first user message (duck.ai has
 * no system role); with no user message it becomes a standalone first user
 * message. Total characters are capped at maxChars by dropping the earliest
 * history first, with a truncation note left in the first remaining user
 * message.
 */
export function toDuckMessages(
  messages: ChatMessage[],
  maxChars = 16_000,
): { messages: DuckWireMessage[]; truncated: boolean } {
  const system = messages
    .filter((m) => m.role === 'system' && m.content.trim() !== '')
    .map((m) => m.content.trim())
    .join('\n\n');

  interface Flat {
    role: 'user' | 'assistant';
    text: string;
  }
  const flat: Flat[] = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role as 'user' | 'assistant', text: m.content }));

  if (system !== '') {
    const firstUser = flat.find((m) => m.role === 'user');
    if (firstUser) firstUser.text = `${system}\n\n${firstUser.text}`;
    else flat.unshift({ role: 'user', text: system });
  }
  if (flat.length === 0) flat.push({ role: 'user', text: '' });

  let truncated = false;
  const total = (): number => flat.reduce((sum, m) => sum + m.text.length, 0);
  while (total() > maxChars && flat.length > 1) {
    flat.shift();
    truncated = true;
  }
  if (total() > maxChars) {
    // A single message still over the cap: keep its tail (the most recent
    // instruction usually sits at the end) and say so.
    const only = flat[0]!;
    only.text = only.text.slice(only.text.length - maxChars);
    truncated = true;
  }
  // A conversation must not open with an orphaned assistant turn (duck.ai
  // expects user first); dropping earliest history can create one. Keep its
  // text as a user-side context block instead of losing it.
  if (flat.length > 1 && flat[0]!.role === 'assistant' && flat.some((m) => m.role === 'user')) {
    flat[0]!.role = 'user';
    truncated = true;
  }
  if (truncated) {
    const firstUser = flat.find((m) => m.role === 'user') ?? flat[0]!;
    firstUser.text = TRUNCATION_NOTE + firstUser.text;
    if (firstUser.role !== 'user') firstUser.role = 'user';
  }

  return {
    truncated,
    messages: flat.map((m) =>
      m.role === 'user'
        ? { role: 'user' as const, content: [{ type: 'text' as const, text: m.text }] }
        : {
            role: 'assistant' as const,
            content: '' as const,
            parts: [{ type: 'text' as const, text: m.text }],
          },
    ),
  };
}

/**
 * Extract the assistant text delta from one SSE `data:` payload, or undefined
 * for frames that carry no answer text ([DONE]/[PING]/[CHAT_TITLE...],
 * reasoning/ui frames, malformed JSON).
 */
export function extractDuckDelta(payloadText: string): string | undefined {
  const payload = payloadText.trim();
  if (payload === '' || payload.startsWith('[')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const frame = parsed as { role?: unknown; message?: unknown; type?: unknown };
  if (typeof frame.type === 'string' && /reasoning|ui|title|ping/i.test(frame.type)) {
    return undefined;
  }
  if (frame.role !== undefined && frame.role !== 'assistant') return undefined;
  return typeof frame.message === 'string' && frame.message !== '' ? frame.message : undefined;
}

/* ----------------------------------------------------- challenge solver */

interface JsdomWindow {
  eval: (code: string) => Promise<unknown>;
  navigator: Record<string, unknown>;
  document: { querySelector: (sel: string) => { contentWindow?: JsdomWindow } | null };
  HTMLElement: { prototype: Record<string, unknown> };
  Element: { prototype: Record<string, unknown> };
  screen: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Default solver: run the challenge JS inside jsdom, mirroring the duck.ai
 * page environment as closely as jsdom allows. jsdom is dynamically imported
 * so a missing install degrades to one honest AIError, not a load crash.
 */
export async function solveDuckChallenge(
  challengeB64: string,
  ctx: DuckChallengeContext,
): Promise<string> {
  const specifier = 'jsdom';
  let JSDOM: new (html: string, options: Record<string, unknown>) => { window: JsdomWindow };
  try {
    const mod = (await import(specifier)) as { JSDOM?: unknown; default?: { JSDOM?: unknown } };
    const ctor = mod.JSDOM ?? mod.default?.JSDOM;
    if (typeof ctor !== 'function') throw new Error('jsdom module has no JSDOM export');
    JSDOM = ctor as typeof JSDOM;
  } catch (error) {
    throw new AIError(
      `duck: jsdom is required to solve the duck.ai challenge but could not be loaded (${errorMessage(error)}). ` +
        'Run npm install so the production dependency is present.',
      { kind: 'unknown', attempts: 0, retryable: false, cause: error },
    );
  }

  const challenge = Buffer.from(challengeB64, 'base64').toString('utf8');
  const started = Date.now();
  const html =
    `<!DOCTYPE html><html data-version-tag="${ctx.beVersion}" data-version-sha="${ctx.feHash}">` +
    '<head><title>Duck.ai</title></head><body>' +
    '<iframe id="jsa" sandbox="allow-scripts allow-same-origin" srcdoc="<!DOCTYPE html>\n<html>\n<head>\n' +
    '<meta http-equiv=&quot;Content-Security-Policy&quot; content=&quot;default-src \'none\'; script-src \'unsafe-inline\';&quot;>\n' +
    '</head>\n<body></body>\n</html>"></iframe></body></html>';

  const dom = new JSDOM(html, {
    url: 'https://duck.ai/',
    userAgent: ctx.userAgent,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w['__DDG_BE_VERSION__'] = ctx.beVersion;
  w['__DDG_FE_CHAT_HASH__'] = ctx.feHash;

  // jsdom ignores the userAgent option in recent versions and reports its own
  // UA; the challenge reads navigator.*, so pin a consistent browser profile.
  const patchNavigator = (win: JsdomWindow): void => {
    const props: Record<string, unknown> = {
      userAgent: ctx.userAgent,
      appVersion: ctx.userAgent.replace('Mozilla/', ''),
      platform: 'Linux x86_64',
      language: 'en-US',
      languages: ['en-US', 'en'],
      hardwareConcurrency: 8,
      deviceMemory: 8,
      maxTouchPoints: 0,
      vendor: 'Google Inc.',
      webdriver: false,
    };
    for (const [key, value] of Object.entries(props)) {
      try {
        Object.defineProperty(win.navigator, key, { get: () => value, configurable: true });
      } catch {
        /* non-configurable in this jsdom build - leave it */
      }
    }
    const dims: Record<string, number> = {
      innerWidth: 1920,
      innerHeight: 1040,
      outerWidth: 1920,
      outerHeight: 1080,
      devicePixelRatio: 1,
    };
    for (const [key, value] of Object.entries(dims)) {
      try {
        Object.defineProperty(win, key, { get: () => value, configurable: true });
      } catch {
        /* leave jsdom default */
      }
    }
    const screen: Record<string, number> = {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelDepth: 24,
    };
    for (const [key, value] of Object.entries(screen)) {
      try {
        Object.defineProperty(win.screen, key, { get: () => value, configurable: true });
      } catch {
        /* leave jsdom default */
      }
    }
  };
  patchNavigator(w);

  // jsdom has no layout engine: every metric reads 0. Give elements plausible
  // non-zero geometry so the challenge's layout probes see a real page.
  const metrics: Record<string, number> = {
    offsetWidth: 120,
    offsetHeight: 24,
    clientWidth: 120,
    clientHeight: 24,
    scrollWidth: 120,
    scrollHeight: 24,
    offsetTop: 0,
    offsetLeft: 0,
  };
  for (const [key, value] of Object.entries(metrics)) {
    try {
      Object.defineProperty(w.HTMLElement.prototype, key, {
        get: () => value,
        configurable: true,
      });
    } catch {
      /* leave jsdom default */
    }
  }
  try {
    w.Element.prototype['getBoundingClientRect'] = function () {
      return {
        width: 120,
        height: 24,
        top: 0,
        left: 0,
        right: 120,
        bottom: 24,
        x: 0,
        y: 0,
        toJSON() {
          return this;
        },
      };
    };
  } catch {
    /* leave jsdom default */
  }

  // Let the #jsa iframe settle, then align its navigator too.
  await new Promise((resolve) => setTimeout(resolve, 50));
  try {
    const frame = w.document.querySelector('#jsa');
    if (frame?.contentWindow) patchNavigator(frame.contentWindow);
  } catch {
    /* iframe not reachable - the challenge copes or fails honestly */
  }

  const result = (await w.eval(challenge)) as {
    client_hashes?: unknown[];
    meta?: Record<string, unknown>;
    [key: string]: unknown;
  } | undefined;
  if (!result || !Array.isArray(result.client_hashes) || result.client_hashes.length === 0) {
    throw new Error('duck challenge returned no client_hashes');
  }
  // client_hashes[0] is the UA the challenge saw; it must match the UA on the
  // HTTP request, whatever jsdom reported internally.
  result.client_hashes[0] = ctx.userAgent;
  const clientHashes = result.client_hashes.map((value) =>
    createHash('sha256').update(String(value)).digest('base64'),
  );
  const out = {
    ...result,
    client_hashes: clientHashes,
    meta: {
      ...(result.meta ?? {}),
      origin: 'https://duck.ai',
      stack: 'Error\n    at Object.solve (https://duck.ai/dist/duckai-dist/entry.duckai.js:1:1)',
      duration: String(Math.max(1, Date.now() - started)),
    },
  };
  return Buffer.from(JSON.stringify(out)).toString('base64');
}

/* ------------------------------------------------------------ provider */

// Process-wide serial queue: duck.ai is a free web endpoint, so concurrent
// bots must not burst it. Every chat() (any instance) runs one at a time.
let queueTail: Promise<unknown> = Promise.resolve();
function enqueueSerial<T>(task: () => Promise<T>): Promise<T> {
  const run = queueTail.then(task, task);
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

interface FeVersion {
  tag: string;
  sha: string;
  header: string;
}
let feVersionCache: { value: FeVersion; at: number } | undefined;

export class DuckProvider implements AIProvider {
  readonly name = DUCK_PROVIDER_NAME;

  readonly #settings: DuckSettings;
  readonly #logger: Logger;
  readonly #events: EventBus | undefined;
  readonly #botId: string;
  readonly #fetch: typeof fetch;
  readonly #solve: DuckChallengeSolver;

  constructor(settings: DuckSettings, deps: DuckProviderDeps) {
    this.#settings = settings;
    this.#logger = deps.logger;
    this.#events = deps.events;
    this.#botId = deps.botId ?? 'unknown';
    this.#fetch = deps.fetchImpl ?? globalThis.fetch;
    this.#solve = deps.solveChallengeImpl ?? solveDuckChallenge;
  }

  get model(): string {
    return this.#settings.model;
  }

  get settings(): Readonly<DuckSettings> {
    return this.#settings;
  }

  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<AIResponse> {
    const model = options.model ?? this.#settings.model;
    if (!isDuckModel(model)) throw unknownModelError(model);

    return enqueueSerial(async () => {
      const started = Date.now();
      this.#events?.emit('ai:request', { botId: this.#botId, model, messages: messages.length });
      try {
        const response = await this.#chatSerial(messages, options, model, started);
        this.#events?.emit('ai:response', {
          botId: this.#botId,
          model: response.model,
          ms: response.ms,
        });
        return response;
      } catch (error) {
        const aiError =
          error instanceof AIError
            ? error
            : new AIError(`duck: ${errorMessage(error)}`, {
                kind: 'unknown',
                attempts: 1,
                retryable: false,
                cause: error,
              });
        this.#events?.emit('ai:error', { botId: this.#botId, error: aiError.message, attempt: aiError.attempts });
        this.#logger.warn(
          { kind: aiError.kind, status: aiError.status, attempts: aiError.attempts, model },
          `duck request failed: ${aiError.message}`,
        );
        throw aiError;
      }
    });
  }

  async #chatSerial(
    messages: ChatMessage[],
    options: ChatOptions,
    model: string,
    started: number,
  ): Promise<AIResponse> {
    const timeoutMs = options.timeoutMs ?? this.#settings.timeoutMs;
    const stream = Boolean((options.stream ?? this.#settings.stream) && options.onDelta);
    const wire = toDuckMessages(messages, this.#settings.maxChars);
    if (wire.truncated) {
      this.#logger.warn(
        { maxChars: this.#settings.maxChars },
        'duck: conversation truncated to fit the duck.ai length limit',
      );
    }

    const controller = new AbortController();
    let timedOut = false;
    const external = options.signal;
    const onExternalAbort = (): void => controller.abort();
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener('abort', onExternalAbort, { once: true });
    }

    const transportError = (error: unknown): AIError => {
      if (external?.aborted) {
        return new AIError('duck: request aborted by caller', {
          kind: 'aborted',
          attempts: 1,
          retryable: false,
          cause: error,
        });
      }
      if (timedOut || isAbortLike(error)) {
        return new AIError(`duck: request timed out after ${timeoutMs}ms`, {
          kind: 'timeout',
          attempts: 1,
          retryable: true,
          cause: error,
        });
      }
      return new AIError(`duck: network error: ${errorMessage(error)}`, {
        kind: 'network',
        attempts: 1,
        retryable: true,
        cause: error,
      });
    };

    try {
      let lastChallengeType = 'ERR_CHALLENGE';
      for (let attempt = 1; attempt <= this.#settings.maxChallengeAttempts; attempt += 1) {
        if (external?.aborted) throw transportError(new Error('aborted'));
        if (timedOut) throw transportError(new Error('timeout'));

        const fe = await this.#feVersion(controller.signal).catch((error: unknown) => {
          if (external?.aborted || timedOut) throw transportError(error);
          return undefined; // version header is best-effort; retry next call
        });

        // Fresh challenge per attempt: a 418 response carries no new one.
        let challenge: string | null;
        try {
          const statusRes = await this.#fetch(`${this.#settings.baseUrl}/duckchat/v1/status`, {
            method: 'GET',
            headers: this.#headers(fe, { 'x-vqd-accept': '1' }),
            signal: controller.signal,
          });
          challenge = statusRes.headers.get('x-vqd-hash-1');
          if (!statusRes.ok) throw await this.#httpError(statusRes, attempt, model);
          await statusRes.text().catch(() => '');
        } catch (error) {
          if (error instanceof AIError) throw error;
          throw transportError(error);
        }
        if (!challenge) {
          lastChallengeType = 'ERR_CHALLENGE';
          continue;
        }

        let solved: string;
        try {
          solved = await this.#solve(challenge, {
            userAgent: this.#settings.userAgent,
            beVersion: fe?.tag ?? '',
            feHash: fe?.sha ?? '',
          });
        } catch (error) {
          if (error instanceof AIError) throw error; // e.g. jsdom missing
          this.#logger.warn({ attempt, error: errorMessage(error) }, 'duck: challenge solve failed; retrying with a fresh challenge');
          lastChallengeType = 'ERR_CHALLENGE';
          continue;
        }

        const signals = Buffer.from(
          JSON.stringify({
            start: 0,
            events: [{ name: 'action', delta: 1200, trusted: true }],
            end: 1500,
          }),
        ).toString('base64');

        let res: Response;
        try {
          res = await this.#fetch(`${this.#settings.baseUrl}/duckchat/v1/chat`, {
            method: 'POST',
            headers: this.#headers(fe, {
              'Content-Type': 'application/json',
              Accept: 'text/event-stream',
              'x-fe-signals': signals,
              'X-Vqd-Hash-1': solved,
            }),
            body: JSON.stringify({
              model,
              messages: wire.messages,
              canUseTools: false,
              reasoningEffort: model.includes('gpt-oss') ? 'low' : 'none',
              canUseApproxLocation: null,
              canDelegateImageGeneration: null,
              canShowGreeting: false,
            }),
            signal: controller.signal,
          });
        } catch (error) {
          throw transportError(error);
        }

        if (res.status === 418) {
          const body = await res.text().catch(() => '');
          lastChallengeType = /ERR_[A-Z_]+/.exec(body)?.[0] ?? 'ERR_CHALLENGE';
          this.#logger.warn(
            { attempt, maxAttempts: this.#settings.maxChallengeAttempts, type: lastChallengeType },
            'duck: 418 challenge rejected; re-solving a fresh challenge',
          );
          continue;
        }
        if (!res.ok) throw await this.#httpError(res, attempt, model);

        const content = await this.#readSse(res, stream ? options.onDelta : undefined).catch(
          (error: unknown) => {
            if (error instanceof AIError) throw error;
            throw transportError(error);
          },
        );
        if (content.trim() === '') {
          throw new AIError('duck: empty response from duck.ai (no assistant text in stream)', {
            kind: 'server',
            status: res.status,
            attempts: attempt,
            retryable: true,
          });
        }
        return { content, model, ms: Date.now() - started, finishReason: 'stop' };
      }

      const bnLimited = lastChallengeType === 'ERR_BN_LIMIT';
      throw new AIError(
        bnLimited
          ? 'duck: duck.ai returned ERR_BN_LIMIT (this IP is botnet/rate limited by duck.ai); not retrying further'
          : `duck: duck.ai challenge rejected after ${this.#settings.maxChallengeAttempts} attempts (${lastChallengeType})`,
        {
          kind: bnLimited ? 'rate_limit' : 'auth',
          status: 418,
          attempts: this.#settings.maxChallengeAttempts,
          retryable: false,
        },
      );
    } finally {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternalAbort);
    }
  }

  #headers(fe: FeVersion | undefined, extra: Record<string, string>): Record<string, string> {
    return {
      'User-Agent': this.#settings.userAgent,
      Origin: 'https://duck.ai',
      Referer: 'https://duck.ai/',
      'Accept-Language': 'en-US,en;q=0.9',
      ...(fe ? { 'x-fe-version': fe.header } : {}),
      ...extra,
    };
  }

  /** Scrape + cache the frontend version markers from the duck.ai homepage. */
  async #feVersion(signal: AbortSignal): Promise<FeVersion | undefined> {
    if (feVersionCache && Date.now() - feVersionCache.at < FE_VERSION_TTL_MS) {
      return feVersionCache.value;
    }
    const res = await this.#fetch(`${this.#settings.baseUrl}/`, {
      method: 'GET',
      headers: { 'User-Agent': this.#settings.userAgent, Accept: 'text/html' },
      signal,
    });
    const html = await res.text();
    const tag = /data-version-tag="([^"]+)"/.exec(html)?.[1];
    const sha = /data-version-sha="([^"]+)"/.exec(html)?.[1];
    if (!tag || !sha) return undefined;
    const value: FeVersion = { tag, sha, header: `${tag}-${sha}` };
    feVersionCache = { value, at: Date.now() };
    return value;
  }

  async #httpError(res: Response, attempt: number, model: string): Promise<AIError> {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, ERROR_BODY_LIMIT);
    } catch {
      /* status alone is enough */
    }
    const type = /ERR_[A-Z_]+/.exec(detail)?.[0];
    let kind: AIErrorKind = 'unknown';
    let retryable = false;
    if (res.status === 429 || type === 'ERR_RATE_LIMIT' || type === 'ERR_BN_LIMIT') {
      kind = 'rate_limit';
      retryable = false; // surfaced, never blindly retried
    } else if (res.status === 404) {
      return new AIError(
        `duck: HTTP 404 for model "${model}"${type ? ` [${type}]` : ''}. Available free models: ${DUCK_MODELS.join(', ')}`,
        { kind: 'bad_request', status: 404, attempts: attempt, retryable: false },
      );
    } else if (res.status === 400 || res.status === 422) {
      kind = 'bad_request';
    } else if (res.status === 401 || res.status === 403) {
      kind = 'auth';
    } else if (res.status === 408) {
      kind = 'timeout';
      retryable = true;
    } else if (res.status >= 500) {
      kind = 'server';
      retryable = true;
    } else if (res.status >= 400) {
      kind = 'bad_request';
    }
    return new AIError(
      `duck: HTTP ${res.status}${type ? ` [${type}]` : ''}${detail ? `: ${detail}` : ''}`,
      { kind, status: res.status, attempts: attempt, retryable },
    );
  }

  /** Read the SSE body, forwarding each assistant delta when streaming. */
  async #readSse(res: Response, onDelta: ((delta: string) => void) | undefined): Promise<string> {
    let content = '';
    const handleLine = (rawLine: string): void => {
      const line = rawLine.replace(/\r$/, '');
      if (!line.startsWith('data:')) return;
      const delta = extractDuckDelta(line.slice(5));
      if (delta === undefined) return;
      content += delta;
      if (onDelta) {
        try {
          onDelta(delta);
        } catch (error) {
          this.#logger.warn({ error: errorMessage(error) }, 'duck: onDelta handler threw; ignoring');
        }
      }
    };

    const body = res.body;
    if (!body || typeof body.getReader !== 'function') {
      for (const line of (await res.text()).split('\n')) handleLine(line);
      return content;
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (value) buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
        if (done) break;
      }
      buffer += decoder.decode();
      for (const line of buffer.split('\n')) handleLine(line);
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* stream already gone */
      }
    }
    return content;
  }

  /**
   * Liveness probe against the status endpoint. Proves duck.ai is reachable
   * and issuing challenges; it cannot prove a chat will pass the challenge
   * (IP reputation decides that). Never throws, never chats.
   */
  async health(): Promise<{ ok: boolean; detail?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    try {
      const fe = await this.#feVersion(controller.signal).catch(() => undefined);
      const res = await this.#fetch(`${this.#settings.baseUrl}/duckchat/v1/status`, {
        method: 'GET',
        headers: this.#headers(fe, { 'x-vqd-accept': '1' }),
        signal: controller.signal,
      });
      await res.text().catch(() => '');
      if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
      const hasChallenge = Boolean(res.headers.get('x-vqd-hash-1'));
      return {
        ok: hasChallenge,
        detail: hasChallenge
          ? `reachable, challenge issued; models: ${DUCK_MODELS.join(', ')} (keyless)`
          : 'reachable but no challenge header returned',
      };
    } catch (error) {
      return { ok: false, detail: errorMessage(error) };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Build the ProviderFactory registered under the name `duck`.
 * `pluginConfig` is the frozen `config` block from plugin.json.
 */
export function createDuckProviderFactory(
  pluginConfig: Record<string, unknown> = {},
): ProviderFactory {
  return (cfg, deps) =>
    new DuckProvider(resolveDuckSettings(cfg, pluginConfig), {
      logger: deps.logger,
      events: deps.events,
      botId: deps.botId,
      fetchImpl: deps.fetchImpl,
    });
}
