// Shared helpers for the moa-exclusive (moho) and "more" pages.
// Copy is rendered through i18n by callers; these helpers only shape data.

/** Readable message from an axios/envelope error, never swallowing the
 *  backend's own message. */
export function errorMessage(error: unknown, fallback: string): string {
  const data = (error as { response?: { data?: unknown } })?.response?.data;
  if (data && typeof data === 'object') {
    const row = data as Record<string, unknown>;
    const message =
      (typeof row.message === 'string' && row.message.trim()) ||
      (typeof row.error === 'string' && row.error.trim());
    if (message) return message;
  }
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error.trim();
  return fallback;
}

/** The typed-confirmation flow (api/moho confirmed()) was cancelled. */
export function isCancelled(error: unknown): boolean {
  return error instanceof Error && error.message === '操作已取消';
}

/** epoch seconds/ms or ISO string -> local time; unparsable -> '—'. */
export function formatTime(value: unknown): string {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : '—';
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return new Date(n < 1e12 ? n * 1000 : n).toLocaleString();
}

export function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(
    new Blob([text], { type: 'application/x-ndjson' }),
  );
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

/** Parse a JSON object from a textarea; null when invalid/not an object. */
export function parseJsonObject(
  text: string,
): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text || '{}') as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Gateway status copy key: connected only means a real platform link;
 * console fallback / console mode / unconfigured must say so honestly
 * (moho.bots.gateway.*). Returns an i18n key suffix.
 */
export function gatewayStatusKey(gateway: {
  connected?: boolean;
  state?: string;
  configured?: boolean;
  fallback?: boolean;
  fallbackReason?: string;
}): string {
  if (gateway.connected === true || gateway.state === 'connected') {
    return 'connected';
  }
  if (gateway.state === 'console-fallback' || gateway.fallback === true) {
    return gateway.fallbackReason === 'missing-discord-token'
      ? 'consoleFallbackNoToken'
      : 'consoleFallback';
  }
  if (gateway.state === 'console') return 'console';
  if (gateway.state === 'unconfigured' || gateway.configured === false) {
    return 'unconfigured';
  }
  return 'disconnected';
}
