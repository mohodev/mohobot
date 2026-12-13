// Retained legacy `/api` helpers (retirement batch, see
// docs/OLD_API_RETIREMENT.md). The generated legacy client
// (api/generated/moho, 116 operations) was deleted once every page had
// migrated to `/api/v1` (api/moho-v1.ts); what remains here is only the
// deprecated compatibility surface the dashboard still calls:
// confirmation nonce issuance and the ops chat-log read (no v1
// equivalent yet). Responses keep the legacy `{ ok: true, ...payload }`
// envelope.
import { httpClient } from './http';

export type MohoEnvelope<T = Record<string, unknown>> = {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
} & T;

/**
 * Issue a confirmation nonce for a protected write:
 * POST /api/confirmations { method, path, body } -> { ok, confirmation: { nonce } }.
 * The issuance endpoint stays on the legacy surface (deprecated) until a
 * v1 issuance route exists; targets are v1 routes.
 */
export async function issueConfirmation(
  method: string,
  path: string,
  body: unknown,
): Promise<string> {
  const res = await httpClient.post('/api/confirmations', { method, path, body });
  const data = (res.data ?? {}) as Record<string, unknown>;
  const confirmation = data.confirmation as Record<string, unknown> | undefined;
  const nonce = confirmation?.nonce ?? data.nonce;
  if (typeof nonce !== 'string' || !nonce) {
    throw new Error('确认服务没有返回 nonce');
  }
  return nonce;
}

/**
 * Run a protected write behind the two-step confirmation: prompt the admin
 * to type "确认", issue a nonce for the target operation, then run the
 * request with the X-Admin-Confirmation header. `run` receives the header
 * to pass into the v1 client call, e.g.
 *   confirmed('调整好感度', 'POST', '/api/v1/moho/affinity/adjust', payload,
 *     (headers) => mohoV1.affinityAdjust({ body: payload, headers }))
 */
export async function confirmed<T>(
  description: string,
  method: string,
  path: string,
  body: unknown,
  run: (headers: Record<string, string>) => Promise<T>,
): Promise<T> {
  const phrase = window.prompt(
    `${description}\n\n这是受保护的管理操作。输入“确认”继续：`,
  );
  if (phrase !== '确认') throw new Error('操作已取消');
  const nonce = await issueConfirmation(method, path, body);
  return run({ 'X-Admin-Confirmation': nonce });
}

/**
 * Deprecated GET /api/ops/chat-log (SessionsPage). No v1 equivalent yet:
 * /api/v1/logs/history?source=chat requires channel_id and sits behind a
 * different permission surface. Returns the legacy envelope as
 * `{ data }` to match the mohoV1 call shape pages already read.
 */
export async function opsChatLogRead(options?: {
  query?: Record<string, unknown>;
}): Promise<{ data: Record<string, unknown> }> {
  const res = await httpClient.get('/api/ops/chat-log', { params: options?.query });
  return { data: (res.data ?? {}) as Record<string, unknown> };
}
