/**
 * Legacy /api/v1 aliases no domain package has taken over.
 *
 * The original 46 pre-framework routes were replaced one-for-one by the
 * auth/bots/stats/logs/personas/providers domains during integration;
 * only these two non-SDK aliases remain, delegating to astrbot-v1.ts
 * with their degraded/unsupported status (and ratchet entries) intact.
 * Actions carry a method suffix because the providers domain owns the
 * unsuffixed actions for its POST/PATCH variants.
 */
import { HttpError } from '../../api-errors.js';
import { handleV1 } from '../../astrbot-v1.js';
import { defineRoute, type V1Context, type V1Route } from '../registry.js';

async function legacy(ctx: V1Context): Promise<unknown> {
  const input = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) && !Buffer.isBuffer(ctx.body)
    ? (ctx.body as Record<string, unknown>)
    : {};
  const req = {
    method: ctx.method,
    pathname: ctx.pathname,
    url: ctx.url,
    input,
    auth: ctx.auth,
    token: ctx.token ?? '',
    stateBotId: () => undefined,
  };
  const routeCtx = {
    deps: {
      opts: ctx.deps.opts,
      characters: ctx.deps.characters,
    },
    providers: () => {
      if (!ctx.deps.providers) throw new HttpError(409, 'provider control unavailable');
      return ctx.deps.providers;
    },
  };
  const result = await handleV1(req as never, routeCtx as never);
  if (!result) throw new HttpError(404, 'legacy v1 handler missing');
  return result;
}

export const routes: V1Route[] = [
  defineRoute({ method: 'GET', path: '/api/v1/providers/embedding-dimension', action: 'v1.providers.embedding-dimension.get', permission: 'providers.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/providers/enabled', action: 'v1.providers.set-enabled.post', permission: 'providers.write', risk: 'impact', confirmation: true, auth: 'session', status: 'unsupported', transport: 'json', handler: legacy }),
];
