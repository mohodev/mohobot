// Types for the dependency-free cronExpression.mjs (shared with node --test).
// All user-visible copy goes through the caller's t(key, params)
// (more.tasks.cron.* i18n domain).
export type CronTranslator = (
  key: string,
  params?: Record<string, string | number>,
) => string;

export class CronExpressionError extends Error {
  constructor(message: string, fieldIndex?: number);
  fieldIndex: number;
}

export interface CronFieldDef {
  key: 'minute' | 'hour' | 'dayOfMonth' | 'month' | 'dayOfWeek';
  min: number;
  max: number;
  hint: string;
}
export const CRON_FIELD_DEFS: CronFieldDef[];
export const CRON_PRESETS: Array<{ key: string; expression: string }>;
export const CRON_TIMEZONES: string[];

export function parseCronExpression(
  expression: string,
  t?: CronTranslator,
): {
  fields: string[];
  sets: Array<Set<number>>;
  domRestricted: boolean;
  dowRestricted: boolean;
};
export function effectiveCronTimezone(timezone: string): string;
export function nextCronRunMs(
  expression: string,
  timezone: string,
  fromMs: number,
  t?: CronTranslator,
): number;
export function nextCronRuns(
  expression: string,
  timezone: string,
  fromMs?: number,
  count?: number,
  t?: CronTranslator,
): { runs: number[]; truncated: boolean };
export function describeCronExpression(
  expression: string,
  t?: CronTranslator,
): string;
export function validateCronExpression(
  expression: string,
  timezone: string,
  fromMs?: number,
  count?: number,
  t?: CronTranslator,
): {
  valid: boolean;
  error: string;
  fieldIndex: number;
  timezone: string;
  description: string;
  nextRuns: number[];
  truncated: boolean;
};
export function formatCronRun(
  ms: number,
  timezone: string,
  locale?: string,
): string;
export function formatCronRunRelative(
  ms: number,
  nowMs?: number,
  t?: CronTranslator,
): string;
