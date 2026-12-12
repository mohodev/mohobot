import { describe, expect, it } from 'vitest';
import { can } from '../rbac.js';
import { v1AuthHookFor } from './auth.js';
import { degradedEmptyData, degradedRoute } from './degraded.js';
import { isV1Envelope, v1ErrorBody, v1OkBody } from './envelope.js';
import { createDefaultFacades, V1FacadeUnavailableError } from './facades.js';
import {
  createV1Registry,
  defineRoute,
  normalizeV1Result,
  type V1Context,
  type V1Route,
} from './registry.js';
import { wsBearerToken } from './transport.js';
import type { IncomingMessage } from 'node:http';

function route(overrides: Partial<V1Route> = {}): V1Route {
  return defineRoute({
    method: 'GET',
    path: '/api/v1/things',
    action: 'v1.things.list',
    permission: 'status.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: () => ({ things: [] }),
    ...overrides,
  });
}

function ctx(overrides: Partial<V1Context> = {}): V1Context {
  return {
    deps: undefined as never,
    params: {},
    query: new URLSearchParams(),
    body: {},
    headers: {},
    method: 'GET',
    pathname: '/api/v1/things',
    url: new URL('http://localhost/api/v1/things'),
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe('v1 envelope', () => {
  it('builds ok/error envelopes and detects them', () => {
    expect(v1OkBody({ a: 1 })).toEqual({ status: 'ok', data: { a: 1 } });
    expect(v1ErrorBody('nope')).toEqual({ status: 'error', message: 'nope', data: {} });
    expect(isV1Envelope(v1OkBody(null))).toBe(true);
    expect(isV1Envelope(v1ErrorBody('x'))).toBe(true);
    expect(isV1Envelope({ ok: true })).toBe(false);
    expect(isV1Envelope({ status: 'ok' })).toBe(false);
  });

  it('wraps bare handler values but passes envelopes through unwrapped', () => {
    const r = route();
    expect(normalizeV1Result(r, { things: [1] })).toEqual({ status: 200, body: { status: 'ok', data: { things: [1] } } });
    const enveloped = { status: 'ok', data: { things: [] } };
    expect(normalizeV1Result(r, enveloped).body).toBe(enveloped);
    expect(normalizeV1Result(r, { status: 201, body: enveloped })).toEqual({ status: 201, body: enveloped });
    expect(normalizeV1Result(r, { status: 409, body: v1ErrorBody('no') }).body).toEqual(v1ErrorBody('no'));
    expect(normalizeV1Result(route({ successStatus: 201 }), {})).toMatchObject({ status: 201 });
  });

  it('never envelopes binary bodies', () => {
    const r = route({ transport: 'binary' });
    const data = Buffer.from('abc');
    expect(normalizeV1Result(r, { status: 200, body: data, headers: { 'content-type': 'text/plain' } }).body).toBe(data);
    // Even on a json-declared route a Buffer body passes through raw.
    expect(normalizeV1Result(route(), { status: 200, body: data }).body).toBe(data);
  });
});

describe('v1 registry', () => {
  it('enforces the frozen contract in defineRoute', () => {
    expect(() => route({ path: '/api/things' })).toThrow(/\/api\/v1/);
    expect(() => route({ method: 'POST', risk: 'impact', confirmation: false })).toThrow(/confirmation/);
    expect(() => route({ method: 'POST', risk: 'dangerous', confirmation: false })).toThrow(/confirmation/);
    expect(() => route({ auth: 'public' })).toThrow(/public/);
    expect(() => route({ method: 'POST', risk: 'impact', confirmation: true, permission: undefined })).toThrow(/permission/);
  });

  it('matches static segments before params and decodes params', () => {
    const registry = createV1Registry([
      route({ path: '/api/v1/files/{attachment_id}', action: 'v1.files.get' }),
      route({ path: '/api/v1/files/content', action: 'v1.files.content' }),
      route({ path: '/api/v1/skills/{skill_name}/files/{file_path}', action: 'v1.skills.file' }),
    ]);
    expect(registry.match('GET', '/api/v1/files/content')?.route.action).toBe('v1.files.content');
    expect(registry.match('GET', '/api/v1/files/abc%20d')).toMatchObject({
      route: { action: 'v1.files.get' },
      params: { attachment_id: 'abc d' },
    });
    expect(registry.match('GET', '/api/v1/skills/demo/files/a/b/c.txt')?.params)
      .toEqual({ skill_name: 'demo', file_path: 'a/b/c.txt' });
    expect(registry.match('POST', '/api/v1/files/content')).toBeUndefined();
    expect(registry.match('GET', '/api/v1/unknown')).toBeUndefined();
  });

  it('rejects duplicate method+path and duplicate actions', () => {
    expect(() => createV1Registry([route(), route({ action: 'v1.other' })])).toThrow(/duplicate v1 route/);
    expect(() => createV1Registry([route(), route({ path: '/api/v1/other' })])).toThrow(/duplicate v1 route action/);
  });
});

describe('v1 degraded factory', () => {
  it('returns empty state for reads and explicit errors for writes', async () => {
    const read = degradedRoute({
      method: 'GET', path: '/api/v1/plugins', action: 'v1.plugins.list',
      permission: 'plugin.read', risk: 'read', confirmation: false, auth: 'session', transport: 'json',
    });
    expect(read.status).toBe('degraded');
    expect(await read.handler(ctx())).toEqual({ plugins: [], items: [], total: 0 });

    const write = degradedRoute({
      method: 'POST', path: '/api/v1/plugins', action: 'v1.plugins.create',
      permission: 'plugins.write', risk: 'impact', confirmation: true, auth: 'session', transport: 'json',
    });
    const result = await write.handler(ctx({ method: 'POST' })) as { status: number; body: unknown };
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ status: 'error', data: {} });
  });

  it('infers list/schema empty shapes', () => {
    expect(degradedEmptyData('/api/v1/knowledge-bases')).toMatchObject({ knowledge_bases: [], total: 0 });
    expect(degradedEmptyData('/api/v1/system-config/schema')).toMatchObject({ config_schema: {} });
    expect(degradedEmptyData('/api/v1/bots/{bot_id}')).toEqual({});
  });
});

describe('v1 facades and auth hooks', () => {
  it('default facades throw 409-shaped errors, overrides win', async () => {
    const facades = createDefaultFacades();
    await expect(facades.chat.listSessions({})).rejects.toBeInstanceOf(V1FacadeUnavailableError);
    await expect(facades.files.upload({})).rejects.toMatchObject({ status: 409 });
    const custom = createDefaultFacades({
      cron: { ...facades.cron, listJobs: async () => ({ jobs: [] }) },
    });
    await expect(custom.cron.listJobs()).resolves.toEqual({ jobs: [] });
  });

  it('resolves auth hooks by action', () => {
    const login = async () => ({});
    expect(v1AuthHookFor(route({ action: 'v1.auth.login', auth: 'public', permission: undefined }), { login })).toBe(login);
    expect(v1AuthHookFor(route(), { login })).toBeUndefined();
    expect(v1AuthHookFor(route(), undefined)).toBeUndefined();
  });
});

describe('v1 transport helpers', () => {
  it('extracts ws tokens from header/subprotocol, never query', () => {
    const req = (headers: Record<string, string>) => ({ headers }) as IncomingMessage;
    expect(wsBearerToken(req({ authorization: 'Bearer abc' }))).toBe('abc');
    expect(wsBearerToken(req({ 'sec-websocket-protocol': 'chat, mohobot.bearer.xyz' }))).toBe('xyz');
    expect(wsBearerToken(req({}))).toBe('');
  });
});

describe('v1 permissions', () => {
  const viewer = { id: 'v', role: 'viewer' as const, enabled: true };
  const operator = { id: 'o', role: 'operator' as const, enabled: true };
  const admin = { id: 'a', role: 'admin' as const, enabled: true };

  it('keeps writes away from viewers and sensitive domains admin-only', () => {
    for (const permission of ['chat.write', 'conversations.write', 'files.write', 'cron.write', 'plugins.write', 'mcp.write', 'config.write', 'backups.write', 'apikeys.write'] as const) {
      expect(can(viewer, permission), permission).toBe(false);
    }
    expect(can(viewer, 'chat.read')).toBe(true);
    expect(can(viewer, 'config.read')).toBe(true);
    expect(can(viewer, 'backups.read')).toBe(false);
    expect(can(viewer, 'apikeys.read')).toBe(false);
    expect(can(operator, 'chat.write')).toBe(true);
    expect(can(operator, 'files.write')).toBe(true);
    expect(can(operator, 'plugins.write')).toBe(false);
    expect(can(operator, 'config.write')).toBe(false);
    expect(can(admin, 'plugins.write')).toBe(true);
    expect(can(admin, 'backups.read')).toBe(true);
    expect(can(admin, 'apikeys.write')).toBe(true);
  });
});
