/**
 * Session contract - MVP short-term context only.
 * Long-term memory arrives later behind MemoryAdapter (src/storage/types.ts).
 */

import type { ChatMessage, Platform } from '../core/types.js';
import type { SessionSummary } from '../storage/types.js';

export interface SessionKeyInput {
  /**
   * Plain bot id, or `<botId>@<personaRevision>` when a persona is bound
   * (pipeline sessionBotId) so a persona change starts a fresh session.
   * Long-term memory always resolves back to the plain bot id.
   */
  botId: string;
  channelId: string;
  userId: string;
  /** Per-session scope override (AstrBot unique_session); defaults to bot config. */
  scope?: 'channel' | 'user';
}

export interface SourceMessageMutation {
  botId: string;
  channelId: string;
  userId?: string;
  sourceMessageId: string;
  sourcePlatform: Platform;
}

export interface SourceMessageUpdate extends SourceMessageMutation {
  content: string;
}

export interface Session {
  key: string;
  botId: string;
  channelId: string;
  userId?: string;
  messages: ChatMessage[];
  /** Rolling summary of turns compacted out of `messages`. */
  summary?: SessionSummary;
  updatedAt: number;
}

export interface SessionManagerLike {
  /** Load (or create) the session for this user/channel. */
  get(input: SessionKeyInput): Promise<Session>;
  /** Append a turn and trim to the configured window. */
  append(input: SessionKeyInput, message: ChatMessage): Promise<void>;
  /**
   * Persist the assistant turn and notify the long-term memory adapter.
   * Optional: implementations without long-term memory may omit it and the
   * pipeline falls back to a plain append.
   */
  completeExchange?(input: SessionKeyInput, user: ChatMessage, assistant: ChatMessage): Promise<void>;
  /** Correct a persisted user turn by its source message identity. */
  updateSourceMessage?(input: SourceMessageUpdate): Promise<boolean>;
  /** Preserve a tombstone while removing the turn from future model context. */
  deleteSourceMessage?(input: SourceMessageMutation): Promise<boolean>;
  /** Rolling summary of older, compacted turns (undefined when none). */
  getSummary?(input: SessionKeyInput): Promise<string | undefined>;
  /** Assemble the prompt: system + (memory) + trimmed history. */
  buildContext(input: SessionKeyInput, systemPrompt: string): Promise<ChatMessage[]>;
  clear(input: SessionKeyInput): Promise<void>;
  /** Clear every user-scoped or channel-scoped session for one effective channel. */
  clearChannel?(channelId: string): Promise<number>;
  /** Drop idle sessions; returns how many were removed. */
  sweep(): Promise<number>;
  size(): number;
}
