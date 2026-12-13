#!/usr/bin/env node
/**
 * Generate the degraded-route registry from the AstrBot frontend's
 * generated client (`dashboard/src/api/generated/openapi-v1/sdk.gen.ts`).
 *
 * Every method+path in the SDK that is not already registered by a real
 * domain file (`src/admin/v1/domains/*.ts`, excluding the generated
 * `degraded-all.ts` itself) is emitted as a `degradedRoute(...)` entry
 * in `domains/degraded-all.ts`, and the degraded ratchet清单 is written
 * to `src/admin/v1/degraded-ratchet.json`.
 *
 * When a domain package implements routes for real, the coordinator
 * re-runs this script: those routes drop out of degraded-all and the
 * ratchet count shrinks. The ratchet count must never grow except by
 * an explicit honesty reclassification of an inflated `real` label
 * (2026-12-13: market/plugin-sources/agent-configs/updates/restart,
 * 6 -> 18; see the status semantics in src/admin/v1/registry.ts).
 *
 * Usage: `node scripts/gen-degraded-all.mjs [--check]`
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sdkFile = path.join(root, 'dashboard/src/api/generated/openapi-v1/sdk.gen.ts');
const domainsDir = path.join(root, 'src/admin/v1/domains');
const outFile = path.join(domainsDir, 'degraded-all.ts');
const ratchetFile = path.join(root, 'src/admin/v1/degraded-ratchet.json');
export const RATCHET_EXPIRES = '2027-01-31';

/** Extract `{ name, method, path }` for every SDK function. */
export function extractSdkRoutes(source) {
  const routes = [];
  const pattern = /export const (\w+)[\s\S]*?\)\.(get|post|put|delete|patch)<[\s\S]*?url:\s*'([^']+)'/g;
  for (const match of source.matchAll(pattern)) {
    routes.push({ name: match[1], method: match[2].toUpperCase(), path: match[3] });
  }
  return routes;
}

/**
 * Extract literal route metadata from domain sources. Route metadata
 * must stay literal in defineRoute/degradedRoute calls, in same-file
 * metadata presets spread into them, or in handlerKey descriptor
 * tables (framework contract) so this tooling can read it.
 */
function parseRouteFields(block, presets) {
  const fields = {};
  const token = /\.\.\.(\w+)|\b(method|path|action|permission|risk|auth|transport|status):\s*'([^']*)'|\bconfirmation:\s*(true|false)/g;
  for (const match of block.matchAll(token)) {
    if (match[1]) Object.assign(fields, presets[match[1]] ?? {});
    else if (match[2]) fields[match[2]] = match[3];
    else fields.confirmation = match[4] === 'true';
  }
  return fields;
}

export function extractDomainRoutes(source) {
  // Same-file metadata presets (const read = { ... } as const) spread
  // into defineRoute calls are resolved in source order, so explicit
  // fields after a spread win exactly as they do at runtime.
  const presets = {};
  for (const match of source.matchAll(/const (\w+) = \{([^}]*)\} as const;/g)) {
    presets[match[1]] = parseRouteFields(match[2], {});
  }
  const routes = [];
  const seen = new Set();
  const push = (fields, fallbackStatus) => {
    if (!fields.method || !fields.path) return;
    const key = fields.method + ' ' + fields.path;
    if (seen.has(key)) return;
    seen.add(key);
    routes.push({
      method: fields.method,
      path: fields.path,
      action: fields.action,
      permission: fields.permission,
      risk: fields.risk,
      confirmation: fields.confirmation ?? false,
      auth: fields.auth,
      transport: fields.transport,
      status: fields.status ?? fallbackStatus,
    });
  };
  const pattern = /(defineRoute|degradedRoute)\(\{([\s\S]*?)\bhandler\s*:/g;
  for (const match of source.matchAll(pattern)) {
    push(parseRouteFields(match[2], presets), match[1] === 'degradedRoute' ? 'degraded' : undefined);
  }
  // degradedRoute entries have no handler field; catch them separately.
  // One entry per line (generated format); paths contain {param} braces,
  // so match to end-of-line rather than the first closing brace.
  const degradedPattern = /degradedRoute\(\{(.*)\}\),?$/gm;
  for (const match of source.matchAll(degradedPattern)) {
    push(parseRouteFields(match[1], presets), 'degraded');
  }
  // Helper-table routes (misc domain), one per line:
  // route('GET', path, action, read/write/danger('perm'[, 'degraded']), handler),
  // the spread variant { ...write('perm'), transport: 'multipart' }, and
  // inline meta objects { permission, risk, confirmation, status, transport }.
  const helperLine = /^\s*route\('(GET|POST|PUT|PATCH|DELETE)',\s*'([^']+)',\s*'([^']+)',\s*(.*)$/gm;
  for (const match of source.matchAll(helperLine)) {
    const rest = match[4];
    const helper = rest.match(/\b(read|write|danger)\(\s*'([^']+)'(?:,\s*'(degraded|real)')?\s*\)/);
    if (helper) {
      const kind = helper[1];
      push({
        method: match[1],
        path: match[2],
        action: match[3],
        permission: helper[2],
        risk: kind === 'read' ? 'read' : kind === 'write' ? 'impact' : 'dangerous',
        confirmation: kind !== 'read',
        auth: 'session',
        transport: rest.match(/transport:\s*'(\w+)'/)?.[1] ?? 'json',
        status: helper[3] ?? 'real',
      }, undefined);
    } else if (rest.startsWith('{')) {
      const fields = parseRouteFields(rest, presets);
      push({
        method: match[1],
        path: match[2],
        action: match[3],
        permission: fields.permission,
        risk: fields.risk,
        confirmation: fields.confirmation ?? false,
        auth: 'session',
        transport: fields.transport ?? 'json',
        status: fields.status ?? 'real',
      }, undefined);
    }
  }
  // Descriptor tables mapped through defineRoute elsewhere (config
  // domain): plain objects carrying method/path/action plus handlerKey.
  const descriptorPattern = /^\s*\{ method: '[A-Z]+', path: '[^']+', action: '[^']+',.*handlerKey: '\w+' \},?$/gm;
  for (const match of source.matchAll(descriptorPattern)) {
    push(parseRouteFields(match[0], presets), undefined);
  }
  return routes;
}

function kebab(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').toLowerCase();
}

function segmentOf(routePath) {
  return routePath.split('/')[3] ?? '';
}

const PUBLIC_PATHS = new Set([
  'POST /api/v1/auth/login',
  'GET /api/v1/auth/setup-status',
  'POST /api/v1/auth/setup',
  'POST /api/v1/auth/totp/setup',
  'POST /api/v1/auth/totp/recovery',
]);

function authOf(route) {
  if (PUBLIC_PATHS.has(`${route.method} ${route.path}`)) return 'public';
  if (route.path.startsWith('/api/v1/webhooks/')) return 'public';
  return 'session';
}

function transportOf(route) {
  const p = route.path;
  if (p.endsWith('/ws')) return 'ws';
  if (p === '/api/v1/logs/live' || p === '/api/v1/chat/runs/{run_id}/stream') return 'sse';
  if (route.method === 'POST' && (p === '/api/v1/chat' || /^\/api\/v1\/chat\/threads\/\{[^}]+\}\/messages$/.test(p))) return 'sse';
  if (route.method === 'POST' && (
    p === '/api/v1/files' || p === '/api/v1/file' || p === '/api/v1/chat/transcriptions'
    || p.endsWith('/upload') || p.endsWith('/upload/chunk')
    || p === '/api/v1/skills' || p === '/api/v1/skills/batch'
    || /\/config-files(\/\{[^}]+\})?$/.test(p)
    || /\/knowledge-bases\/\{[^}]+\}\/documents(\/import)?$/.test(p)
  )) return 'multipart';
  if (route.method === 'GET' && (
    p === '/api/v1/file' || p === '/api/v1/files/content' || p.endsWith('/content')
    || p.endsWith('/download') || p.endsWith('/archive') || p.endsWith('/readme')
    || p.endsWith('/changelog') || p === '/api/v1/plugins/page-bridge-sdk.js'
    || /\/views\/\{[^}]+\}\/_t\//.test(p)
    || /^\/api\/v1\/files\/tokens\//.test(p)
    || /^\/api\/v1\/backups\/\{[^}]+\}$/.test(p)
    || /^\/api\/v1\/skills\/(\{[^}]+\}\/files\/\{[^}]+\}|file)$/.test(p)
    || /^\/api\/v1\/chat\/projects\/\{[^}]+\}\/workspace\/file$/.test(p)
  )) return 'binary';
  return 'json';
}

function permissionOf(route) {
  if (authOf(route) === 'public') return undefined;
  const seg = segmentOf(route.path);
  const write = route.method !== 'GET';
  const rw = (read, writePerm) => (write ? writePerm : read);
  switch (seg) {
    case 'auth': return undefined; // self-service account route
    case 'api-keys': return rw('apikeys.read', 'apikeys.write');
    case 'system-config':
    case 'config-profiles':
    case 'config-routes':
    case 'agent-configs': return rw('config.read', 'config.write');
    case 'bot-types':
    case 'bots': return rw('gateway.read', 'config.write');
    case 'providers':
    case 'provider-sources':
      if (route.path.endsWith('/test') || route.path.endsWith('/embedding-dimension')) return 'providers.probe';
      return rw('providers.read', 'providers.write');
    case 'chat':
    case 'live-chat':
    case 'unified-chat':
    case 'im': return route.path.endsWith('/ws') || write ? 'chat.write' : 'chat.read';
    case 'files':
    case 'file': return rw('files.read', 'files.write');
    case 'plugins':
    case 'plugin-sources': return rw('plugin.read', 'plugins.write');
    case 'commands': return rw('commands.read', 'config.write');
    case 'tools': return rw('tools.read', 'config.write');
    case 'mcp': return rw('mcp.read', 'mcp.write');
    case 'skills': return rw('skills.read', 'plugins.write');
    case 'knowledge-bases':
      if (route.method === 'DELETE') return 'knowledge.delete';
      return rw('knowledge.read', 'knowledge.write');
    case 'personas':
    case 'persona-folders':
      if (route.method === 'DELETE') return 'characters.write';
      return rw('characters.read', 'characters.write');
    case 'sessions':
    case 'session-groups':
    case 'conversations': return rw('conversations.read', 'conversations.write');
    case 'stats':
    case 'changelogs':
    case 'updates':
    case 'agent-runtimes': return rw('status.read', 'config.write');
    case 'system': return 'runtime.restart';
    case 'backups': return rw('backups.read', 'backups.write');
    case 'cron': return rw('cron.read', 'cron.write');
    case 'logs': return 'logs.read';
    case 'trace': return rw('logs.read', 'config.write');
    case 't2i': return rw('config.read', 'config.write');
    case 'pip': return 'config.write';
    default: return rw('status.read', 'config.write');
  }
}

const READ_LIKE_POST = [
  /\/test$/, /\/embedding-dimension$/, /\/retrieve$/, /\/export$/, /\/upload\/status$/,
  /\/check$/, /\/validate\/repo$/, /\/speed$/, /\/version-support\/check$/, /\/evaluate$/,
];
const REVERSIBLE_POST = [
  /^\/api\/v1\/chat$/, /\/messages$/, /\/transcriptions$/, /\/stop$/, /\/auth\/logout$/,
];
const DANGEROUS = [
  /\/install\//, /\/import$/, /\/import-url$/, /\/pip\/install$/, /\/updates\/(core|dashboard)$/,
  /\/promote$/, /\/rollback$/, /\/sync$/, /batch-delete$/, /\/uninstall/,
];
const IMPACT_DELETE = [
  /config-files/, /chunks\//, /session-groups/, /cron\/jobs/, /t2i\/templates/,
  /chat\/sessions/, /chat\/threads/, /chat\/projects/, /^\/api\/v1\/files\//,
  /mcp\/servers/, /config-routes/, /agent-configs/, /plugins\/failed/, /plugin-sources/,
  /conversations\/\{[^}]+\}$/, /skills\/neo\//,
];

function riskOf(route) {
  const p = route.path;
  if (route.method === 'GET') return 'read';
  if (route.method === 'POST' && READ_LIKE_POST.some((re) => re.test(p))) return 'read';
  if (route.method === 'POST' && REVERSIBLE_POST.some((re) => re.test(p))) return 'reversible';
  if (p === '/api/v1/system-config' && route.method === 'PUT') return 'dangerous';
  if (DANGEROUS.some((re) => re.test(p))) return 'dangerous';
  if (route.method === 'DELETE') {
    return IMPACT_DELETE.some((re) => re.test(p)) ? 'impact' : 'dangerous';
  }
  if (route.method === 'PATCH' && (/\/rename/.test(p) || p.endsWith('/log-level') || /^\/api\/v1\/backups\//.test(p))) {
    return 'reversible';
  }
  if (route.method === 'PUT' && (p === '/api/v1/t2i/templates/active' || p === '/api/v1/trace/settings')) {
    return 'reversible';
  }
  return 'impact';
}

/** Classify one SDK route into degraded-route metadata. */
export function classify(route) {
  let risk = riskOf(route);
  const permission = permissionOf(route);
  // Confirmation nonces bind to a principal+permission, so public and
  // permission-less (self-service) routes cannot require confirmation;
  // their risk is capped at reversible and the handler/hook owns checks.
  if (!permission && (risk === 'impact' || risk === 'dangerous')) risk = 'reversible';
  const seg = segmentOf(route.path);
  return {
    method: route.method,
    path: route.path,
    action: `v1.${seg}.${kebab(route.name)}`,
    permission,
    risk,
    confirmation: risk === 'impact' || risk === 'dangerous',
    auth: authOf(route),
    transport: transportOf(route),
  };
}

function renderEntry(meta) {
  const parts = [
    `method: '${meta.method}'`,
    `path: '${meta.path}'`,
    `action: '${meta.action}'`,
  ];
  if (meta.permission) parts.push(`permission: '${meta.permission}'`);
  parts.push(
    `risk: '${meta.risk}'`,
    `confirmation: ${meta.confirmation}`,
    `auth: '${meta.auth}'`,
    `transport: '${meta.transport}'`,
  );
  return `  degradedRoute({ ${parts.join(', ')} }),`;
}

export function generate() {
  const sdkRoutes = extractSdkRoutes(fs.readFileSync(sdkFile, 'utf8'));
  const domainFiles = fs.readdirSync(domainsDir)
    .filter((name) => name.endsWith('.ts') && name !== 'index.ts' && name !== 'degraded-all.ts' && !name.endsWith('.test.ts'))
    .sort();
  const registered = [];
  for (const file of domainFiles) {
    registered.push(...extractDomainRoutes(fs.readFileSync(path.join(domainsDir, file), 'utf8')));
  }
  const registeredKeys = new Set(registered.map((r) => `${r.method} ${r.path}`));
  const degraded = sdkRoutes
    .filter((route) => !registeredKeys.has(`${route.method} ${route.path}`))
    .map(classify)
    .sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));

  const actions = new Set(registered.map((r) => r.action));
  for (const meta of degraded) {
    if (actions.has(meta.action)) throw new Error(`duplicate v1 action generated: ${meta.action}`);
    actions.add(meta.action);
  }

  const ratchetRoutes = [
    ...registered.filter((r) => r.status === 'degraded' || r.status === 'unsupported')
      .map((r) => `${r.method} ${r.path}`),
    ...degraded.map((r) => `${r.method} ${r.path}`),
  ].sort();

  const ts = [
    '/**',
    ' * GENERATED by scripts/gen-degraded-all.mjs — do not edit by hand.',
    ' *',
    ' * Every AstrBot SDK method+path not yet implemented by a domain file',
    ' * is registered here as degraded: reads return an empty state, writes',
    ' * return an explicit error envelope (never fake success). When a',
    ' * domain package implements a route, the coordinator re-runs the',
    ' * generator and the entry drops out; see degraded-ratchet.json.',
    ' */',
    "import { degradedRoute } from '../degraded.js';",
    "import type { V1Route } from '../registry.js';",
    '',
    'export const routes: V1Route[] = [',
    ...degraded.map(renderEntry),
    '];',
    '',
  ].join('\n');

  const ratchet = `${JSON.stringify({
    description: 'Degraded/unsupported /api/v1 routes. Count may only shrink, except explicit honesty reclassification of inflated real labels (2026-12-13: 6 -> 18); regenerate with scripts/gen-degraded-all.mjs.',
    expires: RATCHET_EXPIRES,
    count: ratchetRoutes.length,
    routes: ratchetRoutes,
  }, null, 2)}\n`;

  return { ts, ratchet, sdkCount: sdkRoutes.length, degradedCount: degraded.length, ratchetCount: ratchetRoutes.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ts, ratchet, sdkCount, degradedCount, ratchetCount } = generate();
  if (process.argv.includes('--check')) {
    const currentTs = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
    const currentRatchet = fs.existsSync(ratchetFile) ? fs.readFileSync(ratchetFile, 'utf8') : '';
    if (currentTs !== ts || currentRatchet !== ratchet) {
      console.error('degraded-all.ts / degraded-ratchet.json are stale; run node scripts/gen-degraded-all.mjs');
      process.exit(1);
    }
    console.log(`degraded registry up to date (sdk=${sdkCount} degraded=${degradedCount} ratchet=${ratchetCount})`);
  } else {
    fs.writeFileSync(outFile, ts);
    fs.writeFileSync(ratchetFile, ratchet);
    console.log(`wrote degraded-all.ts (${degradedCount} routes) and degraded-ratchet.json (${ratchetCount} routes, sdk=${sdkCount})`);
  }
}
