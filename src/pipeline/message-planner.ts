/**
 * Message-level planner: a single bounded LLM call that decides whether
 * a message is worth replying to after the rule-based social decision
 * already said "reply".
 *
 * Invariants:
 * - Direct summons (DM, @mention) and admin commands bypass the planner.
 * - A single LLM call, same timeout as the main model.
 * - On any failure (timeout, parse error, provider error) the fallback is
 *   'reply' — the planner must never swallow a message.
 *
 * Opt-in decision provider (`useDecisionProvider`, default off): a
 * configured `decision` provider answers a single noul should-reply
 * question instead of the chat call. The bridge is injected by the bot
 * runtime (lazy resolution from the providers store, like rerank); any
 * failure — none configured, HTTP error, invalid answer — is logged and
 * falls back to the chat-provider planner below, never to a silent
 * ignore. With the opt-in off the decision provider is never called.
 */

import type { MohoMessage, ChatMessage } from '../core/types.js';
import type { AIProvider, ChatOptions } from '../ai/types.js';
import type { Logger } from '../core/logger.js';

export interface PlannerDecision {
  action: 'reply' | 'ignore';
  reason: string;
}

export interface MessagePlannerConfig {
  enabled: boolean;
  model?: string;
  /** Ask a configured decision provider instead of the chat provider. */
  useDecisionProvider?: boolean;
  /** Decision provider entry id pin (runtime resolution; see schema). */
  decisionProviderId?: string;
  /** Reply when P(should reply) >= threshold. Default 0.5. */
  decisionThreshold?: number;
}

/**
 * Decision-provider bridge injected by the bot runtime. Resolves the
 * configured decision entry lazily and returns P(should reply) in
 * [0,1]; throws on any failure so the planner can fall back explicitly.
 */
export interface PlannerDecisionBridge {
  shouldReply(input: {
    state: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<{ probability: number; providerId: string; model: string }>;
}

export interface PlannerContext {
  channelName?: string;
  recentMessages: string[];
}

const PLANNER_SYSTEM_PROMPT = [
  '你是一个消息分析器。你的任务是判断AI角色是否应该回复这条消息。',
  '只输出一个JSON对象，格式：{"action":"reply","reason":"..."} 或 {"action":"ignore","reason":"..."}',
  '',
  '判断依据：',
  '- reply: 消息有实质内容、提问、邀请互动、需要回应',
  '- ignore: 纯表情/emoji刷屏、无意义重复、自言自语不需要回应、与AI角色完全无关的对话',
  '',
  '只输出JSON，不要解释。',
].join('\n');

export class MessagePlanner {
  readonly #provider: AIProvider;
  readonly #config: MessagePlannerConfig;
  readonly #logger: Logger;
  readonly #decision: PlannerDecisionBridge | undefined;

  constructor(
    provider: AIProvider,
    config: MessagePlannerConfig,
    logger: Logger,
    decision?: PlannerDecisionBridge,
  ) {
    this.#provider = provider;
    this.#config = config;
    this.#logger = logger.child({ component: 'message-planner' });
    this.#decision = decision;
  }

  get enabled(): boolean { return this.#config.enabled; }

  async plan(message: MohoMessage, context: PlannerContext, timeoutMs: number, signal?: AbortSignal): Promise<PlannerDecision> {
    if (!this.#config.enabled) return { action: 'reply', reason: 'planner disabled' };
    if (message.channel.dm || message.mentionsBot) return { action: 'reply', reason: 'direct summon bypasses planner' };
    if (message.author.isBotManager) return { action: 'reply', reason: 'admin bypasses planner' };

    const userContent = [
      context.channelName ? `频道：${context.channelName}` : '',
      context.recentMessages.length > 0 ? `最近消息：\n${context.recentMessages.slice(-5).join('\n')}` : '',
      `当前消息（${message.author.username}）：${message.content}`,
    ].filter(Boolean).join('\n');

    if (this.#config.useDecisionProvider) {
      const decided = await this.#planWithDecision(message, userContent, timeoutMs, signal);
      if (decided) return decided;
      // Explicit degradation: fall through to the chat-provider planner.
    }

    try {

      const messages: ChatMessage[] = [
        { role: 'system', content: PLANNER_SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ];

      const opts: ChatOptions = {
        model: this.#config.model,
        temperature: 0.1,
        timeoutMs,
        signal,
        stream: false,
        task: 'planner',
      };

      const response = await this.#provider.chat(messages, opts);
      return this.#parse(response.content);
    } catch (error) {
      this.#logger.warn(
        { err: error instanceof Error ? error.message : String(error), messageId: message.id },
        'planner call failed; falling back to reply',
      );
      return { action: 'reply', reason: 'planner error fallback' };
    }
  }

  /**
   * Decision-provider path. Returns undefined on any failure (logged)
   * so the caller falls back to the chat-provider planner; a returned
   * decision is always a validated probability against the threshold.
   */
  async #planWithDecision(
    message: MohoMessage,
    userContent: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<PlannerDecision | undefined> {
    if (!this.#decision) {
      this.#logger.warn(
        { messageId: message.id },
        'messagePlanner.useDecisionProvider is on but no decision bridge is wired; falling back to chat planner',
      );
      return undefined;
    }
    try {
      const { probability, providerId, model } = await this.#decision.shouldReply({
        // Bounded state: recent context + current message, hard-truncated.
        state: userContent.slice(0, 4_000),
        timeoutMs,
        signal,
      });
      if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
        throw new Error(`decision provider returned invalid probability ${String(probability)}`);
      }
      const threshold = this.#config.decisionThreshold ?? 0.5;
      const action = probability >= threshold ? 'reply' : 'ignore';
      this.#logger.debug(
        { messageId: message.id, providerId, model, probability, threshold, action },
        'message planner decision provider verdict',
      );
      return {
        action,
        reason: `decision provider ${providerId} (${model}) P(reply)=${probability.toFixed(2)} vs threshold ${threshold}`,
      };
    } catch (error) {
      this.#logger.warn(
        { err: error instanceof Error ? error.message : String(error), messageId: message.id },
        'decision provider planner failed; falling back to chat planner',
      );
      return undefined;
    }
  }

  #parse(raw: string): PlannerDecision {
    const trimmed = raw.trim();
    const match = trimmed.match(/\{[^}]*"action"\s*:\s*"(reply|ignore)"[^}]*"reason"\s*:\s*"([^"]*)"[^}]*\}/);
    if (!match) {
      const matchReversed = trimmed.match(/\{[^}]*"reason"\s*:\s*"([^"]*)"[^}]*"action"\s*:\s*"(reply|ignore)"[^}]*\}/);
      if (matchReversed) return { action: matchReversed[2]! as 'reply' | 'ignore', reason: matchReversed[1]! };
      this.#logger.debug({ raw: trimmed.slice(0, 200) }, 'planner output unparseable; falling back to reply');
      return { action: 'reply', reason: 'unparseable planner output' };
    }
    return { action: match[1]! as 'reply' | 'ignore', reason: match[2]! };
  }
}
