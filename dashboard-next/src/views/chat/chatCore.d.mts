import type { ChatContent, ChatRecord, MessagePart } from './types';

export interface StreamPayloadResult {
  type: string;
  runId?: string;
  userSaved?: Record<string, unknown>;
  messageSaved?: boolean;
  followUpTargetRunId?: string;
  completed?: boolean;
  snapshot?: boolean;
  mediaPart?: MessagePart;
}

export function buildChatRequestFlags(
  enableStreaming?: boolean,
  enableReasoning?: boolean,
): Record<string, boolean>;
export function payloadText(value: unknown): string;
export function parseJsonSafe(value: unknown): unknown;
export function normalizeMessageParts(
  parts: unknown,
  fallbackReasoning?: string,
): MessagePart[];
export function extractReasoningText(
  parts: MessagePart[] | unknown,
  fallbackReasoning?: string,
): string;
export function messageBlocks(
  content: ChatContent,
): { kind: 'thinking' | 'content'; parts: MessagePart[] }[];
export function plainTextOf(record: ChatRecord): string;
export function hasPlainText(record: ChatRecord): boolean;
export function partToPayload(part: MessagePart): Record<string, unknown>;
export function markMessageStarted(record: ChatRecord): void;
export function appendPlain(record: ChatRecord, text: string, append?: boolean): void;
export function appendReasoning(record: ChatRecord, text: string): void;
export function appendError(record: ChatRecord, error: unknown, code?: string): void;
export function upsertToolCall(record: ChatRecord, toolCall: unknown): void;
export function finishToolCall(record: ChatRecord, result: unknown): void;
export function applyStreamPayload(
  record: ChatRecord,
  payload: unknown,
): StreamPayloadResult;
export function normalizeHistoryRecord(record: Record<string, unknown>): ChatRecord;
export function drainSseFrames(buffer: string): {
  payloads: unknown[];
  rest: string;
};
