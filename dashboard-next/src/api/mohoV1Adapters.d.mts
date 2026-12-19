// Types for the dependency-free mohoV1Adapters.mjs shape adapters.
export function normalizeLogEntry(entry: unknown): Record<string, unknown>;
export function logsHistoryData(data: unknown): Record<string, unknown>;
export function parseSseFrames(buffer: string): {
  frames: { id?: string; data: string }[];
  rest: string;
};
export function botRows(data: unknown): Record<string, unknown>[];
export function runtimeStatusData(
  data: unknown,
  now?: Date,
): Record<string, unknown>;
export function intervalTaskRow(job: unknown): Record<string, unknown>;
export function futureTaskRow(job: unknown): Record<string, unknown>;
export function futureScheduleBody(
  request: Record<string, unknown>,
  nowMs?: number,
): Record<string, unknown>;
export function conversationRow(conv: unknown): Record<string, unknown>;
