#!/usr/bin/env node
/**
 * AstrBot `/api/v1` acceptance crawler (plan §3.6, API layer).
 *
 * Boots a real AdminServer against a throwaway rootDir + MemoryStorage,
 * runs the real first-run setup (empty master token -> POST
 * /api/v1/auth/setup -> bootstrap admin session), executes payload
 * fixtures for the key write paths, then crawls every route in the
 * dispatched v1 registry (src/admin/v1/domains/index.ts) exactly once.
 *
 * Classification (driven by each route's registered `status`, never by a
 * hard-coded route list, so registry changes re-classify automatically):
 *
 *   FAIL (red)        unregistered 404 (`route not found`), 401/403 for
 *                     the bootstrap admin (except a forged public HMAC
 *                     asset token, see ACCEPTABLE), envelope shape
 *                     errors, 5xx (except an explicit
 *                     degraded/unsupported 501), degraded/unsupported
 *                     writes that fake-succeed with 2xx *without* an
 *                     explicit degraded/applied:false marker in the
 *                     payload, real routes answering 2xx with a
 *                     degraded/unsupported marker in the payload, real
 *                     routes whose error payload/message declares the
 *                     route itself degraded-by-default (`degraded:true`
 *                     in error data, opt-in-off / disabled-by-default /
 *                     no-market / no-executor wording — that is an
 *                     inflated `real` label, not an acceptable
 *                     rejection), real collection reads (GET without
 *                     path params, other than the query-required reads
 *                     below) that do not succeed, a real-success ratio
 *                     that is not a strict majority (>50%, see the
 *                     guard at the end of the crawl), and any fixture
 *                     failure.
 *   ACCEPTABLE        explicit, explained refusals, each counted and
 *                     listed separately in the summary so a wall of
 *                     rejections can never silently pass: real routes
 *                     rejecting a synthetic/empty request with a
 *                     validation error (400/422), an entity-level 404
 *                     for a synthetic id, or a state conflict (409,
 *                     e.g. setup after setup); degraded reads answering
 *                     an explicit error (400/404/409/501 with a message,
 *                     e.g. "no skills subsystem") instead of an empty
 *                     state; degraded writes rejected by parameter /
 *                     entity validation (400/404/422) before reaching
 *                     the explicit 409/501; degraded writes that
 *                     persist but declare `degraded:true` /
 *                     `applied:false` in a 2xx payload (persisted, not
 *                     consumed by the runtime — declared, not fake);
 *                     and a forged public plugin-view asset token
 *                     (`/_t/{token}/`, public + HMAC by design)
 *                     answering 403. Acceptable verdicts require the
 *                     error envelope (`status:'error'`) — an ok
 *                     envelope with an error HTTP status is a failure,
 *                     not an explained refusal. Fixtures prove the
 *                     success paths, collection reads must succeed,
 *                     and the anti-fake-green guard asserts real
 *                     successes are a strict majority of real routes
 *                     (>50%; the exact success rate is printed in the
 *                     summary, never rounded into a PASS claim).
 *   PASS              real 2xx (SSE streams: 200 + text/event-stream +
 *                     a first frame read before disconnecting; real WS
 *                     routes: a verified 101 upgrade — RFC 6455 accept
 *                     value, echoed `mohobot.bearer.<token>` auth
 *                     subprotocol, masked ping answered by pong echo,
 *                     and anonymous / query-token upgrades refused 401),
 *                     degraded reads answering a shape-correct empty
 *                     state, degraded/unsupported writes and streams
 *                     answering explicit 409/501, and degraded
 *                     opt-in writes that prove real execution under
 *                     opt-in (`degraded:false` + `opt_in.enabled:true`
 *                     + an execution receipt such as `restarting:true`
 *                     or a running task id — counted separately, never
 *                     as real-route success).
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

// --- args ------------------------------------------------------------------
const args = process.argv.slice(2);
const opt = {
  json: args.includes('--json'),
  verbose: args.includes('--verbose'),
  keepRoot: args.includes('--keep-root'),
  only: args.find((a) => a.startsWith('--only='))?.slice('--only='.length) ?? '',
  timeoutMs: Number(args.find((a) => a.startsWith('--timeout-ms='))?.split('=')[1] ?? 5000),
};

// Throwaway first-run account + env-placeholder provider key. The key value
// lives only in this process env; provider payloads reference it as
// `env:MOHO_ACCEPTANCE_AI_KEY` so nothing secret-shaped is persisted.
const ACCEPTANCE_USER = 'acceptance';
const ACCEPTANCE_PASSWORD = 'acceptance-password-1';
const ACCEPTANCE_KEY_ENV = 'MOHO_ACCEPTANCE_AI_KEY';
const ACCEPTANCE_KEY_VALUE = 'acceptance-placeholder-value';
process.env[ACCEPTANCE_KEY_ENV] = ACCEPTANCE_KEY_VALUE;

const PERSONA_PROMPT = 'You are the acceptance persona with a sufficiently long prompt.';

/**
 * Fixture state: ids created by the fixture phase (or fixed ids the
 * fixture phase creates) so crawl detail/update/delete routes address
 * real entities instead of synthetic ones wherever a fixture exists.
 */
const fx = {
  persona: 'acceptance-persona',
  crawlPersona: 'acceptance-crawl-persona',
  folder: null,
  source: 'acceptance-source',
  crawlSource: 'acceptance-crawl-source',
  provider: 'acceptance-source/acceptance-model',
  crawlProvider: 'acceptance-source/acceptance-model-2',
  profile: null,
  attachment: null,
  storedFilename: null,
  crawlKeyId: null,
  kbId: null,
  uploadA: null,
  uploadB: null,
  chunkSize: null,
  chunkPayload: 'acceptance-chunk-bytes',
  neoPayloadRef: null,
};

// Real GET routes without path params that legitimately require a
// `plugin_id` query parameter (AstrBot by-id shape). They are exempt
// from the collection-read must-succeed rule; with a synthetic id they
// must answer an explicit entity 404 (listed as acceptable).
// Moho memory-governance collection reads are per-bot: `botId` is a
// required query parameter (the fixture bot is `main`). They stay under
// the collection-read must-succeed rule — with the query supplied they
// must answer the real records/recycle-bin/export shape, not a 400.
const BOTID_QUERY_READS = new Set([
  'GET /api/v1/moho/memory/expressions',
  'GET /api/v1/moho/memory/expressions/recycle-bin',
  'GET /api/v1/moho/memory/expressions/export',
  'GET /api/v1/moho/memory/semantic/recycle-bin',
  'GET /api/v1/moho/memory/semantic/export',
]);

const PLUGIN_QUERY_READS = new Set([
  'GET /api/v1/plugins/views',
  'GET /api/v1/plugins/pages',
  'GET /api/v1/plugins/view',
  'GET /api/v1/plugins/page',
  'GET /api/v1/plugins/page/assets',
  'GET /api/v1/plugins/by-id',
  'GET /api/v1/plugins/config',
  'GET /api/v1/plugins/config/schema',
  'GET /api/v1/plugins/config-files',
  'GET /api/v1/plugins/readme',
  'GET /api/v1/plugins/changelog',
]);

// --- request shaping --------------------------------------------------------
function paramValue(route, name) {
  const key = `${route.method} ${route.path}`;
  // Models listing would call the (unreachable) provider endpoint and
  // answer 502; address a synthetic source so it stays an entity 404.
  if (name === 'source_id' && key.endsWith('/models')) return 'acceptance-nonexistent';
  // Embedding measurement against the unreachable fixture endpoint would
  // answer a network-dependent 502; the bot-config projection answers a
  // deterministic explicit 422 instead (same as the body variant).
  if (name === 'provider_id' && key.endsWith('/embedding-dimension')) return 'main';
  const values = {
    filename: 'acceptance.zip',
    version: '0.0.0-acceptance',
    name: 'acceptance',
    token: 'acceptance-nonexistent',
    file_token: 'acceptance-nonexistent',
    asset_path: 'acceptance.js',
    file_path: 'acceptance.txt',
    plugin_path: 'acceptance/plugin',
    umo: 'acceptance-umo',
    webhook_uuid: 'acceptance-webhook',
    persona_id: fx.persona,
    folder_id: fx.folder ?? 'acceptance-nonexistent',
    provider_id: fx.crawlProvider,
    source_id: fx.crawlSource,
    config_id: fx.profile ?? 'acceptance-nonexistent',
    attachment_id: fx.attachment ?? 'acceptance-nonexistent',
    key_id: fx.crawlKeyId ?? 'acceptance-nonexistent',
    bot_id: 'main',
    bot_type: 'discord',
    kb_id: fx.kbId ?? 'acceptance-nonexistent',
  };
  return values[name] ?? 'acceptance-nonexistent';
}

function concretePath(route) {
  const key = `${route.method} ${route.path}`;
  const pathname = route.path.replace(/\{([^}]+)\}/g, (_, name) => {
    const value = paramValue(route, name);
    // Catch-all path params keep their slashes; every other param is one
    // segment, so ids containing '/' (provider ids) must encode as %2F.
    return name.endsWith('_path')
      ? value.split('/').map(encodeURIComponent).join('/')
      : encodeURIComponent(value);
  });
  const query = new URLSearchParams();
  if (pathname.endsWith('/by-id')) {
    // AstrBot by-id routes take the id as a query parameter.
    query.set('persona_id', key === 'DELETE /api/v1/personas/by-id' ? fx.crawlPersona : fx.persona);
    query.set('provider_id', fx.provider);
    query.set('source_id', fx.source);
    query.set('bot_id', 'main');
    query.set('plugin_id', 'acceptance-nonexistent');
  } else if (key === 'GET /api/v1/file') {
    query.set('attachment_id', fx.attachment ?? 'acceptance-nonexistent');
  } else if (key === 'GET /api/v1/files/content') {
    query.set('filename', fx.storedFilename ?? 'acceptance-nonexistent.txt');
  } else if (key === 'GET /api/v1/provider-sources/models') {
    query.set('source_id', 'acceptance-nonexistent');
  } else if (key === 'GET /api/v1/provider-sources/providers') {
    query.set('source_id', fx.source);
  } else if (PLUGIN_QUERY_READS.has(key)) {
    // Real plugin detail reads take the id as a query parameter; a
    // synthetic id must answer an explicit entity 404, not 400.
    query.set('plugin_id', 'acceptance-nonexistent');
    query.set('page_name', 'acceptance');
    query.set('asset_path', 'index.html');
  } else if (key === 'GET /api/v1/skills/archive' || key === 'GET /api/v1/skills/files'
    || key === 'GET /api/v1/skills/file') {
    // By-name skill reads take the name as a query parameter (AstrBot
    // shape); a synthetic name must answer an explicit entity 404.
    query.set('skill_name', 'acceptance-nonexistent');
    if (key.endsWith('/file')) query.set('path', 'SKILL.md');
  } else if (key === 'GET /api/v1/providers/embedding-dimension') {
    // Same deterministic explicit 422 as the POST variant: the bot-config
    // projection provider has no endpoint/key to measure.
    query.set('provider_id', 'main');
  } else if (BOTID_QUERY_READS.has(key)) {
    query.set('botId', 'main');
  } else if (key === 'GET /api/v1/skills/neo/payload') {
    // By-ref neo payload read: address the candidate the fixture phase
    // evaluated, so the crawl proves the real payload shape (a missing
    // ref is a 400 by design and must not be the crawl verdict).
    query.set('payload_ref', fx.neoPayloadRef ?? 'candidate:acceptance-nonexistent');
  } else if (key === 'GET /api/v1/moho/guild/inventory') {
    query.set('guildId', 'acceptance-guild');
  } else if (key === 'GET /api/v1/sessions/overrides') {
    query.set('umo', 'acceptance-umo');
  } else if (key === 'GET /api/v1/logs/live') {
    // Replay the retained backlog so the first SSE frame is the seeded
    // log entry instead of waiting for the 15s heartbeat.
    query.set('after', '0');
  } else if (key === 'DELETE /api/v1/mcp/servers/by-name') {
    query.set('server_name', 'acceptance-nonexistent');
  } else if (key === 'DELETE /api/v1/knowledge-bases/{kb_id}/chunks/{chunk_id}') {
    query.set('document_id', 'acceptance-nonexistent');
  }
  const qs = query.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

const sourceConfig = (id) => ({
  id,
  type: 'openai_chat_completion',
  provider_type: 'chat_completion',
  provider: 'openai-compatible',
  // Loopback discard port: connection-refused fast, never a real network.
  api_base: 'http://127.0.0.1:9/v1',
  key: [`env:${ACCEPTANCE_KEY_ENV}`],
  enable: true,
});
const providerConfig = (id, model) => ({
  id, model, provider_source_id: fx.source, enable: true, modalities: ['text'],
});

/** Tailored bodies so real writes walk their success path; else `{}`. */
function jsonBodyFor(route) {
  const key = `${route.method} ${route.path}`;
  switch (key) {
    // auth / account / api-keys
    case 'POST /api/v1/auth/login':
      return { username: ACCEPTANCE_USER, password: ACCEPTANCE_PASSWORD };
    case 'POST /api/v1/auth/setup':
      // Already initialized by the fixture phase: explicit 409 expected.
      return { username: ACCEPTANCE_USER, password: ACCEPTANCE_PASSWORD, confirm_password: ACCEPTANCE_PASSWORD };
    case 'POST /api/v1/api-keys':
      return { name: 'acceptance-crawl-key', scopes: ['chat'] };
    // bots (degraded writes get valid bodies so they reach the explicit
    // 409; enabled=false is the unsupported direction, enable is fixture)
    case 'POST /api/v1/bots':
      return { type: 'discord', id: 'acceptance-bot' };
    case 'PUT /api/v1/bots/by-id':
    case 'PUT /api/v1/bots/{bot_id}':
      return { bot_id: 'main', config: {} };
    case 'PATCH /api/v1/bots/enabled':
      return { bot_id: 'main', enabled: false };
    case 'PATCH /api/v1/bots/{bot_id}/enabled':
      return { enabled: false };
    case 'POST /api/v1/bots/test':
      return { bot_id: 'main' };
    // config
    case 'POST /api/v1/config-profiles':
      return { name: 'acceptance-crawl-profile' };
    case 'PUT /api/v1/config-profiles/{config_id}':
      return { provider_settings: { enable: true, default_provider_id: '' } };
    case 'PATCH /api/v1/config-profiles/{config_id}':
      return { name: 'acceptance-profile-renamed' };
    case 'PUT /api/v1/system-config':
      return { log_level: 'info' };
    // files (chunked sessions are prepared by the fixture phase)
    case 'POST /api/v1/files/upload/init':
      return { filename: 'acceptance-crawl-chunk.txt', total_size: fx.chunkPayload.length, content_type: 'text/plain' };
    case 'POST /api/v1/files/upload/complete':
    case 'POST /api/v1/files/upload/status':
      return { upload_id: fx.uploadA ?? 'acceptance-nonexistent' };
    case 'POST /api/v1/files/upload/abort':
      return { upload_id: fx.uploadB ?? 'acceptance-nonexistent' };
    // personas
    case 'POST /api/v1/personas':
      return { persona_id: fx.crawlPersona, name: fx.crawlPersona, system_prompt: PERSONA_PROMPT };
    case 'PUT /api/v1/personas/by-id':
      return { persona_id: fx.persona, system_prompt: `${PERSONA_PROMPT} Crawl update.` };
    case 'PUT /api/v1/personas/{persona_id}':
      return { persona_id: fx.persona, system_prompt: `${PERSONA_PROMPT} Path update.` };
    case 'POST /api/v1/personas/move':
      return { persona_id: fx.persona, folder_id: fx.folder };
    case 'POST /api/v1/personas/reorder':
      return { items: [
        { id: fx.crawlPersona, type: 'persona', sort_order: 0 },
        ...(fx.folder ? [{ id: fx.folder, type: 'folder', sort_order: 0 }] : []),
      ] };
    case 'POST /api/v1/persona-folders':
      return { name: 'acceptance-crawl-folder' };
    case 'PUT /api/v1/persona-folders/{folder_id}':
      return { name: 'acceptance-folder-renamed' };
    // providers / provider-sources
    case 'POST /api/v1/providers':
      return { config: providerConfig(fx.crawlProvider, 'acceptance-model-2') };
    case 'PUT /api/v1/providers/by-id':
      return { provider_id: fx.provider, config: providerConfig(fx.provider, 'acceptance-model') };
    case 'PUT /api/v1/providers/{provider_id}':
      return { config: providerConfig(fx.crawlProvider, 'acceptance-model-2') };
    case 'PATCH /api/v1/providers/enabled':
    case 'POST /api/v1/providers/enabled':
      return { provider_id: fx.provider, enabled: true };
    case 'PATCH /api/v1/providers/{provider_id}/enabled':
      return { enabled: true };
    case 'POST /api/v1/providers/test':
      return { provider_id: 'main' };
    case 'POST /api/v1/providers/embedding-dimension':
      return { provider_id: 'main' };
    case 'POST /api/v1/provider-sources':
      return { config: sourceConfig(fx.crawlSource) };
    case 'PUT /api/v1/provider-sources/by-id':
      return { source_id: fx.source, config: sourceConfig(fx.source) };
    case 'PUT /api/v1/provider-sources/{source_id}':
      return { config: sourceConfig(fx.crawlSource) };
    case 'POST /api/v1/provider-sources/providers':
      return { source_id: fx.source, config: { model: 'acceptance-model-3', enable: true } };
    case 'POST /api/v1/provider-sources/{source_id}/providers':
      return { config: { model: 'acceptance-model-4', enable: true } };
    // misc config-routes/sessions/t2i writes (real, applied live): valid
    // bodies so the crawl proves the success path instead of stopping at
    // parameter validation.
    case 'PUT /api/v1/config-routes/{umo}':
      return { config_id: 'default' };
    case 'POST /api/v1/sessions/rules':
      return { umo: 'acceptance-umo', rule_key: 'acceptance', rule_value: true };
    case 'POST /api/v1/sessions/rules/delete':
      return { umo: 'acceptance-umo', rule_key: 'acceptance' };
    case 'POST /api/v1/session-groups':
      return { name: 'acceptance-crawl-group', umos: [] };
    case 'POST /api/v1/t2i/templates':
      return { name: 'acceptance-crawl-tpl', content: '<p>{{ content }}</p>' };
    case 'PUT /api/v1/t2i/templates/active':
      return { name: 'base' };
    case 'PUT /api/v1/t2i/templates/{name}':
      return { content: '<p>{{ content }}</p>' };
    case 'PATCH /api/v1/mcp/servers/enabled':
      return { server_name: 'acceptance-nonexistent', enabled: true };
    case 'PATCH /api/v1/mcp/servers/{server_name}/enabled':
      return { enabled: true };
    // stats / knowledge
    case 'POST /api/v1/stats/storage/cleanup':
      return { target: 'traces' };
    case 'POST /api/v1/moho/guild/plan':
      return { guildId: 'acceptance-guild' };
    // moho C-class facade writes (facades injected in main()): valid
    // shapes that walk the real manager/machine paths. Publish/ack/
    // rollback address a revision that cannot exist, so the state
    // machine answers its declared conflict ({ok:false}) instead of
    // mutating the fixture publication; the success paths are proven
    // by the fixture phase. mcp/call addresses an unknown server, so
    // the real manager refuses it explicitly.
    case 'POST /api/v1/moho/mcp/call':
      return { server: 'acceptance-nonexistent', tool: 'acceptance' };
    case 'POST /api/v1/moho/config/publish':
      return { scope: 'global', expectedRevision: 999999, payload: { kind: 'acceptance-crawl' } };
    case 'POST /api/v1/moho/config/ack':
      return {
        scope: 'global', revision: 999999, nodeId: 'acceptance-node',
        digest: 'acceptance', outcome: 'ack',
      };
    case 'POST /api/v1/moho/config/rollback':
      return { scope: 'global', expectedStateVersion: 999999 };
    case 'POST /api/v1/knowledge-bases':
      return { kb_name: 'acceptance-kb-crawl', description: 'acceptance crawl', embedding_provider_id: fx.provider };
    // Valid bodies for writes whose success is safe in the throwaway
    // root (empty batch deletes, a crawl project, a supported cron
    // payload, loopback-only probes). These used to stop at parameter
    // validation and count as acceptable rejections; walking the
    // success path is strictly stronger evidence, and it is what lets
    // the >50% real-success guard pass without widening ACCEPTABLE.
    case 'POST /api/v1/chat/projects':
      return { title: 'acceptance-crawl-project' };
    case 'POST /api/v1/chat/sessions/batch-delete':
      return { session_ids: [] };
    case 'POST /api/v1/conversations/batch-delete':
      return { conversations: [] };
    case 'POST /api/v1/t2i/render':
      return { text: 'acceptance render' };
    case 'POST /api/v1/cron/jobs':
      return {
        name: 'acceptance-crawl-cron', run_once: true,
        run_at: new Date(Date.now() + 3_600_000).toISOString(),
        payload: { type: 'world.tick', botId: 'main' },
      };
    case 'POST /api/v1/knowledge-bases/{kb_id}/retrieve':
      return { query: 'acceptance' };
    case 'POST /api/v1/knowledge-bases/{kb_id}/bindings':
      return { target_type: 'bot', target_id: 'main' };
    case 'PUT /api/v1/providers/default':
      return { provider_id: fx.provider };
    case 'POST /api/v1/mcp/servers':
      return {
        name: 'acceptance-crawl-mcp', transport: 'streamable_http',
        url: 'http://127.0.0.1:9/mcp', active: false, timeout: 1,
      };
    case 'POST /api/v1/moho/memory/expressions/bulk-delete':
    case 'POST /api/v1/moho/memory/semantic/bulk-delete':
      return { botId: 'main', userId: 'acceptance-nonexistent' };
    case 'POST /api/v1/moho/memory/semantic/import-dry-run':
      return { data: '' };
    case 'POST /api/v1/plugins/version-support/check':
      return { mohobot_version: '>=0.0.0' };
    case 'POST /api/v1/stats/ghproxy/test':
    case 'POST /api/v1/stats/ghproxy/speed':
      return { proxy_url: 'http://127.0.0.1:9' };
    case 'POST /api/v1/stats/pypi-index/test':
    case 'POST /api/v1/stats/pypi-index/speed':
      return { index_url: 'http://127.0.0.1:9/simple' };
    default:
      return {};
  }
}

function multipartBody(parts) {
  const boundary = '----mohobot-acceptance-boundary';
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.filename !== undefined) {
      chunks.push(Buffer.from(
        `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n`
        + `Content-Type: ${part.contentType ?? 'application/octet-stream'}\r\n\r\n`));
      chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(String(part.data)));
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}`));
    }
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { raw: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

const skillMd = (name) => `---\nname: ${name}\ndescription: Acceptance skill ${name}\n---\n# ${name}\nbody\n`;

function multipartFor(route) {
  const key = `${route.method} ${route.path}`;
  if (key === 'POST /api/v1/skills') {
    return multipartBody([
      { name: 'file', filename: 'SKILL.md', contentType: 'text/markdown', data: skillMd('acceptance-crawl-skill') },
    ]);
  }
  if (key === 'POST /api/v1/skills/batch') {
    // One valid pack + one invalid file: partial success must report
    // per-file results (installed 1 / failed 1), never fake all-ok.
    return multipartBody([
      { name: 'files', filename: 'SKILL.md', contentType: 'text/markdown', data: skillMd('acceptance-crawl-batch-skill') },
      { name: 'files', filename: 'acceptance.txt', contentType: 'text/plain', data: 'not a skill pack' },
    ]);
  }
  if (key === 'POST /api/v1/files/upload/chunk') {
    const size = fx.chunkSize && fx.chunkSize > 0
      ? Math.min(fx.chunkSize, fx.chunkPayload.length)
      : fx.chunkPayload.length;
    return multipartBody([
      { name: 'upload_id', value: fx.uploadA ?? 'acceptance-nonexistent' },
      { name: 'chunk_index', value: '0' },
      { name: 'chunk', filename: 'chunk', data: fx.chunkPayload.slice(0, size) },
    ]);
  }
  return multipartBody([
    { name: 'note', value: 'acceptance' },
    { name: 'file', filename: 'acceptance.txt', contentType: 'text/plain', data: 'acceptance-bytes' },
  ]);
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

/** Explicit degraded/unsupported marker inside an ok envelope's data. */
function degradedMarker(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  if (data.status === 'degraded' || data.status === 'unsupported') return data.status;
  if (data.degraded === true) return 'degraded:true';
  if (data.supported === false) return 'supported:false';
  return undefined;
}

/**
 * Declared not-applied marker: the write persisted but the runtime does
 * not consume it yet. Only meaningful on degraded routes — real routes
 * may legitimately answer `applied:false` with `restart_required:true`,
 * so this never counts as a degraded marker for the real-route check.
 */
function notAppliedMarker(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  return data.applied === false ? 'applied:false' : undefined;
}

/**
 * A real route refusing because the route itself is degraded by
 * default (opt-in off, no market/index, no executor, disabled in the
 * default deployment) is an inflated `real` label. That must FAIL,
 * never count as an acceptable rejection — this is the regression
 * guard for the 2026-12-13 reclassification (market x2,
 * plugin-sources list, agent-configs x6, updates apply x2, restart).
 * State/config-dependent refusals (unknown entity, invalid input,
 * already-initialized, a provider type with no embedding dimension,
 * a bot that cannot be stopped while others can start) do not match
 * and stay acceptable where the branches below allow them.
 */
const DEGRADED_BY_DEFAULT = /opt-in off|disabled \(opt-in|is disabled \(|no compatible .*market|no subagent executor|has no executor|no .*market\/index|never be fetched/i;
function degradedByDefaultRefusal(res, message) {
  const data = res.data?.data;
  if (data && typeof data === 'object' && !Array.isArray(data) && data.degraded === true) {
    return 'degraded:true in error data';
  }
  return DEGRADED_BY_DEFAULT.test(message) ? 'degraded-by-default wording' : undefined;
}

// --- harness ----------------------------------------------------------------
const failures = [];
const warnings = [];
const results = [];
const acceptable = [];
const fixtureResults = [];
function fail(key, category, detail, httpStatus) {
  failures.push({ key, category, detail, httpStatus });
}
function expect(cond, message) {
  if (!cond) throw new Error(message);
}

let server;
let storage;
let mcpManager;
let tmpRoot;
let base;
let adminToken;
let routeByKey = new Map();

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

/**
 * Call a registered route by template path, applying the confirmation
 * nonce chain when the registry says the route requires it.
 */
async function callRoute(method, templatePath, concrete, { json, raw, contentType, token = adminToken } = {}) {
  const route = routeByKey.get(`${method} ${templatePath}`);
  const barePath = concrete.split('?')[0];
  let confirmation;
  if (route?.confirmation) {
    const payload = raw !== undefined
      ? {
        __v1Transport: 'multipart',
        contentType,
        size: raw.length,
        sha256: crypto.createHash('sha256').update(raw).digest('hex'),
      }
      : (json ?? {});
    confirmation = await issueConfirmation(method, barePath, payload);
  }
  return rawRequest(method, concrete, { token, confirmation, json, raw, contentType });
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Client frames must be masked (RFC 6455 §5.3); the server parser enforces it. */
function maskedPingFrame(payload) {
  const data = Buffer.from(payload);
  const mask = crypto.randomBytes(4);
  const masked = Buffer.from(data.map((byte, i) => byte ^ mask[i % 4]));
  return Buffer.concat([Buffer.from([0x89, 0x80 | data.length]), mask, masked]);
}

/** Parse one server frame; undefined while the buffer is incomplete. */
function parseServerFrame(buffer) {
  if (buffer.length < 2) return undefined;
  const opcode = buffer[0] & 0x0f;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < offset + 2) return undefined;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < offset + 8) return undefined;
    length = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }
  if (buffer[1] & 0x80) offset += 4; // server frames are unmasked; tolerate anyway
  if (buffer.length < offset + length) return undefined;
  return { opcode, payload: buffer.subarray(offset, offset + length), consumed: offset + length };
}

/**
 * One WebSocket upgrade attempt. A 101 is not taken on faith: the
 * `sec-websocket-accept` value is recomputed from the offered key, the
 * selected subprotocol is reported, and a masked ping must come back as
 * a pong echoing the payload before the socket is dropped. Non-101
 * answers are read as ordinary (envelope) HTTP responses.
 */
function wsUpgrade(pathname, { token, subprotocol } = {}) {
  return new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const request = http.request({
      host: '127.0.0.1',
      port: server.port,
      path: pathname,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': key,
        'sec-websocket-version': '13',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(subprotocol ? { 'sec-websocket-protocol': subprotocol } : {}),
      },
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => finish({ status: res.statusCode ?? 0, text: body }));
    });
    request.setTimeout(opt.timeoutMs, () => {
      request.destroy();
      finish({ status: 0, text: 'ws upgrade timeout' });
    });
    request.on('upgrade', (res, socket, head) => {
      const acceptOk = res.headers['sec-websocket-accept'] === expectedAccept;
      const protocol = res.headers['sec-websocket-protocol'];
      let buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
      const timer = setTimeout(() => {
        socket.destroy();
        finish({ status: 101, text: '', acceptOk, protocol, pong: false });
      }, opt.timeoutMs);
      const done = (pong) => {
        clearTimeout(timer);
        socket.destroy();
        finish({ status: 101, text: '', acceptOk, protocol, pong });
      };
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          const frame = parseServerFrame(buffer);
          if (!frame) return;
          buffer = buffer.subarray(frame.consumed);
          if (frame.opcode === 0x0a) return done(frame.payload.toString() === 'acceptance');
          if (frame.opcode === 0x08) return done(false);
        }
      });
      socket.on('error', () => done(false));
      socket.on('close', () => done(false));
      socket.write(maskedPingFrame('acceptance'));
    });
    request.on('error', (error) => finish({ status: 0, text: String(error?.message ?? error) }));
    request.end();
  });
}

/**
 * SSE routes: open the stream, read until the first frame (or the
 * heartbeat comment), then disconnect. A non-stream answer (explicit
 * 4xx/5xx envelope) is read to completion like a normal JSON response.
 * Without this the long-lived logs/live stream just times out.
 */
async function sseRequest(route, pathname, { json, token } = {}) {
  const headers = { accept: 'text/event-stream' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (route.confirmation) {
    headers['x-admin-confirmation'] = await issueConfirmation(
      route.method, pathname.split('?')[0], json ?? {});
  }
  let body;
  if (route.method !== 'GET') {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(json ?? {});
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opt.timeoutMs);
  try {
    const res = await fetch(`${base}${pathname}`, {
      method: route.method, headers, body,
      signal: controller.signal, redirect: 'manual',
    });
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream') || !res.body) {
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch { data = undefined; }
      return { status: res.status, data, text, contentType };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      while (!text.includes('\n\n')) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        if (text.length > 65536) break;
      }
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
    return { status: res.status, data: undefined, text, contentType, sseFrame: text.includes('\n\n') };
  } finally {
    clearTimeout(timer);
  }
}

// --- classification ---------------------------------------------------------
// Real collection reads that legitimately need a query parameter; every
// other real GET without path params must succeed (anti-fake-green).
const QUERY_REQUIRED_READS = new Set([
  'GET /api/v1/file',
  'GET /api/v1/files/content',
  'GET /api/v1/provider-sources/models',
  'GET /api/v1/providers/embedding-dimension',
  'GET /api/v1/skills/archive',
  'GET /api/v1/skills/files',
  'GET /api/v1/skills/file',
  ...PLUGIN_QUERY_READS,
]);

function classify(route, res) {
  const key = `${route.method} ${route.path}`;
  const isWrite = route.risk !== 'read';
  const isStream = route.transport === 'sse' || route.transport === 'ws';
  const message = typeof res.data?.message === 'string' ? res.data.message : '';
  const marker = degradedMarker(res.data?.data);
  const notApplied = notAppliedMarker(res.data?.data);
  const binarySuccess = route.transport === 'binary' && res.status < 400;
  const sseSuccess = route.transport === 'sse' && res.status < 400
    && res.contentType.includes('text/event-stream') && res.sseFrame === true;
  const explicitMessage = message.length >= 3 && !/^(error|failed|invalid)$/i.test(message.trim());

  if (!binarySuccess && !sseSuccess && res.status !== 101) {
    const problem = envelopeProblem(res.data);
    if (problem) {
      return { outcome: 'fail', category: 'envelope', detail: `${problem}; HTTP ${res.status}; body=${res.text.slice(0, 160)}` };
    }
  }
  if (res.status === 404 && message === 'route not found') {
    return { outcome: 'fail', category: 'unregistered-404', detail: 'registered route dispatched to 404 route-not-found' };
  }
  if (res.status === 401) {
    return { outcome: 'fail', category: 'unauthorized-401', detail: `401 ${JSON.stringify(message)}` };
  }
  if (res.status === 403) {
    // Plugin-view assets are public + HMAC-token by design (the token in
    // the path is the credential); a forged token must be refused.
    if (route.auth === 'public' && route.path.includes('/_t/{token}/') && explicitMessage) {
      return {
        outcome: 'acceptable',
        category: 'public-token-rejected',
        detail: `HTTP 403 ${JSON.stringify(message)} (public HMAC asset token refused, by design)`,
      };
    }
    return { outcome: 'fail', category: 'forbidden-403', detail: `403 ${JSON.stringify(message)} for bootstrap admin` };
  }
  if (res.status >= 500) {
    const explicitDegraded = route.status !== 'real' && res.status === 501
      && (res.data?.status === 'error' || marker !== undefined);
    if (!explicitDegraded) {
      return { outcome: 'fail', category: 'server-5xx', detail: `HTTP ${res.status} ${JSON.stringify(message)}` };
    }
    // fall through to the degraded branch for envelope accounting
  }

  if (route.status === 'real') {
    if (res.status < 400) {
      if (route.transport === 'ws') {
        // A real ws route passes only on a verified upgrade (accept
        // value + echoed auth subprotocol + pong echo + refused
        // anonymous/query-token upgrades, see crawlRoute); a bare 101
        // or a plain-HTTP 2xx is not proof the channel works.
        if (res.status === 101 && res.wsVerified) {
          return { outcome: 'pass', category: 'real-ws-upgrade' };
        }
        return {
          outcome: 'fail', category: 'real-ws-unverified',
          detail: `real ws route -> HTTP ${res.status}: ${res.wsDetail || 'upgrade not verified'}`,
        };
      }
      if (sseSuccess) return { outcome: 'pass', category: 'real-sse-stream' };
      if (route.transport === 'sse') {
        return { outcome: 'fail', category: 'real-sse-no-frame', detail: `real SSE route -> HTTP ${res.status} ${res.contentType} without a first frame` };
      }
      if (!binarySuccess && res.data?.status !== 'ok') {
        return { outcome: 'fail', category: 'real-not-ok', detail: `real route -> HTTP ${res.status} without ok envelope` };
      }
      if (marker !== undefined) {
        return { outcome: 'fail', category: 'real-degraded-marker', detail: `real route -> HTTP ${res.status} with degraded marker (${marker})` };
      }
      return { outcome: 'pass', category: 'real-success' };
    }
    const collectionRead = route.method === 'GET' && !route.path.includes('{')
      && !QUERY_REQUIRED_READS.has(key);
    if (collectionRead) {
      return { outcome: 'fail', category: 'real-collection-read', detail: `real collection read -> HTTP ${res.status} ${JSON.stringify(message)}` };
    }
    // An inflated `real` label refusing as degraded-by-default is a
    // failure, not an acceptable rejection (see degradedByDefaultRefusal).
    const inflated = degradedByDefaultRefusal(res, message);
    if (inflated) {
      return {
        outcome: 'fail', category: 'real-degraded-refusal',
        detail: `real route -> HTTP ${res.status} ${JSON.stringify(message)} (${inflated}); `
          + 'relabel degraded or implement it — acceptable must not mask this',
      };
    }
    // Acceptable refusals must carry the error envelope; an ok
    // envelope with an error HTTP status is a shape failure.
    const errorEnvelope = res.data?.status === 'error';
    if ((res.status === 400 || res.status === 422) && explicitMessage && errorEnvelope) {
      return { outcome: 'acceptable', category: 'validation-rejected', detail: `HTTP ${res.status} ${JSON.stringify(message)}` };
    }
    // Entity-level 404 for a synthetic id; "'<name>' is not available"
    // is the MCP manager's wording for an unknown server (subsystem
    // unavailability is 409 in this API, never a bare 404).
    if (res.status === 404 && errorEnvelope
      && /not found|unknown|'[^']+' is not available/i.test(message)) {
      return { outcome: 'acceptable', category: 'entity-404', detail: `HTTP 404 ${JSON.stringify(message)}` };
    }
    if (res.status === 409 && explicitMessage && errorEnvelope) {
      return { outcome: 'acceptable', category: 'conflict-explicit', detail: `HTTP 409 ${JSON.stringify(message)}` };
    }
    return {
      outcome: 'fail',
      category: isWrite ? 'real-write-error' : 'real-read-error',
      detail: `real route -> HTTP ${res.status} ${JSON.stringify(message)}`,
    };
  }

  // degraded / unsupported
  if (isWrite || isStream) {
    if (res.status < 400) {
      // Opt-in execution routes (updates apply, system restart) are
      // degraded because they refuse by default; under explicit
      // opt-in a 2xx that proves execution (degraded:false +
      // opt_in.enabled:true + restarting/task receipt) is a real
      // execution, counted separately — never as real success and
      // never as an acceptable rejection.
      const data = res.data?.data;
      const optInExecuted = data && typeof data === 'object' && !Array.isArray(data)
        && data.degraded === false && data.opt_in?.enabled === true
        && (data.restarting === true
          || (typeof data.task_id === 'string' && data.status === 'running'));
      if (!sseSuccess && optInExecuted && res.data?.status === 'ok') {
        return { outcome: 'pass', category: 'degraded-opt-in-executed' };
      }
      // Persisted-but-not-consumed writes are honest only when the
      // payload declares it *with a reason* (degraded_reason or an
      // explanatory message); a bare marker or undeclared 2xx is
      // still fake success.
      const declared = marker ?? notApplied;
      const reason = typeof data?.degraded_reason === 'string' && data.degraded_reason.length >= 8
        ? data.degraded_reason
        : (explicitMessage ? message : undefined);
      if (!sseSuccess && declared !== undefined && reason !== undefined
        && res.data?.status === 'ok') {
        return {
          outcome: 'acceptable',
          category: 'degraded-persisted-not-applied',
          detail: `HTTP ${res.status} with declared marker (${declared}): ${reason}`,
        };
      }
      return { outcome: 'fail', category: 'degraded-fake-success', detail: `${route.status} ${route.risk} route -> HTTP ${res.status} without degraded/applied:false marker (fake success)` };
    }
    if (res.status === 409 || res.status === 501) {
      if (res.data?.status === 'error') return { outcome: 'pass', category: 'degraded-explicit' };
      if (marker !== undefined) {
        // Explicit refusal, but wrapped in an ok envelope instead of the
        // error envelope. Counted + warned, not red: HTTP status and
        // payload both say "not supported".
        return { outcome: 'acceptable', category: 'degraded-explicit-nonstandard-envelope', detail: `HTTP ${res.status} ok-envelope with marker (${marker})` };
      }
      return { outcome: 'fail', category: 'degraded-write-envelope', detail: `${route.status} write -> HTTP ${res.status} without error envelope or degraded marker` };
    }
    // Parameter/entity validation runs before the explicit refusal in
    // several domains; an explained 400/404/422 is an honest rejection,
    // listed per route like every other acceptable verdict.
    if ((res.status === 400 || res.status === 404 || res.status === 422)
      && res.data?.status === 'error' && explicitMessage) {
      return {
        outcome: 'acceptable',
        category: 'degraded-write-validation-rejected',
        detail: `HTTP ${res.status} ${JSON.stringify(message)}`,
      };
    }
    return { outcome: 'fail', category: 'degraded-write-status', detail: `${route.status} write -> HTTP ${res.status} ${JSON.stringify(message)}, expected 409/501 explicit error` };
  }
  // Degraded read: shape-correct empty state, or an explicit explained
  // error (404/409/501, e.g. "no skills subsystem") — never a bare
  // error page and never a fake 200 payload.
  if (res.status !== 200) {
    if ((res.status === 400 || res.status === 404 || res.status === 409 || res.status === 501)
      && res.data?.status === 'error' && explicitMessage) {
      return {
        outcome: 'acceptable',
        category: 'degraded-read-explicit-error',
        detail: `HTTP ${res.status} ${JSON.stringify(message)}`,
      };
    }
    return { outcome: 'fail', category: 'degraded-read-error', detail: `degraded read -> HTTP ${res.status} ${JSON.stringify(message)}, expected 200 empty state or explicit error` };
  }
  if (!binarySuccess && res.data?.status !== 'ok') {
    return { outcome: 'fail', category: 'degraded-read-not-ok', detail: 'degraded read -> 200 without ok envelope' };
  }
  return { outcome: 'pass', category: 'degraded-empty-state' };
}

async function crawlRoute(route) {
  const key = `${route.method} ${route.path}`;
  const pathname = concretePath(route);
  const token = route.auth === 'public' ? undefined : adminToken;
  let res;
  try {
    if (route.transport === 'ws' && route.status === 'real' && token) {
      // Browser path: authenticate via the mohobot.bearer.<token>
      // subprotocol (never a query token), verify the 101 handshake
      // and ping/pong, and prove anonymous and query-token upgrades
      // are refused before any handler runs.
      const offered = `mohobot.bearer.${token}`;
      const upgrade = await wsUpgrade(pathname, { subprotocol: offered });
      const problems = [];
      if (upgrade.status !== 101) problems.push(`upgrade -> HTTP ${upgrade.status}`);
      if (!upgrade.acceptOk) problems.push('sec-websocket-accept mismatch');
      if (upgrade.protocol !== offered) problems.push('auth subprotocol not echoed');
      if (!upgrade.pong) problems.push('masked ping not answered with pong echo');
      if (route.auth === 'session') {
        const anon = await wsUpgrade(pathname);
        if (anon.status !== 401) problems.push(`anonymous upgrade -> HTTP ${anon.status}, expected 401`);
        const separator = pathname.includes('?') ? '&' : '?';
        const queryToken = await wsUpgrade(
          `${pathname}${separator}token=${encodeURIComponent(token)}`);
        if (queryToken.status !== 401) {
          problems.push(`query-token upgrade -> HTTP ${queryToken.status}, expected 401`);
        }
      }
      res = {
        status: upgrade.status, data: undefined, text: upgrade.text,
        contentType: 'application/json',
        wsVerified: problems.length === 0, wsDetail: problems.join('; '),
      };
    } else if (route.transport === 'ws') {
      // Degraded ws: authenticated upgrade must be refused
      // with the explicit 501 envelope, never a fake 101.
      const upgrade = await wsUpgrade(pathname, { token });
      let data;
      try { data = JSON.parse(upgrade.text); } catch { data = undefined; }
      res = { status: upgrade.status, data, text: upgrade.text, contentType: 'application/json' };
    } else if (route.transport === 'sse') {
      res = await sseRequest(route, pathname, {
        json: route.method === 'GET' ? undefined : jsonBodyFor(route), token,
      });
    } else if (route.transport === 'multipart') {
      const { raw, contentType } = multipartFor(route);
      res = await callRoute(route.method, route.path, pathname, { raw, contentType, token });
    } else if (route.method === 'GET') {
      res = await rawRequest('GET', pathname, { token });
    } else {
      res = await callRoute(route.method, route.path, pathname, { json: jsonBodyFor(route), token });
    }
  } catch (error) {
    const category = String(error?.message ?? error).includes('confirmation issue')
      ? 'confirmation-issue'
      : 'network/timeout';
    fail(key, category, String(error?.message ?? error));
    results.push({ key, status: route.status, httpStatus: 0, outcome: 'fail', category });
    return;
  }

  const verdict = classify(route, res);
  if (verdict.outcome === 'fail') {
    fail(key, verdict.category, verdict.detail, res.status);
  } else if (verdict.outcome === 'acceptable') {
    acceptable.push({ key, category: verdict.category, detail: verdict.detail, httpStatus: res.status });
    if (verdict.category === 'degraded-explicit-nonstandard-envelope') {
      warnings.push(`${key}: explicit ${res.status} refusal wrapped in ok envelope instead of error envelope`);
    }
  }
  results.push({ key, status: route.status, httpStatus: res.status, outcome: verdict.outcome, category: verdict.category });
  if (opt.verbose) {
    const mark = verdict.outcome === 'pass' ? 'ok  ' : verdict.outcome === 'acceptable' ? 'acc ' : 'FAIL';
    console.log(`${mark} ${key} [${route.status}/${route.transport}/${route.risk}] -> ${res.status} (${verdict.category})`);
  }
}

// --- fixtures ---------------------------------------------------------------
async function fixture(name, run) {
  try {
    const detail = await run();
    fixtureResults.push({ name, ok: true, detail: detail ?? '' });
    if (opt.verbose) console.log(`fixture ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    const detail = String(error?.message ?? error);
    fixtureResults.push({ name, ok: false, detail });
    fail(`fixture:${name}`, 'fixture', detail);
    if (opt.verbose) console.log(`fixture FAIL ${name} — ${detail}`);
  }
}

function dataOf(res) {
  return res.data?.data ?? {};
}

async function runFixtures(restarts) {
  // 1. First-run setup on the fresh root, then bootstrap admin session.
  await fixture('auth setup + bootstrap session', async () => {
    const before = await rawRequest('GET', '/api/v1/auth/setup-status');
    expect(before.status === 200 && dataOf(before).initialized === false,
      `setup-status before -> ${before.status} ${before.text.slice(0, 160)}`);
    const setup = await rawRequest('POST', '/api/v1/auth/setup', {
      json: { username: ACCEPTANCE_USER, password: ACCEPTANCE_PASSWORD, confirm_password: ACCEPTANCE_PASSWORD },
    });
    expect(setup.status === 201, `setup -> HTTP ${setup.status} ${setup.text.slice(0, 160)}`);
    const masterToken = dataOf(setup).masterToken;
    expect(typeof masterToken === 'string' && masterToken.length > 0, 'setup did not return masterToken');
    const after = await rawRequest('GET', '/api/v1/auth/setup-status');
    expect(dataOf(after).initialized === true && dataOf(after).users >= 1,
      `setup-status after -> ${after.text.slice(0, 160)}`);
    const repeat = await rawRequest('POST', '/api/v1/auth/setup', {
      json: { username: 'mallory', password: 'another-password-1' },
    });
    expect(repeat.status === 409, `repeat setup -> HTTP ${repeat.status}, expected explicit 409`);
    const boot = await fetch(`${base}/api/auth/bootstrap/session`, {
      method: 'POST',
      headers: { 'x-admin-token': masterToken },
      signal: AbortSignal.timeout(opt.timeoutMs),
    });
    const bootBody = await boot.json().catch(() => ({}));
    expect(boot.status === 201 && typeof bootBody.token === 'string',
      `bootstrap session -> HTTP ${boot.status}`);
    adminToken = bootBody.token;
    return 'setup 201, repeat 409, bootstrap session issued';
  });
  if (!adminToken) return; // remaining fixtures need the admin session

  // 2. Login issues a real session; logout really revokes it.
  await fixture('auth login + logout revocation', async () => {
    const wrong = await rawRequest('POST', '/api/v1/auth/login', {
      json: { username: ACCEPTANCE_USER, password: 'wrong-password-1' },
    });
    expect(wrong.status === 401, `wrong-password login -> HTTP ${wrong.status}, expected 401`);
    const login = await rawRequest('POST', '/api/v1/auth/login', {
      json: { username: ACCEPTANCE_USER, password: ACCEPTANCE_PASSWORD },
    });
    expect(login.status === 201 && typeof dataOf(login).token === 'string',
      `login -> HTTP ${login.status} ${login.text.slice(0, 160)}`);
    const userToken = dataOf(login).token;
    const me = await rawRequest('GET', '/api/v1/auth/me', { token: userToken });
    expect(me.status === 200 && dataOf(me).username === ACCEPTANCE_USER,
      `me -> HTTP ${me.status} ${me.text.slice(0, 160)}`);
    const logout = await rawRequest('POST', '/api/v1/auth/logout', { token: userToken, json: {} });
    expect(logout.status === 200, `logout -> HTTP ${logout.status}`);
    const after = await rawRequest('GET', '/api/v1/auth/me', { token: userToken });
    expect(after.status === 401, `me after logout -> HTTP ${after.status}, session not revoked`);
    return 'wrong password 401, login 201, logout revokes session (me 401)';
  });

  // 3. Persona create + update + readback.
  await fixture('personas create/update', async () => {
    const created = await callRoute('POST', '/api/v1/personas', '/api/v1/personas', {
      json: { persona_id: fx.persona, name: fx.persona, system_prompt: PERSONA_PROMPT },
    });
    expect(created.status < 300, `create persona -> HTTP ${created.status} ${created.text.slice(0, 160)}`);
    const updated = await callRoute('PUT', '/api/v1/personas/by-id', '/api/v1/personas/by-id', {
      json: { persona_id: fx.persona, system_prompt: `${PERSONA_PROMPT} Updated.` },
    });
    expect(updated.status === 200, `update persona -> HTTP ${updated.status} ${updated.text.slice(0, 160)}`);
    const back = await rawRequest('GET', `/api/v1/personas/by-id?persona_id=${fx.persona}`, { token: adminToken });
    expect(back.status === 200 && JSON.stringify(dataOf(back)).includes('Updated.'),
      `persona readback -> HTTP ${back.status} ${back.text.slice(0, 160)}`);
    return fx.persona;
  });

  // 4. Persona folder create.
  await fixture('persona-folders create', async () => {
    const created = await callRoute('POST', '/api/v1/persona-folders', '/api/v1/persona-folders', {
      json: { name: 'acceptance-folder' },
    });
    expect(created.status < 300, `create folder -> HTTP ${created.status} ${created.text.slice(0, 160)}`);
    const data = dataOf(created);
    fx.folder = data.folder?.folder_id ?? data.folder_id ?? data.id ?? null;
    expect(typeof fx.folder === 'string' && fx.folder, `folder id missing in ${created.text.slice(0, 160)}`);
    return fx.folder;
  });

  // 5. Provider source create with env-placeholder key (never plaintext).
  await fixture('provider-sources create (env placeholder key)', async () => {
    const created = await callRoute('POST', '/api/v1/provider-sources', '/api/v1/provider-sources', {
      json: { config: sourceConfig(fx.source) },
    });
    expect(created.status < 300, `create source -> HTTP ${created.status} ${created.text.slice(0, 200)}`);
    expect(!created.text.includes(ACCEPTANCE_KEY_VALUE), 'source response leaks the env key value');
    const back = await rawRequest('GET', `/api/v1/provider-sources/by-id?source_id=${fx.source}`, { token: adminToken });
    expect(back.status === 200, `source readback -> HTTP ${back.status}`);
    expect(!back.text.includes(ACCEPTANCE_KEY_VALUE), 'source readback leaks the env key value');
    return fx.source;
  });

  // 6. Provider create under the fixture source.
  await fixture('providers create', async () => {
    const created = await callRoute('POST', '/api/v1/providers', '/api/v1/providers', {
      json: { config: providerConfig(fx.provider, 'acceptance-model') },
    });
    expect(created.status < 300, `create provider -> HTTP ${created.status} ${created.text.slice(0, 200)}`);
    const back = await rawRequest('GET',
      `/api/v1/providers/by-id?provider_id=${encodeURIComponent(fx.provider)}`, { token: adminToken });
    expect(back.status === 200 && JSON.stringify(dataOf(back)).includes('acceptance-model'),
      `provider readback -> HTTP ${back.status} ${back.text.slice(0, 160)}`);
    return fx.provider;
  });

  // 7. Config profile create + readback.
  await fixture('config-profiles create', async () => {
    const created = await callRoute('POST', '/api/v1/config-profiles', '/api/v1/config-profiles', {
      json: { name: 'acceptance-profile' },
    });
    expect(created.status < 300, `create profile -> HTTP ${created.status} ${created.text.slice(0, 160)}`);
    const data = dataOf(created);
    fx.profile = data.conf_id ?? data.id ?? data.profile?.id ?? null;
    expect(typeof fx.profile === 'string' && fx.profile, `profile id missing in ${created.text.slice(0, 160)}`);
    const back = await rawRequest('GET', `/api/v1/config-profiles/${encodeURIComponent(fx.profile)}`, { token: adminToken });
    expect(back.status === 200, `profile readback -> HTTP ${back.status}`);
    return fx.profile;
  });

  // 8. Single file upload + content round-trip.
  await fixture('files single upload', async () => {
    const { raw, contentType } = multipartBody([
      { name: 'file', filename: 'acceptance-fixture.txt', contentType: 'text/plain', data: 'acceptance-file-bytes' },
    ]);
    const uploaded = await callRoute('POST', '/api/v1/files', '/api/v1/files', { raw, contentType });
    expect(uploaded.status < 300, `upload -> HTTP ${uploaded.status} ${uploaded.text.slice(0, 160)}`);
    const data = dataOf(uploaded);
    fx.attachment = data.attachment_id ?? null;
    fx.storedFilename = data.stored_filename ?? data.filename ?? null;
    expect(fx.attachment && fx.storedFilename, `upload ids missing in ${uploaded.text.slice(0, 160)}`);
    const content = await rawRequest('GET',
      `/api/v1/files/${encodeURIComponent(fx.attachment)}/content`, { token: adminToken });
    expect(content.status === 200 && content.text === 'acceptance-file-bytes',
      `content round-trip -> HTTP ${content.status} ${content.text.slice(0, 80)}`);
    return fx.attachment;
  });

  // 9. Chunked upload round-trip; also prepare crawl upload sessions.
  await fixture('files chunked upload', async () => {
    const payload = '0123456789abcdefghij'.repeat(3) + 'wxyz'; // 64 bytes
    const init = await callRoute('POST', '/api/v1/files/upload/init', '/api/v1/files/upload/init', {
      json: { filename: 'acceptance-chunked.txt', total_size: payload.length, content_type: 'text/plain' },
    });
    expect(init.status === 200, `chunk init -> HTTP ${init.status} ${init.text.slice(0, 160)}`);
    const uploadId = dataOf(init).upload_id;
    const chunkSize = dataOf(init).chunk_size;
    expect(uploadId && Number.isSafeInteger(chunkSize) && chunkSize > 0,
      `chunk init shape ${init.text.slice(0, 160)}`);
    fx.chunkSize = chunkSize;
    for (let offset = 0, index = 0; offset < payload.length; offset += chunkSize, index += 1) {
      const { raw, contentType } = multipartBody([
        { name: 'upload_id', value: uploadId },
        { name: 'chunk_index', value: String(index) },
        { name: 'chunk', filename: 'chunk', data: payload.slice(offset, offset + chunkSize) },
      ]);
      const chunk = await callRoute('POST', '/api/v1/files/upload/chunk', '/api/v1/files/upload/chunk', { raw, contentType });
      expect(chunk.status === 200, `chunk ${index} -> HTTP ${chunk.status} ${chunk.text.slice(0, 120)}`);
    }
    const status = await callRoute('POST', '/api/v1/files/upload/status', '/api/v1/files/upload/status', {
      json: { upload_id: uploadId },
    });
    expect(status.status === 200, `chunk status -> HTTP ${status.status}`);
    const complete = await callRoute('POST', '/api/v1/files/upload/complete', '/api/v1/files/upload/complete', {
      json: { upload_id: uploadId },
    });
    expect(complete.status === 200 && dataOf(complete).attachment_id,
      `chunk complete -> HTTP ${complete.status} ${complete.text.slice(0, 160)}`);
    const content = await rawRequest('GET',
      `/api/v1/files/${encodeURIComponent(dataOf(complete).attachment_id)}/content`, { token: adminToken });
    expect(content.text === payload, 'chunked content mismatch');
    // Sessions the crawl phase completes / aborts.
    for (const [slot, filename, total] of [
      ['uploadA', 'acceptance-crawl-a.txt', fx.chunkPayload.length],
      ['uploadB', 'acceptance-crawl-b.txt', 4],
    ]) {
      const session = await callRoute('POST', '/api/v1/files/upload/init', '/api/v1/files/upload/init', {
        json: { filename, total_size: total, content_type: 'text/plain' },
      });
      expect(session.status === 200 && dataOf(session).upload_id,
        `crawl session ${slot} init -> HTTP ${session.status}`);
      fx[slot] = dataOf(session).upload_id;
    }
    return 'init/chunk/status/complete round-trip';
  });

  // 10. Bots enabled success direction (enable a running bot is a real
  // no-op success; disable is the explicit-409 degraded direction the
  // crawl asserts).
  await fixture('bots enabled', async () => {
    const res = await callRoute('PATCH', '/api/v1/bots/enabled', '/api/v1/bots/enabled', {
      json: { bot_id: 'main', enabled: true },
    });
    expect(res.status === 200 && dataOf(res).enabled === true,
      `bots enabled -> HTTP ${res.status} ${res.text.slice(0, 160)}`);
    return 'enable running bot -> 200';
  });

  // 11. Bot restart through the injected control facade.
  await fixture('bots restart (facade)', async () => {
    const res = await callRoute('POST', '/api/v1/bots/{bot_id}/restart', '/api/v1/bots/main/restart', { json: {} });
    expect(res.status === 200 && dataOf(res).restarted === true,
      `restart -> HTTP ${res.status} ${res.text.slice(0, 160)}`);
    expect(restarts.includes('main'), 'bot-control facade restart was not called');
    return 'restarted via facade';
  });

  // 12. Stats storage cleanup really deletes allowlisted cache files.
  await fixture('stats storage cleanup', async () => {
    const cacheDir = path.join(tmpRoot, 'data', 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    const victim = path.join(cacheDir, 'acceptance-cleanup.tmp');
    await fsp.writeFile(victim, 'x'.repeat(64));
    const res = await callRoute('POST', '/api/v1/stats/storage/cleanup', '/api/v1/stats/storage/cleanup', {
      json: { target: 'cache' },
    });
    expect(res.status === 200, `cleanup -> HTTP ${res.status} ${res.text.slice(0, 160)}`);
    expect((dataOf(res).removed_bytes ?? 0) >= 64,
      `cleanup removed_bytes=${dataOf(res).removed_bytes}, expected >= 64`);
    expect(!fs.existsSync(victim), 'cleanup left the cache file on disk');
    return `removed_bytes=${dataOf(res).removed_bytes}`;
  });

  // 13. API key create + revoke; revoked key stops authenticating. A
  // second key is left for the crawl revoke/delete routes.
  await fixture('api-keys create+revoke', async () => {
    const created = await callRoute('POST', '/api/v1/api-keys', '/api/v1/api-keys', {
      json: { name: 'acceptance-fixture-key', scopes: ['chat'] },
    });
    expect(created.status === 201 && dataOf(created).key_id && dataOf(created).api_key,
      `create api key -> HTTP ${created.status} ${created.text.slice(0, 160)}`);
    const { key_id: keyId, api_key: apiKey } = dataOf(created);
    const list = await rawRequest('GET', '/api/v1/api-keys', { token: adminToken });
    expect(list.status === 200 && !list.text.includes(apiKey), 'api key list leaks plaintext key');
    const revoked = await callRoute('POST', '/api/v1/api-keys/{key_id}/revoke',
      `/api/v1/api-keys/${encodeURIComponent(keyId)}/revoke`, { json: {} });
    expect(revoked.status === 200 && dataOf(revoked).revoked === true,
      `revoke -> HTTP ${revoked.status} ${revoked.text.slice(0, 160)}`);
    const after = await rawRequest('GET', '/api/v1/auth/me', { token: apiKey });
    expect(after.status === 401, `revoked key auth -> HTTP ${after.status}, expected 401`);
    const crawlKey = await callRoute('POST', '/api/v1/api-keys', '/api/v1/api-keys', {
      json: { name: 'acceptance-crawl-target', scopes: ['chat'] },
    });
    expect(crawlKey.status === 201 && dataOf(crawlKey).key_id, 'crawl api key create failed');
    fx.crawlKeyId = dataOf(crawlKey).key_id;
    return 'create 201, list masked, revoke kills auth';
  });

  // 14. Knowledge-base create: success when wired real, explicit refusal
  // while degraded — never fake success either way.
  await fixture('knowledge-base create', async () => {
    const route = routeByKey.get('POST /api/v1/knowledge-bases');
    const res = await callRoute('POST', '/api/v1/knowledge-bases', '/api/v1/knowledge-bases', {
      json: { kb_name: 'acceptance-kb', description: 'acceptance fixture', embedding_provider_id: fx.provider },
    });
    if (route?.status === 'real') {
      expect(res.status < 300, `kb create (real) -> HTTP ${res.status} ${res.text.slice(0, 160)}`);
      fx.kbId = dataOf(res).kb_id ?? dataOf(res).id ?? null;
      return `real create -> HTTP ${res.status}`;
    }
    expect(res.status === 409 || res.status === 501,
      `kb create (${route?.status}) -> HTTP ${res.status}, expected explicit 409/501`);
    return `${route?.status} explicit refusal HTTP ${res.status}`;
  });

  // 15. Chat session create (GET /chat/sessions/new in AstrBot shape).
  await fixture('chat session create', async () => {
    const route = routeByKey.get('GET /api/v1/chat/sessions/new');
    const res = await rawRequest('GET', '/api/v1/chat/sessions/new', { token: adminToken });
    if (route?.status === 'real') {
      expect(res.status < 300 && res.data?.status === 'ok',
        `chat session create (real) -> HTTP ${res.status} ${res.text.slice(0, 160)}`);
      return `real create -> HTTP ${res.status}`;
    }
    expect((res.status === 200 && res.data?.status === 'ok') || res.status === 409 || res.status === 501,
      `chat session create (${route?.status}) -> HTTP ${res.status} ${res.text.slice(0, 160)}`);
    return `${route?.status} empty-state/refusal HTTP ${res.status}`;
  });

  // 16. Logs history/export against the seeded LogBuffer.
  await fixture('logs history/export', async () => {
    const route = routeByKey.get('GET /api/v1/logs/history');
    const history = await rawRequest('GET', '/api/v1/logs/history', { token: adminToken });
    if (route?.status === 'real') {
      expect(history.status === 200 && history.text.includes('acceptance log entry'),
        `logs history -> HTTP ${history.status} ${history.text.slice(0, 160)}`);
      const exported = await rawRequest('GET', '/api/v1/logs/export', { token: adminToken });
      expect(exported.status === 200 && exported.text.includes('acceptance log entry'),
        `logs export -> HTTP ${exported.status}`);
      return 'seeded entry in history + export';
    }
    expect(history.status === 200 || history.status === 409 || history.status === 501,
      `logs history (${route?.status}) -> HTTP ${history.status}`);
    return `${route?.status} HTTP ${history.status}`;
  });

  // 17. Cron job create (misc): a supported payload type is backed by a
  // real future task; an AstrBot prompt payload is refused explicitly.
  await fixture('cron job create', async () => {
    const route = routeByKey.get('POST /api/v1/cron/jobs');
    const runAt = new Date(Date.now() + 3_600_000).toISOString();
    const created = await callRoute('POST', '/api/v1/cron/jobs', '/api/v1/cron/jobs', {
      json: {
        name: 'acceptance-cron', run_once: true, run_at: runAt,
        payload: { type: 'world.tick', botId: 'main' },
      },
    });
    if (route?.status !== 'real') {
      expect(created.status === 409 || created.status === 501,
        `cron create (${route?.status}) -> HTTP ${created.status}, expected explicit 409/501`);
      return `${route?.status} explicit refusal HTTP ${created.status}`;
    }
    expect(created.status === 201 && dataOf(created).id,
      `cron create -> HTTP ${created.status} ${created.text.slice(0, 160)}`);
    expect(dataOf(created).future_task_id,
      `cron job not backed by a future task: ${created.text.slice(0, 160)}`);
    const list = await rawRequest('GET', '/api/v1/cron/jobs', { token: adminToken });
    expect(list.status === 200
      && (dataOf(list).items ?? []).some((j) => j.id === dataOf(created).id),
    `cron list -> HTTP ${list.status} ${list.text.slice(0, 160)}`);
    const prompt = await callRoute('POST', '/api/v1/cron/jobs', '/api/v1/cron/jobs', {
      json: {
        name: 'acceptance-cron-prompt', run_once: true, run_at: runAt,
        payload: { type: 'prompt', botId: 'main' },
      },
    });
    expect(prompt.status === 409,
      `unsupported cron payload -> HTTP ${prompt.status}, expected explicit 409`);
    const removed = await callRoute('DELETE', '/api/v1/cron/jobs/{job_id}',
      `/api/v1/cron/jobs/${encodeURIComponent(dataOf(created).id)}`, { json: {} });
    expect(removed.status === 200, `cron delete -> HTTP ${removed.status}`);
    return 'run_once job + future task, prompt payload 409, delete ok';
  });

  // 18. Plugins list (plugins): real list + failed map, shape-correct
  // even with no plugins installed.
  await fixture('plugins list', async () => {
    const route = routeByKey.get('GET /api/v1/plugins');
    const list = await rawRequest('GET', '/api/v1/plugins', { token: adminToken });
    if (route?.status !== 'real') {
      expect(list.status === 200 || list.status === 409 || list.status === 501,
        `plugins list (${route?.status}) -> HTTP ${list.status}`);
      return `${route?.status} HTTP ${list.status}`;
    }
    expect(list.status === 200 && Array.isArray(dataOf(list)),
      `plugins list -> HTTP ${list.status} ${list.text.slice(0, 160)}`);
    const failed = await rawRequest('GET', '/api/v1/plugins/failed', { token: adminToken });
    expect(failed.status === 200 && dataOf(failed) && typeof dataOf(failed) === 'object',
      `plugins failed -> HTTP ${failed.status} ${failed.text.slice(0, 160)}`);
    const missing = await rawRequest('GET',
      '/api/v1/plugins/by-id?plugin_id=acceptance-nonexistent', { token: adminToken });
    expect(missing.status === 404, `plugins by-id synthetic -> HTTP ${missing.status}, expected entity 404`);
    return `${dataOf(list).length} plugin(s) listed, failed map ok, synthetic id 404`;
  });

  // 19. MCP server create (mcp): persists config (restart required,
  // never spawns), duplicate is 409, and the test probe against an
  // unreachable loopback endpoint fails explicitly instead of fake-ok.
  await fixture('mcp server create + probe failure', async () => {
    const route = routeByKey.get('POST /api/v1/mcp/servers');
    const body = {
      name: 'acceptance-mcp', transport: 'streamable_http',
      url: 'http://127.0.0.1:9/mcp', active: false, timeout: 1,
    };
    const created = await callRoute('POST', '/api/v1/mcp/servers', '/api/v1/mcp/servers', { json: body });
    if (route?.status !== 'real') {
      expect(created.status === 409 || created.status === 501,
        `mcp create (${route?.status}) -> HTTP ${created.status}, expected explicit 409/501`);
      return `${route?.status} explicit refusal HTTP ${created.status}`;
    }
    expect(created.status === 201 && dataOf(created).name === 'acceptance-mcp'
      && dataOf(created).persisted === true && dataOf(created).restart_required === true,
    `mcp create -> HTTP ${created.status} ${created.text.slice(0, 200)}`);
    const list = await rawRequest('GET', '/api/v1/mcp/servers', { token: adminToken });
    expect(list.status === 200 && Array.isArray(dataOf(list))
      && dataOf(list).some((srv) => srv.name === 'acceptance-mcp'),
    `mcp list -> HTTP ${list.status} ${list.text.slice(0, 160)}`);
    const duplicate = await callRoute('POST', '/api/v1/mcp/servers', '/api/v1/mcp/servers', { json: body });
    expect(duplicate.status === 409, `mcp duplicate -> HTTP ${duplicate.status}, expected 409`);
    const probe = await callRoute('POST', '/api/v1/mcp/servers/test', '/api/v1/mcp/servers/test', {
      json: { mcp_server_config: body },
    });
    expect(probe.status === 502 && probe.data?.status === 'error',
      `mcp probe unreachable -> HTTP ${probe.status} ${probe.text.slice(0, 160)}, expected explicit 502`);
    const removed = await callRoute('DELETE', '/api/v1/mcp/servers/by-name',
      '/api/v1/mcp/servers/by-name?server_name=acceptance-mcp', { json: {} });
    expect(removed.status === 200 && dataOf(removed).deleted === true,
      `mcp delete -> HTTP ${removed.status} ${removed.text.slice(0, 160)}`);
    return 'create 201 persisted+restart_required, duplicate 409, probe 502, delete ok';
  });

  // 20. config-routes + t2i are real now: writes apply live
  // (applied:true, config-routes lists the consumed session-policy
  // fields) and read back what they persisted.
  await fixture('config-routes/t2i applied + readback', async () => {
    const put = await callRoute('PUT', '/api/v1/config-routes/{umo}',
      '/api/v1/config-routes/acceptance-umo', { json: { config_id: 'default' } });
    expect(put.status === 200 && dataOf(put).applied === true && dataOf(put).degraded === false
      && Array.isArray(dataOf(put).consumed_fields) && dataOf(put).consumed_fields.length > 0,
    `config-route upsert -> HTTP ${put.status} ${put.text.slice(0, 160)}`);
    const tpl = await callRoute('POST', '/api/v1/t2i/templates', '/api/v1/t2i/templates', {
      json: { name: 'acceptance-fixture-tpl', content: '<p>{{ content }}</p>' },
    });
    expect(tpl.status === 201 && dataOf(tpl).applied === true,
      `t2i create -> HTTP ${tpl.status} ${tpl.text.slice(0, 160)}`);
    const back = await rawRequest('GET', '/api/v1/t2i/templates/acceptance-fixture-tpl',
      { token: adminToken });
    expect(back.status === 200 && dataOf(back).content === '<p>{{ content }}</p>',
      `t2i readback -> HTTP ${back.status} ${back.text.slice(0, 160)}`);
    const removed = await callRoute('DELETE', '/api/v1/t2i/templates/{name}',
      '/api/v1/t2i/templates/acceptance-fixture-tpl', { json: {} });
    expect(removed.status === 200 && dataOf(removed).applied === true && dataOf(removed).deleted === true,
      `t2i delete -> HTTP ${removed.status} ${removed.text.slice(0, 160)}`);
    return 'config-routes applied+consumed_fields, t2i create/readback/delete applied';
  });

  // 21. Skills subsystem (real) + moho C-class facades: upload/list/
  // files/archive/batch partial+all-failed, and the ops/discord-chat-log/
  // guild facades the host wires in production (injected in main()).
  await fixture('skills upload/batch/archive + moho audit/chat-log/guild', async () => {
    const upload = multipartBody([
      { name: 'file', filename: 'SKILL.md', contentType: 'text/markdown', data: skillMd('acceptance-fixture-skill') },
    ]);
    const created = await callRoute('POST', '/api/v1/skills', '/api/v1/skills', upload);
    expect(created.status === 201 && dataOf(created).name === 'acceptance-fixture-skill',
      `skill upload -> HTTP ${created.status} ${created.text.slice(0, 160)}`);
    const list = await rawRequest('GET', '/api/v1/skills', { token: adminToken });
    expect(list.status === 200 && Array.isArray(dataOf(list))
      && dataOf(list).some((skill) => skill.name === 'acceptance-fixture-skill'),
    `skills list -> HTTP ${list.status} ${list.text.slice(0, 160)}`);
    const files = await rawRequest('GET',
      '/api/v1/skills/files?skill_name=acceptance-fixture-skill', { token: adminToken });
    expect(files.status === 200 && dataOf(files).files.some((f) => f.path === 'SKILL.md'),
      `skill files -> HTTP ${files.status} ${files.text.slice(0, 160)}`);
    const file = await rawRequest('GET',
      '/api/v1/skills/file?skill_name=acceptance-fixture-skill&path=SKILL.md', { token: adminToken });
    expect(file.status === 200 && dataOf(file).content.includes('acceptance-fixture-skill'),
      `skill file -> HTTP ${file.status} ${file.text.slice(0, 160)}`);
    const archive = await rawRequest('GET',
      '/api/v1/skills/archive?skill_name=acceptance-fixture-skill', { token: adminToken });
    expect(archive.status === 200 && archive.contentType.includes('application/zip')
      && archive.text.startsWith('PK'),
    `skill archive -> HTTP ${archive.status} ${archive.contentType}`);
    const batch = multipartBody([
      { name: 'files', filename: 'SKILL.md', contentType: 'text/markdown', data: skillMd('acceptance-fixture-batch-skill') },
      { name: 'files', filename: 'acceptance.txt', contentType: 'text/plain', data: 'not a skill pack' },
    ]);
    const batched = await callRoute('POST', '/api/v1/skills/batch', '/api/v1/skills/batch', batch);
    expect(batched.status === 200 && dataOf(batched).installed === 1 && dataOf(batched).failed === 1,
      `skills batch partial -> HTTP ${batched.status} ${batched.text.slice(0, 200)}`);
    const allBad = multipartBody([
      { name: 'files', filename: 'acceptance.txt', contentType: 'text/plain', data: 'not a skill pack' },
    ]);
    const rejected = await callRoute('POST', '/api/v1/skills/batch', '/api/v1/skills/batch', allBad);
    expect(rejected.status === 400 && rejected.data?.status === 'error'
      && typeof rejected.data?.message === 'string' && rejected.data.message.length > 0
      && rejected.data?.data?.failed === 1,
    `skills batch all-failed -> HTTP ${rejected.status} ${rejected.text.slice(0, 200)}`);
    const removed = await callRoute('DELETE', '/api/v1/skills/by-name',
      '/api/v1/skills/by-name?skill_name=acceptance-fixture-skill', { json: {} });
    expect(removed.status === 200 && dataOf(removed).deleted === true,
      `skill delete -> HTTP ${removed.status} ${removed.text.slice(0, 160)}`);

    const audit = await rawRequest('GET', '/api/v1/moho/admin/audit', { token: adminToken });
    expect(audit.status === 200 && Array.isArray(dataOf(audit).audit?.items),
      `moho audit -> HTTP ${audit.status} ${audit.text.slice(0, 160)}`);
    const chatLog = await rawRequest('GET', '/api/v1/moho/ops/discord-chat-log', { token: adminToken });
    expect(chatLog.status === 200 && dataOf(chatLog).messages
      .some((m) => m.summary === 'acceptance discord message'),
    `moho discord-chat-log -> HTTP ${chatLog.status} ${chatLog.text.slice(0, 160)}`);
    const inventory = await rawRequest('GET',
      '/api/v1/moho/guild/inventory?guildId=acceptance-guild', { token: adminToken });
    expect(inventory.status === 200 && dataOf(inventory).inventory?.guildId === 'acceptance-guild'
      && typeof dataOf(inventory).digest === 'string',
    `moho guild inventory -> HTTP ${inventory.status} ${inventory.text.slice(0, 160)}`);
    const plan = await callRoute('POST', '/api/v1/moho/guild/plan', '/api/v1/moho/guild/plan',
      { json: { guildId: 'acceptance-guild' } });
    expect(plan.status === 200 && dataOf(plan).plan?.guildId === 'acceptance-guild',
      `moho guild plan -> HTTP ${plan.status} ${plan.text.slice(0, 160)}`);
    return 'skill upload/list/files/archive/batch partial+all-failed/delete, moho audit/chat-log/guild ok';
  });

  // 22. Moho C-class facades the production host always wires
  // (mcp manager, config-publication adapter + activation-receipt
  // ledger, debug-chat facade; injected in main()) plus the neo
  // payload by-ref read. Without the facades these real routes can
  // only answer the explicit 409 unavailable.
  await fixture('moho mcp/config-publication/debug facades + neo payload', async () => {
    const audit = await rawRequest('GET', '/api/v1/moho/mcp/audit', { token: adminToken });
    expect(audit.status === 200 && Array.isArray(dataOf(audit).entries),
      `moho mcp audit -> HTTP ${audit.status} ${audit.text.slice(0, 160)}`);
    const call = await callRoute('POST', '/api/v1/moho/mcp/call', '/api/v1/moho/mcp/call', {
      json: { server: 'acceptance-nonexistent', tool: 'acceptance' },
    });
    expect(call.status === 404 && /not available/.test(call.data?.message ?? ''),
      `moho mcp call unknown server -> HTTP ${call.status} ${call.text.slice(0, 160)}`);
    const caps = await rawRequest('GET', '/api/v1/moho/debug/chat/capabilities',
      { token: adminToken });
    const capabilities = dataOf(caps).capabilities ?? {};
    expect(caps.status === 200 && capabilities.bots?.[0]?.id === 'main'
      && capabilities.bots[0].available === false
      && capabilities.limits?.maxInputChars > 0,
    `moho debug capabilities -> HTTP ${caps.status} ${caps.text.slice(0, 160)}`);

    // Earlier fixtures (mcp server CRUD) already published global
    // revisions through the config store; publish on top of whatever
    // revision is current instead of assuming a fresh machine.
    const before = await rawRequest('GET', '/api/v1/moho/config/publication',
      { token: adminToken });
    expect(before.status === 200 && dataOf(before).publication?.snapshot,
      `moho config publication -> HTTP ${before.status} ${before.text.slice(0, 160)}`);
    const expectedRevision = dataOf(before).publication.snapshot.state.desiredRevision ?? 0;
    const published = await callRoute('POST', '/api/v1/moho/config/publish',
      '/api/v1/moho/config/publish', {
        json: {
          scope: 'global', expectedRevision,
          payload: { kind: 'acceptance-fixture', note: 'acceptance publish' },
        },
      });
    const publication = dataOf(published).publication ?? {};
    expect(published.status === 200 && publication.ok === true
      && publication.snapshot?.state?.activeRevision === expectedRevision + 1,
    `moho config publish -> HTTP ${published.status} ${published.text.slice(0, 200)}`);
    const receipt = await callRoute('POST', '/api/v1/moho/config/activation-receipt',
      '/api/v1/moho/config/activation-receipt', {
        json: { scope: 'global', detail: 'acceptance fixture' },
      });
    expect(receipt.status === 200
      && dataOf(receipt).receipt?.receipt?.revision === expectedRevision + 1,
    `moho activation receipt -> HTTP ${receipt.status} ${receipt.text.slice(0, 200)}`);
    const receipts = await rawRequest('GET',
      '/api/v1/moho/config/activation-receipts?scope=global', { token: adminToken });
    expect(receipts.status === 200
      && dataOf(receipts).receipts?.items?.some((r) => r.revision === expectedRevision + 1)
      && dataOf(receipts).receipts?.effective?.effective === true,
    `moho activation receipts -> HTTP ${receipts.status} ${receipts.text.slice(0, 200)}`);

    // Rollout publish -> ack -> rollback, so the crawl's declared-
    // conflict answers for ack/rollback are not the only evidence
    // those routes work.
    const rollout = await callRoute('POST', '/api/v1/moho/config/publish',
      '/api/v1/moho/config/publish', {
        json: {
          scope: 'global', expectedRevision: expectedRevision + 1,
          payload: { kind: 'acceptance-fixture', note: 'acceptance rollout' },
          rollout: { quorum: 1, timeoutMs: 60000 },
        },
      });
    const rolloutPub = dataOf(rollout).publication ?? {};
    const pendingRevision = rolloutPub.snapshot?.state?.pendingRevision;
    expect(rollout.status === 200 && rolloutPub.ok === true
      && pendingRevision === expectedRevision + 2
      && typeof rolloutPub.snapshot?.pending?.digest === 'string',
    `moho config rollout publish -> HTTP ${rollout.status} ${rollout.text.slice(0, 200)}`);
    const acked = await callRoute('POST', '/api/v1/moho/config/ack',
      '/api/v1/moho/config/ack', {
        json: {
          scope: 'global', revision: pendingRevision, nodeId: 'acceptance-node',
          digest: rolloutPub.snapshot.pending.digest, outcome: 'ack',
        },
      });
    expect(acked.status === 200 && dataOf(acked).publication?.ok === true
      && dataOf(acked).publication?.snapshot?.state?.activeRevision === pendingRevision,
    `moho config ack -> HTTP ${acked.status} ${acked.text.slice(0, 200)}`);
    const current = await rawRequest('GET', '/api/v1/moho/config/publication',
      { token: adminToken });
    const stateVersion = dataOf(current).publication?.snapshot?.state?.stateVersion;
    const rolledBack = await callRoute('POST', '/api/v1/moho/config/rollback',
      '/api/v1/moho/config/rollback', {
        json: {
          scope: 'global', expectedStateVersion: stateVersion,
          toRevision: expectedRevision + 1, reason: 'acceptance fixture',
        },
      });
    const rollbackPub = dataOf(rolledBack).publication ?? {};
    expect(rolledBack.status === 200 && rollbackPub.ok === true
      && rollbackPub.snapshot?.active?.sourceRevision === expectedRevision + 1
      && rollbackPub.snapshot?.state?.activeRevision === pendingRevision + 1,
    `moho config rollback -> HTTP ${rolledBack.status} ${rolledBack.text.slice(0, 200)}`);

    const evaluated = await callRoute('POST', '/api/v1/skills/neo/evaluate',
      '/api/v1/skills/neo/evaluate', { json: { skill_md: skillMd('acceptance-neo-skill') } });
    expect(evaluated.status === 201 && dataOf(evaluated).evaluation?.valid === true
      && typeof dataOf(evaluated).candidate?.payload_ref === 'string',
    `neo evaluate -> HTTP ${evaluated.status} ${evaluated.text.slice(0, 200)}`);
    fx.neoPayloadRef = dataOf(evaluated).candidate.payload_ref;
    const payload = await rawRequest('GET',
      `/api/v1/skills/neo/payload?payload_ref=${encodeURIComponent(fx.neoPayloadRef)}`,
      { token: adminToken });
    expect(payload.status === 200 && dataOf(payload).skill_md?.includes('acceptance-neo-skill'),
      `neo payload -> HTTP ${payload.status} ${payload.text.slice(0, 160)}`);
    return 'mcp audit/call, debug caps, publish+receipt+rollout ack+rollback, neo payload round-trip';
  });
}

async function main() {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mohobot-acceptance-'));
  process.env.MOHO_ROOT = tmpRoot;
  await fsp.mkdir(path.join(tmpRoot, 'webui'), { recursive: true });
  await fsp.mkdir(path.join(tmpRoot, 'data'), { recursive: true });
  await fsp.writeFile(path.join(tmpRoot, 'webui', 'index.html'), '<h1>console</h1>');

  const { createNullLogger, clearSecrets } = await import('../src/core/logger.ts');
  const { LogBuffer } = await import('../src/core/log-buffer.ts');
  const { MemoryStorage } = await import('../src/storage/memory.ts');
  const { AdminServer } = await import('../src/admin/server.ts');
  const { BotControlFacade } = await import('../src/admin/bot-control.ts');
  const { OpsControlFacade } = await import('../src/admin/ops-control.ts');
  const { DiscordChatLogBuffer } = await import('../src/core/discord-chat-log.ts');
  const { GuildPlanner } = await import('../src/admin/guild-plan.ts');
  const { McpManager } = await import('../src/mcp/manager.ts');
  const { DebugChatFacade } = await import('../src/admin/debug-chat.ts');
  const { ConfigPublicationAdminAdapter } = await import('../src/config/publication-admin.ts');
  const { ConfigPublicationStateMachine } = await import('../src/config/publication-state.ts');
  const { SqlitePublicationStateStore } = await import('../src/config/sqlite-publication-store.ts');
  const { ActivationReceiptLedger } = await import('../src/config/activation-receipt.ts');
  const { routes } = await import('../src/admin/v1/domains/index.ts');
  clearSecrets();
  routeByKey = new Map(routes.map((r) => [`${r.method} ${r.path}`, r]));

  storage = new MemoryStorage({ logger: createNullLogger() });
  await storage.init();
  const snapshots = () => [{
    id: 'main', name: 'Main Bot', running: true, adapter: 'discord',
    gateway: { connected: true, reconnects: 0, ping: 42 }, sessions: 1, plugins: [],
  }];
  const restarts = [];
  const logs = new LogBuffer();
  // Facades the production host always wires (src/index.ts): without
  // them the real moho audit/chat-log/guild routes can only answer the
  // explicit 409 unavailable, which the collection-read rule rightly
  // flags. Inject the real classes over throwaway state instead.
  const discordChatLog = new DiscordChatLogBuffer();
  discordChatLog.record({
    platform: 'discord', direction: 'in', botId: 'main',
    channelId: 'acceptance-channel', userId: 'acceptance-user',
    content: 'acceptance discord message',
  });
  const guildPlanner = new GuildPlanner({
    inventory: async (_botId, guildId) => ({
      guildId, name: 'Acceptance Guild', ownerId: 'acceptance-owner',
      communityEnabled: false, channels: [], roles: [],
    }),
    apply: async () => ({ applied: 0, skipped: 0 }),
  });
  logs.write({ level: 'info', message: 'acceptance log entry', bindings: { component: 'acceptance' } });
  // Same for the moho C-class facades src/index.ts always wires: an
  // (empty) MCP manager, the config-publication adapter over the
  // persistent publication store + activation-receipt ledger, and the
  // debug-chat facade. All run over the throwaway MemoryStorage; the
  // only production piece omitted is the onActivated hook, which
  // reloads bot runtime config — this host has no bot runtime, and
  // publish/ack/rollback/receipt semantics live in the machine+ledger.
  mcpManager = new McpManager({ servers: [], logger: createNullLogger() });
  await mcpManager.start();
  const activationReceipts = new ActivationReceiptLedger({ storage, logger: createNullLogger() });
  await activationReceipts.init();
  const publicationStore = new SqlitePublicationStateStore({ storage, logger: createNullLogger() });
  await publicationStore.init();
  const configPublication = new ConfigPublicationAdminAdapter(
    new ConfigPublicationStateMachine(publicationStore),
    { receipts: activationReceipts, onActivated: async () => { /* no bot runtime to reload */ } },
  );
  const debugChat = new DebugChatFacade({
    providers: () => [{ id: 'main' }],
    logger: createNullLogger(),
  });
  server = new AdminServer({
    rootDir: tmpRoot,
    host: '127.0.0.1',
    port: 0,
    // Empty master token: the fixture phase runs real first-run setup,
    // which hot-swaps the generated master token into the server.
    token: '',
    logger: createNullLogger(),
    storage,
    snapshots,
    logs,
    ops: new OpsControlFacade({ storage, listTasks: () => [] }),
    discordChatLog,
    guildPlanner,
    configPublication,
    debugChat,
    mcp: mcpManager,
    botControl: new BotControlFacade({
      snapshots,
      restart: async (botId) => { restarts.push(botId); return true; },
      reloadPlugin: async () => true,
    }),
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

  await runFixtures(restarts);
  if (!adminToken) {
    console.log('fixtures: auth setup failed; crawl skipped');
    for (const f of failures) console.log(`  [${f.category}] ${f.key} — ${f.detail}`);
    console.log('ACCEPTANCE FAIL');
    return 1;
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

  // Sidebar/router static inventory (14 entries incl. session-management + subagents + MohoBot hub + chat/settings/auth).
  const sidebarSource = await fsp.readFile(
    path.join(root, 'dashboard/src/layouts/full/vertical-sidebar/sidebarItem.ts'), 'utf8',
  );
  const sidebarTargets = [...sidebarSource.matchAll(/\bto:\s*'([^']+)'/g)].map((m) => m[1]);
  const routerSource = [
    'dashboard/src/router/MainRoutes.ts',
    'dashboard/src/router/AuthRoutes.ts',
    'dashboard/src/router/ChatBoxRoutes.ts',
  ].map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  const expectedEntries = ['/welcome', '/platforms', '/providers', '/extension', '/config', '/data', '/persona', '/knowledge-base', '/session-management', '/tasks?tab=cron', '/subagents', '/moho', '/bots', '/models'];
  for (const entry of expectedEntries) {
    if (!sidebarTargets.includes(entry)) fail(`sidebar:${entry}`, 'frontend-entry', 'missing from sidebarItem.ts');
    if (!routerSource.includes(`'${entry.split('?')[0]}'`)) fail(`route:${entry}`, 'frontend-entry', 'missing from router sources');
  }
  if (sidebarTargets.length !== expectedEntries.length) {
    warnings.push(`sidebar has ${sidebarTargets.length} entries (${sidebarTargets.join(', ')}), matrix documents ${expectedEntries.length}`);
  }
  for (const entry of ['/chat', '/settings', '/auth/login', '/auth/setup', '/bots']) {
    if (!routerSource.includes(`'${entry}'`)) fail(`route:${entry}`, 'frontend-entry', 'missing from router sources');
  }

  // --- crawl ---------------------------------------------------------------
  // Deletes run after reads/updates so fixture entities survive until
  // their detail routes have been exercised; logout runs last because a
  // real logout revokes the crawl session. Chunked-upload status runs
  // before complete/abort consume the fixture sessions.
  const orderOverride = new Map([
    ['POST /api/v1/files/upload/status', 0.4],
    ['POST /api/v1/files/upload/complete', 0.5],
    ['POST /api/v1/files/upload/abort', 0.6],
  ]);
  const rank = (r) => {
    if (r.method === 'POST' && r.path === '/api/v1/auth/logout') return 2;
    if (r.method === 'DELETE') return 1;
    return 0;
  };
  const selected = routes
    .filter((r) => !opt.only || `${r.method} ${r.path}`.includes(opt.only))
    .sort((a, b) => (rank(a) - rank(b))
      || ((orderOverride.get(`${a.method} ${a.path}`) ?? 0) - (orderOverride.get(`${b.method} ${b.path}`) ?? 0)));
  for (const route of selected) await crawlRoute(route);

  // The crawl logout must have revoked the bootstrap session for real.
  const logoutCrawled = selected.some((r) => r.method === 'POST' && r.path === '/api/v1/auth/logout');
  if (logoutCrawled) {
    const after = await rawRequest('GET', '/api/v1/auth/me', { token: adminToken });
    probes.push({
      name: 'crawl logout revokes bootstrap session',
      ok: after.status === 401,
      detail: `me after crawl logout -> HTTP ${after.status}`,
    });
    if (after.status !== 401) {
      fail('probe:crawl-logout-revocation', 'probe', `me after crawl logout -> HTTP ${after.status}, session not revoked`);
    }
  }

  // Anti-fake-green guard: real successes must be a strict majority
  // (>50%) of real routes, i.e. acceptable rejections stay a minority
  // of the real surface. (This was 35% while the comment claimed a
  // minority — at 49.4% real success the crawl still PASSed, which is
  // exactly the fake-green this guard exists to prevent. The fix is
  // the stricter threshold plus success-path bodies/fixtures, never
  // a wider ACCEPTABLE.) The exact rate is reported in the summary.
  const realResults = results.filter((r) => r.status === 'real');
  const realSuccess = realResults.filter((r) => r.outcome === 'pass').length;
  const realSuccessRate = realResults.length > 0 ? realSuccess / realResults.length : 0;
  if (!opt.only && realResults.length > 0 && realSuccess * 2 <= realResults.length) {
    fail('guard:real-success-ratio', 'guard',
      `only ${realSuccess}/${realResults.length} real routes succeeded `
      + `(${(realSuccessRate * 100).toFixed(1)}%, not a strict majority >50%); `
      + 'acceptable rejections are masking the real surface');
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
    fixtures: {
      total: fixtureResults.length,
      passed: fixtureResults.filter((f) => f.ok).length,
      results: fixtureResults,
    },
    crawled: results.length,
    passed: results.filter((r) => r.outcome === 'pass').length,
    acceptable: acceptable.length,
    acceptableByCategory: countBy(acceptable, (a) => a.category),
    acceptableRoutes: acceptable,
    failedRoutes: results.filter((r) => r.outcome === 'fail').length,
    real: {
      total: realResults.length,
      success: realSuccess,
      // Exact rate, always reported: a PASS must never be read as
      // "all real routes work" when half only rejected explicitly.
      successRate: Number(realSuccessRate.toFixed(4)),
      successRatePercent: `${(realSuccessRate * 100).toFixed(1)}%`,
      guard: 'real success must be a strict majority (>50%) of real routes',
      acceptable: realResults.filter((r) => r.outcome === 'acceptable').length,
      failed: realResults.filter((r) => r.outcome === 'fail').length,
    },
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
    console.log(`fixtures: ${summary.fixtures.passed}/${summary.fixtures.total} passed`);
    for (const f of fixtureResults) {
      console.log(`  fixture ${f.ok ? 'ok  ' : 'FAIL'} ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
    }
    console.log(`crawled: ${summary.crawled} routes, passed=${summary.passed}, acceptable=${summary.acceptable}, failed=${summary.failedRoutes}`);
    console.log(`real routes: ${summary.real.success}/${summary.real.total} succeeded `
      + `(${summary.real.successRatePercent} real success rate; guard: strict majority >50%), `
      + `${summary.real.acceptable} acceptable rejections, ${summary.real.failed} failed`);
    if (acceptable.length > 0) {
      console.log(`acceptable rejections (${acceptable.length}): `
        + Object.entries(summary.acceptableByCategory).map(([k, v]) => `${k}x${v}`).join(' '));
      for (const a of acceptable) console.log(`  [${a.category}] ${a.key} — ${a.detail}`);
    }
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
  try { await mcpManager?.stop(); } catch { /* best effort */ }
  try { await storage?.close(); } catch { /* best effort */ }
  if (tmpRoot && !opt.keepRoot) {
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  } else if (tmpRoot) {
    console.error(`kept acceptance root: ${tmpRoot}`);
  }
}
process.exit(exitCode);
