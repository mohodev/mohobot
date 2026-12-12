/**
 * Legacy `/api/v1` routes migrated into the registry (stage 1).
 *
 * These are the 46 routes that existed before the framework, with their
 * exact method/path/permission/risk/confirmation semantics preserved
 * from the old hand-written route-policy entries. Handlers delegate to
 * `astrbot-v1.ts` (`handleV1`) so behavior is unchanged; domain packages
 * replace entries here with real facade-backed handlers over time.
 *
 * `status` is honest about the legacy implementation: routes that only
 * return an empty/fake shape or a 409 are `degraded`/`unsupported` and
 * counted in the degraded ratchet, even though their behavior is kept.
 */
import { HttpError } from '../../api-errors.js';
import { handleV1 } from '../../astrbot-v1.js';
import { v1ErrorBody } from '../envelope.js';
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

/** Public login: real credential check is the auth package's hook (auth.ts). */
async function legacyLogin(ctx: V1Context): Promise<unknown> {
  if (!ctx.auth) {
    return {
      status: 409,
      body: v1ErrorBody('v1 login is not wired yet; use the legacy login endpoint'),
    };
  }
  return legacy(ctx);
}

export const routes: V1Route[] = [
  defineRoute({ method: 'GET', path: '/api/v1/auth/setup-status', action: 'v1.auth.setup-status', risk: 'read', confirmation: false, auth: 'public', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/auth/me', action: 'v1.auth.me', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/auth/logout', action: 'v1.auth.logout', risk: 'reversible', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/auth/login', action: 'v1.auth.login', risk: 'reversible', confirmation: false, auth: 'public', status: 'degraded', transport: 'json', handler: legacyLogin }),
  defineRoute({ method: 'GET', path: '/api/v1/bots', action: 'v1.bots.list', permission: 'gateway.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/bots/stats', action: 'v1.bots.stats', permission: 'gateway.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/bot-types', action: 'v1.bot-types', permission: 'gateway.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/stats/version', action: 'v1.stats.version', permission: 'status.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/stats/versions', action: 'v1.stats.versions', permission: 'status.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/stats/start-time', action: 'v1.stats.start-time', permission: 'status.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/stats', action: 'v1.stats', permission: 'status.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/stats/provider-tokens', action: 'v1.stats.provider-tokens', permission: 'metrics.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/stats/storage', action: 'v1.stats.storage', permission: 'status.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/stats/storage/cleanup', action: 'v1.stats.storage.cleanup', permission: 'status.read', risk: 'reversible', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/system/restart', action: 'v1.system.restart', permission: 'runtime.restart', risk: 'dangerous', confirmation: true, auth: 'session', status: 'unsupported', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/logs/history', action: 'v1.logs.history', permission: 'logs.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/logs/export', action: 'v1.logs.export', permission: 'logs.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/personas', action: 'v1.personas.list', permission: 'characters.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/personas/tree', action: 'v1.personas.tree', permission: 'characters.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/personas/by-id', action: 'v1.personas.get', permission: 'characters.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/persona-folders', action: 'v1.persona-folders.list', permission: 'characters.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/personas', action: 'v1.personas.create', permission: 'characters.write', risk: 'impact', confirmation: true, auth: 'session', status: 'real', transport: 'json', successStatus: 201, handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/personas/move', action: 'v1.personas.move', permission: 'characters.write', risk: 'impact', confirmation: true, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/personas/reorder', action: 'v1.personas.reorder', permission: 'characters.write', risk: 'impact', confirmation: true, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/persona-folders', action: 'v1.persona-folders.create', permission: 'characters.write', risk: 'impact', confirmation: true, auth: 'session', status: 'degraded', transport: 'json', successStatus: 201, handler: legacy }),
  defineRoute({ method: 'PUT', path: '/api/v1/personas/by-id', action: 'v1.personas.update', permission: 'characters.write', risk: 'impact', confirmation: true, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'PUT', path: '/api/v1/persona-folders/{folder_id}', action: 'v1.persona-folders.update', permission: 'characters.write', risk: 'impact', confirmation: true, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'DELETE', path: '/api/v1/personas/by-id', action: 'v1.personas.delete', permission: 'characters.delete', risk: 'dangerous', confirmation: true, auth: 'session', status: 'unsupported', transport: 'json', handler: legacy }),
  defineRoute({ method: 'DELETE', path: '/api/v1/persona-folders/{folder_id}', action: 'v1.persona-folders.delete', permission: 'characters.write', risk: 'impact', confirmation: true, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/providers', action: 'v1.providers.list', permission: 'providers.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/providers/schema', action: 'v1.providers.schema', permission: 'providers.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/providers/by-id', action: 'v1.providers.get', permission: 'providers.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/providers/embedding-dimension', action: 'v1.providers.embedding-dimension', permission: 'providers.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/provider-sources', action: 'v1.provider-sources.list', permission: 'providers.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/provider-sources/by-id', action: 'v1.provider-sources.get', permission: 'providers.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/provider-sources/models', action: 'v1.provider-sources.models', permission: 'providers.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'GET', path: '/api/v1/provider-sources/providers', action: 'v1.provider-sources.providers', permission: 'providers.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/providers/test', action: 'v1.providers.test', permission: 'providers.probe', risk: 'reversible', confirmation: false, auth: 'session', status: 'real', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/providers', action: 'v1.providers.create', permission: 'providers.write', risk: 'impact', confirmation: true, auth: 'session', status: 'unsupported', transport: 'json', handler: legacy }),
  defineRoute({ method: 'PUT', path: '/api/v1/providers/by-id', action: 'v1.providers.update', permission: 'providers.write', risk: 'impact', confirmation: true, auth: 'session', status: 'unsupported', transport: 'json', handler: legacy }),
  defineRoute({ method: 'DELETE', path: '/api/v1/providers/by-id', action: 'v1.providers.delete', permission: 'providers.write', risk: 'dangerous', confirmation: true, auth: 'session', status: 'unsupported', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/providers/enabled', action: 'v1.providers.set-enabled', permission: 'providers.write', risk: 'impact', confirmation: true, auth: 'session', status: 'unsupported', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/provider-sources', action: 'v1.provider-sources.create', permission: 'providers.write', risk: 'impact', confirmation: true, auth: 'session', status: 'unsupported', transport: 'json', handler: legacy }),
  defineRoute({ method: 'DELETE', path: '/api/v1/provider-sources/by-id', action: 'v1.provider-sources.delete', permission: 'providers.write', risk: 'impact', confirmation: true, auth: 'session', status: 'degraded', transport: 'json', handler: legacy }),
  defineRoute({ method: 'PUT', path: '/api/v1/provider-sources/by-id', action: 'v1.provider-sources.update', permission: 'providers.write', risk: 'impact', confirmation: true, auth: 'session', status: 'unsupported', transport: 'json', handler: legacy }),
  defineRoute({ method: 'POST', path: '/api/v1/provider-sources/providers', action: 'v1.provider-sources.create-provider', permission: 'providers.write', risk: 'impact', confirmation: true, auth: 'session', status: 'unsupported', transport: 'json', handler: legacy }),
];
