/**
 * Degraded-route factory for AstrBot features MohoBot does not implement
 * (yet). Rules from the rewrite plan:
 * - Read operations return a shape-correct empty state so AstrBot pages
 *   render instead of erroring (no 403/dead buttons).
 * - Write operations return an explicit error envelope. Fake success is
 *   forbidden: a page must show the failure, not pretend it saved.
 * - Every degraded/unsupported route is listed in
 *   `degraded-ratchet.json`; the count may only shrink, except for
 *   an explicit honesty reclassification (a `real` label that was
 *   inflated moves to degraded and the ratchet grows by that route;
 *   2026-12-13: 6 -> 18, see registry.ts status semantics).
 */
import { v1ErrorBody } from './envelope.js';
import { defineRoute, type V1HandlerResult, type V1Route } from './registry.js';

export type DegradedRouteInput = Omit<V1Route, 'handler' | 'status' | 'wsHandler'> & {
  status?: 'degraded' | 'unsupported';
  /** Explicit empty-state `data` for read routes; inferred from the path otherwise. */
  empty?: unknown;
};

const LIST_KEYS: Record<string, string> = {
  bots: 'bots',
  'bot-types': 'bot_types',
  providers: 'providers',
  'provider-sources': 'provider_sources',
  personas: 'personas',
  'persona-folders': 'folders',
  plugins: 'plugins',
  'plugin-sources': 'sources',
  commands: 'commands',
  tools: 'tools',
  skills: 'skills',
  'knowledge-bases': 'knowledge_bases',
  conversations: 'conversations',
  sessions: 'sessions',
  'session-groups': 'groups',
  backups: 'backups',
  jobs: 'jobs',
  servers: 'servers',
  templates: 'templates',
  changelogs: 'changelogs',
  releases: 'releases',
  files: 'files',
  documents: 'documents',
  chunks: 'chunks',
  projects: 'projects',
  threads: 'threads',
  views: 'views',
  pages: 'pages',
  categories: 'categories',
  candidates: 'candidates',
  releases_: 'releases',
  'api-keys': 'api_keys',
  'config-profiles': 'profiles',
  'config-routes': 'routes',
  'agent-configs': 'configs',
  'agent-runtimes': 'runtimes',
  rules: 'rules',
  senders: 'senders',
  'active-umos': 'umos',
  history: 'items',
  trace: 'items',
  market: 'plugins',
  failed: 'plugins',
  configs: 'configs',
  models: 'models',
  conflicts: 'conflicts',
  overrides: 'overrides',
  'filter-options': 'options',
};

function snake(segment: string): string {
  return segment.replace(/-/g, '_');
}

/**
 * Shape-correct empty `data` for a degraded read route, inferred from
 * the last static path segment. List-like segments yield
 * `{ <key>: [], items: [], total: 0 }`; schema/config segments yield
 * empty objects; detail segments yield `{}`. Domain packages replace
 * these with real shapes when they implement the route.
 */
export function degradedEmptyData(path: string): unknown {
  if (path.endsWith('}')) return {}; // detail route: empty object shape
  const segments = path.split('/').filter((segment) => segment && !segment.startsWith('{'));
  const last = segments[segments.length - 1] ?? '';
  if (last === 'schema') return { schema: {}, config_schema: {} };
  if (last === 'system-config' || last === 'config' || last === 'settings' || last === 'runtime') {
    return { config: {}, settings: {} };
  }
  if (last === 'stats' || last === 'storage' || last === 'start-time') return {};
  if (last === 'export' || last === 'download' || last === 'archive') return { url: null };
  const key = LIST_KEYS[last];
  if (key) return { [key]: [], items: [], total: 0 };
  if (last.endsWith('s')) return { [snake(last)]: [], items: [], total: 0 };
  return {};
}

export function degradedMessage(route: Pick<V1Route, 'action' | 'method' | 'path'>): string {
  return `${route.action} (${route.method} ${route.path}) is not supported by MohoBot yet`;
}

/** Explicit error result for a degraded write/stream route (never fake success). */
export function degradedWriteResult(route: Pick<V1Route, 'action' | 'method' | 'path' | 'status'>): V1HandlerResult {
  return {
    status: route.status === 'unsupported' ? 501 : 409,
    body: v1ErrorBody(degradedMessage(route)),
  };
}

function isReadRoute(input: DegradedRouteInput): boolean {
  return input.risk === 'read';
}

/**
 * Register one not-yet-implemented route. Reads answer with an empty
 * state; writes and streams answer with an explicit error envelope.
 */
export function degradedRoute(input: DegradedRouteInput): V1Route {
  const { empty, status = 'degraded', ...rest } = input;
  const route = defineRoute({
    ...rest,
    status,
    handler: () => {
      if (rest.transport === 'ws' || rest.transport === 'sse') return degradedWriteResult({ ...rest, status });
      if (isReadRoute(input)) {
        if (rest.transport === 'binary') {
          return { status: 200, body: new Uint8Array(0), headers: { 'content-type': 'application/octet-stream' } };
        }
        return empty !== undefined ? empty : degradedEmptyData(rest.path);
      }
      return degradedWriteResult({ ...rest, status });
    },
  });
  return route;
}
