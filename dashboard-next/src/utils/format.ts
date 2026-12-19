// Shared display formatting for page packages (welcome/data first).
// Every helper is honest about missing data: unknown renders as '—',
// never as a fabricated 0.

export function fmtNum(value: unknown, locale?: string): string {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString(locale) : '—';
}

export function fmtBytes(value: unknown): string {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const decimals = size >= 10 || unit === 0 ? 0 : 1;
  return `${size.toFixed(decimals)} ${units[unit]}`;
}

export function fmtUptime(seconds: unknown): string {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) return '—';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${Math.floor(s % 60)}s`;
}

/** Epoch seconds or ms (auto-detected), ISO string, or Date -> locale text. */
export function fmtDateTime(value: unknown, locale?: string): string {
  const date = toDate(value);
  return date ? date.toLocaleString(locale) : '—';
}

export function fmtTime(value: unknown, locale?: string): string {
  const date = toDate(value);
  return date ? date.toLocaleTimeString(locale) : '—';
}

export function toDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value < 1e12 ? value * 1000 : value);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed);
  }
  return null;
}

export function fmtDurationMs(value: unknown): string {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
}

/** Error -> display message, preferring the API envelope message. */
export function errorMessage(error: unknown, fallback: string): string {
  const err = error as {
    response?: { data?: { message?: unknown; error?: unknown } };
    message?: unknown;
  } | null;
  const fromApi = err?.response?.data?.message ?? err?.response?.data?.error;
  if (typeof fromApi === 'string' && fromApi) return fromApi;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}
