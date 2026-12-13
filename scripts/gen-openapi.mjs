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

function operationLines(route) {
  const lines = [
    `    ${route.method.toLowerCase()}:`,
    '      tags:',
    '      - AstrBotV1',
    `      summary: ${yamlScalar(route.action)}`,
    `      operationId: ${yamlScalar(route.action)}`,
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
  if (params.length > 0) {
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
  }
  lines.push('      responses:');
  const responses = [
    ['200', 'Success (AstrBot envelope)'],
    ['400', 'Invalid input'],
    ['401', 'Unauthorized'],
    ['403', 'Forbidden (no policy or no permission)'],
    ['409', 'Conflict (confirmation required or degraded write)'],
  ];
  for (const [code, description] of responses) {
    lines.push(
      `        '${code}':`,
      `          description: ${description}`,
      '          content:',
      '            application/json:',
      '              schema:',
      `                $ref: '#/components/schemas/${code === '200' ? 'OkResponse' : 'ApiError'}'`,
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
  return { merged: mergeSpec(spec, renderV1Block(routes)), routeCount: routes.length };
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
