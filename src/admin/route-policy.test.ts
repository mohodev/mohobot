import { describe, expect, it } from 'vitest';
import { ROUTE_POLICIES, routePolicy } from './route-policy.js';
import { can, permissionsFor } from './rbac.js';

describe('admin route policies', () => {
  it('fails closed and marks every dangerous route confirmed', () => {
    expect(routePolicy('GET', '/api/unknown')).toBeUndefined();
    for (const p of ROUTE_POLICIES) if (p.risk === 'dangerous') expect(p.confirmation).toBe(true);
  });

  it('retains only the deprecated legacy surface (11 policy operations)', () => {
    const legacy = ROUTE_POLICIES.filter((p) => !p.pattern.source.includes('api\\/v1\\/'));
    expect(legacy).toHaveLength(11);
    expect(routePolicy('GET', '/api/status')).toMatchObject({ permission: 'status.read', action: 'runtime.status' });
    expect(routePolicy('GET', '/api/admin/health')).toMatchObject({ permission: 'status.read', action: 'runtime.health' });
    expect(routePolicy('POST', '/api/confirmations')).toMatchObject({ action: 'confirmation.issue', confirmation: false });
    expect(routePolicy('GET', '/api/auth/me')).toMatchObject({ action: 'auth.me' });
    expect(routePolicy('POST', '/api/mcp/call')).toMatchObject({ permission: 'mcp.call', confirmation: true });
    expect(routePolicy('GET', '/api/ops/chat-log')).toMatchObject({ permission: 'sessions.chat.read' });
    expect(routePolicy('POST', '/api/memory/semantic/index')).toMatchObject({ permission: 'memory.write' });
  });

  it('retired legacy operations have no policy and fail closed', () => {
    for (const [method, path] of [
      ['GET', '/api/models'], ['GET', '/api/logs'], ['GET', '/api/bots'],
      ['POST', '/api/bots/main/restart'], ['GET', '/api/admin/users'],
      ['GET', '/api/world'], ['POST', '/api/characters/import'],
      ['GET', '/api/knowledge-bases'], ['GET', '/api/ops/sessions'],
      ['DELETE', '/api/ops/sessions/session%3Amain'], ['POST', '/api/tasks/e/pause'],
      ['GET', '/api/ops/outbox'],
    ] as const) {
      expect(routePolicy(method, path), `${method} ${path}`).toBeUndefined();
    }
  });

  it('assigns fine-grained permissions on the v1 equivalents', () => {
    expect(routePolicy('GET', '/api/v1/moho/models')?.permission).toBe('models.read');
    expect(routePolicy('POST', '/api/v1/moho/world/schedule/x/trust')?.permission).toBe('world.confirm');
    expect(routePolicy('POST', '/api/v1/moho/config/publish')?.confirmation).toBe(true);
    expect(routePolicy('GET', '/api/v1/moho/bots/main/gateway')?.permission).toBe('gateway.read');
    expect(routePolicy('GET', '/api/v1/moho/bots/main/plugins')?.permission).toBe('plugin.read');
    expect(routePolicy('POST', '/api/v1/bots/main/restart')).toMatchObject({ permission: 'runtime.restart', confirmation: true });
    expect(routePolicy('POST', '/api/v1/moho/tasks/e/pause')?.confirmation).toBe(true);
    expect(routePolicy('DELETE', '/api/v1/conversations/session%3Amain')?.confirmation).toBe(true);
  });

  it('keeps ops read-only for viewers and grants bounded mutations to operators', () => {
    const viewer = { id: 'v', role: 'viewer' as const, enabled: true };
    const operator = { id: 'o', role: 'operator' as const, enabled: true };
    expect(can(viewer, 'sessions.chat.read')).toBe(true);
    expect(can(viewer, 'tasks.read')).toBe(true);
    expect(can(viewer, 'sessions.chat.delete')).toBe(false);
    expect(can(viewer, 'tasks.control')).toBe(false);
    expect(can(operator, 'sessions.chat.delete')).toBe(true);
    expect(can(operator, 'tasks.control')).toBe(true);
    expect(permissionsFor('developer').some((permission) => String(permission) === 'tasks.cancel')).toBe(false);
  });

  it('gates character-import / cross-chat / mcp-policy routes', () => {
    const viewer = { id: 'v', role: 'viewer' as const, enabled: true };
    const operator = { id: 'o', role: 'operator' as const, enabled: true };
    expect(routePolicy('POST', '/api/v1/moho/characters/import')).toMatchObject({ permission: 'characters.import', risk: 'impact', confirmation: true });
    expect(routePolicy('POST', '/api/v1/moho/characters/cross-chat')).toMatchObject({ permission: 'characters.crosschat', risk: 'reversible', confirmation: false });
    expect(routePolicy('GET', '/api/mcp/policy')).toMatchObject({ permission: 'mcp.read', risk: 'read', confirmation: false });
    expect(can(viewer, 'mcp.read')).toBe(true);
    expect(can(viewer, 'characters.import')).toBe(false);
    expect(can(viewer, 'characters.crosschat')).toBe(false);
    expect(can(operator, 'characters.import')).toBe(true);
    expect(can(operator, 'characters.crosschat')).toBe(true);
    expect(can(operator, 'mcp.read')).toBe(true);
  });
});
