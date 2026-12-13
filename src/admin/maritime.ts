/**
 * Maritime BYO contract endpoints: GET /health, POST /chat, GET /schedules
 * (plus an authenticated GET /readyz). Maritime is a compatibility target
 * only; the primary deployment is a local always-on Node.js process
 * (docs/DEPLOY.md). These routes live on the admin port, before the static
 * WebUI and outside /api, because the platform probes them at the root.
 *
 * Security model:
 * - /health is unauthenticated, minimal ({status:"ok"}) and side-effect
 *   free: no audit write, no wake hook, no state reads beyond the process
 *   answering HTTP.
 * - /chat, /schedules and /readyz share one gate. When a token is
 *   configured (MOHO_MARITIME_CHAT_TOKEN env secret, or injected options)
 *   callers must present it via `x-maritime-token` or `Authorization:
 *   Bearer`. When no token is configured, only loopback peers are allowed
 *   and non-loopback callers get 503 explaining the missing configuration
 *   (never a silently open endpoint that burns model quota). Loopback
 *   trust assumes no same-host reverse proxy forwards untrusted traffic;
 *   behind a proxy, configure the token.
 * - /chat is rate limited per peer address and per conversation queue.
 * - The request `context` field is accepted for contract compatibility and
 *   then dropped: it is never persisted, never logged and never passed to
 *   the pipeline/prompt. Only {message, source, conversationId} cross into
 *   the runner, which is the formal MessagePipeline entry (memory, plugins
 *   and session state intact), not the isolated debug-chat bypass.
 */
import crypto from "node:crypto";
import type { FutureTask } from "../tasks/future-task.js";

export interface MaritimeChatInput {
  message: string;
  /** Sanitized caller label; becomes the pipeline author identity suffix. */
  source: string;
  /** Sanitized conversation id; maps to the pipeline session channel. */
  conversationId: string;
}

export type MaritimeChatRunner = (input: MaritimeChatInput) => Promise<string>;

/**
 * Desensitized summary of one finished maritime turn, for trace
 * recording. Content crosses only as length + truncated SHA-256.
 */
export interface MaritimeTraceEvent {
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  conversationId: string;
  source: string;
  status: "ok" | "error";
  inputChars: number;
  inputHash: string | null;
  outputChars: number;
  outputHash: string | null;
  errorSummary?: string;
}

export type MaritimeTraceRecorder = (event: MaritimeTraceEvent) => void;

function fingerprint(text: string): { chars: number; hash: string | null } {
  if (!text) return { chars: 0, hash: null };
  return {
    chars: text.length,
    hash: crypto.createHash("sha256").update(text).digest("hex").slice(0, 16),
  };
}

export type SchedulerMode = "in-process" | "maritime";

export interface MaritimeOptions {
  /** Formal pipeline entry; absent = /chat answers 503, never a fake reply. */
  chat?: MaritimeChatRunner;
  /** Overrides MOHO_MARITIME_CHAT_TOKEN (tests / embedding). */
  token?: string;
  rateLimitPerMinute?: number;
  /** How long /chat waits before acking and delivering next turn. */
  chatTimeoutMs?: number;
  schedulerMode?: SchedulerMode;
  /**
   * Called on authenticated /chat and /schedules hits. In maritime
   * scheduler mode the host wires this to FutureTaskRunner.pollOnce() so
   * due work runs on platform wake instead of in-process timers.
   */
  onWake?: () => void;
  now?: () => number;
  /**
   * Trace recorder for finished /chat turns. The host wires this to
   * the trace store; absent in bare service tests (no recording).
   * Recorder failures never affect the chat reply.
   */
  onTrace?: MaritimeTraceRecorder;
}

export class MaritimeError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Machine-readable error code, mirrored in the HTTP error body. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "MaritimeError";
  }
}

/**
 * No running bot with a real (non-mock) provider: /chat refuses
 * honestly with the same code/message shape webchat uses
 * (`provider_unavailable`), instead of serving canned mock replies.
 */
export class MaritimeChatUnavailableError extends MaritimeError {
  constructor(message = "no running bot with an available provider") {
    super(503, message, "provider_unavailable");
    this.name = "MaritimeChatUnavailableError";
  }
}

/** True for a provider name that means canned/offline replies. */
export function isMockProviderName(name: string | undefined | null): boolean {
  return !name || name === "none" || name === "mock" || name.endsWith(":mock");
}

export const MARITIME_ACK =
  "正在处理中，请稍后再次发送消息获取回复。";
export const MARITIME_FAILURE = "（处理失败，请稍后再试）";
export const MARITIME_EMPTY = "（暂时没有回复，请稍后再试）";

const MAX_MESSAGE_CHARS = 4_000;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SOURCE_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * Validate the POST /chat body. `context` is deliberately not read into the
 * result: dropping it here is what guarantees it cannot reach disk, logs or
 * the prompt downstream.
 */
export function parseMaritimeChatBody(body: Record<string, unknown>): MaritimeChatInput {
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) throw new MaritimeError(400, "message (non-empty string) required");
  if (message.length > MAX_MESSAGE_CHARS) {
    throw new MaritimeError(400, `message too long (max ${MAX_MESSAGE_CHARS} chars)`);
  }
  if (message.includes("\u0000")) throw new MaritimeError(400, "message contains NUL");
  const conversationId =
    body.conversation_id === undefined || body.conversation_id === null || body.conversation_id === ""
      ? "default"
      : String(body.conversation_id);
  if (!ID_PATTERN.test(conversationId)) throw new MaritimeError(400, "invalid conversation_id");
  const source =
    body.source === undefined || body.source === null || body.source === ""
      ? "maritime"
      : String(body.source);
  if (!SOURCE_PATTERN.test(source)) throw new MaritimeError(400, "invalid source");
  return { message, source, conversationId };
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const value = address.trim().toLowerCase();
  return (
    value === "::1" ||
    value === "::ffff:127.0.0.1" ||
    /^127(?:\.\d{1,3}){3}$/.test(value) ||
    /^::ffff:127(?:\.\d{1,3}){3}$/.test(value)
  );
}

function timingSafeStringEqual(left: string, right: string): boolean {
  const a = crypto.createHash("sha256").update(left).digest();
  const b = crypto.createHash("sha256").update(right).digest();
  return crypto.timingSafeEqual(a, b) && left.length === right.length;
}

export type MaritimeAuthResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

export function authorizeMaritime(input: {
  configuredToken: string;
  providedToken: string;
  remoteAddress: string | undefined;
}): MaritimeAuthResult {
  const configured = input.configuredToken.trim();
  if (configured) {
    if (input.providedToken && timingSafeStringEqual(input.providedToken, configured)) {
      return { ok: true };
    }
    return { ok: false, status: 401, error: "unauthorized" };
  }
  if (isLoopbackAddress(input.remoteAddress)) return { ok: true };
  return {
    ok: false,
    status: 503,
    error:
      "maritime chat token not configured: set MOHO_MARITIME_CHAT_TOKEN (env secret) to allow non-loopback callers",
  };
}

/** Fixed-window per-key limiter; keys are peer addresses, never tokens. */
export class MaritimeRateLimiter {
  readonly #limit: number;
  readonly #now: () => number;
  readonly #hits = new Map<string, number[]>();

  constructor(limitPerMinute: number, now: () => number = Date.now) {
    this.#limit = Math.max(1, Math.floor(limitPerMinute) || 1);
    this.#now = now;
  }

  take(key: string): { ok: true } | { ok: false; retryAfterSec: number } {
    const now = this.#now();
    const windowStart = now - 60_000;
    const list = (this.#hits.get(key) ?? []).filter((at) => at > windowStart);
    if (list.length >= this.#limit) {
      this.#hits.set(key, list);
      const retryAfterSec = Math.max(1, Math.ceil((list[0]! + 60_000 - now) / 1000));
      return { ok: false, retryAfterSec };
    }
    list.push(now);
    this.#hits.set(key, list);
    if (this.#hits.size > 10_000) {
      for (const [k, v] of this.#hits) {
        if (v.every((at) => at <= windowStart)) this.#hits.delete(k);
      }
    }
    return { ok: true };
  }
}

interface ConversationState {
  ready: Array<string | MaritimeError>;
  waiters: Set<(value: string | MaritimeError | undefined) => void>;
  queue: Promise<void>;
  pending: number;
  lastAt: number;
}

const MAX_PENDING_PER_CONVERSATION = 5;
const CONVERSATION_TTL_MS = 60 * 60_000;

/**
 * Runs chat turns through the injected pipeline runner, serialized per
 * conversation. A turn that exceeds the wait budget keeps running in the
 * background; its reply is delivered on the next POST for the same
 * conversation (responses are handed out in order, one per POST). This is
 * what keeps POST /chat inside the platform 30s budget without dropping
 * slow work or bypassing the pipeline.
 */
export class MaritimeChatService {
  readonly #runner: MaritimeChatRunner | undefined;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #onError: (error: unknown) => void;
  readonly #onTrace: MaritimeTraceRecorder | undefined;
  readonly #conversations = new Map<string, ConversationState>();

  constructor(
    runner: MaritimeChatRunner | undefined,
    options: {
      timeoutMs?: number;
      now?: () => number;
      onError?: (error: unknown) => void;
      onTrace?: MaritimeTraceRecorder;
    } = {},
  ) {
    this.#runner = runner;
    this.#timeoutMs = options.timeoutMs ?? 25_000;
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError ?? (() => {});
    this.#onTrace = options.onTrace;
  }

  #trace(
    input: MaritimeChatInput,
    startedAt: number,
    status: "ok" | "error",
    output: string,
    error?: unknown,
  ): void {
    if (!this.#onTrace) return;
    try {
      const finishedAt = this.#now();
      const inputPrint = fingerprint(input.message);
      const outputPrint = fingerprint(output);
      this.#onTrace({
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - startedAt),
        conversationId: input.conversationId,
        source: input.source,
        status,
        inputChars: inputPrint.chars,
        inputHash: inputPrint.hash,
        outputChars: outputPrint.chars,
        outputHash: outputPrint.hash,
        ...(status === "error"
          ? { errorSummary: error instanceof Error ? error.message : String(error) }
          : {}),
      });
    } catch {
      /* trace recording must never break the chat turn */
    }
  }

  get configured(): boolean {
    return Boolean(this.#runner);
  }

  async submit(input: MaritimeChatInput): Promise<{ response: string; pending: boolean }> {
    if (!this.#runner) throw new MaritimeChatUnavailableError("maritime chat pipeline unavailable");
    this.#sweep();
    let state = this.#conversations.get(input.conversationId);
    if (!state) {
      state = { ready: [], waiters: new Set(), queue: Promise.resolve(), pending: 0, lastAt: this.#now() };
      this.#conversations.set(input.conversationId, state);
    }
    if (state.pending >= MAX_PENDING_PER_CONVERSATION) {
      throw new MaritimeError(429, "too many pending messages for this conversation");
    }
    state.lastAt = this.#now();
    state.pending += 1;
    const runner = this.#runner;
    state.queue = state.queue.then(async () => {
      const startedAt = this.#now();
      try {
        const text = (await runner(input)).trim();
        // Never surface internal prompt scaffolding or canned mock
        // echo as a chat reply: the untrusted-data guard envelope and
        // the mock provider's "[mock] you said:" echo are internal
        // artifacts, not answers. A mock echo means no real provider
        // answered, so refuse like webchat does.
        if (/^\[mock\] you said:/.test(text)) {
          throw new MaritimeChatUnavailableError();
        }
        const leaked = text.includes('"type":"untrusted_data"')
          || text.includes('"type": "untrusted_data"');
        this.#trace(input, startedAt, leaked ? "error" : "ok", leaked ? "" : text);
        state!.ready.push(leaked ? MARITIME_FAILURE : text || MARITIME_EMPTY);
      } catch (error) {
        this.#onError(error);
        this.#trace(input, startedAt, "error", "", error);
        // Honest refusals (provider unavailable etc.) propagate as
        // HTTP errors; only unexpected runner failures degrade to
        // the canned failure line.
        state!.ready.push(error instanceof MaritimeError ? error : MARITIME_FAILURE);
      } finally {
        state!.pending -= 1;
        state!.lastAt = this.#now();
        while (state!.ready.length > 0 && state!.waiters.size > 0) {
          const wake = state!.waiters.values().next().value as (value: string | MaritimeError | undefined) => void;
          state!.waiters.delete(wake);
          wake(state!.ready.shift());
        }
      }
    });
    const delivered = await this.#waitReady(state);
    if (delivered instanceof MaritimeError) throw delivered;
    if (delivered !== undefined) return { response: delivered, pending: false };
    return { response: MARITIME_ACK, pending: true };
  }

  async #waitReady(state: ConversationState): Promise<string | MaritimeError | undefined> {
    if (state.ready.length > 0) return state.ready.shift();
    return await new Promise<string | MaritimeError | undefined>((resolve) => {
      const wake = (value: string | MaritimeError | undefined) => {
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        state.waiters.delete(wake);
        resolve(undefined);
      }, this.#timeoutMs);
      timer.unref?.();
      state.waiters.add(wake);
    });
  }

  #sweep(): void {
    const cutoff = this.#now() - CONVERSATION_TTL_MS;
    for (const [id, state] of this.#conversations) {
      if (state.pending === 0 && state.ready.length === 0 && state.lastAt < cutoff) {
        this.#conversations.delete(id);
      }
    }
  }
}

export interface MaritimeSchedule {
  id: string;
  kind: "future-task" | "interval";
  /** Future-task type (payload is never exposed). */
  type?: string;
  /** Interval task name; interval tasks only run while the process is awake. */
  name?: string;
  status?: string;
  paused?: boolean;
  /** ISO wake time for future tasks; null for in-process interval tasks. */
  next_run_at: string | null;
  scheduled_at?: string;
}

export function projectSchedules(
  futureTasks: readonly FutureTask[],
  intervalTasks: readonly { id: string; name: string; paused?: boolean; state?: string }[],
): MaritimeSchedule[] {
  const schedules: MaritimeSchedule[] = futureTasks
    .filter((task) => task.status === "pending")
    .sort((a, b) => a.scheduledAt - b.scheduledAt)
    .map((task) => ({
      id: task.id,
      kind: "future-task" as const,
      type: task.type,
      status: task.status,
      next_run_at: new Date(task.scheduledAt).toISOString(),
      scheduled_at: new Date(task.scheduledAt).toISOString(),
    }));
  for (const task of intervalTasks) {
    schedules.push({
      id: task.id,
      kind: "interval",
      name: task.name,
      status: task.state,
      paused: task.paused ?? false,
      next_run_at: null,
    });
  }
  return schedules;
}

export function maritimeTokenFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return (env.MOHO_MARITIME_CHAT_TOKEN ?? "").trim();
}

export function schedulerModeFromEnv(env: NodeJS.ProcessEnv = process.env): SchedulerMode {
  return env.MOHO_SCHEDULER_MODE?.trim().toLowerCase() === "maritime" ? "maritime" : "in-process";
}

export function maritimeRateLimitFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.MOHO_MARITIME_CHAT_RATE_PER_MINUTE);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 20;
}

export function maritimeChatTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.MOHO_MARITIME_CHAT_TIMEOUT_MS);
  // Stay inside the platform 30s budget even if misconfigured.
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), 29_000) : 25_000;
}
