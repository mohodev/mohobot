/**
 * AstrBot webchat streaming runs (second wave 16).
 *
 * This module owns the run lifecycle behind the chat routes registered in
 * `chat.ts` (POST /api/v1/chat, GET /api/v1/chat/runs/{run_id}/stream,
 * POST .../sessions/{session_id}/stop, .../regenerate and
 * POST /api/v1/chat/threads/{thread_id}/messages). It deliberately exports
 * an empty `routes` array: route registration stays in `chat.ts`, because
 * the v1 registry hard-errors on duplicate method+path pairs and the
 * generated barrel spreads every domain file. Registering the same paths
 * here would break the barrel; the handlers below are wired into the
 * existing chat.ts route entries instead (status degraded -> real).
 *
 * Formal pipeline, never debug-chat: a run is executed by an injected
 * {@link ChatRunner}. Production wiring (src/index.ts) builds one with
 * {@link createPipelineChatRunner}, which feeds a synthetic DM
 * `MohoMessage` (platform `webchat`, `mentionsBot: true`, never
 * `isBotManager`) into the bot's real `MessagePipeline.handle` with a
 * per-run send override, so memory, plugins, privacy/social decisions,
 * talk governor, rate limiting and ReplyPlan delivery all apply exactly
 * as for a Discord DM. ReplyPlan segments captured from the send
 * override are the streamed `plain` events (raw provider deltas are a
 * control protocol and are never exposed). The inherited pipeline
 * semantics therefore apply to webchat too: the 3s topic-buffer quiet
 * window, interrupt-and-merge on a newer direct summon (surfaced as
 * `follow_up_captured`), and friendly fallback replies on model failure
 * (surfaced as an explicit `error` event, not a fake bot turn).
 *
 * Without a wired runner, or without a running bot/provider, the stream
 * carries an explicit `error` event (`provider_unavailable`); nothing is
 * faked. Per-request `selected_provider`/`selected_model` and the
 * reasoning/genui flags are carried in the runner input for future use
 * but the formal pipeline is authoritative today: the bot's configured
 * provider answers, and no reasoning stream is exposed.
 *
 * SSE event shapes mirror the frontend consumer
 * (dashboard/src/composables/useMessages.ts processStreamPayload):
 * `run_started {run_id,session_id,turn_id}`, `user_message_saved
 * {id,created_at,turn_id}`, `plain` (data = text chunk), `complete`
 * (data = final text), `message_saved {id,created_at,turn_id,refs?}`,
 * `agent_stats`, `error {code,message}`, `break` (data = partial text,
 * on stop), `follow_up_captured {target_run_id}`, `run_snapshot
 * {run_id,session_id,turn_id,status,revision,content}` (resume), `end`.
 * The transport writes each yielded object as one `data:` frame.
 *
 * Turn persistence goes through ChatStore.appendMessage: the user turn
 * is saved before the run starts (except `_skip_user_history` /
 * regenerate / button interactions), the bot turn on success, an
 * `error` part record on failure, and the partial text on stop when
 * segments were already delivered. Regenerate rewrites the target bot
 * record in place on success and keeps it untouched on failure. Thread
 * turns live under the pseudo-session key `thread:{thread_id}` in the
 * same chat_messages table, so they never pollute the parent history.
 *
 * Disconnect is not cancellation: a dropped SSE connection only removes
 * that subscriber; the run continues and can be resumed via
 * GET /chat/runs/{run_id}/stream (snapshot + later events) or seen in
 * `active_runs`. The stop route is the real cancellation path (aborts
 * the runner signal, which the pipeline links into its generation
 * controller). Finished runs are retained briefly for resume, then
 * swept. A run timeout aborts the signal and fails the run even if the
 * runner ignores it.
 */
import { randomUUID } from 'node:crypto';

import type { MohoMessage, OutboundMessage } from '../../../core/types.js';
import type { PipelineRunOptions, PipelineRunOutcome } from '../../../pipeline/pipeline.js';
import type { V1Context, V1Route } from '../registry.js';
import {
  bodyOf, depsOf, err, intOf, ok, paramsOf, principalIdOf, recordText, storeFor, str,
  threadSessionKey,
  type ChatRecord, type ChatSessionRow, type ChatStore, type Rec, type Result,
} from './chat-store.js';
import {
  fingerprint, recordTraceSafe, tokensFromAgentStats, type TraceDeps,
} from './trace-store.js';

/** Empty on purpose; see the module header (chat.ts owns registration). */
export const routes: V1Route[] = [];

/* ------------------------------------------------------------------ */
/* Runner contract                                                     */
/* ------------------------------------------------------------------ */

export interface ChatRunnerEvent {
  type: string;
  data?: unknown;
  chain_type?: string;
  [key: string]: unknown;
}

export interface ChatRunnerInput {
  runId: string;
  sessionId: string;
  turnId: string;
  creator: string;
  platformId: string;
  /** Plain text extracted from the message parts. */
  text: string;
  parts: unknown[];
  selectedProvider?: string;
  selectedModel?: string;
  locale?: string;
  flags?: Rec;
  thread?: { threadId: string; parentMessageId: number; selectedText: string };
  regenerate?: { messageId: number };
  skipUserHistory?: boolean;
  signal: AbortSignal;
  emit: (event: ChatRunnerEvent) => void;
}

export interface ChatRunnerResult {
  /** Final reply text; defaults to the accumulated `plain` chunks. */
  text?: string;
  /** Full bot message parts, when the runner produces richer content. */
  parts?: unknown[];
  reasoning?: string;
  agentStats?: unknown;
  refs?: unknown;
  outcome?: 'replied' | 'merged' | 'skipped' | 'ai_failed';
  mergedIntoRunId?: string;
  reason?: string;
  /** Actual answering bot/provider/model, for trace recording. */
  botId?: string;
  provider?: string;
  model?: string;
}

export type ChatRunner = (input: ChatRunnerInput) => Promise<ChatRunnerResult>;

/** No running bot / no usable provider: explicit error, never fake stream. */
export class ChatRunnerUnavailableError extends Error {
  readonly code = 'provider_unavailable';
  constructor(message = 'no running bot with an available provider') {
    super(message);
    this.name = 'ChatRunnerUnavailableError';
  }
}

interface ChatRunDeps {
  chatRunner?: ChatRunner;
  chatRunTimeoutMs?: number;
  opts?: { chatRunner?: ChatRunner; chatRunTimeoutMs?: number };
}

function runnerOf(ctx: V1Context): ChatRunner | undefined {
  const deps = depsOf(ctx) as ChatRunDeps;
  const runner = deps.chatRunner ?? deps.opts?.chatRunner;
  return typeof runner === 'function' ? runner : undefined;
}

const DEFAULT_RUN_TIMEOUT_MS = 180_000;
const FINISHED_RUN_RETENTION_MS = 10 * 60_000;
const MAX_RETAINED_RUNS = 200;
const MAX_TEXT_CHARS = 20_000;

function runTimeoutMs(ctx: V1Context): number {
  const deps = depsOf(ctx) as ChatRunDeps;
  const raw = deps.chatRunTimeoutMs ?? deps.opts?.chatRunTimeoutMs;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.min(raw, 30 * 60_000)
    : DEFAULT_RUN_TIMEOUT_MS;
}

/* ------------------------------------------------------------------ */
/* Pipeline adapter (production runner)                                */
/* ------------------------------------------------------------------ */

export interface PipelineChatBot {
  id: string;
  running: boolean;
  /** Provider name from the bot snapshot; `mock`/`none` are unavailable. */
  provider?: string;
  model?: string;
  handle: (message: MohoMessage, options: PipelineRunOptions) => Promise<PipelineRunOutcome>;
}

function outboundText(out: OutboundMessage): string {
  if (out.content) return out.content;
  const embed = out.embed;
  if (!embed) return '';
  return [
    embed.title ?? '',
    embed.description ?? '',
    ...(embed.fields ?? []).map((field) => `${field.name}: ${field.value}`),
  ].filter(Boolean).join('\n');
}

/**
 * Build the production runner over the bots' formal pipelines. The first
 * running bot with a real (non-mock) provider answers; a mock provider
 * means the credential is missing, which must surface as
 * `provider_unavailable` instead of canned replies masquerading as chat.
 */
export function createPipelineChatRunner(deps: { bots: () => PipelineChatBot[] }): ChatRunner {
  return async (input) => {
    let bots: PipelineChatBot[] = [];
    try {
      bots = deps.bots() ?? [];
    } catch {
      bots = [];
    }
    const bot = bots.find((candidate) => candidate.running
      && candidate.provider && candidate.provider !== 'none'
      && candidate.provider !== 'mock' && !candidate.provider.endsWith(':mock'));
    if (!bot) throw new ChatRunnerUnavailableError();

    const channelId = input.thread
      ? `webchat:${input.sessionId}:thread:${input.thread.threadId}`
      : `webchat:${input.sessionId}`;
    const content = input.thread
      ? `（引用选中的内容：「${input.thread.selectedText}」）\n${input.text}`
      : input.text;
    const message: MohoMessage = {
      // The run id doubles as the pipeline message id so an
      // interrupt-and-merge can name the follow-up run it merged into.
      id: input.runId,
      platform: 'webchat',
      botId: bot.id,
      channel: { id: channelId, dm: true, name: 'webchat' },
      author: {
        id: `webchat:${input.creator}`,
        username: input.creator,
        displayName: input.creator,
        bot: false,
        // Never grant control-plane authority from chat text or from the
        // admin principal: `?` commands stay inert in webchat.
        isBotManager: false,
      },
      content,
      mentionsBot: true,
      attachments: [],
      createdAt: Date.now(),
    };

    const segments: string[] = [];
    const outcome = await bot.handle(message, {
      signal: input.signal,
      send: async (out) => {
        const text = outboundText(out);
        if (text) {
          segments.push(text);
          // Segments join with '\n' in the persisted turn (planText);
          // stream the separator with later segments so the frontend's
          // plain concatenation matches the final text exactly.
          input.emit({ type: 'plain', data: segments.length > 1 ? `\n${text}` : text });
        }
        return { status: 'delivered' as const, messageId: input.runId };
      },
    });

    const identity = { botId: bot.id, provider: bot.provider, model: bot.model };
    if (outcome.outcome === 'merged') {
      return {
        outcome: 'merged',
        mergedIntoRunId: outcome.mergedInto,
        text: segments.join('\n'),
        ...identity,
      };
    }
    if (outcome.outcome === 'aborted') {
      // The domain layer owns stop/timeout presentation via the signal;
      // reaching here means the pipeline dropped the answer itself.
      return { outcome: 'skipped', reason: outcome.reason ?? 'aborted', text: segments.join('\n'), ...identity };
    }
    return {
      outcome: outcome.outcome,
      reason: outcome.reason,
      text: segments.join('\n'),
      ...identity,
    };
  };
}

/* ------------------------------------------------------------------ */
/* Run registry                                                        */
/* ------------------------------------------------------------------ */

type RunStatus = 'running' | 'completed' | 'failed' | 'stopped';

interface StreamEvent {
  type: string;
  data?: unknown;
  chain_type?: string;
  [key: string]: unknown;
}

interface ChatRun {
  runId: string;
  sessionId: string;
  /** ChatStore key bot/user turns are written to (thread pseudo-session). */
  storeKey: string;
  threadId?: string;
  creator: string;
  turnId: string;
  status: RunStatus;
  controller: AbortController;
  createdAt: number;
  finishedAt?: number;
  revision: number;
  text: string;
  events: StreamEvent[];
  listeners: Set<(event: StreamEvent) => void>;
  userRecord?: ChatRecord;
  botRecord?: ChatRecord;
  regenerateMessageId?: number;
  errorCode?: string;
  stopRequested: boolean;
  finalized: boolean;
  /* Trace summary fields, filled during executeRun and persisted by
   * finishRun. Content is fingerprinted at start; text is not kept. */
  traceDeps: TraceDeps;
  traceInputChars: number;
  traceInputHash: string | null;
  traceOutcome?: string;
  traceErrorSummary?: string;
  traceBotId?: string;
  traceProvider?: string;
  traceModel?: string;
  traceInputTokens: number | null;
  traceOutputTokens: number | null;
  traceCachedInputTokens: number | null;
  traceToolCalls: number;
}

const runs = new Map<string, ChatRun>();

function sweepRuns(now = Date.now()): void {
  for (const [runId, run] of runs) {
    if (run.status !== 'running' && run.finishedAt !== undefined
      && now - run.finishedAt > FINISHED_RUN_RETENTION_MS) {
      runs.delete(runId);
    }
  }
  if (runs.size > MAX_RETAINED_RUNS) {
    const finished = [...runs.values()]
      .filter((run) => run.status !== 'running')
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const run of finished) {
      if (runs.size <= MAX_RETAINED_RUNS) break;
      runs.delete(run.runId);
    }
  }
}

function publish(run: ChatRun, event: StreamEvent): void {
  run.revision += 1;
  run.events.push(event);
  for (const listener of [...run.listeners]) {
    try {
      listener(event);
    } catch {
      /* a broken subscriber must not break the run */
    }
  }
}

function runContent(run: ChatRun): Rec {
  return {
    type: 'bot',
    message: run.text ? [{ type: 'plain', text: run.text }] : [],
  };
}

function activeRunView(run: ChatRun): Rec {
  return {
    run_id: run.runId,
    session_id: run.sessionId,
    ...(run.threadId ? { thread_id: run.threadId } : {}),
    turn_id: run.turnId,
    status: run.status,
    revision: run.revision,
    content: runContent(run),
  };
}

/** Running runs for one session, for the session detail `active_runs`. */
export function activeRunsForSession(sessionId: string, creator?: string): Rec[] {
  sweepRuns();
  return [...runs.values()]
    // Thread runs are excluded: the session detail consumer would
    // otherwise restore a thread reply into the main conversation.
    .filter((run) => run.sessionId === sessionId && !run.threadId
      && run.status === 'running'
      && (creator === undefined || run.creator === creator))
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(activeRunView);
}

/** Test/ops introspection; not part of the HTTP surface. */
export function chatRunSnapshot(runId: string): Rec | undefined {
  const run = runs.get(runId);
  return run ? activeRunView(run) : undefined;
}

/**
 * Subscribe to a run's events from a revision. The returned async
 * iterable ends after the run's terminal `end` event; abandoning it
 * (client disconnect) only unsubscribes, the run itself continues.
 */
async function* subscribeRun(
  run: ChatRun,
  fromRevision: number,
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const queue: StreamEvent[] = [];
  let wake: (() => void) | undefined;
  const listener = (event: StreamEvent): void => {
    queue.push(event);
    wake?.();
    wake = undefined;
  };
  // Client disconnect only unsubscribes this stream; the run itself
  // is never aborted here and stays resumable.
  const onAbort = (): void => {
    wake?.();
    wake = undefined;
  };
  run.listeners.add(listener);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    let index = fromRevision;
    for (;;) {
      if (signal?.aborted) return;
      while (index < run.events.length) {
        const event = run.events[index]!;
        index += 1;
        yield event;
        if (event.type === 'end' || signal?.aborted) return;
      }
      if (run.status !== 'running') return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    run.listeners.delete(listener);
  }
}

/* ------------------------------------------------------------------ */
/* Input parsing                                                       */
/* ------------------------------------------------------------------ */

function creatorOf(ctx: V1Context): string {
  return principalIdOf(ctx) ?? 'guest';
}

function ownedSession(store: ChatStore, ctx: V1Context, sessionId: string): ChatSessionRow | undefined {
  if (!sessionId) return undefined;
  const session = store.getSession(sessionId);
  if (!session || session.creator !== creatorOf(ctx)) return undefined;
  return session;
}

interface ParsedParts {
  parts: Rec[];
  text: string;
  unsupported?: string;
  buttonOnly: boolean;
}

function parseParts(raw: unknown): ParsedParts | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) return undefined;
  const parts: Rec[] = [];
  const texts: string[] = [];
  let unsupported: string | undefined;
  let sawButton = false;
  let sawPlain = false;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    const part = entry as Rec;
    const type = str(part.type);
    if (!type) return undefined;
    parts.push(part);
    if (type === 'plain') {
      sawPlain = true;
      const text = typeof part.text === 'string' ? part.text : '';
      if (text) texts.push(text);
    } else if (type === 'reply') {
      const selected = str(part.selected_text);
      if (selected) texts.push(`（引用：「${selected}」）`);
    } else if (type === 'button_interaction') {
      sawButton = true;
      const callback = str(part.callback_data);
      if (callback) texts.push(callback);
    } else {
      // Attachment/image/file parts need the files domain to resolve
      // attachment_id into a pipeline attachment; until that wiring
      // exists they fail explicitly instead of being silently dropped.
      unsupported ??= type;
    }
  }
  return {
    parts,
    text: texts.join('\n').trim(),
    unsupported,
    buttonOnly: sawButton && !sawPlain,
  };
}

/* ------------------------------------------------------------------ */
/* Run execution                                                       */
/* ------------------------------------------------------------------ */

interface StartRunInput {
  ctx: V1Context;
  store: ChatStore;
  session: ChatSessionRow;
  storeKey: string;
  thread?: { threadId: string; parentMessageId: number; selectedText: string };
  parts: Rec[];
  text: string;
  unsupported?: string;
  /** Persist the user turn before running (false: skip/regenerate/button). */
  saveUser: boolean;
  turnId?: string;
  regenerateMessageId?: number;
}

function startRun(input: StartRunInput): ChatRun {
  sweepRuns();
  const { ctx, store, session } = input;
  const body = bodyOf(ctx);
  const run: ChatRun = {
    runId: randomUUID(),
    sessionId: session.session_id,
    storeKey: input.storeKey,
    threadId: input.thread?.threadId,
    creator: creatorOf(ctx),
    turnId: input.turnId || randomUUID(),
    status: 'running',
    controller: new AbortController(),
    createdAt: Date.now(),
    revision: 0,
    text: '',
    events: [],
    listeners: new Set(),
    regenerateMessageId: input.regenerateMessageId,
    stopRequested: false,
    finalized: false,
    traceDeps: depsOf(ctx) as TraceDeps,
    traceInputChars: fingerprint(input.text).chars,
    traceInputHash: fingerprint(input.text).hash,
    traceProvider: str(body.selected_provider) || undefined,
    traceModel: str(body.selected_model) || undefined,
    traceInputTokens: null,
    traceOutputTokens: null,
    traceCachedInputTokens: null,
    traceToolCalls: 0,
  };
  runs.set(run.runId, run);

  publish(run, {
    type: 'run_started',
    data: { run_id: run.runId, session_id: run.sessionId, turn_id: run.turnId },
  });
  if (input.saveUser) {
    run.userRecord = store.appendMessage(
      run.storeKey,
      { type: 'user', message: input.parts },
      { senderId: run.creator, senderName: run.creator, turnId: run.turnId },
    );
    publish(run, {
      type: 'user_message_saved',
      data: {
        id: run.userRecord.id,
        created_at: run.userRecord.created_at,
        turn_id: run.turnId,
      },
    });
  }

  void executeRun(run, input, body).catch(() => {
    /* executeRun finalizes the run itself; this is only a safety net */
  });
  return run;
}

function persistBotRecord(
  run: ChatRun,
  store: ChatStore,
  content: Rec & { type: string; message: unknown[] },
): ChatRecord {
  // The session may have been deleted mid-run; do not resurrect orphan
  // turns for it. The stream still completes for connected clients.
  if (!store.getSession(run.sessionId)) {
    return {
      id: 0,
      content,
      created_at: new Date().toISOString(),
      turn_id: run.turnId,
    };
  }
  if (run.regenerateMessageId !== undefined) {
    const updated = store.updateMessageContent(run.storeKey, run.regenerateMessageId, content);
    if (updated) return updated;
  }
  return store.appendMessage(run.storeKey, content, {
    senderId: 'bot',
    turnId: run.turnId,
  });
}

function finishRun(run: ChatRun, status: RunStatus): void {
  if (run.finalized) return;
  run.finalized = true;
  run.status = status;
  run.finishedAt = Date.now();
  // Trace recording is best-effort and never blocks the stream: a
  // disabled/misconfigured store simply records nothing. Recorded
  // before `end` so the trace is queryable once clients see completion.
  recordTraceSafe(run.traceDeps, {
    id: run.runId,
    source: 'chat',
    status: status === 'failed' ? 'error' : 'ok',
    outcome: run.traceOutcome
      ?? (status === 'failed' ? 'failed' : status === 'stopped' ? 'stopped' : 'completed'),
    startedAt: run.createdAt,
    finishedAt: run.finishedAt,
    botId: run.traceBotId,
    sessionId: run.sessionId,
    actorId: run.creator,
    provider: run.traceProvider,
    model: run.traceModel,
    inputChars: run.traceInputChars,
    inputHash: run.traceInputHash,
    outputText: run.text,
    inputTokens: run.traceInputTokens,
    outputTokens: run.traceOutputTokens,
    cachedInputTokens: run.traceCachedInputTokens,
    toolCalls: run.traceToolCalls,
    errorCode: run.errorCode,
    errorSummary: run.traceErrorSummary,
  });
  publish(run, { type: 'end', data: { run_id: run.runId, status } });
  run.listeners.clear();
}

async function executeRun(run: ChatRun, input: StartRunInput, body: Rec): Promise<void> {
  const { ctx, store, session } = input;
  const timeoutMs = runTimeoutMs(ctx);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    run.controller.abort();
  }, timeoutMs);
  timer.unref?.();

  const fail = (code: string, message: string): void => {
    run.errorCode = code;
    run.traceOutcome = 'failed';
    run.traceErrorSummary = message;
    // Persist the failure as an error-part bot turn (the frontend renders
    // it in history), except regenerate, which keeps the old answer.
    if (run.regenerateMessageId === undefined && store.getSession(run.sessionId)) {
      try {
        run.botRecord = store.appendMessage(
          run.storeKey,
          { type: 'bot', message: [{ type: 'error', code, message }] },
          { senderId: 'bot', turnId: run.turnId },
        );
      } catch {
        /* persistence failure must not mask the stream error */
      }
    }
    publish(run, { type: 'error', data: { code, message } });
    finishRun(run, 'failed');
  };

  try {
    if (input.unsupported) {
      fail(
        'unsupported_message_part',
        `message part type "${input.unsupported}" is not supported by webchat yet`,
      );
      return;
    }
    const runner = runnerOf(ctx);
    if (!runner) {
      fail(
        'provider_unavailable',
        'chat runs are not wired to a bot pipeline (deps.chatRunner / opts.chatRunner)',
      );
      return;
    }

    const runnerInput: ChatRunnerInput = {
      runId: run.runId,
      sessionId: run.sessionId,
      turnId: run.turnId,
      creator: run.creator,
      platformId: session.platform_id,
      text: input.text,
      parts: input.parts,
      selectedProvider: str(body.selected_provider) || undefined,
      selectedModel: str(body.selected_model) || undefined,
      locale: str(body.locale) || undefined,
      flags: body.flags && typeof body.flags === 'object' && !Array.isArray(body.flags)
        ? body.flags as Rec
        : undefined,
      thread: input.thread,
      regenerate: run.regenerateMessageId !== undefined
        ? { messageId: run.regenerateMessageId }
        : undefined,
      skipUserHistory: !input.saveUser,
      signal: run.controller.signal,
      emit: (event) => {
        if (run.finalized) return;
        if (event.type === 'plain' && typeof event.data === 'string') {
          if (event.chain_type === 'reasoning') {
            publish(run, { type: 'plain', chain_type: 'reasoning', data: event.data });
            return;
          }
          run.text += event.data;
          publish(run, { type: 'plain', data: event.data });
          return;
        }
        if (event.type === 'agent_stats') {
          const tokens = tokensFromAgentStats(event.data);
          run.traceInputTokens = tokens.inputTokens ?? run.traceInputTokens;
          run.traceOutputTokens = tokens.outputTokens ?? run.traceOutputTokens;
          run.traceCachedInputTokens = tokens.cachedInputTokens ?? run.traceCachedInputTokens;
          publish(run, { type: 'agent_stats', data: event.data });
          return;
        }
        if (/tool/.test(event.type)) run.traceToolCalls += 1;
        // Tool-call / view / media events pass through in frontend shape.
        publish(run, { ...event });
      },
    };

    let result: ChatRunnerResult;
    try {
      result = await Promise.race([
        runner(runnerInput),
        new Promise<never>((_resolve, reject) => {
          run.controller.signal.addEventListener('abort', () => {
            reject(new Error(timedOut ? 'chat run timed out' : 'chat run stopped'));
          }, { once: true });
        }),
      ]);
    } catch (error) {
      if (run.stopRequested) {
        // Stop with partial segments already delivered: keep them as the
        // bot turn so history matches what the user saw.
        if (run.text.trim() && run.regenerateMessageId === undefined) {
          try {
            run.botRecord = persistBotRecord(run, store, {
              type: 'bot',
              message: [{ type: 'plain', text: run.text }],
            });
            publish(run, {
              type: 'message_saved',
              data: {
                id: run.botRecord.id,
                created_at: run.botRecord.created_at,
                turn_id: run.turnId,
              },
            });
          } catch {
            /* partial persistence is best-effort on stop */
          }
        }
        publish(run, { type: 'break', data: run.text });
        run.traceOutcome = 'stopped';
        finishRun(run, 'stopped');
        return;
      }
      if (timedOut) {
        fail('timeout', `chat run timed out after ${timeoutMs}ms`);
        return;
      }
      if (error instanceof ChatRunnerUnavailableError) {
        fail(error.code, error.message);
        return;
      }
      const code = error && typeof error === 'object'
        && typeof (error as Rec).code === 'string'
        ? String((error as Rec).code)
        : 'provider_failed';
      fail(code, error instanceof Error ? error.message : 'chat run failed');
      return;
    }

    if (timedOut) {
      fail('timeout', `chat run timed out after ${timeoutMs}ms`);
      return;
    }
    if (run.stopRequested) {
      publish(run, { type: 'break', data: run.text });
      run.traceOutcome = 'stopped';
      finishRun(run, 'stopped');
      return;
    }
    run.traceBotId = result.botId ?? run.traceBotId;
    run.traceProvider = result.provider ?? run.traceProvider;
    run.traceModel = result.model ?? run.traceModel;
    if (result.agentStats !== undefined) {
      const tokens = tokensFromAgentStats(result.agentStats);
      run.traceInputTokens = tokens.inputTokens ?? run.traceInputTokens;
      run.traceOutputTokens = tokens.outputTokens ?? run.traceOutputTokens;
      run.traceCachedInputTokens = tokens.cachedInputTokens ?? run.traceCachedInputTokens;
    }
    if (result.outcome === 'merged') {
      run.traceOutcome = 'merged';
      publish(run, {
        type: 'follow_up_captured',
        data: { target_run_id: result.mergedIntoRunId ?? '' },
      });
      finishRun(run, 'completed');
      return;
    }
    if (result.outcome === 'ai_failed') {
      fail('provider_failed', 'the model call failed; please retry');
      return;
    }
    if (result.outcome === 'skipped') {
      // Interrupt-and-merge: a newer direct summon superseded this run
      // and owns the combined reply; tell the frontend to fold this
      // turn into that run instead of showing an error.
      if (result.reason === 'superseded') {
        const newer = [...runs.values()]
          .filter((candidate) => candidate.sessionId === run.sessionId
            && candidate.creator === run.creator
            && candidate.status === 'running'
            && candidate.createdAt >= run.createdAt
            && candidate.runId !== run.runId)
          .sort((a, b) => a.createdAt - b.createdAt)[0];
        if (newer) {
          publish(run, {
            type: 'follow_up_captured',
            data: { target_run_id: newer.runId },
          });
          run.traceOutcome = 'merged';
          finishRun(run, 'completed');
          return;
        }
      }
      fail('no_reply', result.reason
        ? `the bot did not reply (${result.reason})`
        : 'the bot did not reply');
      return;
    }

    const finalText = typeof result.text === 'string' && result.text
      ? result.text
      : run.text;
    if (!finalText.trim() && !result.parts?.length) {
      fail('no_reply', 'the bot did not reply');
      return;
    }
    run.text = finalText;
    if (result.agentStats !== undefined) {
      publish(run, { type: 'agent_stats', data: result.agentStats });
    }
    publish(run, { type: 'complete', data: finalText });
    const content: Rec & { type: string; message: unknown[] } = {
      type: 'bot',
      message: result.parts?.length
        ? result.parts
        : [{ type: 'plain', text: finalText }],
      ...(result.reasoning ? { reasoning: result.reasoning } : {}),
      ...(result.agentStats !== undefined ? { agentStats: result.agentStats } : {}),
      ...(result.refs !== undefined ? { refs: result.refs } : {}),
    };
    run.botRecord = persistBotRecord(run, store, content);
    publish(run, {
      type: 'message_saved',
      data: {
        id: run.botRecord.id,
        created_at: run.botRecord.created_at,
        turn_id: run.turnId,
        ...(result.refs !== undefined ? { refs: result.refs } : {}),
      },
    });
    finishRun(run, 'completed');
  } catch (error) {
    if (!run.finalized) {
      fail('provider_failed', error instanceof Error ? error.message : 'chat run failed');
    }
  } finally {
    clearTimeout(timer);
  }
}

function sseResult(run: ChatRun, signal?: AbortSignal): Result {
  return { status: 200, body: subscribeRun(run, 0, signal) };
}

/* ------------------------------------------------------------------ */
/* Handlers (registered in chat.ts)                                    */
/* ------------------------------------------------------------------ */

/** POST /api/v1/chat */
export async function sendChatMessage(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const body = bodyOf(ctx);
  const session = ownedSession(store, ctx, str(body.session_id));
  if (!session) return err(404, 'session not found');
  const parsed = parseParts(body.message);
  if (!parsed) return err(400, 'message (array of parts) required');
  if (!parsed.text && !parsed.unsupported) return err(400, 'message text required');
  if (parsed.text.length > MAX_TEXT_CHARS) return err(400, 'message text too long');
  const skipUserHistory = body._skip_user_history === true || parsed.buttonOnly;
  const run = startRun({
    ctx,
    store,
    session,
    storeKey: session.session_id,
    parts: parsed.parts,
    text: parsed.text,
    unsupported: parsed.unsupported,
    saveUser: !skipUserHistory,
    turnId: str(body._turn_id) || undefined,
  });
  return sseResult(run, ctx.signal);
}

/** GET /api/v1/chat/runs/{run_id}/stream (resume) */
export async function resumeChatRun(ctx: V1Context): Promise<Result> {
  sweepRuns();
  const found = runs.get(str(paramsOf(ctx).run_id));
  if (!found || found.creator !== creatorOf(ctx)) return err(404, 'run not found');
  const run: ChatRun = found;
  const snapshot: StreamEvent = {
    type: 'run_snapshot',
    data: {
      run_id: run.runId,
      session_id: run.sessionId,
      turn_id: run.turnId,
      status: run.status,
      revision: run.revision,
      content: runContent(run),
    },
  };
  const fromRevision = run.events.length;
  async function* stream(): AsyncGenerator<StreamEvent> {
    yield snapshot;
    if (run.status !== 'running') {
      if (run.status === 'completed' && run.text) {
        yield { type: 'complete', data: run.text };
      }
      if (run.botRecord) {
        yield {
          type: 'message_saved',
          data: {
            id: run.botRecord.id,
            created_at: run.botRecord.created_at,
            turn_id: run.turnId,
          },
        };
      }
      if (run.status === 'failed') {
        const errorEvent = [...run.events].reverse().find((event) => event.type === 'error');
        if (errorEvent) yield errorEvent;
      }
      if (run.status === 'stopped') yield { type: 'break', data: run.text };
      yield { type: 'end', data: { run_id: run.runId, status: run.status } };
      return;
    }
    yield* subscribeRun(run, fromRevision, ctx.signal);
  }
  return { status: 200, body: stream() };
}

/** POST /api/v1/chat/sessions/{session_id}/stop */
export async function stopChatSession(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const session = ownedSession(store, ctx, str(paramsOf(ctx).session_id));
  if (!session) return err(404, 'session not found');
  sweepRuns();
  const stopped: string[] = [];
  for (const run of runs.values()) {
    if (run.sessionId === session.session_id && run.creator === creatorOf(ctx)
      && run.status === 'running') {
      run.stopRequested = true;
      run.controller.abort();
      stopped.push(run.runId);
    }
  }
  return ok({ stopped: stopped.length > 0, run_ids: stopped, session_id: session.session_id });
}

/** POST /api/v1/chat/sessions/{session_id}/messages/{message_id}/regenerate */
export async function regenerateChatMessage(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const params = paramsOf(ctx);
  const session = ownedSession(store, ctx, str(params.session_id));
  if (!session) return err(404, 'session not found');
  const messageId = intOf(params.message_id);
  if (messageId === undefined) return err(400, 'invalid message_id');
  const target = store.getMessage(session.session_id, messageId);
  if (!target) return err(404, 'message not found');
  if (target.content.type !== 'bot') {
    return err(409, 'only bot messages can be regenerated');
  }
  const history = store.allMessages(session.session_id);
  const targetIndex = history.findIndex((record) => record.id === messageId);
  const userRecord = history.slice(0, targetIndex).reverse().find((record) => (
    record.content.type === 'user'
    && (!target.turn_id || record.turn_id === target.turn_id)
  )) ?? history.slice(0, targetIndex).reverse()
    .find((record) => record.content.type === 'user');
  if (!userRecord) return err(409, 'no user message to regenerate from');
  const text = recordText(userRecord).trim();
  if (!text) return err(409, 'user message has no text to regenerate from');
  const parts = (userRecord.content.message as Rec[]).filter(
    (part) => part && typeof part === 'object',
  );
  const run = startRun({
    ctx,
    store,
    session,
    storeKey: session.session_id,
    parts,
    text,
    saveUser: false,
    turnId: target.turn_id || userRecord.turn_id || undefined,
    regenerateMessageId: messageId,
  });
  return sseResult(run, ctx.signal);
}

/** POST /api/v1/chat/threads/{thread_id}/messages */
export async function sendThreadMessage(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const thread = store.getThread(str(paramsOf(ctx).thread_id));
  if (!thread || thread.creator !== creatorOf(ctx)) return err(404, 'thread not found');
  const session = ownedSession(store, ctx, thread.parent_session_id);
  if (!session) return err(404, 'session not found');
  const body = bodyOf(ctx);
  const parsed = parseParts(body.message);
  if (!parsed) return err(400, 'message (array of parts) required');
  if (!parsed.text && !parsed.unsupported) return err(400, 'message text required');
  if (parsed.text.length > MAX_TEXT_CHARS) return err(400, 'message text too long');
  const run = startRun({
    ctx,
    store,
    session,
    storeKey: threadSessionKey(thread.thread_id),
    thread: {
      threadId: thread.thread_id,
      parentMessageId: thread.parent_message_id,
      selectedText: thread.selected_text,
    },
    parts: parsed.parts,
    text: parsed.text,
    unsupported: parsed.unsupported,
    saveUser: !parsed.buttonOnly,
  });
  return sseResult(run, ctx.signal);
}
