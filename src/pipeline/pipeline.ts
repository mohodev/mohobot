/**
 * Message pipeline - the single path every inbound message travels.
 *
 *   inbound -> guards (rate limit / self / empty)
 *           -> plugin onMessage hooks   (may stop or rewrite)
 *           -> command dispatch          (may stop)
 *           -> session context build
 *           -> plugin onBeforeAI
 *           -> AI provider (timeout + retry live in the provider)
 *           -> plugin onAfterAI
 *           -> session append
 *           -> outbound send
 *
 * Every stage is guarded: a failure degrades to a friendly reply and a log
 * line. Nothing here may throw to the caller.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type { ResolvedBotConfig } from '../config/schema.js';
import type { EventBus } from '../core/event.js';
import type { Logger } from '../core/logger.js';
import type { ChatMessage, EmbedCard, MohoMessage, OutboundMessage } from '../core/types.js';
import type { AIProvider } from '../ai/types.js';
import { AIError } from '../ai/types.js';
import type { ChatToolRegistry } from '../ai/tools.js';
import type { ResolvedChatWorkspace } from '../core/chat-workspace.js';
import type { SessionManagerLike } from '../session/types.js';
import type { PluginManager } from '../plugins/manager.js';
import { decodeReplyPlan, planText, type ReplyPlan } from './reply-plan.js';
import type { AbEvaluationOutcome, AbSide, AbVote, PersonaAbRecord, PersonaAbStats, PersonaSnapshot, AbEvaluateOptions } from './persona-ab.js';
import { TopicBuffer } from './topic-buffer.js';
import { ChatTraceStore, type ChatTrace } from './chat-trace.js';
import { ProfileReflectionWorker } from '../memory/profile-reflection.js';
import { JargonMemory } from '../memory/jargon-memory.js';
import { decideSocially } from './social-decision.js';
import { TalkGovernor } from './talk-governor.js';
import type { SessionPolicy } from './session-policy.js';
import type { TalkGovernorStateStore } from './talk-governor-state.js';
import { privacyGate } from './privacy-gate.js';
import { PublicRelationshipStore } from './public-relationships.js';
import { DeviceStore } from '../admin/device.js';
import { WorldStore } from '../admin/world.js';
import type { Storage } from '../storage/types.js';
import { preprocessAttachments } from '../media/attachments.js';
import type { MediaRuntime } from '../media/runtime.js';
import { runtimeMetrics } from '../core/runtime-metrics.js';
import { discordChatLog } from '../core/discord-chat-log.js';
import { resolveAppRoot } from '../core/data-dir.js';
import { effectiveSessionChannelId } from '../session/context-policy.js';
import { ContextArchiver, type ContextEntry } from '../context-archiver/index.js';
import { BanError, BanStore, formatDuration, looksLikeDuration, parseDuration } from './ban-store.js';
import { RepeatGuard } from './repeat-guard.js';
import { MessagePlanner, type PlannerDecisionBridge } from './message-planner.js';
import { RateLimiter } from './rate-limiter.js';
import { StreamingDelivery } from './streaming-delivery.js';
import { ADMIN_COMMAND_ALIASES, normalizeAbVote } from './command-tokens.js';
import { buildConversationContext } from './conversation-context.js';
import { chatWithTools } from './chat-with-tools.js';
import {
  callerAllowed,
  commandTriggers,
  emptyToolCommandPolicy,
  ToolCommandPolicyResolver,
  type ToolCommandPolicy,
} from './tool-command-policy.js';
import { listOperatorToolDescriptors } from '../operator/tools.js';
import { deliverReply, deliverReplyPlan } from './reply-delivery.js';
import type { UsageBridge, SongBridge, BroadcastBridge, EmotionBridge, PersonaAbBridge } from './bridges.js';
import type { KnowledgeReranker, KnowledgeSearchStore, KnowledgeVectorSearch } from '../knowledge/retrieve.js';
import type { SkillsStore } from '../skills/store.js';
export type { UsageBridge, SongBridge, BroadcastBridge, EmotionBridge, PersonaAbBridge } from './bridges.js';
export { buildContextAnchor, buildHistorySummaryBlock } from './context-prompts.js';
export { ADMIN_COMMAND_ALIASES, normalizeAbVote } from './command-tokens.js';

/** moa brand color for rich embed cards (hex 0x6a5acd). */
const EMBED_THEME_COLOR = 0x6a5acd;

/**
 * Bot id used for the short-term session key. When a persona is bound, the
 * persona revision (hash of the persona text) is folded in so editing or
 * swapping the persona starts a fresh session instead of letting the old
 * long context dilute the new persona's constraints; the old session is
 * left in storage untouched. Unbound bots keep the plain id, so their
 * session keys are unchanged. Long-term data (memory, relationships,
 * archives) must keep using the plain `cfg.id` — only the live session
 * context is isolated per persona revision.
 *
 * `personaRevision` is read through an optional-field intersection so this
 * compiles whether or not ResolvedBotConfig declares it yet.
 */
export function sessionBotId(
  cfg: Pick<ResolvedBotConfig, 'id'> & { personaRevision?: string },
): string {
  return cfg.personaRevision ? `${cfg.id}@${cfg.personaRevision}` : cfg.id;
}

export interface PipelineDeps {
  config: ResolvedBotConfig;
  provider: AIProvider;
  sessions: SessionManagerLike;
  plugins?: PluginManager;
  events: EventBus;
  logger: Logger;
  send: (out: OutboundMessage) => Promise<void | { status: 'delivered' | 'rejected' | 'unknown'; messageId?: string; error?: string }>;
  /** Batch-coalescing window override (tests inject a tiny quietMs). */
  topicBuffer?: TopicBuffer;
  typing?: (channelId: string) => Promise<void>;
  /** Omitted unless media is explicitly enabled and has a usable provider. */
  media?: Pick<MediaRuntime, 'process'>;
  traces?: ChatTraceStore;
  /** APP_ROOT for World/Device state. Defaults to MOHO_ROOT/process cwd for compatibility. */
  stateRoot?: string;
  /**
   * Explicit DATA_DIR for World/Device state (legacy JSON + fallback DB).
   * Default: MOHO_DATA_DIR env, then `<stateRoot>/data`. When `storage`
   * supports compareAndSet the stores share it and no second DB opens.
   */
  dataDir?: string;
  storage?: Storage;
  jargonMemory?: JargonMemory;
  /**
   * Knowledge-base store for chat-context retrieval. Only consulted when
   * `config.knowledge.enabled` and a base is bound to this bot/character;
   * omitted = feature off. Retrieval logic lives in src/knowledge/retrieve.ts.
   */
  knowledge?: KnowledgeSearchStore;
  /** Optional configured rerank provider for knowledge retrieval. */
  knowledgeReranker?: KnowledgeReranker;
  /** Optional configured embedding vector search for knowledge retrieval. */
  knowledgeVectorSearch?: KnowledgeVectorSearch;
  /**
   * Optional configured decision provider for the message planner.
   * Only consulted when `config.messagePlanner.enabled` and
   * `config.messagePlanner.useDecisionProvider` are both on; omitted
   * then = planner logs and falls back to the chat provider.
   */
  plannerDecision?: PlannerDecisionBridge;
  /**
   * Installed skill packs for opt-in context injection. Only consulted
   * when `config.skills.enabled`; omitted = feature off.
   */
  skills?: Pick<SkillsStore, 'contextBlock'>;
  /** Explicit public-only relation facts; never derived from affinity or DMs. */
  publicRelationships?: PublicRelationshipStore;
  reflection?: Pick<ProfileReflectionWorker, 'reflect'>;
  /** Context archiver for JSONL session persistence. */
  contextArchiver?: ContextArchiver;
  /** Runtime ban list; banned users are silently ignored before any processing. */
  bans?: BanStore;
  /** Token accounting reader for `?用量`. Omitted = feature off. */
  usage?: UsageBridge;
  /** Two-step guild broadcast for `?广播*`. Omitted = feature off. */
  broadcast?: BroadcastBridge;
  /** Song recognition + library sync for `?同步歌曲`. Omitted = feature off. */
  songs?: SongBridge;
  /**
   * Relationship tracking. The block is injected before the model call and the
   * turn is scheduled after delivery; omitted (or disabled) = feature off.
   */
  emotion?: EmotionBridge;
  /**
   * Persona A/B evaluation (prompt beta testing). DMs only; omitted (or
   * disabled) = feature off.
   */
  personaAb?: PersonaAbBridge;
  /**
   * LLM function/tool-calling registry (src/ai/tools.ts). Used only when
   * `config.ai.tools.enabled`; omitted or empty = reply path unchanged.
   */
  chatTools?: ChatToolRegistry;
  talkGovernorStore?: TalkGovernorStateStore;
  /**
   * AstrBot session governance (config-routes / session rules / groups,
   * see session-policy.ts). Resolved once per inbound message; omitted
   * or undefined result = no per-session overrides. Fail-open by design.
   */
  sessionPolicy?: (message: MohoMessage) => Promise<SessionPolicy | undefined>;
  /**
   * Resolve a per-session chat provider id (PATCH /api/v1/sessions/provider)
   * to a callable provider. Fail-open: undefined/throw keeps the bot's
   * configured provider and traces the fallback. A per-request
   * providerOverride (webchat selected_provider) always wins.
   */
  sessionChatProvider?: (providerId: string) => Promise<AIProvider | undefined>;
  /**
   * Commands/tools governance policy loader (admin misc domain). Defaults
   * to a KV resolver over `storage`; omitted storage = empty policy.
   */
  toolCommandPolicy?: () => Promise<ToolCommandPolicy>;
}

export interface PipelineStats {
  handled: number;
  replied: number;
  skipped: number;
  aiFailures: number;
  rateLimited: number;
}

/**
 * Per-run overrides for non-gateway entry points (webchat). The message
 * still travels the full formal pipeline (plugins, memory, privacy and
 * social decisions, ReplyPlan delivery); only the outbound sink and an
 * external cancellation signal are injected. `send` receives exactly
 * what the gateway would have received, segment by segment.
 */
export interface PipelineRunOptions {
  signal?: AbortSignal;
  send?: PipelineDeps['send'];
  /**
   * Per-run chat provider override (webchat selected_provider/model,
   * already whitelist-resolved by the caller against configured
   * providers). When set, this run's reply + persona-ab model calls use
   * it instead of the bot's configured provider; everything else
   * (memory, plugins, social gates, delivery) is unchanged. The message
   * planner keeps the bot provider (webchat DMs bypass it anyway).
   */
  providerOverride?: AIProvider;
  /**
   * Managed chat workspace for this run (webchat session attached to
   * an owned project), already owner-checked and containment-
   * resolved by the caller. Only scopes the built-in workspace file
   * tools; reply semantics are unchanged. Absent = no workspace
   * tools are offered.
   */
  workspace?: ResolvedChatWorkspace;
}

export interface PipelineRunOutcome {
  outcome: 'replied' | 'merged' | 'skipped' | 'ai_failed' | 'aborted';
  reason?: string;
  /** Message id of the newer turn this one merged into, when merged. */
  mergedInto?: string;
}

interface PipelineRunContext extends PipelineRunOptions {
  outcome?: PipelineRunOutcome;
  replied?: boolean;
  policy?: SessionPolicy;
}

export class MessagePipeline {
  readonly #deps: PipelineDeps;
  readonly #logger: Logger;
  readonly #limiter: RateLimiter;
  readonly #topics: TopicBuffer;
  readonly #traces: ChatTraceStore;
  readonly #device: DeviceStore;
  readonly #world: WorldStore;
  readonly #archiver?: ContextArchiver;
  readonly #repeats: RepeatGuard;
  readonly #queues = new Map<string, Promise<void>>();
  /** Live generation per session key; a newer direct summon aborts it (interrupt & merge). */
  readonly #active = new Map<string, AbortController>();
  readonly #recentReplies = new Map<string, number[]>();
  readonly #talkGovernor: TalkGovernor;
  /** Sliding windows for per-session rate limits, keyed by policy shape. */
  readonly #sessionLimiters = new Map<string, RateLimiter>();
  readonly #planner: MessagePlanner | undefined;
  readonly #stats: PipelineStats = { handled: 0, replied: 0, skipped: 0, aiFailures: 0, rateLimited: 0 };
  readonly #runContext = new AsyncLocalStorage<PipelineRunContext>();

  constructor(deps: PipelineDeps) {
    this.#deps = deps;
    this.#topics = deps.topicBuffer ?? new TopicBuffer();
    this.#logger = deps.logger.child({ component: 'pipeline' });
    this.#traces = deps.traces ?? new ChatTraceStore();
    const root = resolveAppRoot({ rootDir: deps.stateRoot });
    const stateOpts = { dataDir: deps.dataDir, storage: deps.storage };
    this.#device = new DeviceStore(root, deps.config.id, stateOpts);
    this.#world = new WorldStore(root, deps.config.id, stateOpts);
    this.#archiver = deps.contextArchiver;
    this.#repeats = new RepeatGuard({ maxRepeats: deps.config.repeatGuard.maxRepeats, windowMs: deps.config.repeatGuard.windowMs });
    this.#limiter = new RateLimiter(deps.config.rateLimit.windowMs, deps.config.rateLimit.max);
    this.#talkGovernor = new TalkGovernor(deps.config.social.talkGovernor, deps.talkGovernorStore ? { store: deps.talkGovernorStore } : undefined);
    if (deps.config.messagePlanner.enabled) {
      this.#planner = new MessagePlanner(deps.provider, deps.config.messagePlanner, this.#logger, deps.plannerDecision);
    }
  }

  stats(): PipelineStats {
    return { ...this.#stats };
  }

  traces(): ChatTrace[] { return this.#traces.list(); }

  #trace(trace: ChatTrace, stage: Parameters<ChatTraceStore['add']>[1], detail?: Parameters<ChatTraceStore['add']>[2]): void {
    this.#traces.add(trace, stage, detail);
    const event = trace.events.at(-1);
    if (event) this.#deps.events.emit('chat:trace', { botId: trace.botId, traceId: trace.id, messageId: trace.messageId, channelId: trace.channelId, userId: trace.userId, event, outcome: trace.outcome });
  }

  #traceById(id:string,stage:Parameters<ChatTraceStore['add']>[1],detail?:Parameters<ChatTraceStore['add']>[2]):void { this.#traces.addById(id,stage,detail); }

  /** Admin-only Discord chat log; recorder itself ignores non-discord platforms and never throws. */
  #chatLog(direction: 'in' | 'out', message: MohoMessage, content: string, outcome: 'received' | 'delivered' | 'delivery_failed' | 'unknown', traceId?: string): void {
    try {
      discordChatLog.record({ platform: message.platform, direction, botId: message.botId, channelId: message.channel.id, userId: direction === 'in' ? message.author.id : this.#deps.config.id, content, outcome, traceId });
    } catch { /* logging must never break the pipeline */ }
  }

  sweep(): void {
    this.#limiter.sweep();
  }

  stop(): void { this.#topics.clear(); }

  /**
   * Entry point. Messages sharing one session run in arrival order.
   * Never rejects. The outcome is informational for non-gateway callers
   * (webchat runs); gateway callers ignore it.
   */
  async handle(message: MohoMessage, options: PipelineRunOptions = {}): Promise<PipelineRunOutcome> {
    const context: PipelineRunContext = { ...options };
    return this.#runContext.run(context, async () => {
      await this.#handleInContext(message, context);
      return context.outcome
        ?? (context.replied
          ? { outcome: 'replied' as const }
          : { outcome: 'skipped' as const });
    });
  }

  /** Outbound sink for this run: injected override, else the gateway. */
  async #send(out: OutboundMessage): Promise<void | { status: 'delivered' | 'rejected' | 'unknown'; messageId?: string; error?: string }> {
    const context = this.#runContext.getStore();
    const result = context?.send ? await context.send(out) : await this.#deps.send(out);
    const status = result && typeof result === 'object' ? result.status : 'delivered';
    if (context && status === 'delivered') context.replied = true;
    return result;
  }

  /** Provider for this run: per-request override wins over bot config. */
  #runProvider(): AIProvider {
    return this.#runContext.getStore()?.providerOverride ?? this.#deps.provider;
  }

  #setOutcome(outcome: PipelineRunOutcome): void {
    const context = this.#runContext.getStore();
    if (context && !context.outcome) context.outcome = outcome;
  }

  async #handleInContext(message: MohoMessage, context: PipelineRunContext): Promise<void> {
    const trace = this.#traces.start({ botId: message.botId, messageId: message.id, channelId: message.channel.id, userId: message.author.id });
    this.#chatLog('in', message, message.content, 'received', trace.id);
    this.#trace(trace, 'observed', { mentionsBot: message.mentionsBot, dm: message.channel.dm, length: message.content.length });
    // Banned users never reach the topic buffer, so their text cannot leak into
    // a merged turn that also carries someone else's message.
    if (await this.#isBanned(message, trace)) { this.#setOutcome({ outcome: 'skipped', reason: 'banned' }); return; }
    if (this.#deps.sessionPolicy) {
      context.policy = await this.#deps.sessionPolicy(message).catch(() => undefined);
      // id_blacklist: ignored before the topic buffer so blacklisted text
      // cannot leak into a merged turn, same as bans.
      if (context.policy?.chatProviderId && !context.providerOverride && this.#deps.sessionChatProvider) {
        try {
          const resolved = await this.#deps.sessionChatProvider(context.policy.chatProviderId);
          if (resolved) context.providerOverride = resolved;
          else this.#trace(trace, 'ignored', { reason: 'session-provider-unresolved', providerId: context.policy.chatProviderId });
        } catch (error) {
          this.#logger.warn({ err: error instanceof Error ? error.message : String(error), providerId: context.policy.chatProviderId }, 'per-session provider resolution failed; keeping bot provider');
          this.#trace(trace, 'ignored', { reason: 'session-provider-unresolved', providerId: context.policy.chatProviderId });
        }
      }
      if (context.policy?.idBlacklist.includes(message.author.id)) {
        this.#stats.skipped += 1;
        this.#trace(trace, 'ignored', { reason: 'session-policy:id-blacklist', umo: context.policy.umo });
        this.#setOutcome({ outcome: 'skipped', reason: 'session_blacklisted' });
        return;
      }
    }
    if (this.#isNoise(message, trace)) { this.#setOutcome({ outcome: 'skipped', reason: 'noise' }); return; }
    const key = this.#queueKey(message);
    const merged = await this.#topics.push(key, message);
    // Earlier callers share the same merged turn; only the newest invocation
    // owns processing it, so a burst produces one model call and one reply.
    if (merged.id !== message.id) { this.#trace(trace, 'merged', { into: merged.id }); this.#setOutcome({ outcome: 'merged', mergedInto: merged.id }); return; }
    if (context.signal?.aborted) { this.#setOutcome({ outcome: 'aborted', reason: 'cancelled' }); return; }
    message = merged;
    const queueKey = this.#queueKey(message);
    // Interrupt & merge (Hermes-style): a direct DM/@/reply while the bot is
    // A direct @ / reply-to-bot / DM is an explicit invitation; a newer one
    // still answering cancels that generation; the queued new message then
    // runs against a session holding both user turns, so the model naturally
    // folds the follow-up into one fresh answer.
    // Note: quoting some *other* user is NOT a summon - mentionsBot already
    // encodes "@me or reply-to-me" from the adapter layer. Peer-listed bots
    // summon like humans; any other bot author never interrupts.
    const peerSummon = message.author.bot && this.#deps.config.discord.peerBots.includes(message.author.id);
    if ((message.mentionsBot || message.channel.dm) && (!message.author.bot || peerSummon)) {
      const running = this.#active.get(queueKey);
      if (running && !running.signal.aborted) {
        running.abort();
        this.#trace(trace, 'interrupted_previous', { channel: message.channel.id });
        this.#logger.info({ traceId: trace.id, channel: message.channel.id }, 'direct summon interrupted in-flight generation');
      }
    }
    const previous = this.#queues.get(queueKey) ?? Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(async () => {
        try {
          await this.#handleInner(message, trace);
        } catch (error) {
          this.#logger.error(
            { err: error instanceof Error ? error.message : String(error), channel: message.channel.id },
            'pipeline crashed (contained)',
          );
        }
      });
    this.#queues.set(queueKey, current);
    try {
      await current;
    } finally {
      if (this.#queues.get(queueKey) === current) this.#queues.delete(queueKey);
    }
  }

  /** Administrators are never subject to bans, so a mistaken ban cannot lock out the operator. */
  async #isBanned(message: MohoMessage, trace: ChatTrace): Promise<boolean> {
    const bans = this.#deps.bans;
    if (!bans || message.author.isBotManager === true) return false;
    await bans.ready();
    const ban = bans.check(message.author.id, message.channel.id);
    if (!ban) return false;
    this.#stats.skipped += 1;
    this.#trace(trace, 'ignored', { reason: 'banned', scope: ban.channelId ? 'channel' : 'global' });
    this.#logger.debug({ traceId: trace.id, user: message.author.id, scope: ban.channelId ? 'channel' : 'global' }, 'banned user ignored');
    return true;
  }

  /** Auto-replies and stuck repeats are dropped silently; administrators are exempt. */
  #isNoise(message: MohoMessage, trace: ChatTrace): boolean {
    const cfg = this.#deps.config.repeatGuard;
    if (!cfg.enabled || message.author.isBotManager === true) return false;
    // Deliberate operations are never noise: admin `?` commands, and content a
    // plugin declares it handles (divination keywords, meme triggers, links).
    // The guard exists for runaway clients and bot echo loops, not for a user
    // pressing a working button three times.
    const text = message.content.trim();
    if (text.startsWith('?')) return false;
    if (this.#deps.plugins?.isTriggerContent(text, this.#deps.config.disabledPlugins ?? [])) return false;
    const reason = this.#repeats.inspect(`${message.botId}:${message.channel.id}:${message.author.id}`, message.content);
    if (!reason) return false;
    this.#stats.skipped += 1;
    this.#trace(trace, 'ignored', { reason });
    this.#logger.debug({ traceId: trace.id, user: message.author.id, reason }, 'noise message ignored');
    return true;
  }

  async #adminBanCommand(name: 'ban' | 'unban' | 'banlist', rawArgs: string[], message: MohoMessage): Promise<void> {
    const bans = this.#deps.bans;
    if (!bans) { await this.#reply(message, '封禁功能不可用：当前运行时没有配置存储。'); return; }
    await bans.ready();
    const here = rawArgs.some((a) => a.toLowerCase() === '--here');
    const args = rawArgs.filter((a) => a.toLowerCase() !== '--here');
    const scopeChannel = here ? message.channel.id : undefined;
    try {
      if (name === 'banlist') {
        const rows = bans.list();
        if (rows.length === 0) { await this.#reply(message, '当前没有生效的封禁。'); return; }
        const now = Date.now();
        const lines = rows.slice(0, 20).map((r) => {
          const left = r.expiresAt === undefined ? '永久' : `剩余 ${formatDuration(r.expiresAt - now)}`;
          return `· ${r.userId} · ${r.channelId ? `频道 ${r.channelId}` : '全局'} · ${left}${r.reason ? ` · ${r.reason}` : ''}`;
        });
        await this.#reply(message, `生效中的封禁（${rows.length}）：\n${lines.join('\n')}${rows.length > 20 ? '\n…（仅显示前 20 条）' : ''}`);
        return;
      }
      if (!args[0]) {
        await this.#reply(message, name === 'ban'
          ? '用法：`?ban <用户ID或@> [时长如 30m/2h/1d2h] [原因]`，加 `--here` 仅封本频道；不写时长为永久。'
          : '用法：`?unban <用户ID或@>`，加 `--here` 仅解除本频道的封禁。');
        return;
      }
      if (name === 'unban') {
        const removed = await bans.unban(args[0], scopeChannel);
        await this.#reply(message, removed ? '已解除封禁。' : '该用户在此范围内没有生效的封禁。');
        this.#logger.info({ by: message.author.id, target: args[0], scope: here ? 'channel' : 'global' }, 'admin unban');
        return;
      }
      const target = args[0];
      const durationMs = args[1] && looksLikeDuration(args[1]) ? parseDuration(args[1]) : undefined;
      const reason = args.slice(durationMs === undefined ? 1 : 2).join(' ');
      const bare = target.replace(/^<@!?|>$/g, '');
      if (bare === message.author.id) { await this.#reply(message, '不能封禁自己。'); return; }
      if (this.#deps.config.admin.userIds.includes(bare)) { await this.#reply(message, '不能封禁已配置的管理员。'); return; }
      const record = await bans.ban({ userId: target, channelId: scopeChannel, durationMs, reason, by: message.author.id });
      await this.#reply(message, `已封禁 ${record.userId}（${here ? '本频道' : '全局'}，${record.expiresAt === undefined ? '永久' : `持续 ${formatDuration(record.expiresAt - record.createdAt)}`}）。`);
      this.#logger.info({ by: message.author.id, target: record.userId, scope: here ? 'channel' : 'global', permanent: record.expiresAt === undefined }, 'admin ban');
    } catch (error) {
      if (error instanceof BanError) { await this.#reply(message, `操作失败：${error.message}`); return; }
      throw error;
    }
  }

  #recentReplyCount(channelId: string): number {
    const now = Date.now();
    const live = (this.#recentReplies.get(channelId) ?? []).filter((at) => now - at < 90_000);
    if (live.length) this.#recentReplies.set(channelId, live); else this.#recentReplies.delete(channelId);
    return live.length;
  }

  #noteReply(channelId: string): void {
    const now = Date.now();
    const live = (this.#recentReplies.get(channelId) ?? []).filter((at) => now - at < 90_000);
    live.push(now); this.#recentReplies.set(channelId, live);
  }

  #queueKey(message: MohoMessage): string {
    const policy = this.#runContext.getStore()?.policy;
    const scope = policy?.uniqueSession === undefined
      ? this.#deps.config.session.scope
      : policy.uniqueSession ? 'channel' : 'user';
    const user = scope === 'user' ? `:${message.author.id}` : '';
    return `${message.botId}:${effectiveSessionChannelId(this.#deps.config.session, message)}${user}`;
  }

  /** Bot disabledPlugins plus per-session disabled_plugins / plugin_set. */
  #effectiveDisabledPlugins(policy: SessionPolicy | undefined): string[] {
    const base = this.#deps.config.disabledPlugins;
    if (!policy) return base;
    const extra = [...policy.disabledPlugins];
    if (policy.pluginSetRestricted && this.#deps.plugins) {
      for (const record of this.#deps.plugins.list()) {
        if (!policy.pluginSet.includes(record.id)) extra.push(record.id);
      }
    }
    return extra.length ? [...new Set([...base, ...extra])] : base;
  }

  #sessionLimiter(policy: SessionPolicy): RateLimiter | undefined {
    if (!policy.rateLimit) return undefined;
    const key = `${policy.rateLimit.count}/${policy.rateLimit.windowMs}`;
    let limiter = this.#sessionLimiters.get(key);
    if (!limiter) {
      limiter = new RateLimiter(policy.rateLimit.windowMs, policy.rateLimit.count);
      this.#sessionLimiters.set(key, limiter);
    }
    return limiter;
  }

  async #handleInner(message: MohoMessage, trace: ChatTrace): Promise<void> {
    this.#stats.handled += 1;
    const cfg = this.#deps.config;
    const policy = this.#runContext.getStore()?.policy;
    const disabledPlugins = this.#effectiveDisabledPlugins(policy);
    const log = this.#logger.child({ channel: message.channel.id, user: message.author.id });
    // Peer-listed bots (`discord.peerBots`) are admitted past the bot filter;
    // every other bot author is dropped before the pipeline, same as before.
    const peerSummon = message.author.bot && cfg.discord.peerBots.includes(message.author.id);
    if (message.author.bot && cfg.discord.ignoreBots && !peerSummon) {
      this.#stats.skipped += 1;
      this.#trace(trace, 'ignored', { reason: 'non-peer bot' });
      return;
    }

    // Plugin hooks first: they may rewrite the content or short-circuit.
    let content = message.content;
    if (this.#deps.plugins) {
      const hook = await this.#deps.plugins.runMessageHooks(message, disabledPlugins);
      if (hook.content !== undefined) content = hook.content;
      if (hook.reply) {
        await this.#reply(message, hook.reply);
        this.#stats.replied += 1;
      }
      // Plugin view cards: only webchat renders them (chat-runs sink);
      // other gateways ignore OutboundMessage.view. Absent = no change.
      for (const view of hook.views ?? []) {
        await this.#send({
          channelId: message.channel.id,
          content: '',
          replyToId: message.id,
          view,
        });
        this.#stats.replied += 1;
      }
      if (hook.stop) {
        this.#stats.skipped += 1;
        return;
      }
    }

    // `?` belongs only to the configured administrator bot and allowlisted
    // people. Everybody else sees it as ordinary text and gets no command
    // response, preventing privilege probing in public channels.
    // Exception: `?ab` voting belongs to the evaluated user themselves (DMs),
    // plus admins for stats - it is a participation flow, not administration.
    const adminCommand = this.#parseCommand(content, '?');
    if (adminCommand) {
      if (adminCommand.name === 'ab' && this.#deps.personaAb
        && (message.channel.dm || (cfg.admin.enabled && message.author.isBotManager === true))) {
        await this.#dispatchAbCommand(adminCommand.args, message);
        this.#stats.replied += 1;
        return;
      }
      const outcome = await this.#dispatchQuestionCommand(
        adminCommand.name, adminCommand.args, message, content, disabledPlugins,
      );
      if (outcome === 'replied') this.#stats.replied += 1;
      else this.#stats.skipped += 1;
      return;
    }

    // Persona bots intentionally have no text command prefix. `!foo` is an
    // ordinary chat message; operational actions live behind authenticated
    // admin UI/Discord interactions, never in public text command parsing.
    // provider_settings.enable=false for this session: plugin hooks and
    // admin commands above still ran; the AI reply path is off.
    if (policy?.providerDisabled) {
      this.#stats.skipped += 1;
      this.#trace(trace, 'ignored', { reason: 'session-policy:provider-disabled', umo: policy.umo, profileId: policy.profileId });
      this.#setOutcome({ outcome: 'skipped', reason: 'session_provider_disabled' });
      return;
    }

    const attachments = preprocessAttachments(message.attachments, {
      maxAttachments: cfg.media.maxAttachments,
      maxFileBytes: cfg.media.maxFileBytes,
      maxTotalBytes: cfg.media.maxTotalBytes,
    });
    const baseContent = content.trim();
    // A whitelisted peer RP bot (e.g. 天依) interjected: label the speaker so
    // the model treats the line as another character's banter, not a human's.
    const speakerTag = message.author.bot && message.author.displayName ? `（另一个RP角色 ${message.author.displayName} 插嘴）` : message.author.bot ? '（另一个RP角色插嘴）' : '';
    const prompt = [speakerTag + baseContent, attachments.accepted.length || attachments.rejected.length ? attachments.context : ''].filter(Boolean).join('\n\n');
    if (prompt.length === 0) {
      this.#stats.skipped += 1;
      return;
    }

    const publicRelation=this.#deps.publicRelationships?.describe(message.content);
    if(publicRelation){
      this.#stats.handled+=1;this.#stats.replied+=1;
      await this.#send({channelId:message.channel.id,content:publicRelation,replyToId:message.id});
      this.#trace(trace,'delivered',{localPublicRelation:true});
      this.#chatLog('out',message,publicRelation,'delivered',trace.id);
      return;
    }
    const gate=privacyGate(message);
    if(gate.action==='refuse'){
      this.#stats.handled+=1;this.#stats.replied+=1;
      await this.#send({channelId:message.channel.id,content:gate.reply,replyToId:message.id});
      this.#trace(trace,'delivered',{localGate:gate.reason});
      this.#chatLog('out',message,gate.reply,'delivered',trace.id);
      return;
    }

    const [device, world] = await Promise.all([
      this.#device.get().catch(() => undefined as any),
      this.#world.get().catch(() => undefined as any),
    ]).then(([d, w]) => [d ?? { screen: 'idle', battery: 100, network: 'wifi' }, w ?? { clock: new Date().toISOString(), weather: 'clear', location: 'online', activity: 'idle', mood: { energy: 0.65, sociability: 0.55, curiosity: 0.7, stress: 0.2 }, events: [], schedule: [], appliedPhases: [] }] as const);
    const social = decideSocially(
      { ...message, content: prompt },
      {
        recentReplies: this.#recentReplyCount(message.channel.id),
        peerSummon,
        energy: world.mood.energy ?? 0.65,
        stress: world.mood.stress ?? 0.2,
        deviceDelay: this.#device.shouldDelay(device),
        proactiveParticipation: cfg.social.proactiveParticipation,
        proactiveChance: cfg.social.proactiveChance,
      },
    );
    const talk = this.#talkGovernor.decide(message, social);
    if (!talk.allowed) {
      this.#stats.skipped += 1;
      this.#trace(trace, 'ignored', { reason: `talk-governor:${talk.reason}`, channelId: talk.channelId });
      log.debug({ reason: talk.reason, traceId: trace.id }, 'talk governor skipped model call');
      return;
    }
    if (social.action === 'ignore') {
      this.#stats.skipped += 1;
      this.#trace(trace, 'ignored', { reason: social.reason, energy: world.mood.energy ?? 0.65, stress: world.mood.stress ?? 0.2 });
      log.debug({ reason: social.reason, traceId: trace.id }, 'social decision skipped model call');
      return;
    }

    // Optional LLM planner: a bounded single call that may downgrade "reply"
    // to "ignore" for messages the social gate passed but that are still not
    // worth a full model call. Direct summons and admin commands are exempt
    // inside MessagePlanner.plan() itself.
    if (this.#planner) {
      const plannerDecision = await this.#planner.plan(
        message,
        { channelName: message.channel.name, recentMessages: [] },
        cfg.ai.timeoutMs,
      );
      if (plannerDecision.action === 'ignore') {
        this.#stats.skipped += 1;
        this.#trace(trace, 'ignored', { reason: `planner:${plannerDecision.reason}` });
        log.debug({ reason: plannerDecision.reason, traceId: trace.id }, 'message planner skipped model call');
        return;
      }
      this.#trace(trace, 'context', { plannerAction: 'reply', plannerReason: plannerDecision.reason });
    }

    this.#trace(trace, 'context', { socialReason: social.reason, sessionScope: cfg.session.scope });

    const sessionLimiter = policy ? this.#sessionLimiter(policy) : undefined;
    if (sessionLimiter && policy && !sessionLimiter.allow(`${policy.umo}:${message.author.id}`)) {
      this.#stats.rateLimited += 1;
      this.#trace(trace, 'ignored', { reason: 'session-policy:rate-limited', umo: policy.umo });
      log.warn({ traceId: trace.id }, 'session rate limited');
      await this.#reply(message, 'Slow down a little - try again in a few seconds.', true, false, trace.id);
      return;
    }
    if (cfg.rateLimit.enabled && !this.#limiter.allow(`${message.author.id}`)) {
      this.#stats.rateLimited += 1;
      this.#trace(trace, 'ignored', { reason: 'rate limited' });
      log.warn({ traceId: trace.id }, 'rate limited');
      await this.#reply(message, 'Slow down a little - try again in a few seconds.', true, false, trace.id);
      return;
    }

    const key = {
      botId: sessionBotId(cfg),
      channelId: effectiveSessionChannelId(cfg.session, message),
      userId: message.author.id,
      ...(policy?.uniqueSession !== undefined
        ? { scope: policy.uniqueSession ? 'channel' as const : 'user' as const }
        : {}),
    };

    const { messages, personaText } = await buildConversationContext(
      {
        message,
        key,
        prompt,
        rawContent: content.trim(),
        attachments,
      },
      {
        config: disabledPlugins === cfg.disabledPlugins ? cfg : { ...cfg, disabledPlugins },
        sessions: this.#deps.sessions,
        world: this.#world,
        logger: log,
        media: this.#deps.media,
        emotion: this.#deps.emotion,
        songs: this.#deps.songs,
        personaAb: this.#deps.personaAb,
        jargonMemory: this.#deps.jargonMemory,
        knowledge: this.#deps.knowledge,
        knowledgeReranker: this.#deps.knowledgeReranker,
        knowledgeVectorSearch: this.#deps.knowledgeVectorSearch,
        skills: this.#deps.skills,
        plugins: this.#deps.plugins,
      },
    );

    let reply: string;
    // Register the live generation so a newer direct summon can abort it.
    // The normal call and the A/B evaluation below share this controller.
    const controller = new AbortController();
    const externalSignal = this.#runContext.getStore()?.signal;
    if (externalSignal?.aborted) {
      this.#stats.skipped += 1;
      this.#setOutcome({ outcome: 'aborted', reason: 'cancelled' });
      return;
    }
    const abortFromExternal = (): void => controller.abort();
    externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
    this.#active.set(this.#queueKey(message), controller);
    const releaseController = (): void => {
      if (this.#active.get(this.#queueKey(message)) === controller) this.#active.delete(this.#queueKey(message));
    };
    // Typing starts with the upstream request, not after it completes. This
    // keeps direct messages responsive during slow reasoning-model turns.
    const stopThinkingTyping = this.#startThinkingTyping(message.channel.id);
    const aiStarted = Date.now();
    // Persona A/B evaluation (DMs only): occasionally answer this turn twice -
    // once per persona, same input and parameters - and show both for a vote.
    // The chat reply keeps the persona this user would normally get, so the
    // evaluation never disturbs the ongoing conversation.
    const abOutcome = await this.#maybeRunAbEvaluation(message, messages, personaText, cfg, trace, controller);
    if (abOutcome && abOutcome.reply.length > 0) {
      stopThinkingTyping();
      releaseController();
      if (abOutcome.aborted || controller.signal.aborted) {
        this.#stats.skipped += 1;
        this.#trace(trace, 'aborted', { reason: 'superseded', latencyMs: Date.now() - aiStarted }); this.#setOutcome({ outcome: 'aborted', reason: 'superseded' });
        log.info({ traceId: trace.id }, 'persona-ab evaluation superseded; answer dropped');
        return;
      }
      reply = abOutcome.reply;
      runtimeMetrics.ai.record(Date.now() - aiStarted, true);
      this.#trace(trace, 'model_completed', { model: this.#runProvider().model, latencyMs: Date.now() - aiStarted, length: reply.length, protocol: 'persona-ab' });
    } else {
    // reply-plan is a control protocol, not chat text. Buffer every upstream
    // delta so an incomplete JSON fence can never be sent to Discord.
    const protocolDeltas: string[] = [];
    this.#trace(trace, 'model_started', { model: this.#runProvider().model, contextMessages: messages.length, stream: cfg.ai.stream, protocol: 'reply-plan' });
    try {
      const response = await chatWithTools({
        messages,
        config: cfg,
        provider: this.#runProvider(),
        tools: this.#deps.chatTools,
        workspace: this.#runContext.getStore()?.workspace,
        signal: controller.signal,
        message,
        trace,
        logger: this.#logger,
        onTrace: (target, stage, detail) => this.#trace(target, stage, detail),
        onDelta: (delta) => { protocolDeltas.push(delta); },
      });
      reply = response.content.trim() || protocolDeltas.join('').trim();
      stopThinkingTyping();
      runtimeMetrics.ai.record(Date.now() - aiStarted, true);
      this.#trace(trace, 'model_completed', { model: response.model, latencyMs: Date.now() - aiStarted, length: reply.length });
      if (reply.length === 0) reply = cfg.ai.fallbackReply;
    } catch (error) {
      stopThinkingTyping();
      const abortedBySummon = controller.signal.aborted || (error instanceof AIError && error.kind === 'aborted');
      if (this.#active.get(this.#queueKey(message)) === controller) this.#active.delete(this.#queueKey(message));
      if (abortedBySummon) {
        // Superseded by a newer user message: drop silently, deliver nothing,
        // write no memory. The queued follow-up owns the conversation now.
        this.#stats.skipped += 1;
        this.#trace(trace, 'aborted', { reason: 'superseded', latencyMs: Date.now() - aiStarted }); this.#setOutcome({ outcome: 'aborted', reason: 'superseded' });
        log.info({ traceId: trace.id }, 'generation superseded; answer dropped');
        return;
      }
      runtimeMetrics.ai.record(Date.now() - aiStarted, false);
      this.#stats.aiFailures += 1;
      const kind = error instanceof AIError ? error.kind : 'unknown';
      const detail = error instanceof Error ? error.message : String(error);
      this.#trace(trace, 'model_failed', { kind, latencyMs: Date.now() - aiStarted });
      log.error({ kind, err: detail, traceId: trace.id }, 'AI request failed; replying with fallback');
      this.#setOutcome({ outcome: 'ai_failed', reason: kind });
      const fallbackDelivered = await this.#reply(message, this.#friendlyError(kind, cfg.ai.fallbackReply), true, false, trace.id);
      this.#trace(trace, fallbackDelivered ? 'delivered' : 'delivery_failed', { fallback: true });
      return;
    } finally {
      stopThinkingTyping();
      if (this.#active.get(this.#queueKey(message)) === controller) this.#active.delete(this.#queueKey(message));
    }
    } // end else: normal single model call (abOutcome was null or failed over)
    // The summon may land between model completion and delivery; never let a
    // superseded answer race the fresh turn.
    if (controller.signal.aborted) {
      this.#stats.skipped += 1;
      this.#trace(trace, 'aborted', { reason: 'superseded_pre_delivery' }); this.#setOutcome({ outcome: 'aborted', reason: 'superseded' });
      log.info({ traceId: trace.id }, 'answer discarded pre-delivery (superseded)');
      return;
    }

    if (this.#deps.plugins) {
      reply = await this.#deps.plugins.runAfterAI(message, reply, disabledPlugins);
    }
    const plan = decodeReplyPlan(reply);
    this.#trace(trace, 'plan_parsed', { action: plan.action, style: plan.style, quote: plan.quote, segments: plan.segments.length });
    // A direct @ / reply / DM is an explicit invitation: the model's own
    // "ignore" plan must never silently veto it. Degrade to a plain reply.
    // Peer-listed bots summon like humans; other bot authors keep the old
    // behaviour (their ignore plan is honoured).
    const directSummon = (message.mentionsBot || message.channel.dm) && (!message.author.bot || peerSummon);
    if (plan.action === 'ignore') {
      this.#stats.skipped += 1;
      this.#trace(trace, 'ignored', { reason: 'model_plan', directSummon });
      log.info({ traceId: trace.id, directSummon }, 'model replied with ignore plan');
      if (!directSummon) return;
      const nudge = '（在呢，刚才没反应过来——想说啥？）';
      plan.action = 'reply';
      plan.segments = [{ text: nudge }];
      log.warn({ traceId: trace.id }, 'direct summon overrode model ignore plan');
    }
    reply = planText(plan);

    const delivered = await this.#replyPlan(message, plan, trace.id);
    if (!delivered) {
      this.#stats.skipped += 1;
      this.#trace(trace, 'delivery_failed', { protocol: 'reply-plan', segments: plan.segments.length });
      this.#setOutcome({ outcome: 'skipped', reason: 'delivery_failed' });
      return;
    }
    this.#trace(trace, 'delivered', { protocol: 'reply-plan', segments: plan.segments.length });
    if (talk.reason === 'allowed') this.#talkGovernor.commit(talk.channelId);
    this.#noteReply(message.channel.id);    this.#archiveContext(message, prompt, reply, trace.id);
    try {
      const sessions = this.#deps.sessions;
      const assistantTurn = { role: 'assistant' as const, content: reply };
      if (typeof sessions.completeExchange === 'function') {
        await sessions.completeExchange(key, {
          role: 'user', content: prompt, name: message.author.username,
          sourceMessageId: message.id, sourcePlatform: message.platform, createdAt: message.createdAt,
        }, assistantTurn);
      } else {
        await sessions.append(key, assistantTurn);
      }
      this.#trace(trace, 'memory_written');
    } catch (error) {
      this.#trace(trace, 'memory_failed');
      log.warn({ err: error instanceof Error ? error.message : String(error), traceId: trace.id }, 'failed to persist assistant turn');
    }
    if (this.#deps.emotion) {
      // Fire-and-forget like reflection: the relationship update must never
      // delay or block the reply that already landed.
      try {
        this.#deps.emotion.scheduleTurn(message.author.id, prompt, reply);
        this.#trace(trace, 'memory_written', { emotion: true });
      } catch (error) {
        this.#trace(trace, 'memory_failed', { emotion: true });
        log.warn({ err: error instanceof Error ? error.message : String(error), traceId: trace.id }, 'emotion turn scheduling failed');
      }
    }
    this.#stats.replied += 1;
    if (this.#deps.reflection) {
      void this.#deps.reflection.reflect({ botId: cfg.id, channelId: key.channelId, userId: message.author.id, userText: prompt })
        .then(({ facts }) => this.#trace(trace, 'memory_written', { reflectionFacts: facts }))
        .catch(() => this.#trace(trace, 'memory_failed', { reflection: true }));
    }
  }

  /**
   * Append user turn and assistant reply to the JSONL context archive.
   */
  #archiveContext(message: MohoMessage, userPrompt: string, assistantReply: string, traceId?: string): void {
    if (!this.#archiver) return;
    const botId = message.botId || this.#deps.config.id;
    const channelId = message.channel.id;

    // User turn
    const userEntry: ContextEntry = {
      role: 'user',
      content: userPrompt,
      timestamp: message.createdAt ?? Date.now(),
      senderId: message.author.id,
      senderName: message.author.username,
    };
    void this.#archiver.append(botId, channelId, userEntry).catch(() => {});

    // Assistant reply
    const assistantEntry: ContextEntry = {
      role: 'assistant',
      content: assistantReply,
      timestamp: Date.now(),
    };
    void this.#archiver.append(botId, channelId, assistantEntry).catch(() => {});
  }

  #parseCommand(content: string, prefix: '?'): { name: string; args: string[] } | undefined {
    const trimmed = content.trim();
    if (!trimmed.startsWith(prefix) || trimmed.length < 2) return undefined;
    const parts = trimmed.slice(1).split(/\s+/);
    const name = parts[0]?.toLowerCase();
    if (!name) return undefined;
    return { name, args: parts.slice(1) };
  }

  async #dispatchAdminCommand(name: string, args: string[], message: MohoMessage): Promise<boolean> {
    // Chinese aliases documented in README/admin-help; the handlers below use
    // stable English keys.
    const canonical = ADMIN_COMMAND_ALIASES[name] ?? name;
    if (canonical === 'admin-help') {
      await this.#reply(message, '管理指令：`?admin-help` · `?status` · `?ban` · `?unban` · `?banlist` · `?好感度` · `?关系阶段` · `?好感排行` · `?设好感` · `?用量` · `?广播` · `?ab stats`。危险操作只能通过本地管理面板二次确认。');
      return true;
    }
    if (canonical === 'ban' || canonical === 'unban' || canonical === 'banlist') {
      await this.#adminBanCommand(canonical, args, message);
      return true;
    }
    if (canonical === 'favor' || canonical === 'stage' || canonical === 'favor-rank' || canonical === 'set-favor' || canonical === 'set-intimacy') {
      await this.#emotionCommand(canonical, args, message);
      return true;
    }
    if (canonical === 'usage') {
      await this.#usageCommand(args, message);
      return true;
    }
    if (canonical === 'broadcast' || canonical === 'broadcast-confirm' || canonical === 'broadcast-cancel') {
      await this.#broadcastCommand(canonical, args, message);
      return true;
    }
    if (canonical === 'songsync') {
      await this.#songSyncCommand(message);
      return true;
    }
    if (canonical === 'status') {
      const stats = this.stats();
      await this.#reply(message, `管理状态：已处理 ${stats.handled}，已回复 ${stats.replied}，AI 失败 ${stats.aiFailures}，限流 ${stats.rateLimited}`);
      return true;
    }
    // Unknown ? commands are intentionally silent, including for admins.
    return true;
  }

  /**
   * `?用量 [天数]` per-module totals, `?用量 会话 [天数]` per-session ranking.
   * Mirrors upstream's usage_stats plugin (module view + session Top 10).
   */
  async #usageCommand(args: string[], message: MohoMessage): Promise<void> {
    const usage = this.#deps.usage;
    if (!usage) {
      await this.#reply(message, '用量统计未启用（需要持久化存储）。');
      return;
    }
    const [first, second] = args;
    const wantsSession = (first ?? '').trim() === '会话';
    const rawDays = wantsSession ? second : first;
    const days = Number.parseInt(rawDays ?? '', 10);
    const window = Number.isFinite(days) && days > 0 ? days : 1;
    const report = wantsSession
      ? await usage.sessionReport(window).catch(() => null)
      : await usage.report(window).catch(() => null);
    await this.#reply(message, report ?? '用量统计读取失败。');
  }

  /** `?广播 <内容>` / `?广播确认` / `?广播取消` - two-step guild broadcast. */
  async #broadcastCommand(name: string, args: string[], message: MohoMessage): Promise<void> {
    const broadcast = this.#deps.broadcast;
    if (!broadcast) {
      await this.#reply(message, '广播未启用。');
      return;
    }
    if (name === 'broadcast-confirm') {
      await this.#reply(message, await broadcast.confirm().catch((error) => `广播失败：${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    if (name === 'broadcast-cancel') {
      await this.#reply(message, await broadcast.cancel().catch(() => '取消失败。'));
      return;
    }
    const content = args.join(' ').trim();
    if (!content) {
      await this.#reply(message, '用法：`?广播 <内容>` 预览，`?广播确认` 发送，`?广播取消` 撤销。');
      return;
    }
    await this.#reply(message, await broadcast.preview(content, message.author.id).catch((error) => `预告失败：${error instanceof Error ? error.message : String(error)}`));
  }

  /** `?同步歌曲` - starts a background VCPedia sync with completion notice. */
  async #songSyncCommand(message: MohoMessage): Promise<void> {
    const songs = this.#deps.songs;
    if (!songs) {
      await this.#reply(message, '歌曲库未启用（bot 配置 `songs.enabled` 为 false）。');
      return;
    }
    const started = await songs.startSync(message.channel.id).catch(() => null);
    await this.#reply(message, started ? started.message : '同步启动失败。');
  }

  /** `?好感度` / `?关系阶段` / `?好感排行` - read-only relationship state. */
  async #emotionCommand(name: string, args: string[], message: MohoMessage): Promise<void> {
    const emotion = this.#deps.emotion;
    if (!emotion) {
      await this.#reply(message, '情感系统未启用（bot 配置 `emotion.enabled` 为 false）。');
      return;
    }
    if (name === 'set-favor' || name === 'set-intimacy') {
      const target = args[0]?.trim();
      const value = Number.parseInt(args[1] ?? '', 10);
      if (!target || !Number.isFinite(value)) {
        await this.#reply(message, name === 'set-favor' ? '用法：`?设好感 <用户ID> <数值 -100~100>`' : '用法：`?设亲密 <用户ID> <数值 0~100>`');
        return;
      }
      if (name === 'set-favor') emotion.setFavor(target, value);
      else emotion.setIntimacy(target, value);
      const snapshot = await emotion.getSnapshot(target);
      await this.#reply(message, `已更新 ${target}：好感 ${snapshot.favor} / 亲密 ${snapshot.intimacy}（${snapshot.stageName}）`);
      return;
    }
    if (name === 'favor-rank') {
      const limit = Number.parseInt(args[0] ?? '', 10);
      const rows = await emotion.ranking(Number.isFinite(limit) && limit > 0 ? limit : 10, 'top');
      if (rows.length === 0) {
        await this.#reply(message, '暂无好感度数据。');
        return;
      }
      const lines = rows.map((row, index) => `${index + 1}. ${row.userKey} — 好感 ${row.favor} / 亲密 ${row.intimacy}（综合 ${row.averageScore.toFixed(1)}，${row.stage}）`);
      await this.#reply(message, ['好感度排行', ...lines].join('\n'));
      return;
    }
    // Bare `?好感度` / `?关系阶段` read the caller's own state.
    const target = args[0]?.trim() || message.author.id;
    const snapshot = await emotion.getSnapshot(target);
    if (name === 'stage') {
      await this.#reply(message, [
        `关系阶段：${snapshot.stageName} — ${snapshot.stageDescription}`,
        `复合评分：${snapshot.compositeScore.toFixed(1)}${snapshot.nextStageThreshold ? `（下一阶段「${snapshot.nextStageName}」阈值 ${snapshot.nextStageThreshold}，进度 ${snapshot.progressToNext.toFixed(0)}%）` : '（已达最高阶段）'}`,
        snapshot.advice,
      ].join('\n'));
      return;
    }
    await this.#reply(message, [
      '💗 好感度',
      `好感度：${snapshot.favor}｜亲密度：${snapshot.intimacy}`,
      `关系阶段：${snapshot.stageName}（进度 ${snapshot.progressToNext.toFixed(0)}%）`,
      `主导情感：${snapshot.dominantMood}`,
      `态度倾向：${snapshot.attitude}｜关系描述：${snapshot.relationship}`,
      `互动：${snapshot.interactions.total} 次（正面 ${snapshot.interactions.positive} / 负面 ${snapshot.interactions.negative}）`,
    ].join('\n'));
  }

  async #loadToolCommandPolicy(): Promise<ToolCommandPolicy> {
    try {
      if (this.#deps.toolCommandPolicy) return await this.#deps.toolCommandPolicy();
      if (this.#deps.storage) {
        return await new ToolCommandPolicyResolver(this.#deps.storage).load();
      }
    } catch { /* fail-open: empty policy = pre-governance behaviour */ }
    return emptyToolCommandPolicy();
  }

  /**
   * `?` command dispatch under the persisted commands/tools policy:
   * built-in admin commands, plugin commands and `?op <tool>` operator
   * sub-tools all resolve triggers (rename/aliases), enabled state and
   * permission level through the policy record. Unknown or
   * permission-denied commands stay silent (no privilege probing);
   * a disabled command tells a bot manager why nothing ran.
   */
  async #dispatchQuestionCommand(
    name: string,
    args: string[],
    message: MohoMessage,
    raw: string,
    disabledPlugins: string[],
  ): Promise<'replied' | 'skipped'> {
    const cfg = this.#deps.config;
    const isAdmin = cfg.admin.enabled && message.author.isBotManager === true;
    const policy = await this.#loadToolCommandPolicy();

    // Built-in admin commands (the ones the admin domain lists, plus the
    // unlisted legacy handlers which keep their admin-only default).
    const adminCanonicals = new Set([
      ...Object.values(ADMIN_COMMAND_ALIASES),
      'admin-help', 'status', 'ban', 'unban', 'banlist',
    ]);
    for (const canonical of adminCanonicals) {
      const entry = policy.commands[`admin.${canonical}`];
      const chinese = Object.entries(ADMIN_COMMAND_ALIASES)
        .filter(([, target]) => target === canonical)
        .map(([alias]) => alias);
      if (!commandTriggers(canonical, entry, chinese).includes(name)) continue;
      if (!cfg.admin.enabled) return 'skipped';
      if (entry?.enabled === false) {
        if (isAdmin) await this.#reply(message, `指令 ?${name} 已在管理面板禁用。`);
        return isAdmin ? 'replied' : 'skipped';
      }
      if (!callerAllowed(entry?.permission ?? 'admin', isAdmin)) return 'skipped';
      await this.#dispatchAdminCommand(canonical, args, message);
      return 'replied';
    }

    // Operator sub-tools: `?op <tool>` is governed by both the
    // operator.<tool> command entry and the operator:<tool> tool entry.
    const operatorTool = name === 'op' && args[0]
      ? listOperatorToolDescriptors().find((t) => commandTriggers(
        t.name, policy.commands[`operator.${t.name}`],
      ).includes(args[0]!.toLowerCase()))?.name
      : undefined;
    // A renamed-away operator tool name must not fall through to the
    // plugin's bare-`op` path, where exact-name lookup would resurrect it.
    if (name === 'op' && args[0] && !operatorTool
      && listOperatorToolDescriptors().some((t) => t.name === args[0]!.toLowerCase())) {
      if (isAdmin) await this.#reply(message, `运维工具 ${args[0]} 已改名，请使用新触发词。`);
      return isAdmin ? 'replied' : 'skipped';
    }
    if (operatorTool) {
      const tool = operatorTool;
      const commandEntry = policy.commands[`operator.${tool}`];
      const toolEntry = policy.tools[`operator:${tool}`];
      if (commandEntry?.enabled === false || toolEntry?.enabled === false) {
        if (isAdmin) await this.#reply(message, `运维工具 ${tool} 已在管理面板禁用。`);
        return isAdmin ? 'replied' : 'skipped';
      }
      const permission = toolEntry?.permission ?? commandEntry?.permission ?? 'admin';
      if (!callerAllowed(permission, isAdmin)) return 'skipped';
      // fall through to plugin dispatch of the `op` command itself
    }

    // Plugin commands (including `op`): trigger/rename/alias resolution,
    // enabled + permission checks, session disabled_plugins honoured.
    if (this.#deps.plugins) {
      for (const [commandName, registered] of this.#deps.plugins.commands()) {
        if (disabledPlugins.includes(registered.pluginId)) continue;
        const entry = policy.commands[`${registered.pluginId}.${commandName}`];
        if (!commandTriggers(commandName, entry).includes(name)) continue;
        const isOperator = registered.pluginId === 'operator' && commandName === 'op';
        // `?op <tool>` already passed its sub-tool gate above; bare
        // `?op` / audit / confirm / agent stay bot-manager-only unless
        // the op command entry itself was relaxed.
        const subToolGated = isOperator && operatorTool !== undefined;
        if (entry?.enabled === false) {
          if (isAdmin) await this.#reply(message, `指令 ?${name} 已在管理面板禁用。`);
          return isAdmin ? 'replied' : 'skipped';
        }
        const permission = entry?.permission ?? (isOperator ? 'admin' : 'member');
        if (!subToolGated && !callerAllowed(permission, isAdmin)) return 'skipped';
        const reply = async (text: string | EmbedCard): Promise<void> => {
          await this.#reply(message, text);
        };
        const result = await this.#deps.plugins.executeCommand(
          commandName, { message, args, raw, reply }, disabledPlugins,
        );
        if (typeof result === 'string') {
          if (result.length > 0) await reply(result);
        } else if (result !== undefined && result !== null) {
          await reply(result);
        }
        return 'replied';
      }
    }

    // Unknown `?` commands are intentionally silent for everyone.
    return isAdmin ? 'replied' : 'skipped';
  }

  #startThinkingTyping(channelId: string): () => void {
    if (!this.#deps.config.discord.typingIndicator || !this.#deps.typing) return () => {};
    if (this.#runContext.getStore()?.send) return () => {};
    const send = () => void this.#deps.typing!(channelId).catch(() => {});
    send();
    // Discord typing expires after about ten seconds; renew while the model thinks.
    const timer = setInterval(send, 8_000);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * Persona A/B evaluation for one DM turn. Returns null when no evaluation
   * was reserved (normal single call proceeds), otherwise the evaluated reply.
   * An empty reply means the evaluation failed over: the caller falls through
   * to the normal call so the user still gets an answer.
   */
  async #maybeRunAbEvaluation(
    message: MohoMessage,
    messages: ChatMessage[],
    personaText: string,
    cfg: ResolvedBotConfig,
    trace: ChatTrace,
    controller: AbortController,
  ): Promise<{ reply: string; aborted: boolean } | null> {
    const ab = this.#deps.personaAb;
    if (!ab || !message.channel.dm || message.author.bot) return null;
    const log = this.#logger.child({ component: 'pipeline', traceId: trace.id });
    let baseline: PersonaSnapshot;
    let test: PersonaSnapshot;
    let preference: AbSide | null;
    try {
      [preference, baseline, test] = await Promise.all([
        ab.preference(message.author.id),
        ab.snapshot('baseline', cfg.systemPrompt, cfg.name),
        ab.snapshot('test', cfg.systemPrompt, cfg.name),
      ]);
    } catch (error) {
      log.warn({ err: error instanceof Error ? error.message : String(error), user: message.author.id }, 'persona-ab snapshot failed; answering normally');
      return null;
    }
    let record: PersonaAbRecord | null;
    try {
      record = await ab.reserve({
        userId: message.author.id,
        sourceMessageId: message.id,
        contextSide: preference ?? 'baseline',
        baseline,
        test,
      });
    } catch (error) {
      log.warn({ err: error instanceof Error ? error.message : String(error), user: message.author.id }, 'persona-ab reserve failed; answering normally');
      return null;
    }
    if (!record) return null;
    this.#trace(trace, 'model_started', { model: this.#runProvider().model, contextMessages: messages.length, stream: false, protocol: 'persona-ab' });

    // Both candidates share the prepared input; only the persona block changes.
    const at = messages.findIndex((m) => m.role === 'system' && m.content === personaText);
    const personaIndex = at >= 0 ? at : 0;
    const generate = async (personaContent: string): Promise<string> => {
      const variant = messages.map((m, i) => (i === personaIndex ? { ...m, content: personaContent } : m));
      const response = await this.#runProvider().chat(variant, {
        task: 'ab',
        temperature: cfg.ai.temperature,
        timeoutMs: cfg.ai.timeoutMs,
        stream: false,
        signal: controller.signal,
      });
      return response.content.trim();
    };
    // The card bypasses reply-plan parsing: it is status UI, not chat text.
    const send = async (content: string): Promise<boolean> => {
      try {
        await this.#send({ channelId: message.channel.id, content, suppressMentions: true });
        return true;
      } catch {
        return false;
      }
    };
    try {
      return await ab.evaluate(record, generate, { send, shouldAbort: () => controller.signal.aborted });
    } catch (error) {
      log.warn({ err: error instanceof Error ? error.message : String(error), user: message.author.id }, 'persona-ab evaluation crashed; answering normally');
      return { reply: '', aborted: controller.signal.aborted };
    }
  }

  /** `?ab` voting and stats. Votes are owner-only; stats are admin-only. */
  async #dispatchAbCommand(args: string[], message: MohoMessage): Promise<void> {
    const cfg = this.#deps.config;
    const ab = this.#deps.personaAb;
    if (!ab || !cfg.personaAb.enabled) {
      await this.#reply(message, '人设对比评估未启用。');
      return;
    }
    const [subRaw, ...rest] = args;
    const sub = (subRaw ?? '').trim();
    const isAdmin = cfg.admin.enabled && message.author.isBotManager === true;

    if (sub === '' || sub === '状态') {
      const pending = await ab.loadVotable(message.author.id).catch(() => null);
      if (!pending) {
        await this.#reply(message, '当前没有待投票的人设对比。私聊中偶尔会触发一次对比评估，届时我会展示 A / B 两版回复。');
        return;
      }
      await this.#reply(message, [
        `🧪 待投票的人设对比（编号 ${pending.id}）`,
        `将在 <t:${Math.floor(pending.expiresAt / 1000)}:R> 过期`,
        '`?ab A` / `?ab B` / `?ab 平局` / `?ab 都不好` / `?ab 跳过`',
      ].join('\n'));
      return;
    }

    if (sub === 'stats' || sub === '统计') {
      if (!isAdmin) {
        await this.#reply(message, '该命令仅管理员可用。');
        return;
      }
      const stats = await ab.stats().catch(() => null);
      if (!stats) {
        await this.#reply(message, '统计读取失败。');
        return;
      }
      await this.#reply(message, [
        '🧪 人设对比统计',
        `展示：${stats.shown}｜投票：${stats.votes}（回应率 ${(stats.responseRate * 100).toFixed(1)}%）`,
        `基准胜：${stats.baselineWins}｜挑战胜：${stats.testWins}｜平局：${stats.ties}｜都不喜欢：${stats.bothBad}｜跳过：${stats.skipped}`,
        `过期：${stats.expired}｜失败：${stats.failed}`,
        stats.notice,
      ].join('\n'));
      return;
    }

    const voteChoice = normalizeAbVote(sub);
    if (voteChoice && rest.length === 0) {
      if (!message.channel.dm) {
        await this.#reply(message, '投票请在与我的私聊里进行（评估只发生在私聊）。');
        return;
      }
      try {
        const record = await ab.vote(message.author.id, undefined, voteChoice);
        await this.#reply(message, [
          `已记录投票：${record.vote}（重复提交不改票）。未切换人设，历史不变。`,
          `如需切换：\`?ab switch ${record.id} A\`（或 B）`,
        ].join('\n'));
      } catch {
        await this.#reply(message, '没有可投票的评估（可能已过期或尚未完整展示）。用 `?ab` 查看状态。');
      }
      return;
    }

    if ((sub === 'vote' || sub === '投票') && rest.length >= 2) {
      if (!message.channel.dm) {
        await this.#reply(message, '投票请在与我的私聊里进行（评估只发生在私聊）。');
        return;
      }
      const choice = normalizeAbVote(rest[1] ?? '');
      if (!choice) {
        await this.#reply(message, '用法：`?ab vote <编号> A`（A / B / 平局 / 都不好 / 跳过）。');
        return;
      }
      try {
        const record = await ab.vote(message.author.id, rest[0], choice);
        await this.#reply(message, `已记录投票：${record.vote}（重复提交不改票）。未切换人设，历史不变。`);
      } catch {
        await this.#reply(message, '投票失败：评估不存在、未完整展示或已过期（仅限本人私聊记录）。');
      }
      return;
    }

    if ((sub === 'switch' || sub === '切换') && rest.length >= 2) {
      if (!message.channel.dm) {
        await this.#reply(message, '切换请在与我的私聊里进行。');
        return;
      }
      const side = (rest[1] ?? '').toUpperCase();
      if (side !== 'A' && side !== 'B') {
        await this.#reply(message, '用法：`?ab switch <编号> A`（或 B）。');
        return;
      }
      try {
        const record = await ab.switchPersona(message.author.id, rest[0]!, side);
        const label = record.personas[record.switch!.side]!.label;
        await this.#reply(message, `已将你的人设偏好切换到 ${side}（${label}），聊天记录保留。之后在这个私聊里的对话都会用它，直到你再切换。`);
      } catch {
        await this.#reply(message, '切换失败：评估不存在、未投票或已过期。');
      }
      return;
    }

    await this.#reply(message, '用法：`?ab`（查看待投票）· `?ab A/B/平局/都不好/跳过`（投票）· `?ab switch <编号> A`（切换人设）· `?ab stats`（管理员统计）。');
  }

  async #replyPlan(message: MohoMessage, plan: ReplyPlan, traceId?: string): Promise<boolean> {
    return deliverReplyPlan(
      message,
      plan,
      (target, text, quote, mentionAuthor, id) => this.#reply(target, text, quote, mentionAuthor, id),
      { config: this.#deps.config, typing: this.#runContext.getStore()?.send ? undefined : this.#deps.typing },
      traceId,
    );
  }

  async #reply(message: MohoMessage, content: string | EmbedCard, quote = true, mentionAuthor = false, traceId?: string): Promise<boolean> {
    return deliverReply(
      message,
      content,
      {
        config: this.#deps.config,
        logger: this.#logger,
        send: (out) => this.#send(out),
        chatLog: (direction, target, text, outcome, id) => this.#chatLog(direction, target, text, outcome, id),
        trace: (id, stage, detail) => this.#traceById(id, stage, detail),
        // t2i active template from the shared KV (same records the
        // dashboard template editor + /t2i/render use); any miss or
        // storage failure falls back to the built-in base template
        // inside deliverReply.
        t2iTemplate: async () => {
          const storage = this.#deps.storage;
          if (!storage) return undefined;
          const active = await storage.get<{ name?: string }>('v1-misc:t2i-active');
          const name = active?.name;
          if (!name || name === 'base') {
            const base = await storage.get<{ content?: string }>('v1-misc:t2i:base');
            return base?.content;
          }
          const record = await storage.get<{ content?: string }>(
            `v1-misc:t2i:${encodeURIComponent(name)}`,
          );
          return record?.content;
        },
      },
      quote,
      mentionAuthor,
      traceId,
    );
  }

  #friendlyError(kind: string, fallback: string): string {
    // User-facing, in Chinese, and clearly a system aside (brackets) rather
    // than the character speaking - a failure notice must never masquerade as
    // roleplay. Keep each to one line: it shares the channel with real chat.
    switch (kind) {
      case 'timeout':
        return '（刚才那句想得太久超时了，再发一次试试？）';
      case 'rate_limit':
        return '（对面限流了，歇个几秒再找我吧）';
      case 'auth':
        return '（我的模型钥匙好像失效了，叫管理员看一眼配置吧）';
      case 'network':
      case 'server':
        return '（AI 服务刚才没连上，过会儿再试一次吧）';
      default:
        return fallback;
    }
  }
}
