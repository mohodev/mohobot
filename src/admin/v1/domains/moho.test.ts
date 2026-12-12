import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { routes } from './moho.js';
import { createV1Registry } from '../registry.js';
import { createNullLogger } from '../../../core/logger.js';
import type { Storage, StoredRecord, QueryFilter } from '../../../storage/types.js';
import { AdminAuthService } from '../../auth-service.js';
import { BotControlFacade } from '../../bot-control.js';
import { GuildPlanner, inventoryDigest } from '../../guild-plan.js';
import { OpsControlFacade } from '../../ops-control.js';
import { TaskControlFacade } from '../../task-control.js';
import { TaskManager } from '../../../core/task-manager.js';
import { DiscordChatLogBuffer } from '../../../core/discord-chat-log.js';
import { FutureTaskStore } from '../../../tasks/future-task.js';

type Rec = Record<string, any>;

/** Minimal in-memory Storage with compareAndSet, enough for the stores. */
class MemoryStorage implements Storage {
  readonly rows = new Map<string, unknown>();
  async init(): Promise<void> {}
  async save<T>(key: string, value: T): Promise<void> { this.rows.set(key, structuredClone(value)); }
  async compareAndSet<T>(key: string, expected: T | undefined, value: T): Promise<boolean> {
    const current = this.rows.get(key);
    if (JSON.stringify(current) !== JSON.stringify(expected)) return false;
    this.rows.set(key, structuredClone(value));
    return true;
  }
  async get<T>(key: string): Promise<T | undefined> {
    const value = this.rows.get(key);
    return value === undefined ? undefined : structuredClone(value) as T;
  }
  async delete(key: string): Promise<void> { this.rows.delete(key); }
  async query<T>(filter: QueryFilter): Promise<StoredRecord<T>[]> {
    return [...this.rows.entries()]
      .filter(([key]) => !filter.prefix || key.startsWith(filter.prefix))
      .slice(0, filter.limit ?? 100)
      .map(([key, value]) => ({ key, value: structuredClone(value) as T, updatedAt: 0 }));
  }
  async purgeExpired(): Promise<number> { return 0; }
  async close(): Promise<void> {}
}

let root = '';
let storage: MemoryStorage;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-v1-domain-'));
  storage = new MemoryStorage();
});
afterEach(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

function deps(): Rec {
  return {
    rootDir: root,
    storage,
    logger: createNullLogger(),
    snapshots: () => [{ id: 'main' }],
    opts: {},
  };
}

async function call(method: string, routePath: string, ctx: Rec = {}): Promise<Rec> {
  const found = routes.find((r) => r.method === method && r.path === routePath);
  if (!found) throw new Error(`route not registered: ${method} ${routePath}`);
  const { deps: extraDeps, ...rest } = ctx;
  return found.handler({
    // test harness: partial ctx, handlers only read the fields above
    deps: { ...deps(), ...(extraDeps ?? {}) },
    params: {},
    query: new URLSearchParams(),
    body: {},
    headers: {},
    method,
    pathname: routePath,
    url: new URL(`http://localhost${routePath}`),
    signal: new AbortController().signal,
    principal: { id: 'admin-1', role: 'admin', enabled: true },
    ...rest,
  } as never) as Promise<Rec>;
}

describe('v1 moho domain metadata parity with legacy /api policies', () => {
  // [method, v1 path, permission, risk, confirmation] — mirrors
  // BASE_ROUTE_POLICIES in src/admin/route-policy.ts for the legacy twin.
  const expected: Array<[string, string, string, string, boolean]> = [
    ['GET', '/api/v1/moho/world', 'world.read', 'read', false],
    ['GET', '/api/v1/moho/world/day-plan', 'world.read', 'read', false],
    ['GET', '/api/v1/moho/world/schedule', 'world.read', 'read', false],
    ['POST', '/api/v1/moho/world/tick', 'world.write', 'reversible', false],
    ['POST', '/api/v1/moho/world/events', 'world.write', 'reversible', false],
    ['POST', '/api/v1/moho/world/schedule/{schedule_id}/trust', 'world.confirm', 'impact', true],
    ['GET', '/api/v1/moho/device', 'device.read', 'read', false],
    ['POST', '/api/v1/moho/device/transition', 'device.write', 'reversible', false],
    ['GET', '/api/v1/moho/affinity', 'memory.read', 'read', false],
    ['POST', '/api/v1/moho/affinity/adjust', 'memory.write', 'impact', true],
    ['GET', '/api/v1/moho/memory', 'memory.metadata.read', 'read', false],
    ['GET', '/api/v1/moho/memory/jargon', 'memory.read', 'read', false],
    ['POST', '/api/v1/moho/memory/jargon/approve', 'memory.write', 'impact', true],
    ['POST', '/api/v1/moho/memory/jargon/reject', 'memory.write', 'impact', true],
    ['GET', '/api/v1/moho/memory/{memory_key}', 'memory.read', 'read', false],
    ['DELETE', '/api/v1/moho/memory/{memory_key}', 'memory.delete', 'dangerous', true],
    // 第三批 C 类（旧 policy 逐条对照）
    ['GET', '/api/v1/moho/models', 'models.read', 'read', false],
    ['GET', '/api/v1/moho/models/health', 'models.read', 'read', false],
    ['GET', '/api/v1/moho/models/dashboard', 'models.read', 'read', false],
    ['GET', '/api/v1/moho/models/usage/{bot_id}', 'models.read', 'read', false],
    ['GET', '/api/v1/moho/models/health/{provider_id}', 'models.read', 'read', false],
    ['GET', '/api/v1/moho/metrics', 'metrics.read', 'read', false],
    ['GET', '/api/v1/moho/users', 'users.read', 'read', false],
    ['POST', '/api/v1/moho/users', 'users.create', 'impact', true],
    ['PATCH', '/api/v1/moho/users/{user_id}', 'users.update', 'impact', true],
    ['POST', '/api/v1/moho/users/{user_id}/password', 'users.credentials.rotate', 'dangerous', true],
    ['GET', '/api/v1/moho/auth/sessions', 'sessions.read', 'read', false],
    ['DELETE', '/api/v1/moho/auth/sessions/{session_id}', 'sessions.revoke', 'reversible', false],
    ['GET', '/api/v1/moho/auth/temporary-tokens', 'tokens.read', 'read', false],
    ['POST', '/api/v1/moho/auth/temporary-tokens', 'tokens.create', 'dangerous', true],
    ['DELETE', '/api/v1/moho/auth/temporary-tokens/{token_id}', 'tokens.revoke', 'impact', true],
    ['GET', '/api/v1/moho/admin/actions', 'admin.actions.read', 'read', false],
    ['GET', '/api/v1/moho/admin/audit', 'audit.read', 'read', false],
    ['GET', '/api/v1/moho/ops/operator-audit', 'audit.read', 'read', false],
    ['GET', '/api/v1/moho/ops/operator-tools', 'audit.read', 'read', false],
    ['GET', '/api/v1/moho/social/disclosure-audit', 'audit.read', 'read', false],
    ['GET', '/api/v1/moho/ops/discord-chat-log', 'chats.log.read', 'read', false],
    ['GET', '/api/v1/moho/bots/{bot_id}/gateway', 'gateway.read', 'read', false],
    ['GET', '/api/v1/moho/bots/{bot_id}/plugins', 'plugin.read', 'read', false],
    ['GET', '/api/v1/moho/guild/inventory', 'guild.read', 'read', false],
    ['POST', '/api/v1/moho/guild/plan', 'guild.read', 'read', false],
    ['POST', '/api/v1/moho/guild/apply', 'guild.manage', 'impact', true],
    ['POST', '/api/v1/moho/tasks/{task_id}/pause', 'tasks.control', 'impact', true],
    ['POST', '/api/v1/moho/tasks/{task_id}/resume', 'tasks.control', 'impact', true],
    ['POST', '/api/v1/moho/tasks/future/{task_id}/reconcile', 'tasks.control', 'impact', true],
  ];

  it('registers exactly the 45 first+third-batch routes with legacy-aligned metadata', () => {
    expect(routes).toHaveLength(expected.length);
    for (const [method, routePath, permission, risk, confirmation] of expected) {
      const route = routes.find((r) => r.method === method && r.path === routePath);
      expect(route, `${method} ${routePath}`).toBeDefined();
      expect(route!.permission).toBe(permission);
      expect(route!.risk).toBe(risk);
      expect(route!.confirmation).toBe(confirmation);
      expect(route!.status).toBe('real');
      expect(route!.auth).toBe('session');
    }
  });

  it('static jargon segment wins over {memory_key} in registry matching', () => {
    const registry = createV1Registry(routes);
    expect(registry.match('GET', '/api/v1/moho/memory/jargon')?.route.action)
      .toBe('v1.moho.jargon.list');
    expect(registry.match('GET', '/api/v1/moho/models/health')?.route.action)
      .toBe('v1.moho.models.health');
    expect(registry.match('GET', '/api/v1/moho/models/health/prov1')?.params.provider_id)
      .toBe('prov1');
    const byKey = registry.match('GET', '/api/v1/moho/memory/semantic-memory%3Amain%3A1');
    expect(byKey?.route.action).toBe('v1.moho.memory.get');
    expect(byKey?.params.memory_key).toBe('semantic-memory:main:1');
  });
});

describe('v1 moho domain handlers', () => {
  it('device read/transition round-trips through DeviceStore, invalid patch is 400', async () => {
    const before = await call('GET', '/api/v1/moho/device');
    expect(before.body.status).toBe('ok');
    expect(before.body.data.device.battery).toBeTypeOf('number');

    const after = await call('POST', '/api/v1/moho/device/transition', {
      body: { battery: 41, network: 'weak' },
    });
    expect(after.body.data.device).toMatchObject({ battery: 41, network: 'weak' });

    await expect(call('POST', '/api/v1/moho/device/transition', { body: { battery: 101 } }))
      .rejects.toMatchObject({ status: 400 });
    await expect(call('POST', '/api/v1/moho/device/transition', { body: { nope: true } }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('affinity adjust accepts a valid reason and single-bot omission, list reflects it', async () => {
    const adjusted = await call('POST', '/api/v1/moho/affinity/adjust', {
      body: { userId: 'u1', delta: 3, reason: 'kind', note: 'hi' },
    });
    expect(adjusted.body.data.affinity).toMatchObject({
      botId: 'main', userId: 'u1', score: 3, lastReason: 'kind',
    });

    const listed = await call('GET', '/api/v1/moho/affinity', {
      query: new URLSearchParams({ botId: 'main' }),
    });
    expect(listed.body.data.affinity).toHaveLength(1);

    await expect(call('POST', '/api/v1/moho/affinity/adjust', {
      body: { userId: 'u1', delta: 99 },
    })).rejects.toMatchObject({ status: 400 });
    await expect(call('POST', '/api/v1/moho/affinity/adjust', {
      body: { userId: 'u1', delta: 1, reason: 'bogus' },
    })).rejects.toMatchObject({ status: 400 });
    await expect(call('POST', '/api/v1/moho/affinity/adjust', {
      body: { botId: 'ghost', userId: 'u1', delta: 1 },
    })).rejects.toMatchObject({ status: 404 });
  });

  it('memory list/get/delete mirror legacy semantics incl. 404 and invalid key', async () => {
    await storage.save('semantic-memory:main:1', {
      id: '1', botId: 'main', channelId: 'c1', userId: 'u1', scope: 'private',
      text: 'hello', createdAt: 1700000000000,
      user: { id: 'u1' }, assistant: { id: 'main' },
    });

    const listed = await call('GET', '/api/v1/moho/memory', {
      query: new URLSearchParams({ limit: '50' }),
    });
    expect(listed.body.data.memories).toHaveLength(1);
    expect(listed.body.data.memories[0]).toMatchObject({ key: 'semantic-memory:main:1' });
    // metadata list must not leak text (legacy memory.metadata.read boundary)
    expect(listed.body.data.memories[0].text).toBeUndefined();

    const got = await call('GET', '/api/v1/moho/memory/{memory_key}', {
      params: { memory_key: 'semantic-memory:main:1' },
    });
    expect(got.body.data.memory.text).toBe('hello');

    const deleted = await call('DELETE', '/api/v1/moho/memory/{memory_key}', {
      params: { memory_key: 'semantic-memory:main:1' },
    });
    expect(deleted.body.data).toEqual({ deleted: true });

    await expect(call('GET', '/api/v1/moho/memory/{memory_key}', {
      params: { memory_key: 'semantic-memory:main:1' },
    })).rejects.toMatchObject({ status: 404 });
    await expect(call('GET', '/api/v1/moho/memory/{memory_key}', {
      params: { memory_key: 'bogus-key' },
    })).rejects.toMatchObject({ status: 400 });
    await expect(call('GET', '/api/v1/moho/memory', {
      query: new URLSearchParams({ scope: 'bogus' }),
    })).rejects.toMatchObject({ status: 400 });
  });

  it('jargon list/approve/reject validate like legacy', async () => {
    const listed = await call('GET', '/api/v1/moho/memory/jargon');
    expect(listed.body.data.entries).toEqual([]);

    const approved = await call('POST', '/api/v1/moho/memory/jargon/approve', {
      body: { id: 'missing' },
    });
    expect(approved.body.data.outcome).toBe('not-found');

    await expect(call('POST', '/api/v1/moho/memory/jargon/reject', { body: {} }))
      .rejects.toMatchObject({ status: 400 });
    await expect(call('GET', '/api/v1/moho/memory/jargon', {
      query: new URLSearchParams({ status: 'bogus' }),
    })).rejects.toMatchObject({ status: 400 });
  });

  it('world read/day-plan/schedule/tick/events/trust round-trip', async () => {
    const world = await call('GET', '/api/v1/moho/world');
    expect(world.body.data.world).toBeTypeOf('object');

    const plan = await call('GET', '/api/v1/moho/world/day-plan');
    expect(plan.body.data.plan.items.length).toBeGreaterThan(0);

    const schedule = await call('GET', '/api/v1/moho/world/schedule');
    expect(Array.isArray(schedule.body.data.schedule)).toBe(true);
    expect(Array.isArray(schedule.body.data.domains)).toBe(true);

    const ticked = await call('POST', '/api/v1/moho/world/tick', { body: {} });
    expect(ticked.body.data.world).toBeTypeOf('object');

    const event = await call('POST', '/api/v1/moho/world/events', {
      body: { type: 'note', text: 'hello world' },
    });
    expect(event.status).toBe(201);
    expect(event.body.data.world.events.at(-1)).toMatchObject({ type: 'note', text: 'hello world' });

    await expect(call('POST', '/api/v1/moho/world/schedule/{schedule_id}/trust', {
      params: { schedule_id: 'x' },
      body: { trust: 'bogus' },
    })).rejects.toMatchObject({ status: 400 });
  });
});

describe('v1 moho domain third batch (C-class) handlers', () => {
  const snapshot: Rec = {
    id: 'main', name: 'Main', running: true, adapter: 'discord',
    model: 'm1', provider: 'prov1', sessions: 3,
    gateway: { connected: true, ping: 42, reconnects: 1, username: 'bot', guilds: 2 },
    plugins: [{ id: 'p1', state: 'loaded', errors: 0 }],
    pipeline: {},
    modelHealth: {
      generatedAt: 1700000000000,
      profiles: [{
        profileId: 'prof1', modelId: 'm1', availability: 'available',
        circuit: 'closed', nextProbeAt: 0, consecutiveFailures: 0, latencyMs: 12,
      }],
      models: { m1: { availability: 'available', latencyMs: 12 } },
    },
    usage: { totals: async () => [{ day: '2026-12-12', totalTokens: 100 }] },
  };
  const snapDeps = { snapshots: () => [snapshot] };

  it('models catalog/dashboard/health/usage/provider-health read real stores', async () => {
    const catalog = await call('GET', '/api/v1/moho/models', {
      deps: { ...snapDeps, dataDir: root },
      query: new URLSearchParams({ task: 'reply' }),
    });
    expect(catalog.body.data.catalog.models.length).toBeGreaterThan(0);
    expect(Array.isArray(catalog.body.data.recommendations)).toBe(true);

    const dashboard = await call('GET', '/api/v1/moho/models/dashboard', { deps: snapDeps });
    expect(dashboard.body.data.dashboard.totals).toMatchObject({
      bots: 1, running: 1, models: 1, availableModels: 1,
    });
    expect(dashboard.body.data.dashboard.providers[0]).toMatchObject({ provider: 'prov1' });

    const health = await call('GET', '/api/v1/moho/models/health', {
      deps: { ...snapDeps, botControl: new BotControlFacade({ snapshots: () => [snapshot] } as never) },
    });
    expect(health.body.data.health.main.profiles[0].modelId).toBe('m1');

    const usage = await call('GET', '/api/v1/moho/models/usage/{bot_id}', {
      deps: snapDeps, params: { bot_id: 'main' },
    });
    expect(usage.body.data.usage).toMatchObject({ botId: 'main', provider: 'prov1' });
    expect(usage.body.data.usage.usage[0].totalTokens).toBe(100);
    await expect(call('GET', '/api/v1/moho/models/usage/{bot_id}', {
      deps: snapDeps, params: { bot_id: 'ghost' },
    })).rejects.toMatchObject({ status: 404 });

    const provider = await call('GET', '/api/v1/moho/models/health/{provider_id}', {
      deps: snapDeps, params: { provider_id: 'prov1' },
    });
    expect(provider.body.data.health.models[0]).toMatchObject({ modelId: 'm1' });
    await expect(call('GET', '/api/v1/moho/models/health/{provider_id}', {
      deps: snapDeps, params: { provider_id: 'ghost' },
    })).rejects.toMatchObject({ status: 404 });

    const metrics = await call('GET', '/api/v1/moho/metrics');
    expect(metrics.body.data.metrics).toHaveProperty('ai');
  });

  it('users/sessions/tokens round-trip through AdminAuthService with role ceilings', async () => {
    const auth = new AdminAuthService({ storage, scrypt: { N: 1024 } });
    const authDeps = { auth };

    const created = await call('POST', '/api/v1/moho/users', {
      deps: authDeps,
      body: { username: 'alice', password: 'alice-password-1', role: 'operator' },
    });
    expect(created.status).toBe(201);
    expect(created.body.data.user).toMatchObject({ username: 'alice', role: 'operator', enabled: true });
    expect(created.body.data.user.password).toBeUndefined();

    // admin 不得创建 developer（高于自身角色），与旧 assignableRole 一致
    await expect(call('POST', '/api/v1/moho/users', {
      deps: authDeps,
      body: { username: 'mallory', password: 'mallory-password-1', role: 'developer' },
    })).rejects.toMatchObject({ status: 403 });
    await expect(call('POST', '/api/v1/moho/users', {
      deps: authDeps,
      body: { username: 'bob', password: 'bob-password-123', role: 'bogus' },
    })).rejects.toMatchObject({ status: 400 });

    const listed = await call('GET', '/api/v1/moho/users', { deps: authDeps });
    expect(listed.body.data.users.map((u: Rec) => u.username)).toEqual(['alice']);

    const patched = await call('PATCH', '/api/v1/moho/users/{user_id}', {
      deps: authDeps, params: { user_id: 'alice' }, body: { enabled: false },
    });
    expect(patched.body.data.user.enabled).toBe(false);
    // operator 无 users.disable / users.role.assign 细粒度权限
    await expect(call('PATCH', '/api/v1/moho/users/{user_id}', {
      deps: authDeps, params: { user_id: 'alice' }, body: { enabled: true },
      principal: { id: 'op-1', role: 'operator', enabled: true },
    })).rejects.toMatchObject({ status: 403 });
    await expect(call('PATCH', '/api/v1/moho/users/{user_id}', {
      deps: authDeps, params: { user_id: 'ghost' }, body: { enabled: true },
    })).rejects.toMatchObject({ status: 404 });

    const rotated = await call('POST', '/api/v1/moho/users/{user_id}/password', {
      deps: authDeps, params: { user_id: 'alice' }, body: { password: 'alice-password-2' },
    });
    expect(rotated.body.data).toEqual({ changed: true });

    const sessions = await call('GET', '/api/v1/moho/auth/sessions', { deps: authDeps });
    expect(sessions.body.data.sessions).toEqual([]);
    await expect(call('DELETE', '/api/v1/moho/auth/sessions/{session_id}', {
      deps: authDeps, params: { session_id: 'missing' },
    })).rejects.toMatchObject({ status: 404 });

    const token = await call('POST', '/api/v1/moho/auth/temporary-tokens', {
      deps: authDeps, body: { label: 'ci', role: 'viewer', ttlMinutes: 60 },
    });
    expect(token.status).toBe(201);
    expect(typeof token.body.data.token).toBe('string');
    expect(token.body.data.record).toMatchObject({ label: 'ci', role: 'viewer' });
    // 不得创建高于自身角色的 token；ttlMinutes 必填
    await expect(call('POST', '/api/v1/moho/auth/temporary-tokens', {
      deps: authDeps, body: { label: 'esc', role: 'developer', ttlMinutes: 60 },
    })).rejects.toMatchObject({ status: 403 });
    await expect(call('POST', '/api/v1/moho/auth/temporary-tokens', {
      deps: authDeps, body: { label: 'x', role: 'viewer' },
    })).rejects.toMatchObject({ status: 400 });

    const tokens = await call('GET', '/api/v1/moho/auth/temporary-tokens', { deps: authDeps });
    expect(tokens.body.data.tokens).toHaveLength(1);
    const revoked = await call('DELETE', '/api/v1/moho/auth/temporary-tokens/{token_id}', {
      deps: authDeps, params: { token_id: token.body.data.record.id },
    });
    expect(revoked.body.data).toEqual({ revoked: true });
    await expect(call('DELETE', '/api/v1/moho/auth/temporary-tokens/{token_id}', {
      deps: authDeps, params: { token_id: token.body.data.record.id },
    })).rejects.toMatchObject({ status: 404 });
  });

  it('audit surfaces read real storage records and validate limits', async () => {
    await storage.save('admin-audit:0000000000000001:a1', {
      id: 'a1', at: '2026-12-12T00:00:00.000Z', actor: 'admin-1',
      action: 'v1.moho.users.create', outcome: 'allowed', detail: '',
      method: 'POST', path: '/api/v1/moho/users', status: 201,
    });
    await storage.save('plugin:main:operator:audit', [
      { ts: 2, action: 'tool.b', outcome: 'ok' },
      { ts: 1, action: 'tool.a', outcome: 'ok' },
    ]);
    await storage.save('disclosure-audit:d1', {
      id: 'd1', at: '2026-12-12T00:00:00.000Z', requesterCharacterId: 'main',
      targetCharacterId: 'other', subjectUserId: 'u1', topic: 't',
      gateResult: true, outcome: 'shared', summary: 's',
    });
    const ops = new OpsControlFacade({ storage, listTasks: () => [] });

    const audit = await call('GET', '/api/v1/moho/admin/audit', {
      deps: { ops }, query: new URLSearchParams({ limit: '50', actor: 'admin-1' }),
    });
    expect(audit.body.data.audit.items).toHaveLength(1);
    expect(audit.body.data.audit.items[0].action).toBe('v1.moho.users.create');
    await expect(call('GET', '/api/v1/moho/admin/audit', {})).rejects.toMatchObject({ status: 409 });

    const actions = await call('GET', '/api/v1/moho/admin/actions');
    expect(actions.body.data.actions.length).toBeGreaterThan(0);

    const operatorAudit = await call('GET', '/api/v1/moho/ops/operator-audit', {
      query: new URLSearchParams({ limit: '1' }),
    });
    expect(operatorAudit.body.data.entries).toEqual([{ ts: 2, action: 'tool.b', outcome: 'ok' }]);
    await expect(call('GET', '/api/v1/moho/ops/operator-audit', {
      query: new URLSearchParams({ limit: '201' }),
    })).rejects.toMatchObject({ status: 400 });

    const tools = await call('GET', '/api/v1/moho/ops/operator-tools');
    expect(tools.body.data.tools.length).toBeGreaterThan(0);
    expect(tools.body.data.tools[0]).toHaveProperty('name');

    const disclosure = await call('GET', '/api/v1/moho/social/disclosure-audit', {
      query: new URLSearchParams({ limit: '50', botId: 'main' }),
    });
    expect(disclosure.body.data.entries).toHaveLength(1);
    await expect(call('GET', '/api/v1/moho/social/disclosure-audit', {
      query: new URLSearchParams({ limit: '0' }),
    })).rejects.toMatchObject({ status: 400 });
  });

  it('discord-chat-log, gateway/plugins and guild reuse their facades', async () => {
    const chatLog = new DiscordChatLogBuffer();
    chatLog.record({
      platform: 'discord', direction: 'in', botId: 'main',
      channelId: 'c1', userId: 'u1', content: 'hello',
    });
    const log = await call('GET', '/api/v1/moho/ops/discord-chat-log', {
      deps: { discordChatLog: chatLog }, query: new URLSearchParams({ limit: '50' }),
    });
    expect(log.body.data.messages).toHaveLength(1);
    expect(log.body.data.messages[0]).toMatchObject({ channelId: 'c1', summary: 'hello' });
    await expect(call('GET', '/api/v1/moho/ops/discord-chat-log', {
      deps: { discordChatLog: chatLog }, query: new URLSearchParams({ direction: 'sideways' }),
    })).rejects.toMatchObject({ status: 400 });
    await expect(call('GET', '/api/v1/moho/ops/discord-chat-log', {}))
      .rejects.toMatchObject({ status: 409 });

    const botControl = new BotControlFacade({ snapshots: () => [snapshot] } as never);
    const gateway = await call('GET', '/api/v1/moho/bots/{bot_id}/gateway', {
      deps: { botControl }, params: { bot_id: 'main' },
    });
    expect(gateway.body.data.gateway).toMatchObject({ connected: true, ping: 42 });
    const plugins = await call('GET', '/api/v1/moho/bots/{bot_id}/plugins', {
      deps: { botControl }, params: { bot_id: 'main' },
    });
    expect(plugins.body.data.plugins).toEqual([{ id: 'p1', state: 'loaded', errors: 0 }]);
    await expect(call('GET', '/api/v1/moho/bots/{bot_id}/gateway', {
      deps: { botControl }, params: { bot_id: 'ghost' },
    })).rejects.toMatchObject({ code: 'bot_not_found' });

    const inventory = {
      guildId: 'g1', name: 'Guild', ownerId: 'u', communityEnabled: false,
      channels: [], roles: [],
    };
    const planner = new GuildPlanner({
      inventory: async () => inventory as never,
      apply: async () => ({ applied: 0, skipped: 0 }),
    });
    const guildDeps = { ...snapDeps, guildPlanner: planner };
    const inv = await call('GET', '/api/v1/moho/guild/inventory', {
      deps: guildDeps, query: new URLSearchParams({ guildId: 'g1' }),
    });
    expect(inv.body.data.inventory.guildId).toBe('g1');
    expect(inv.body.data.digest).toBe(inventoryDigest(inventory as never));
    await expect(call('GET', '/api/v1/moho/guild/inventory', { deps: guildDeps }))
      .rejects.toMatchObject({ status: 400 });

    const plan = await call('POST', '/api/v1/moho/guild/plan', {
      deps: guildDeps, body: { guildId: 'g1' },
    });
    expect(plan.body.data.plan.guildId).toBe('g1');
    expect(plan.body.data.inventoryDigest).toBe(inv.body.data.digest);

    const applied = await call('POST', '/api/v1/moho/guild/apply', {
      deps: guildDeps,
      body: {
        plan: plan.body.data.plan,
        expectedDigest: plan.body.data.inventoryDigest,
        idempotencyKey: 'req-1',
      },
    });
    expect(applied.body.data).toMatchObject({ applied: 0, idempotent: false });
    await expect(call('POST', '/api/v1/moho/guild/apply', {
      deps: guildDeps, body: { plan: plan.body.data.plan },
    })).rejects.toMatchObject({ status: 400 });
  });

  it('task pause/resume and future reconcile keep owner isolation', async () => {
    const tasks = new TaskManager({ logger: createNullLogger() });
    const id = tasks.spawn(async () => {}, { name: 'bot:world-tick', intervalMs: 60_000 });
    try {
      const taskControl = new TaskControlFacade({ tasks });
      const paused = await call('POST', '/api/v1/moho/tasks/{task_id}/pause', {
        deps: { taskControl }, params: { task_id: id },
      });
      expect(paused.body.data.task.state).toBe('paused');
      const resumed = await call('POST', '/api/v1/moho/tasks/{task_id}/resume', {
        deps: { taskControl }, params: { task_id: id },
      });
      expect(resumed.body.data.task.state).toBe('pending');
      await expect(call('POST', '/api/v1/moho/tasks/{task_id}/pause', {
        deps: { taskControl }, params: { task_id: 'ghost' },
      })).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      await tasks.stopAll();
    }

    const futureTasks = new FutureTaskStore(storage);
    const task = await futureTasks.schedule({
      type: 'discord.deliver', owner: 'admin-1',
      payload: { botId: 'main', channelId: '123', dedupeKey: 'k1', content: 'hi' },
    });
    // 非 uncertain 状态拒绝 reconcile（与旧 handler 一致）
    await expect(call('POST', '/api/v1/moho/tasks/future/{task_id}/reconcile', {
      deps: { futureTasks }, params: { task_id: task.id },
    })).rejects.toMatchObject({ status: 409 });
    await expect(call('POST', '/api/v1/moho/tasks/future/{task_id}/reconcile', {
      deps: { futureTasks }, params: { task_id: 'ghost' },
    })).rejects.toMatchObject({ status: 404 });

    // uncertain + outbox 已投递 -> reconcile 成功收尾；他人任务 owner 隔离 404
    await storage.save('future-task:unc1', {
      kind: 'future-task', recordVersion: 1, id: 'unc1', type: 'discord.deliver',
      payload: { botId: 'main', channelId: '123', dedupeKey: 'k2', content: 'hi' },
      scheduledAt: 0, createdAt: 0, status: 'uncertain',
      retryCount: 0, maxRetries: 3, timeoutMs: 1000, owner: 'someone-else',
    });
    await expect(call('POST', '/api/v1/moho/tasks/future/{task_id}/reconcile', {
      deps: { futureTasks }, params: { task_id: 'unc1' },
      principal: { id: 'op-1', role: 'operator', enabled: true },
    })).rejects.toMatchObject({ status: 404 });
    await storage.save('outbox:discord-delivery:k2', {
      kind: 'discord-delivery', dedupeKey: 'k2', botId: 'main', channelId: '123',
      content: 'hi', status: 'delivered', updatedAt: 1,
    });
    const reconciled = await call('POST', '/api/v1/moho/tasks/future/{task_id}/reconcile', {
      deps: { futureTasks }, params: { task_id: 'unc1' },
    });
    expect(reconciled.body.data.task.status).toBe('completed');
    expect(reconciled.body.data.record.status).toBe('delivered');
  });
});
