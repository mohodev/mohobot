/**
 * AstrBot `/api/v1` envelope: the single success/error shape for every
 * v1 route. Legacy `/api/*` keeps its `{ ok, ... }` shape; the envelope
 * applies to the `/api/v1` prefix only (see docs/ADMIN_API.md).
 *
 * Success: `{ status: 'ok', data }`
 * Error:   `{ status: 'error', message, data: {} }`
 */

export interface V1OkEnvelope<T = unknown> {
  status: 'ok';
  data: T;
}

export interface V1ErrorEnvelope {
  status: 'error';
  message: string;
  data: Record<string, never>;
}

export type V1Envelope<T = unknown> = V1OkEnvelope<T> | V1ErrorEnvelope;

export function v1OkBody<T>(data: T): V1OkEnvelope<T> {
  return { status: 'ok', data };
}

export function v1ErrorBody(message: string): V1ErrorEnvelope {
  return { status: 'error', message, data: {} };
}

export function isV1Envelope(value: unknown): value is V1Envelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.status === 'ok') return 'data' in record;
  if (record.status === 'error') return typeof record.message === 'string' && 'data' in record;
  return false;
}

export function isV1Path(pathname: string): boolean {
  return pathname === '/api/v1' || pathname.startsWith('/api/v1/');
}
