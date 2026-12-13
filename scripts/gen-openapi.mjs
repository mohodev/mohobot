#!/usr/bin/env node
/**
 * Generate the `/api/v1` section of `docs/openapi.yaml` from the v1
 * route registry (literal route metadata in `src/admin/v1/domains/*.ts`).
 *
 * Merge strategy: the retained deprecated legacy `/api/*` part (16 operations,
 * see docs/OLD_API_RETIREMENT.md) is preserved
 * byte-for-byte; the contiguous block of `  /api/v1...` path entries
 * (which sits at the end of `paths:`, before `components:`) is replaced
 * with a deterministically sorted generated block. If the v1 block is
 * not contiguous, the script refuses to guess and exits with an error.
 *
 * Usage: `node scripts/gen-openapi.mjs [--check]`
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractDomainRoutes } from './gen-degraded-all.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const domainsDir = path.join(root, 'src/admin/v1/domains');
const specFile = path.join(root, 'docs/openapi.yaml');

export function collectV1Routes(dir = domainsDir) {
  const files = fs.readdirSync(dir)
    .filter((name) => name.endsWith('.ts') && name !== 'index.ts' && !name.endsWith('.test.ts'))
    .sort();
  const routes = [];
  for (const file of files) {
    routes.push(...extractDomainRoutes(fs.readFileSync(path.join(dir, file), 'utf8')));
  }
  const seen = new Set();
  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) throw new Error(`duplicate v1 route in registry sources: ${key}`);
    seen.add(key);
    if (!route.action || !route.risk || !route.auth || !route.transport || !route.status) {
      throw new Error(`v1 route ${key} is missing literal metadata (action/risk/auth/transport/status)`);
    }
  }
  return routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

function yamlScalar(value) {
  if (value === undefined || value === null) return 'null';
  if (typeof value === 'boolean') return String(value);
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) ? value : JSON.stringify(value);
}

/**
 * Known query parameters per path (documented subset — the registry
 * metadata does not carry query shapes, so this table records the
 * parameters handlers actually read for the paths where they matter
 * most; absence here does not mean a handler rejects other queries).
 * [name, type, required]
 */
const QUERY_PARAMS = {
  '/api/v1/sessions': [
    ['page', 'integer', false], ['page_size', 'integer', false],
    ['search', 'string', false], ['message_type', 'string', false],
    ['platform', 'string', false],
  ],
  '/api/v1/plugins/page/assets': [
    ['plugin_id', 'string', true], ['page_name', 'string', true],
    ['asset_path', 'string', true],
  ],
  '/api/v1/plugins/page': [['plugin_id', 'string', true], ['page_name', 'string', false]],
  '/api/v1/plugins/pages': [['plugin_id', 'string', true]],
  '/api/v1/plugins/view': [['plugin_id', 'string', true], ['page_name', 'string', true]],
  '/api/v1/bots': [['enabled', 'boolean', false], ['type', 'string', false]],
  '/api/v1/bots/by-id': [['bot_id', 'string', true]],
  '/api/v1/personas/by-id': [['persona_id', 'string', true]],
  '/api/v1/plugins/by-id': [['plugin_id', 'string', true]],
  '/api/v1/plugin-sources/by-id': [['source_id', 'string', true]],
  '/api/v1/providers/by-id': [['provider_id', 'string', true]],
  '/api/v1/provider-sources/by-id': [['source_id', 'string', true]],
  '/api/v1/commands': [['search', 'string', false], ['enabled', 'boolean', false]],
  '/api/v1/tools': [['search', 'string', false], ['enabled', 'boolean', false]],
  '/api/v1/knowledge-bases/{kb_id}/search': [
    ['q', 'string', false], ['query', 'string', false],
    ['page', 'integer', false], ['page_size', 'integer', false],
  ],
  '/api/v1/knowledge-bases/{kb_id}/documents': [
    ['page', 'integer', false], ['page_size', 'integer', false], ['search', 'string', false],
  ],
  '/api/v1/knowledge-bases/{kb_id}/chunks': [
    ['document_id', 'string', false], ['page', 'integer', false],
    ['page_size', 'integer', false], ['search', 'string', false],
  ],
  '/api/v1/chat/sessions': [['page', 'integer', false], ['page_size', 'integer', false]],
  '/api/v1/logs': [['level', 'string', false], ['limit', 'integer', false]],
  '/api/v1/trace/history': [['limit', 'integer', false]],
};

function operationLines(route) {
  const lines = [
    `    ${route.method.toLowerCase()}:`,
    '      tags:',
    '      - AstrBotV1',
    `      summary: ${yamlScalar(route.action)}`,
    `      operationId: ${yamlScalar(route.action)}`,
    '      description: >-',
    '        AstrBot v1 envelope: success is {status: "ok", data, message?},',
    '        failure is {status: "error", message, data}. Create operations',
    '        may answer 201 with the same envelope (intentional deviation',
    '        from AstrBot, see docs/ASTRBOT_PARITY.md).'
      + (route.status === 'degraded'
        ? ' This route is registered degraded: writes either refuse or'
          + ' answer with degraded/applied flags instead of faking success.'
        : ''),
    `      x-moho-action: ${yamlScalar(route.action)}`,
    `      x-moho-permission: ${yamlScalar(route.permission)}`,
    `      x-moho-risk: ${yamlScalar(route.risk)}`,
    `      x-moho-confirmation: ${route.confirmation ? 'true' : 'false'}`,
    `      x-moho-auth: ${yamlScalar(route.auth)}`,
    `      x-moho-status: ${yamlScalar(route.status)}`,
    `      x-moho-transport: ${yamlScalar(route.transport)}`,
  ];
  if (route.auth === 'public') lines.push('      security: []');
  const params = [...route.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  const queryParams = QUERY_PARAMS[route.path] ?? [];
  if (params.length > 0 || queryParams.length > 0 || route.confirmation) {
    lines.push('      parameters:');
    for (const param of params) {
      lines.push(
        `      - name: ${yamlScalar(param)}`,
        '        in: path',
        '        required: true',
        '        schema:',
        '          type: string',
      );
    }
    for (const [name, type, required] of queryParams) {
      lines.push(
        `      - name: ${yamlScalar(name)}`,
        '        in: query',
        `        required: ${required ? 'true' : 'false'}`,
        '        schema:',
        `          type: ${type}`,
      );
    }
    if (route.confirmation) {
      lines.push(
        '      - name: x-admin-confirmation',
        '        in: header',
        '        required: false',
        '        description: >-',
        '          Confirmation nonce for impact/dangerous writes (intentional',
        '          MohoBot deviation): first call without it answers 409 with',
        '          a nonce in data.confirmation; retry with the nonce here.',
        '        schema:',
        '          type: string',
      );
    }
  }
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(route.method) && route.transport !== 'ws') {
    lines.push('      requestBody:');
    lines.push(`        required: ${route.method === 'DELETE' ? 'false' : 'true'}`);
    lines.push('        content:');
    if (route.transport === 'multipart') {
      lines.push(
        '          multipart/form-data:',
        '            schema:',
        '              type: object',
        '              properties:',
        '                file:',
        '                  type: string',
        '                  format: binary',
        '              additionalProperties: true',
      );
    } else {
      lines.push(
        '          application/json:',
        '            schema:',
        '              type: object',
        '              additionalProperties: true',
        '              description: >-',
        '                Operation-specific JSON object (AstrBot request shape',
        '                where one exists; see docs/ASTRBOT_PARITY.md).',
      );
    }
  }
  lines.push('      responses:');
  const successCodes = route.method === 'POST' ? ['200', '201'] : ['200'];
  for (const code of successCodes) {
    lines.push(`        '${code}':`);
    if (route.transport === 'binary') {
      lines.push(
        '          description: Binary asset (sandbox CSP + nosniff headers)',
        '          content:',
        '            application/octet-stream:',
        '              schema:',
        '                type: string',
        '                format: binary',
      );
    } else if (route.transport === 'sse') {
      lines.push(
        '          description: Server-Sent Events stream (JSON error envelope on failure)',
        '          content:',
        '            text/event-stream:',
        '              schema:',
        '                type: string',
      );
    } else if (route.transport === 'ws') {
      lines.push(
        '          description: WebSocket upgrade (101); JSON error envelope when refused',
        '          content:',
        '            application/json:',
        '              schema:',
        "                $ref: '#/components/schemas/V1SuccessEnvelope'",
      );
    } else {
      lines.push(
        `          description: ${code === '201' ? 'Created (AstrBot envelope)' : 'Success (AstrBot envelope)'}`,
        '          content:',
        '            application/json:',
        '              schema:',
        "                $ref: '#/components/schemas/V1SuccessEnvelope'",
      );
    }
  }
  const errors = [
    ['400', 'Invalid input'],
    ['401', 'Unauthorized'],
    ['403', 'Forbidden (no policy or no permission)'],
    ['409', 'Conflict (confirmation required or degraded write)'],
  ];
  for (const [code, description] of errors) {
    lines.push(
      `        '${code}':`,
      `          description: ${description}`,
      '          content:',
      '            application/json:',
      '              schema:',
      "                $ref: '#/components/schemas/V1ErrorEnvelope'",
    );
  }
  return lines;
}

/** Render the generated v1 paths block (deterministic order). */
export function renderV1Block(routes) {
  const byPath = new Map();
  for (const route of routes) {
    if (!byPath.has(route.path)) byPath.set(route.path, []);
    byPath.get(route.path).push(route);
  }
  const lines = [
    '  # BEGIN GENERATED /api/v1 paths (scripts/gen-openapi.mjs) — do not edit by hand.',
  ];
  for (const [routePath, pathRoutes] of [...byPath.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`  ${routePath}:`);
    for (const route of pathRoutes) lines.push(...operationLines(route));
  }
  lines.push('  # END GENERATED /api/v1 paths');
  return `${lines.join('\n')}\n`;
}

/** Splice the generated block into the spec, preserving the legacy part. */
const ENVELOPE_SCHEMAS = [
  '    # BEGIN GENERATED v1 envelope schemas (scripts/gen-openapi.mjs)',
  '    V1SuccessEnvelope:',
  '      type: object',
  '      required:',
  '      - status',
  '      - data',
  '      properties:',
  '        status:',
  '          type: string',
  '          enum:',
  '          - ok',
  '        data:',
  '          description: Operation-specific payload.',
  '        message:',
  '          type: string',
  '    V1ErrorEnvelope:',
  '      type: object',
  '      required:',
  '      - status',
  '      - message',
  '      properties:',
  '        status:',
  '          type: string',
  '          enum:',
  '          - error',
  '        message:',
  '          type: string',
  '        data:',
  '          type: object',
  '          additionalProperties: true',
  '    # END GENERATED v1 envelope schemas',
].join('\n');

/** Ensure the v1 envelope schemas exist under components.schemas. */
export function ensureEnvelopeSchemas(spec) {
  const begin = spec.indexOf('    # BEGIN GENERATED v1 envelope schemas');
  if (begin !== -1) {
    const endMarker = '    # END GENERATED v1 envelope schemas';
    const end = spec.indexOf(endMarker, begin);
    if (end === -1) throw new Error('docs/openapi.yaml: envelope schema block is unterminated');
    return spec.slice(0, begin) + ENVELOPE_SCHEMAS + spec.slice(end + endMarker.length);
  }
  const schemasLine = '\n  schemas:\n';
  const at = spec.indexOf(schemasLine);
  if (at === -1) throw new Error('docs/openapi.yaml: components.schemas not found');
  const insertAt = at + schemasLine.length;
  return `${spec.slice(0, insertAt)}${ENVELOPE_SCHEMAS}\n${spec.slice(insertAt)}`;
}

export function mergeSpec(spec, block) {
  const lines = spec.split('\n');
  const componentsIndex = lines.findIndex((line) => line === 'components:');
  if (componentsIndex === -1) throw new Error('docs/openapi.yaml: components: section not found');
  const firstV1 = lines.findIndex((line) => /^  \/api\/v1(\/|:)/.test(line) || line.includes('BEGIN GENERATED /api/v1'));
  if (firstV1 === -1) {
    // No v1 block yet: insert before components.
    return [...lines.slice(0, componentsIndex), ...block.trimEnd().split('\n'), ...lines.slice(componentsIndex)].join('\n');
  }
  if (firstV1 > componentsIndex) throw new Error('docs/openapi.yaml: v1 paths found after components:');
  // The v1 block must be contiguous up to components: (blank lines allowed).
  for (let i = firstV1; i < componentsIndex; i += 1) {
    const line = lines[i];
    if (/^  \/api\//.test(line) && !/^  \/api\/v1(\/|:)/.test(line)) {
      throw new Error(`docs/openapi.yaml: legacy path ${line.trim()} inside the v1 block; refusing to merge`);
    }
    if (/^\S/.test(line)) throw new Error(`docs/openapi.yaml: unexpected top-level line inside paths: ${line}`);
  }
  return [...lines.slice(0, firstV1), ...block.trimEnd().split('\n'), ...lines.slice(componentsIndex)].join('\n');
}

export function generate() {
  const routes = collectV1Routes();
  const spec = fs.readFileSync(specFile, 'utf8');
  return { merged: ensureEnvelopeSchemas(mergeSpec(spec, renderV1Block(routes))), routeCount: routes.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { merged, routeCount } = generate();
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(specFile, 'utf8') !== merged) {
      console.error('docs/openapi.yaml v1 section is stale; run node scripts/gen-openapi.mjs');
      process.exit(1);
    }
    console.log(`docs/openapi.yaml v1 section is up to date (${routeCount} operations)`);
  } else {
    fs.writeFileSync(specFile, merged);
    console.log(`wrote docs/openapi.yaml v1 section (${routeCount} operations)`);
  }
}
