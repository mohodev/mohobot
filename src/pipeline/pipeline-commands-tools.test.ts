/**
 * Commands/tools governance at dispatch: persisted policy
 * (`v1-misc:commands-tools-policy`) controls plugin command and built-in
 * admin command triggers (rename/aliases), enabled state and permission
 * level in the pipeline `?` path.
 */
import { describe, expect, it } from 'vitest';

import {
  AIConfigSchema, BotConfigSchema, MediaConfigSchema, MemoryConfigSchema,
  SessionConfigSchema,
} from '../config/schema.js';
import { EventBus } from '../core/event.js';
import { createNullLogger } from '../core/logger.js';
import type { MohoMessage } from '../core/types.js';
import type { SessionManagerLike } from '../session/types.js';
import type { PluginManager } from '../plugins/manager.js';
import { MemoryStorage } from '../storage/memory.js';
import { MessagePipeline } from './pipeline.js';
import { TopicBuffer } from './topic-buffer.js';
import { TOOL_COMMAND_POLICY_KEY, type ToolCommandPolicy } from './tool-command-policy.js';

async function build(policy: ToolCommandPolicy) {
  const base = BotConfigSchema.parse({
    id: 'main', rateLimit: { enabled: false },
    admin: { enabled: true, userIds: ['admin1'] },
  });
  const config = {
    ...base,
    ai: AIConfigSchema.parse({ ...base.ai, apiKey: 'test-key-123456', maxTokens: 0 }),
    session: SessionConfigSchema.parse({ ...base.session, persist: false }),
    memory: MemoryConfigSchema.parse(base.memory),
    media: (() => {
      const media = MediaConfigSchema.parse(base.media);
      return { ...media, vision: { ...media.vision, apiKey: '' }, ocr: { ...media.ocr, apiKey: '' } };
    })(),
  };
  const sessions: SessionManagerLike = {
    async get() { return { key: 'k', botId: 'main', channelId: 'c', userId: 'u', messages: [], updatedAt: 0 }; },
    async append() {},
    async buildContext(_key, systemPrompt) { return [{ role: 'system', content: systemPrompt }]; },
    async clear() {}, async sweep() { return 0; }, size() { return 1; },
  };
  const storage = new MemoryStorage({ logger: createNullLogger() });
  await storage.init();
  await storage.save(TOOL_COMMAND_POLICY_KEY, policy);

  const executed: string[] = [];
  const plugins = {
    async runMessageHooks() { return {}; },
    isTriggerContent() { return false; },
    list() { return [{ id: 'fun' }, { id: 'operator' }]; },
    commands() {
      return new Map([
        ['hi', { pluginId: 'fun', command: { name: 'hi', description: 'say hi', execute: async () => 'hi there' } }],
        ['op', { pluginId: 'operator', command: { name: 'op', description: 'operator', execute: async () => 'op ran' } }],
      ]);
    },
    async executeCommand(name: string) {
      executed.push(name);
      return name === 'hi' ? 'hi there' : 'op ran';
    },
  } as unknown as PluginManager;

  const outgoing: string[] = [];
  const pipeline = new MessagePipeline({
    config, sessions, plugins, storage,
    usage: {
      async report() { return 'usage report'; },
      async sessionReport() { return 'session usage'; },
    },
    topicBuffer: new TopicBuffer({ quietMs: 5 }),
    provider: {
      name: 'test', model: 'test',
      async chat() { throw new Error('model must not be called for ? commands'); },
      async health() { return { ok: true }; },
    },
    events: new EventBus(), logger: createNullLogger(),
    send: async (out) => { outgoing.push(out.content); },
  });
  return {
    outgoing, executed,
    async run(content: string, admin = false) {
      const message: MohoMessage = {
        id: `m-${outgoing.length}-${executed.length}`, platform: 'discord', botId: 'main',
        channel: { id: 'c', dm: false },
        author: admin
          ? { id: 'admin1', username: 'admin', bot: false, isBotManager: true }
          : { id: 'u9', username: 'user', bot: false },
        content, mentionsBot: false, attachments: [], createdAt: 1,
      };
      await pipeline.handle(message);
    },
  };
}

describe('plugin command dispatch under policy', () => {
  it('dispatches a member plugin command via ? prefix', async () => {
    const h = await build({ tools: {}, commands: {} });
    await h.run('?hi');
    expect(h.executed).toEqual(['hi']);
    expect(h.outgoing).toEqual(['hi there']);
  });

  it('disabled plugin command does not dispatch; admin is told why', async () => {
    const h = await build({ tools: {}, commands: { 'fun.hi': { enabled: false } } });
    await h.run('?hi');
    expect(h.executed).toEqual([]);
    expect(h.outgoing).toEqual([]);
    await h.run('?hi', true);
    expect(h.executed).toEqual([]);
    expect(h.outgoing[0]).toContain('已在管理面板禁用');
  });

  it('rename replaces the trigger and aliases add triggers', async () => {
    const h = await build({
      tools: {},
      commands: { 'fun.hi': { alias: 'hello', aliases: ['hey'] } },
    });
    await h.run('?hi');
    expect(h.executed).toEqual([]);
    await h.run('?hello');
    await h.run('?hey');
    expect(h.executed).toEqual(['hi', 'hi']);
  });

  it('admin permission denies members silently, allows bot managers', async () => {
    const h = await build({
      tools: {},
      commands: { 'fun.hi': { permission: 'admin' } },
    });
    await h.run('?hi');
    expect(h.executed).toEqual([]);
    expect(h.outgoing).toEqual([]);
    await h.run('?hi', true);
    expect(h.executed).toEqual(['hi']);
  });
});

describe('built-in admin commands under policy', () => {
  it('disabled admin command does not run', async () => {
    const h = await build({ tools: {}, commands: { 'admin.usage': { enabled: false } } });
    await h.run('?用量', true);
    expect(h.outgoing[0]).toContain('已在管理面板禁用');
  });

  it('member permission lets non-admins run an admin command', async () => {
    const h = await build({ tools: {}, commands: { 'admin.usage': { permission: 'member' } } });
    await h.run('?用量');
    expect(h.outgoing).toEqual(['usage report']);
  });

  it('default admin permission keeps non-admins silent', async () => {
    const h = await build({ tools: {}, commands: {} });
    await h.run('?用量');
    expect(h.outgoing).toEqual([]);
  });

  it('renamed admin command drops the Chinese alias trigger', async () => {
    const h = await build({ tools: {}, commands: { 'admin.usage': { alias: 'stats' } } });
    await h.run('?用量', true);
    expect(h.outgoing).toEqual([]);
    await h.run('?stats', true);
    expect(h.outgoing).toEqual(['usage report']);
  });
});

describe('operator sub-tool gate', () => {
  it('disabled operator tool is blocked at ?op dispatch', async () => {
    const h = await build({ tools: { 'operator:diag': { enabled: false } }, commands: {} });
    await h.run('?op diag health', true);
    expect(h.executed).toEqual([]);
    expect(h.outgoing[0]).toContain('运维工具 diag 已在管理面板禁用');
  });

  it('operator tool defaults to admin-only', async () => {
    const h = await build({ tools: {}, commands: {} });
    await h.run('?op diag health');
    expect(h.executed).toEqual([]);
    await h.run('?op diag health', true);
    expect(h.executed).toEqual(['op']);
  });

  it('member permission on the tool lets members through the gate', async () => {
    const h = await build({
      tools: { 'operator:diag': { permission: 'member' } }, commands: {},
    });
    await h.run('?op diag health');
    expect(h.executed).toEqual(['op']);
  });

  it('renamed operator tool dispatches via its alias only', async () => {
    const h = await build({
      tools: {}, commands: { 'operator.diag': { alias: 'doctor' } },
    });
    await h.run('?op diag health', true);
    expect(h.executed).toEqual([]);
    await h.run('?op doctor health', true);
    expect(h.executed).toEqual(['op']);
  });
});
