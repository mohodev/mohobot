import { afterEach, describe, expect, it } from 'vitest';

import { MemoryStorage } from '../storage/memory.js';
import { createNullLogger } from '../core/logger.js';
import {
  callerAllowed,
  commandTriggers,
  liveToolCommandPolicy,
  normalizeToolCommandPolicy,
  resetLiveToolCommandPolicyForTests,
  TOOL_COMMAND_POLICY_KEY,
  ToolCommandPolicyResolver,
  toolPolicyKey,
} from './tool-command-policy.js';

afterEach(() => resetLiveToolCommandPolicyForTests());

describe('tool-command-policy', () => {
  it('normalizes persisted records defensively', () => {
    const policy = normalizeToolCommandPolicy({
      tools: {
        'mcp:srv:search': { enabled: false, permission: 'admin' },
        'bad': { enabled: 'yes', permission: 'root' },
        'junk': 42,
      },
      commands: {
        'fun.hi': { alias: ' Hello ', aliases: ['Hey', 'hey', ''], permission: 'group_admin' },
        'x.y': { permission: 'root' },
      },
      updated_at: '2026-12-12T00:00:00Z',
    });
    expect(policy.tools).toEqual({ 'mcp:srv:search': { enabled: false, permission: 'admin' } });
    expect(policy.commands).toEqual({
      'fun.hi': { alias: 'hello', aliases: ['hey'], permission: 'group_admin' },
    });
    expect(normalizeToolCommandPolicy(null)).toEqual({ tools: {}, commands: {} });
    expect(normalizeToolCommandPolicy('junk')).toEqual({ tools: {}, commands: {} });
  });

  it('rename replaces the original trigger; aliases add triggers', () => {
    expect(commandTriggers('hi', undefined)).toEqual(['hi']);
    expect(commandTriggers('hi', { aliases: ['hey'] })).toEqual(['hi', 'hey']);
    expect(commandTriggers('hi', { alias: 'hello', aliases: ['hey'] })).toEqual(['hello', 'hey']);
    // Built-in extra triggers (Chinese admin aliases) drop on rename.
    expect(commandTriggers('favor', undefined, ['好感度'])).toEqual(['favor', '好感度']);
    expect(commandTriggers('favor', { alias: 'fav' }, ['好感度'])).toEqual(['fav']);
  });

  it('group-admin levels enforce as bot-manager-only', () => {
    expect(callerAllowed('admin', false)).toBe(false);
    expect(callerAllowed('group_admin', false)).toBe(false);
    expect(callerAllowed('shared_group_admin', true)).toBe(true);
    expect(callerAllowed('member', false)).toBe(true);
    expect(callerAllowed('everyone', false)).toBe(true);
    expect(callerAllowed(undefined, false)).toBe(true);
  });

  it('tool keys are source-qualified', () => {
    expect(toolPolicyKey('operator', 'MohoBot Operator', 'diag')).toBe('operator:diag');
    expect(toolPolicyKey('builtin', 'MohoBot Builtin', 'search_song')).toBe('builtin:search_song');
    expect(toolPolicyKey('mcp', 'srv', 'search')).toBe('mcp:srv:search');
  });

  it('resolver reads persisted policy and refreshes the live snapshot', async () => {
    const storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    await storage.save(TOOL_COMMAND_POLICY_KEY, {
      tools: { 'operator:diag': { enabled: false } },
      commands: {},
    });
    const resolver = new ToolCommandPolicyResolver(storage);
    const policy = await resolver.load();
    expect(policy.tools['operator:diag']).toEqual({ enabled: false });
    expect(liveToolCommandPolicy().tools['operator:diag']).toEqual({ enabled: false });
    await storage.close();
  });

  it('resolver fails open on storage errors', async () => {
    const resolver = new ToolCommandPolicyResolver({
      async get() { throw new Error('db down'); },
      async save() {},
    });
    expect(await resolver.load()).toEqual({ tools: {}, commands: {} });
  });
});
