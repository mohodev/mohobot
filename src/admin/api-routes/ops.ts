import type { ApiResult } from '../api-types.js';
import type { AdminApiRouteContext, AdminApiRouteRequest } from '../api-router.js';
import { HttpError } from '../api-errors.js';
import { healthSnapshot } from '../actions.js';
import { chatLogQuery } from '../../storage/chatlog.js';
import { intParam, stringParam } from './helpers.js';

/**
 * Retained deprecated ops surface: admin health (documented in
 * docs/DEPLOY.md) and ops/chat-log (dashboard SessionsPage consumer;
 * no v1 equivalent yet — /api/v1/logs/history?source=chat requires a
 * channel_id and carries a different permission surface).
 */
export async function handleOperationsRoutes(ctx: AdminApiRouteContext, route: AdminApiRouteRequest): Promise<ApiResult | undefined> {
  const { method, pathname, url } = route;
  if (method === 'GET' && pathname === '/api/admin/health') {
    return ctx.ok({ health: healthSnapshot(ctx.deps.opts.snapshots()) });
  }
  if (method === 'GET' && pathname === '/api/ops/chat-log') {
    const channelId = stringParam(url, 'channelId');
    if (!channelId) throw new HttpError(400, 'channelId required');
    const limit = intParam(url, 'limit') ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'invalid limit');
    const botId = stringParam(url, 'botId');
    return ctx.ok({ messages: chatLogQuery(channelId, limit, botId).reverse() });
  }
  return undefined;
}
