#!/usr/bin/env node
/**
 * AstrBot `/api/v1` acceptance crawler (plan §3.6, API layer).
 *
 * Boots a real AdminServer against a throwaway rootDir + MemoryStorage +
 * bootstrap admin session (same shape as src/admin/v1/v1-server.test.ts),
 * then crawls every route in the dispatched v1 registry
 * (src/admin/v1/domains/index.ts) exactly once and asserts:
 *
 *   - no unregistered 404 (`route not found`) and no other 404 unless the
 *     route is listed in ENTITY_404_ALLOWLIST with a reason;
 *   - no 403 for the bootstrap admin unless listed in
 *     FORBIDDEN_403_ALLOWLIST with a reason;
 *   - degraded/unsupported writes never fake-succeed: they must answer
 *     409/501 with the AstrBot error envelope;
 *   - degraded reads answer a shape-correct empty state (200 + ok
 *     envelope, or empty octet-stream for binary reads);
 *   - real reads/writes succeed with the tailored acceptance payloads;
 *   - every JSON response matches the envelope shape
 *     (`{status:'ok',data}` / `{status:'error',message,data:{}}`);
 *   - every operation in the frontend generated SDK
 *     (dashboard/src/api/generated/openapi-v1/sdk.gen.ts) is registered;
 *   - the 9 sidebar entries plus /chat, /settings, /auth/login,
 *     /auth/setup exist in the frontend router/sidebar sources.
 *
 * Confirmation routes are exercised through the real nonce chain
 * (POST /api/confirmations, digest binding for multipart), the same way
 * dashboard/src/api/http.ts auto-nonced writes do. No Playwright/browser:
 * this is the lightweight API-layer E2E skeleton; page-level click
 * expectations live in docs/ACCEPTANCE_MATRIX.md.
 *
 * Usage: node scripts/acceptance-check.mjs [--json] [--verbose]
 *        [--only=<substring>] [--keep-root] [--timeout-ms=<n>]
 * Exit: 0 = all assertions pass, 1 = acceptance failures, 2 = harness error.
 * Requires devDependencies (tsx) to import the TypeScript server sources;
 * the script re-execs itself under `node --import tsx` when needed.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptFile = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptFile), '..');

// --- re-exec under tsx so we can import src/**/*.ts -----------------------
if (!process.env.MOHO_ACCEPTANCE_TSX) {
  if (!fs.existsSync(path.join(root, 'node_modules', 'tsx'))) {
    console.error('acceptance-check: node_modules/tsx not found; run `npm install` (devDependencies) first.');
    process.exit(2);
  }
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', scriptFile, ...process.argv.slice(2)],
    { cwd: root, stdio: 'inherit', env: { ...process.env, MOHO_ACCEPTANCE_TSX: '1' } },
  );
  process.exit(child.status ?? 2);
}

const { extractSdkRoutes } = await import('./gen-degraded-all.mjs');

// --- allowlists (empty is the goal; every entry needs a reason) -----------
/** `METHOD path` -> why a 403 for the bootstrap admin is acceptable. */
const FORBIDDEN_403_ALLOWLIST = new Map([
  // (none) admin holds every v1 permission except code.write, which no
  // registered v1 route requires; any 403 is a real defect.
]);
/** `METHOD path` -> why an entity-level 404 (not `route not found`) is ok. */
const ENTITY_404_ALLOWLIST = new Map([
  // (none) detail reads below use ids seeded by this harness
  // (persona `acceptance-persona`, provider/bot `main`), so even real
  // detail routes must answer 200.
]);

// --- args ------------------------------------------------------------------
const args = process.argv.slice(2);
const opt = {
  json: args.includes('--json'),
  verbose: args.includes('--verbose'),
  keepRoot: args.includes('--keep-root'),
  only: args.find((a) => a.startsWith('--only='))?.slice('--only='.length) ?? '',
  timeoutMs: Number(args.find((a) => a.startsWith('--timeout-ms='))?.split('=')[1] ?? 5000),
};

// --- request shaping --------------------------------------------------------
const PARAM_VALUES = {
  filename: 'acceptance.zip',
  version: '0.0.0-acceptance',
  name: 'acceptance',
  token: 'acceptance-token',
  file_token: 'acceptance-token',
  asset_path: 'acceptance.js',
  file_path: 'acceptance.txt',
  plugin_path: 'acceptance/plugin',
  umo: 'acceptance-umo',
  webhook_uuid: 'acceptance-webhook',
  persona_id: 'acceptance-persona',
  provider_id: 'main',
  bot_id: 'main',
};
function concretePath(route) {
  const pathname = route.path.replace(/\{([^}]+)\}/g, (_, name) => {
    const value = PARAM_VALUES[name] ?? 'acceptance-nonexistent';
    return value.split('/').map(encodeURIComponent).join('/');
  });
  const query = new URLSearchParams();
  if (pathname.endsWith('/by-id')) {
    // AstrBot by-id routes take the id as a query parameter.
    query.set('persona_id', 'acceptance-persona');
    query.set('provider_id', 'main');
    query.set('source_id', 'acceptance-nonexistent');
    query.set('bot_id', 'main');
    query.set('plugin_id', 'acceptance-nonexistent');
  }
  const qs = query.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

/** Tailored bodies for real writes; everything else gets `{}`. */
function jsonBodyFor(route) {
  const key = `${route.method} ${route.path}`;
  if (key === 'POST /api/v1/personas') {
    return { id: 'acceptance-persona', name: 'acceptance-persona', prompt: 'acceptance persona prompt for acceptance checks' };
  }
  if (key === 'PUT /api/v1/personas/by-id') {
    return { persona_id: 'acceptance-persona', name: 'acceptance-persona', prompt: 'acceptance persona prompt v2 for acceptance checks' };
  }
  if (key === 'POST /api/v1/providers/test') return { provider_id: 'main' };
  if (key === 'POST /api/v1/auth/login') return { username: 'acceptance', password: 'acceptance-password' };
  if (key === 'POST /api/v1/auth/setup') return { username: 'acceptance', password: 'acceptance-password' };
  return {};
}

function multipartBody() {
  const boundary = '----mohobot-acceptance-boundary';
  const raw = Buffer.from([
    `--${boundary}`,
    'Content-Disposition: form-data; name="note"',
    '',
    'acceptance',
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="acceptance.txt"',
    'Content-Type: text/plain',
    '',
    'acceptance-bytes',
    `--${boundary}--`,
    '',
  ].join('\r\n'));
  return { raw, contentType: `multipart/form-data; boundary=${boundary}` };
}

// --- envelope ---------------------------------------------------------------
function envelopeProblem(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'body is not a JSON object';
  if (body.status === 'ok') return 'data' in body ? undefined : 'ok envelope without data';
  if (body.status === 'error') {
    if (typeof body.message !== 'string' || !body.message) return 'error envelope without message';
    if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) return 'error envelope data is not an object';
    return undefined;
  }
  return `envelope status is ${JSON.stringify(body.status)}`;
}

// --- harness ----------------------------------------------------------------
const failures = [];
const warnings = [];
const results = [];
function fail(key, category, detail, httpStatus) {
  failures.push({ key, category, detail, httpStatus });
}

let server;
let storage;
let tmpRoot;
let base;
let adminToken;

async function rawRequest(method, pathname, { token, confirmation, json, raw, contentType } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (confirmation) headers['x-admin-confirmation'] = confirmation;
  let body;
  if (raw !== undefined) {
    body = raw;
    if (contentType) headers['content-type'] = contentType;
  } else if (json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(opt.timeoutMs),
    redirect: 'manual',
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = undefined; }
  return { status: res.status, data, text, contentType: res.headers.get('content-type') ?? '' };
}

async function issueConfirmation(method, pathname, payload) {
  const res = await rawRequest('POST', '/api/confirmations', {
    token: adminToken,
    json: { method, path: pathname, body: payload },
  });
  const nonce = res.data?.confirmation?.nonce;
  if (res.status !== 201 || typeof nonce !== 'string' || !nonce) {
    throw new Error(`confirmation issue -> ${res.status} ${res.text.slice(0, 200)}`);
  }
  return nonce;
}

function wsUpgrade(pathname, token) {
  return new Promise((resolve) => {
    const request = http.request({
      host: '127.0.0.1',
      port: server.port,
      path: pathname,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': crypto.randomBytes(16).toString('base64'),
        'sec-websocket-version': '13',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: body }));
    });
    request.setTimeout(opt.timeoutMs, () => {
      request.destroy();
      resolve({ status: 0, text: 'ws upgrade timeout' });
    });
    request.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: 101, text: '' });
    });
    request.on('error', (error) => resolve({ status: 0, text: String(error?.message ?? error) }));
    request.end();
  });
}

async function crawlRoute(route) {
  const key = `${route.method} ${route.path}`;
  const pathname = concretePath(route);
  const barePath = pathname.split('?')[0];
  const token = route.auth === 'public' ? undefined : adminToken;
  let res;
  try {
    if (route.transport === 'ws') {
      const upgrade = await wsUpgrade(pathname, token);
      let data;
      try { data = JSON.parse(upgrade.text); } catch { data = undefined; }
      res = { status: upgrade.status, data, text: upgrade.text, contentType: 'application/json' };
    } else if (route.transport === 'multipart') {
      const { raw, contentType } = multipartBody();
      let confirmation;
      if (route.confirmation) {
        const digest = {
          __v1Transport: 'multipart',
          contentType,
          size: raw.length,
          sha256: crypto.createHash('sha256').update(raw).digest('hex'),
        };
        confirmation = await issueConfirmation(route.method, barePath, digest);
      }
      res = await rawRequest(route.method, pathname, { token, confirmation, raw, contentType });
    } else if (route.method === 'GET') {
      res = await rawRequest('GET', pathname, { token });
    } else {
      const json = jsonBodyFor(route);
      const confirmation = route.confirmation
        ? await issueConfirmation(route.method, barePath, json)
        : undefined;
      res = await rawRequest(route.method, pathname, { token, confirmation, json });
    }
  } catch (error) {
    const category = String(error?.message ?? error).includes('confirmation issue')
      ? 'confirmation-issue'
      : 'network/timeout';
    fail(key, category, String(error?.message ?? error));
    results.push({ key, status: route.status, httpStatus: 0, ok: false });
    return;
  }

  const before = failures.length;
  const isWrite = route.risk !== 'read';
  const message = typeof res.data?.message === 'string' ? res.data.message : '';

  // Envelope shape (binary success bodies are the only exception).
  const binarySuccess = route.transport === 'binary' && res.status < 400;
  if (!binarySuccess && res.status !== 101) {
    const problem = envelopeProblem(res.data);
    if (problem) fail(key, 'envelope', `${problem}; HTTP ${res.status}; body=${res.text.slice(0, 160)}`, res.status);
  }

  if (res.status === 404) {
    if (message === 'route not found') {
      fail(key, 'unregistered-404', `registered route dispatched to 404 route-not-found (${pathname})`, 404);
    } else if (!ENTITY_404_ALLOWLIST.has(key)) {
      fail(key, 'entity-404', `404 ${JSON.stringify(message)} not in ENTITY_404_ALLOWLIST`, 404);
    }
  } else if (res.status === 403) {
    if (!FORBIDDEN_403_ALLOWLIST.has(key)) {
      fail(key, 'forbidden-403', `403 ${JSON.stringify(message)} for bootstrap admin, not allowlisted`, 403);
    }
  } else if (res.status >= 500 && !(route.transport === 'ws' && res.status === 501 && route.status !== 'real')) {
    // Degraded/unsupported writes legitimately answer 501; other 5xx fail.
    if (!(route.status !== 'real' && isWrite && res.status === 501)) {
      fail(key, 'server-5xx', `HTTP ${res.status} ${JSON.stringify(message)}`, res.status);
    }
  }

  if (route.status === 'real') {
    if (res.status >= 400) {
      fail(key, isWrite ? 'real-write-error' : 'real-read-error', `real route -> HTTP ${res.status} ${JSON.stringify(message)}`, res.status);
    } else if (!binarySuccess && res.data?.status !== 'ok') {
      fail(key, 'real-not-ok', `real route -> HTTP ${res.status} without ok envelope`, res.status);
    }
  } else if (isWrite || route.transport === 'sse' || route.transport === 'ws') {
    // Degraded/unsupported writes and streams must fail explicitly.
    if (res.status < 400) {
      fail(key, 'degraded-fake-success', `${route.status} ${route.risk} route -> HTTP ${res.status} (fake success)`, res.status);
    } else if (res.status !== 409 && res.status !== 501) {
      // 403/404/5xx already recorded above with their own category.
      if (res.status !== 403 && res.status !== 404 && res.status < 500) {
        fail(key, 'degraded-write-status', `${route.status} write -> HTTP ${res.status}, expected 409/501 explicit error`, res.status);
      }
    } else if (res.data?.status !== 'error') {
      fail(key, 'degraded-write-envelope', `${route.status} write -> HTTP ${res.status} without error envelope`, res.status);
    }
  } else {
    // Degraded read: empty state, never an error page.
    if (res.status !== 200) {
      if (res.status !== 403 && res.status !== 404 && res.status < 500) {
        fail(key, 'degraded-read-error', `degraded read -> HTTP ${res.status} ${JSON.stringify(message)}, expected 200 empty state`, res.status);
      }
    } else if (!binarySuccess && res.data?.status !== 'ok') {
      fail(key, 'degraded-read-not-ok', 'degraded read -> 200 without ok envelope', res.status);
    }
  }

  results.push({ key, status: route.status, httpStatus: res.status, ok: failures.length === before });
  if (opt.verbose) {
    console.log(`${failures.length === before ? 'ok  ' : 'FAIL'} ${key} [${route.status}/${route.transport}/${route.risk}] -> ${res.status}`);
  }
}

async function main() {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mohobot-acceptance-'));
  process.env.MOHO_ROOT = tmpRoot;
  await fsp.mkdir(path.join(tmpRoot, 'webui'), { recursive: true });
  await fsp.mkdir(path.join(tmpRoot, 'data'), { recursive: true });
  await fsp.writeFile(path.join(tmpRoot, 'webui', 'index.html'), '<h1>console</h1>');

  const { createNullLogger, clearSecrets } = await import('../src/core/logger.ts');
  const { MemoryStorage } = await import('../src/storage/memory.ts');
  const { AdminServer } = await import('../src/admin/server.ts');
  const { routes } = await import('../src/admin/v1/domains/index.ts');
  clearSecrets();

  storage = new MemoryStorage({ logger: createNullLogger() });
  await storage.init();
  const masterToken = `acceptance-master-${crypto.randomBytes(8).toString('hex')}`;
  server = new AdminServer({
    rootDir: tmpRoot,
    host: '127.0.0.1',
    port: 0,
    token: masterToken,
    logger: createNullLogger(),
    storage,
    snapshots: () => [{
      id: 'main', name: 'Main Bot', running: true, adapter: 'discord',
      gateway: { connected: true, reconnects: 0 }, sessions: 1, plugins: [],
    }],
    // Read-only provider projection, no network: mirrors the production
    // ProviderControlFacade shape so real provider routes can succeed.
    providers: {
      list: () => [{
        botId: 'main', provider: 'acceptance', model: 'acceptance-model',
        baseUrlConfigured: false, apiKeyConfigured: false, taskRoutes: {},
      }],
      probe: async (botId) => ({ botId, ok: true, checkedAt: Date.now() }),
    },
  });
  await server.start();
  base = `http://127.0.0.1:${server.port}`;

  // Temporary account: bootstrap admin session via the master token.
  const boot = await fetch(`${base}/api/auth/bootstrap/session`, {
    method: 'POST',
    headers: { 'x-admin-token': masterToken },
    signal: AbortSignal.timeout(opt.timeoutMs),
  });
  const bootBody = await boot.json().catch(() => ({}));
  if (boot.status !== 201 || typeof bootBody.token !== 'string') {
    throw new Error(`bootstrap session failed: HTTP ${boot.status}`);
  }
  adminToken = bootBody.token;

  // Seed the persona that real detail/update routes read back.
  try {
    const seedBody = jsonBodyFor({ method: 'POST', path: '/api/v1/personas' });
    const nonce = await issueConfirmation('POST', '/api/v1/personas', seedBody);
    const seed = await rawRequest('POST', '/api/v1/personas', { token: adminToken, confirmation: nonce, json: seedBody });
    if (seed.status >= 400) fail('setup:seed-persona', 'setup', `seed persona -> HTTP ${seed.status} ${seed.text.slice(0, 160)}`, seed.status);
  } catch (error) {
    fail('setup:seed-persona', 'setup', String(error?.message ?? error));
  }

  // --- probes -------------------------------------------------------------
  const probes = [];
  const unknown = await rawRequest('GET', '/api/v1/definitely-not-a-route', { token: adminToken });
  probes.push({
    name: 'unknown v1 route -> envelope 404',
    ok: unknown.status === 404 && unknown.data?.status === 'error' && unknown.data?.message === 'route not found',
    detail: `HTTP ${unknown.status}`,
  });
  const anon = await rawRequest('GET', '/api/v1/bots');
  probes.push({
    name: 'anonymous session route -> envelope 401',
    ok: anon.status === 401 && anon.data?.status === 'error',
    detail: `HTTP ${anon.status}`,
  });
  for (const probe of probes) {
    if (!probe.ok) fail(`probe:${probe.name}`, 'probe', probe.detail);
  }

  // Frontend SDK coverage: every generated operation must be registered.
  const sdkSource = await fsp.readFile(
    path.join(root, 'dashboard/src/api/generated/openapi-v1/sdk.gen.ts'), 'utf8',
  );
  const sdkRoutes = extractSdkRoutes(sdkSource);
  const registryKeys = new Set(routes.map((r) => `${r.method} ${r.path}`));
  const sdkMissing = sdkRoutes.filter((r) => !registryKeys.has(`${r.method} ${r.path}`));
  for (const missing of sdkMissing) {
    fail(`${missing.method} ${missing.path}`, 'sdk-unregistered', `frontend SDK ${missing.name} has no registered route`);
  }

  // Sidebar/router static inventory (9 entries + chat/settings/auth).
  const sidebarSource = await fsp.readFile(
    path.join(root, 'dashboard/src/layouts/full/vertical-sidebar/sidebarItem.ts'), 'utf8',
  );
  const sidebarTargets = [...sidebarSource.matchAll(/\bto:\s*'([^']+)'/g)].map((m) => m[1]);
  const routerSource = [
    'dashboard/src/router/MainRoutes.ts',
    'dashboard/src/router/AuthRoutes.ts',
    'dashboard/src/router/ChatBoxRoutes.ts',
  ].map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  const expectedEntries = ['/welcome', '/bots', '/providers', '/extension', '/config', '/data', '/persona', '/knowledge-base', '/tasks'];
  for (const entry of expectedEntries) {
    if (!sidebarTargets.includes(entry)) fail(`sidebar:${entry}`, 'frontend-entry', 'missing from sidebarItem.ts');
    if (!routerSource.includes(`'${entry}'`)) fail(`route:${entry}`, 'frontend-entry', 'missing from router sources');
  }
  if (sidebarTargets.length !== expectedEntries.length) {
    warnings.push(`sidebar has ${sidebarTargets.length} entries (${sidebarTargets.join(', ')}), matrix documents ${expectedEntries.length}`);
  }
  for (const entry of ['/chat', '/settings', '/auth/login', '/auth/setup']) {
    if (!routerSource.includes(`'${entry}'`)) fail(`route:${entry}`, 'frontend-entry', 'missing from router sources');
  }

  // --- crawl (logout last: a real logout revokes the session) -------------
  const selected = routes
    .filter((r) => !opt.only || `${r.method} ${r.path}`.includes(opt.only))
    .sort((a, b) => {
      const rank = (r) => (r.method === 'POST' && r.path === '/api/v1/auth/logout' ? 1 : 0);
      return rank(a) - rank(b);
    });
  for (const route of selected) await crawlRoute(route);

  // Stale allowlist entries are warnings, not failures.
  for (const key of [...FORBIDDEN_403_ALLOWLIST.keys(), ...ENTITY_404_ALLOWLIST.keys()]) {
    if (!results.some((r) => r.key === key)) warnings.push(`allowlist entry not crawled: ${key}`);
  }

  const countBy = (items, fn) => items.reduce((acc, item) => {
    const k = fn(item);
    acc[k] = (acc[k] ?? 0) + 1;
    return acc;
  }, {});
  const summary = {
    registry: {
      total: routes.length,
      byStatus: countBy(routes, (r) => r.status),
      byTransport: countBy(routes, (r) => r.transport),
      byRisk: countBy(routes, (r) => r.risk),
    },
    sdk: { total: sdkRoutes.length, registered: sdkRoutes.length - sdkMissing.length, missing: sdkMissing.length },
    sidebarEntries: sidebarTargets,
    probes,
    crawled: results.length,
    passed: results.filter((r) => r.ok).length,
    failedRoutes: results.filter((r) => !r.ok).length,
    httpHistogram: countBy(results, (r) => String(r.httpStatus)),
    failures,
    warnings,
  };

  if (opt.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    const s = summary.registry.byStatus;
    console.log(`registry: ${summary.registry.total} routes (real=${s.real ?? 0} degraded=${s.degraded ?? 0} unsupported=${s.unsupported ?? 0})`);
    console.log(`sdk coverage: ${summary.sdk.registered}/${summary.sdk.total} frontend operations registered`);
    console.log(`sidebar entries: ${sidebarTargets.length} (${sidebarTargets.join(', ')})`);
    for (const probe of probes) console.log(`probe ${probe.ok ? 'ok  ' : 'FAIL'} ${probe.name} (${probe.detail})`);
    console.log(`crawled: ${summary.crawled} routes, passed=${summary.passed}, failed=${summary.failedRoutes}`);
    console.log(`http histogram: ${Object.entries(summary.httpHistogram).sort().map(([k, v]) => `${k}x${v}`).join(' ')}`);
    for (const warning of warnings) console.log(`warning: ${warning}`);
    if (failures.length > 0) {
      console.log(`failures (${failures.length}):`);
      for (const f of failures) console.log(`  [${f.category}] ${f.key} — ${f.detail}`);
    } else {
      console.log('failures: none');
    }
    console.log(failures.length === 0 ? 'ACCEPTANCE PASS' : 'ACCEPTANCE FAIL');
  }
  return failures.length === 0 ? 0 : 1;
}

let exitCode = 2;
try {
  exitCode = await main();
} catch (error) {
  console.error(`acceptance-check harness error: ${error?.stack ?? error}`);
  exitCode = 2;
} finally {
  try { await server?.stop(); } catch { /* best effort */ }
  try { await storage?.close(); } catch { /* best effort */ }
  if (tmpRoot && !opt.keepRoot) {
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  } else if (tmpRoot) {
    console.error(`kept acceptance root: ${tmpRoot}`);
  }
}
process.exit(exitCode);
