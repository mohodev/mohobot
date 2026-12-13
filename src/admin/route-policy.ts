import type{AdminPermission}from'./rbac.js';import type{ActionRisk}from'./actions.js';
import{v1Registry}from'./v1/domains/index.js';
import type{V1Route}from'./v1/registry.js';
export interface RoutePolicy{method:string;pattern:RegExp;permission?:AdminPermission;action:string;risk:ActionRisk;confirmation:boolean;}
/**
 * Retained legacy `/api/*` surface after the retirement batch
 * (docs/OLD_API_RETIREMENT.md): 101 of the 117 legacy operations were
 * removed once the dashboard had migrated to `/api/v1` and every removed
 * operation had a real v1 equivalent. The 11 policy operations below
 * (plus the 5 pre-auth bootstrap operations dispatched in server.ts)
 * stay as deprecated compatibility endpoints: confirmation issuance and
 * auth entry points the dashboard/acceptance still call, health/status
 * probes documented in README/DEPLOY, the MCP admin surface documented
 * in docs/MCP.md, and two operations with no v1 equivalent yet
 * (ops/chat-log, memory/semantic/index). server.ts stamps every legacy
 * response with a Deprecation header. Do not add new legacy routes;
 * new surface goes to the v1 registry.
 */
const BASE_ROUTE_POLICIES:readonly RoutePolicy[]=[
{method:'GET',pattern:/^\/api\/auth\/me$/,action:'auth.me',risk:'read',confirmation:false},
{method:'POST',pattern:/^\/api\/auth\/logout$/,action:'auth.logout',risk:'reversible',confirmation:false},
{method:'POST',pattern:/^\/api\/confirmations$/,action:'confirmation.issue',risk:'reversible',confirmation:false},
{method:'GET',pattern:/^\/api\/status$/,permission:'status.read',action:'runtime.status',risk:'read',confirmation:false},
{method:'GET',pattern:/^\/api\/admin\/health$/,permission:'status.read',action:'runtime.health',risk:'read',confirmation:false},
{method:'GET',pattern:/^\/api\/mcp\/policy$/,permission:'mcp.read',action:'mcp.policy.read',risk:'read',confirmation:false},
{method:'GET',pattern:/^\/api\/mcp\/tools$/,permission:'mcp.read',action:'mcp.tools.read',risk:'read',confirmation:false},
{method:'GET',pattern:/^\/api\/mcp\/audit$/,permission:'mcp.read',action:'mcp.audit.read',risk:'read',confirmation:false},
{method:'POST',pattern:/^\/api\/mcp\/call$/,permission:'mcp.call',action:'mcp.call',risk:'impact',confirmation:true},
{method:'GET',pattern:/^\/api\/ops\/chat-log$/,permission:'sessions.chat.read',action:'ops.chat-log.read',risk:'read',confirmation:false},
{method:'POST',pattern:/^\/api\/memory\/semantic\/index$/,permission:'memory.write',action:'semantic-memory.index',risk:'reversible',confirmation:false},
]as const;
/** Derive a RoutePolicy from a registered v1 route (single source of truth). */
function v1Policy(route:V1Route):RoutePolicy{
  const pattern=new RegExp('^'+route.path.split('/').map((segment)=>{
    const match=segment.match(/^\{([^}]+)\}$/);
    if(match)return '[^/]+'; // catch-all params: dispatch/confirmation use the registry matcher
    return segment.replace(/[*+?^${}()|[\]\\]/g,'\\$&');
  }).join('/')+'$');
  return{method:route.method,pattern,permission:route.permission,action:route.action,risk:route.risk,confirmation:route.confirmation};
}
/**
 * `/api/v1` policies are derived from the v1 registry
 * (src/admin/v1/domains/index.ts), in registry match order (static
 * segments before `{param}` segments). Do not hand-write v1 entries.
 */
export const V1_ROUTE_POLICIES:readonly RoutePolicy[]=v1Registry.routes.map(v1Policy);
export const ROUTE_POLICIES:readonly RoutePolicy[]=[...BASE_ROUTE_POLICIES,...V1_ROUTE_POLICIES];
export function routePolicy(method:string,path:string):RoutePolicy|undefined{return ROUTE_POLICIES.find(p=>p.method===method&&p.pattern.test(path));}
