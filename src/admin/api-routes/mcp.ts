import type { ApiResult } from '../api-types.js';
import type { AdminApiRouteContext, AdminApiRouteRequest } from '../api-router.js';
import { HttpError } from '../api-errors.js';
import { defaultPolicy as mcpDefaultPolicy } from '../../mcp/permissions.js';

/**
 * Retained deprecated MCP admin surface (documented in docs/MCP.md).
 * v1 equivalents: /api/v1/moho/mcp/{policy,audit,call} and
 * /api/v1/tools for the tool list.
 */
export async function handleMcpRoutes(ctx: AdminApiRouteContext, route: AdminApiRouteRequest): Promise<ApiResult | undefined> {
  const { method, pathname, input, auth } = route;
  if (method === 'GET' && pathname === '/api/mcp/policy') {
    return ctx.ok({ rules: mcpDefaultPolicy.rules });
  }
  if (method === 'GET' && pathname === '/api/mcp/tools') {
    if (!ctx.deps.opts.mcp) throw new HttpError(409, 'mcp unavailable');
    return ctx.ok({ servers: ctx.deps.opts.mcp.status(), tools: ctx.deps.opts.mcp.tools() });
  }
  if (method === 'GET' && pathname === '/api/mcp/audit') {
    if (!ctx.deps.opts.mcp) throw new HttpError(409, 'mcp unavailable');
    return ctx.ok({ entries: ctx.deps.opts.mcp.audit() });
  }
  if (method === 'POST' && pathname === '/api/mcp/call') {
    if (!ctx.deps.opts.mcp) throw new HttpError(409, 'mcp unavailable');
    const server = typeof input.server === 'string' ? input.server : '';
    const tool = typeof input.tool === 'string' ? input.tool.trim() : '';
    if (!server || !tool) throw new HttpError(400, 'server and tool required');
    const rawArgs = input.arguments;
    if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
      throw new HttpError(400, 'arguments must be an object');
    }
    const result = await ctx.deps.opts.mcp.callTool(server, tool, rawArgs as Record<string, unknown> | undefined, {
      id: auth.principal.id,
      role: auth.principal.role,
    });
    return ctx.ok({ result });
  }
  return undefined;
}
