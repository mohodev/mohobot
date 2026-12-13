import type { IncomingMessage } from 'node:http';
import type { AdminServerOptions } from './server.js';
import type { ApiResult } from './api-types.js';
import { HttpError } from './api-errors.js';
import { handleMcpRoutes } from './api-routes/mcp.js';
import { handleMemoryRoutes } from './api-routes/memory.js';
import { handleOperationsRoutes } from './api-routes/ops.js';
import type { AdminAuthService, AuthenticatedAdmin } from './auth-service.js';
import { permissionsFor } from './rbac.js';
import type { RoutePolicy } from './route-policy.js';

export interface AdminApiRouterDeps {
  opts: AdminServerOptions;
  /** Resolved DATA_DIR from AdminServer; absent = env / `<rootDir>/data`. */
  dataDir?: string;
  auth: AdminAuthService;
  issueConfirmation: (auth: AuthenticatedAdmin, input: Record<string, unknown>) => ApiResult;
}

export interface AdminApiRouteContext {
  deps: AdminApiRouterDeps;
  ok(value: Record<string, unknown>): ApiResult;
}

export interface AdminApiRouteRequest {
  method: string;
  pathname: string;
  url: URL;
  input: Record<string, unknown>;
  auth: AuthenticatedAdmin;
  token: string;
}

/**
 * Deprecated legacy `/api/*` dispatcher (retirement batch, see
 * docs/OLD_API_RETIREMENT.md). Only the retained compatibility surface
 * remains: auth me/logout, confirmation issuance, status, and the
 * mcp / ops chat-log / semantic-index handlers in ./api-routes/.
 * Everything else lives on the `/api/v1` registry. Authentication and
 * RoutePolicy remain in AdminServer; every legacy response carries a
 * Deprecation header stamped there.
 */
export class AdminApiRouter {
  readonly #deps: AdminApiRouterDeps;

  constructor(deps: AdminApiRouterDeps) {
    this.#deps = deps;
  }

  #ok(value: Record<string, unknown>): ApiResult { return { status: 200, body: { ok: true, ...value } }; }

  async handle(req: IncomingMessage, url: URL, input: Record<string, unknown>, auth: AuthenticatedAdmin, policy: RoutePolicy, token: string): Promise<ApiResult> {
    const method = req.method ?? 'GET';
    const pathname = url.pathname;
    const routeRequest: AdminApiRouteRequest = { method, pathname, url, input, auth, token };
    const routeContext: AdminApiRouteContext = { deps: this.#deps, ok: (value) => this.#ok(value) };
    if (method === 'GET' && pathname === '/api/auth/me') return this.#ok({ auth, permissions: permissionsFor(auth.principal.role) });
    if (method === 'POST' && pathname === '/api/auth/logout') { await this.#deps.auth.revokeSession(token); return this.#ok({ loggedOut: true }); }
    if (method === 'POST' && pathname === '/api/confirmations') return this.#deps.issueConfirmation(auth, input);
    if (method === 'GET' && pathname === '/api/status') return this.#ok({ now: new Date().toISOString(), bots: this.#deps.opts.snapshots() });
    // /api/v1/* is owned by the v1 registry (AdminServer dispatches it
    // before this router and 404s unregistered paths); a direct caller
    // landing here fails closed instead of receiving invented shapes.
    if (pathname.startsWith('/api/v1/')) throw new HttpError(404, 'v1 routes are served by the v1 registry, not the legacy router');
    const mcpRoute = await handleMcpRoutes(routeContext, routeRequest);
    if (mcpRoute) return mcpRoute;
    const opsRoute = await handleOperationsRoutes(routeContext, routeRequest);
    if (opsRoute) return opsRoute;
    const memoryRoute = await handleMemoryRoutes(routeContext, routeRequest);
    if (memoryRoute) return memoryRoute;
    throw new HttpError(403, `handler missing for policy ${policy.action}`);
  }
}
