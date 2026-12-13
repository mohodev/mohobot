import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { routePolicy, V1_ROUTE_POLICIES } from '../route-policy.js';
import { v1Registry } from './domains/index.js';
import { v1RouteKey } from './registry.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Extract method+path for every function in the AstrBot generated client. */
function sdkRoutes(): Set<string> {
  const source = fs.readFileSync(
    path.join(repoRoot, 'dashboard/src/api/generated/openapi-v1/sdk.gen.ts'),
    'utf8',
  );
  const routes = new Set<string>();
  const pattern = /export const (\w+)[\s\S]*?\)\.(get|post|put|delete|patch)<[\s\S]*?url:\s*'([^']+)'/g;
  for (const match of source.matchAll(pattern)) {
    routes.add(`${match[2]!.toUpperCase()} ${match[3]}`);
  }
  return routes;
}

describe('v1 registry contract', () => {
  it('registers every SDK method+path (diff is empty)', () => {
    const sdk = sdkRoutes();
    const registered = new Set(v1Registry.routes.map(v1RouteKey));
    const missing = [...sdk].filter((key) => !registered.has(key)).sort();
    const extra = [...registered].filter((key) => !sdk.has(key)).sort();
    // 334 SDK operations over 249 unique paths; registry-only routes
    // are the account read/PUT alias, auth/me, bot restart, the two
    // remaining legacy providers aliases, providers set-default, and the
    // four knowledge search/bindings mirrors of the old /api surface.
    expect(sdk.size).toBe(334);
    expect(v1Registry.routes).toHaveLength(430);
    expect(new Set([...sdk].map((key) => key.split(' ')[1])).size).toBe(249);
    expect(missing).toEqual([]);
    expect(extra).toEqual([
      'DELETE /api/v1/knowledge-bases/{kb_id}/bindings/{target_type}/{target_id}',
      'DELETE /api/v1/moho/auth/sessions/{session_id}',
      'DELETE /api/v1/moho/auth/temporary-tokens/{token_id}',
      'DELETE /api/v1/moho/memory/{memory_key}',
      'GET /api/v1/auth/account',
      'GET /api/v1/auth/me',
      'GET /api/v1/knowledge-bases/{kb_id}/bindings',
      'GET /api/v1/knowledge-bases/{kb_id}/search',
      'GET /api/v1/moho/admin/actions',
      'GET /api/v1/moho/admin/audit',
      'GET /api/v1/moho/affinity',
      'GET /api/v1/moho/auth/sessions',
      'GET /api/v1/moho/auth/temporary-tokens',
      'GET /api/v1/moho/bots/{bot_id}/gateway',
      'GET /api/v1/moho/bots/{bot_id}/plugins',
      'GET /api/v1/moho/config/activation-receipts',
      'GET /api/v1/moho/config/publication',
      'GET /api/v1/moho/debug/chat/capabilities',
      'GET /api/v1/moho/device',
      'GET /api/v1/moho/extensions',
      'GET /api/v1/moho/features',
      'GET /api/v1/moho/guild/inventory',
      'GET /api/v1/moho/mcp/audit',
      'GET /api/v1/moho/mcp/policy',
      'GET /api/v1/moho/memory',
      'GET /api/v1/moho/memory/expressions',
      'GET /api/v1/moho/memory/expressions/export',
      'GET /api/v1/moho/memory/expressions/recycle-bin',
      'GET /api/v1/moho/memory/jargon',
      'GET /api/v1/moho/memory/semantic/export',
      'GET /api/v1/moho/memory/semantic/recycle-bin',
      'GET /api/v1/moho/memory/{memory_key}',
      'GET /api/v1/moho/metrics',
      'GET /api/v1/moho/models',
      'GET /api/v1/moho/models/dashboard',
      'GET /api/v1/moho/models/health',
      'GET /api/v1/moho/models/health/{provider_id}',
      'GET /api/v1/moho/models/usage/{bot_id}',
      'GET /api/v1/moho/ops/discord-chat-log',
      'GET /api/v1/moho/ops/operator-audit',
      'GET /api/v1/moho/ops/operator-tools',
      'GET /api/v1/moho/social/disclosure-audit',
      'GET /api/v1/moho/users',
      'GET /api/v1/moho/world',
      'GET /api/v1/moho/world/day-plan',
      'GET /api/v1/moho/world/schedule',
      'GET /api/v1/moho/world/trace',
      'GET /api/v1/plugins/page/assets',
      'GET /api/v1/plugins/{plugin_id}/pages/{page_name}/assets/{asset_path}',
      'GET /api/v1/providers/embedding-dimension',
      'GET /api/v1/sessions',
      'GET /api/v1/subagents/available-tools',
      'GET /api/v1/subagents/config',
      'PATCH /api/v1/moho/users/{user_id}',
      'PATCH /api/v1/sessions/provider',
      'PATCH /api/v1/sessions/service',
      'POST /api/v1/bots/{bot_id}/restart',
      'POST /api/v1/chat/tts',
      'POST /api/v1/knowledge-bases/{kb_id}/bindings',
      'POST /api/v1/moho/affinity/adjust',
      'POST /api/v1/moho/auth/temporary-tokens',
      'POST /api/v1/moho/behavior/dry-run',
      'POST /api/v1/moho/characters/cross-chat',
      'POST /api/v1/moho/characters/import',
      'POST /api/v1/moho/config/ack',
      'POST /api/v1/moho/config/activation-receipt',
      'POST /api/v1/moho/config/publish',
      'POST /api/v1/moho/config/rollback',
      'POST /api/v1/moho/device/transition',
      'POST /api/v1/moho/guild/apply',
      'POST /api/v1/moho/guild/plan',
      'POST /api/v1/moho/mcp/call',
      'POST /api/v1/moho/memory/expressions/approve',
      'POST /api/v1/moho/memory/expressions/bulk-delete',
      'POST /api/v1/moho/memory/expressions/reject',
      'POST /api/v1/moho/memory/expressions/restore',
      'POST /api/v1/moho/memory/jargon/approve',
      'POST /api/v1/moho/memory/jargon/reject',
      'POST /api/v1/moho/memory/semantic/bulk-delete',
      'POST /api/v1/moho/memory/semantic/import-dry-run',
      'POST /api/v1/moho/memory/semantic/restore',
      'POST /api/v1/moho/tasks/future/{task_id}/reconcile',
      'POST /api/v1/moho/tasks/{task_id}/pause',
      'POST /api/v1/moho/tasks/{task_id}/resume',
      'POST /api/v1/moho/users',
      'POST /api/v1/moho/users/{user_id}/password',
      'POST /api/v1/moho/world/events',
      'POST /api/v1/moho/world/schedule',
      'POST /api/v1/moho/world/schedule/dry-run',
      'POST /api/v1/moho/world/schedule/{schedule_id}/trust',
      'POST /api/v1/moho/world/tick',
      'POST /api/v1/providers/enabled',
      'POST /api/v1/t2i/render',
      'PUT /api/v1/auth/account',
      'PUT /api/v1/providers/default',
      'PUT /api/v1/subagents/config',
    ]);
  });

  it('keeps the degraded ratchet: exact list, honesty-reclassified count', () => {
    const ratchet = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'src/admin/v1/degraded-ratchet.json'), 'utf8'),
    ) as { expires: string; count: number; routes: string[] };
    expect(ratchet.expires).toBe('2027-01-31');
    // Ratchet history: 322 (framework) -> 243 (integration wire 1)
    // -> 140 (wire 2) -> 133 (bots write paths real) -> 6, then
    // 6 -> 18 on 2026-12-13 by honesty reclassification of inflated
    // 18 -> 20 on 2026-12-13 by adding the AstrBot 4.28 subagents/config
    // GET/PUT routes, honestly degraded (persisted + synced to
    // agent-configs, but no subagent executor runs them).
    // `real` labels (market x2, plugin-sources list, agent-configs
    // x6, updates apply x2, system restart; see registry.ts status
    // semantics). From 18 it may only shrink again.
    expect(ratchet.count).toBe(20);
    const byStatus = { real: 0, degraded: 0, unsupported: 0 } as Record<string, number>;
    for (const route of v1Registry.routes) byStatus[route.status] = (byStatus[route.status] ?? 0) + 1;
    expect(byStatus).toEqual({ real: 410, degraded: 20, unsupported: 0 });
    // The reclassified routes must stay degraded until they really
    // work by default (market/index, subagent executor, opt-in on).
    for (const key of [
      'GET /api/v1/plugins/market', 'GET /api/v1/plugins/market/categories',
      'GET /api/v1/plugin-sources',
      'GET /api/v1/agent-configs', 'POST /api/v1/agent-configs',
      'GET /api/v1/agent-configs/{config_id}', 'PUT /api/v1/agent-configs/{config_id}',
      'DELETE /api/v1/agent-configs/{config_id}', 'GET /api/v1/agent-runtimes',
      'POST /api/v1/updates/core', 'POST /api/v1/updates/dashboard',
      'POST /api/v1/system/restart',
    ]) {
      expect(ratchet.routes, key).toContain(key);
    }
    expect(ratchet.count).toBe(ratchet.routes.length);
    const degraded = v1Registry.routes
      .filter((route) => route.status === 'degraded' || route.status === 'unsupported')
      .map(v1RouteKey)
      .sort();
    expect(degraded.length).toBeLessThanOrEqual(ratchet.count);
    expect(degraded).toEqual([...ratchet.routes].sort());
  });

  it('derives route policies from the registry', () => {
    expect(V1_ROUTE_POLICIES).toHaveLength(v1Registry.routes.length);
    for (const route of v1Registry.routes) {
      const concrete = route.path.replace(/\{[^}]+\}/g, 'sample');
      const policy = routePolicy(route.method, concrete);
      expect(policy?.action, `${route.method} ${concrete}`).toBe(route.action);
      expect(policy?.permission).toBe(route.permission);
      expect(policy?.risk).toBe(route.risk);
      expect(policy?.confirmation).toBe(route.confirmation);
      if (route.risk === 'dangerous' || route.risk === 'impact') {
        expect(route.confirmation, route.action).toBe(true);
      }
    }
    // Static segment wins over the {attachment_id} param route.
    expect(routePolicy('GET', '/api/v1/files/content')?.action).not.toBe(
      routePolicy('GET', '/api/v1/files/some-id')?.action,
    );
  });

  it('acceptance guard is strict-majority and reports the real success rate', () => {
    // The crawler is a script (not importable), so pin its guard
    // contract at the source level: the old 35% threshold passed at
    // 49.4% real success while the comment claimed acceptable
    // rejections stayed a minority. Regressing either the threshold
    // or the rate reporting must turn this red.
    const script = fs.readFileSync(
      path.join(repoRoot, 'scripts/acceptance-check.mjs'), 'utf8',
    );
    expect(script).not.toContain('realResults.length * 0.35');
    expect(script).toContain('realSuccess * 2 <= realResults.length');
    expect(script).toContain('strict majority >50%');
    expect(script).toContain('successRatePercent');
    expect(script).toContain('real success rate');
    // Inflated-label regression guard + opt-in execution accounting.
    expect(script).toContain('real-degraded-refusal');
    expect(script).toContain('degraded-opt-in-executed');
  });

  it('generated barrel, degraded registry and OpenAPI v1 section are fresh', () => {
    for (const script of ['gen-domain-barrel.mjs', 'gen-degraded-all.mjs', 'gen-openapi.mjs']) {
      const output = execFileSync(process.execPath, [path.join(repoRoot, 'scripts', script), '--check'], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      expect(output).toContain('up to date');
    }
  });
});
