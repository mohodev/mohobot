import { describe, expect, it } from 'vitest';
import { MemoryStorage } from '../storage/memory.js';
import { createNullLogger } from '../core/logger.js';
import type { MohoMessage } from '../core/types.js';
import { SessionPolicyResolver, routingKeysForUmo, unflattenConfig, umoForMessage } from './session-policy.js';

async function setup() {
  const storage = new MemoryStorage({ logger: createNullLogger() });
  await storage.init();
  return { storage, resolver: new SessionPolicyResolver(storage) };
}

function message(overrides: Partial<MohoMessage> = {}): MohoMessage {
  return {
    id: 'm1',
    platform: 'discord',
    botId: 'main',
    channel: { id: 'chan-1', dm: false },
    author: { id: 'user-1', username: 'alice', bot: false },
    content: 'hello',
    mentionsBot: true,
    attachments: [],
    createdAt: Date.now(),
    ...overrides,
  };
}

async function saveProfile(storage: MemoryStorage, id: string, config: Record<string, unknown>) {
  await storage.save(`v1-config:profile:${id}`, { id, name: id, config, createdAt: 1, updatedAt: 1 });
}

describe('session policy resolution', () => {
  it('umo + routing key shapes', () => {
    expect(umoForMessage(message())).toBe('main:GroupMessage:chan-1');
    expect(umoForMessage(message({ channel: { id: 'dm-1', dm: true } }))).toBe('main:FriendMessage:user-1');
    expect(routingKeysForUmo('main:GroupMessage:chan-1')).toEqual([
      'main:GroupMessage:chan-1', 'main:GroupMessage:*', 'main:*:*', 'main::', '*:GroupMessage:*', '*:*:*',
    ]);
    expect(unflattenConfig({ 'a.b': 1, c: { 'd.e': 2 } })).toEqual({ a: { b: 1 }, c: { d: { e: 2 } } });
  });

  it('defaults when nothing is routed', async () => {
    const { resolver } = await setup();
    const policy = await resolver.resolve(message());
    expect(policy?.profileId).toBe('default');
    expect(policy?.profileSource).toBe('default');
    expect(policy?.providerDisabled).toBe(false);
    expect(policy?.rateLimit).toBeUndefined();
  });

  it('config-route (wildcard) selects profile and consumed fields apply', async () => {
    const { storage, resolver } = await setup();
    await saveProfile(storage, 'quiet', {
      provider_settings: { enable: false, default_provider_id: 'p1' },
      platform_settings: {
        unique_session: true,
        id_blacklist: ['user-9', 42],
        rate_limit: { count: 2, time: 60, strategy: 'stall' },
      },
      disabled_plugins: ['plug-a'],
      plugin_set: ['plug-b'],
    });
    await storage.save('v1-misc:config-routes', { routing: { 'main:GroupMessage:*': 'quiet' }, updated_at: '' });

    const policy = await resolver.resolve(message());
    expect(policy?.profileId).toBe('quiet');
    expect(policy?.profileSource).toBe('config-route');
    expect(policy?.providerDisabled).toBe(true);
    expect(policy?.uniqueSession).toBe(true);
    expect(policy?.idBlacklist).toEqual(['user-9', '42']);
    expect(policy?.rateLimit).toEqual({ count: 2, windowMs: 60_000 });
    expect(policy?.disabledPlugins).toEqual(['plug-a']);
    expect(policy?.pluginSetRestricted).toBe(true);
    expect(policy?.pluginSet).toEqual(['plug-b']);
  });

  it('precedence: session rule > config-route > session-group; overrides layer', async () => {
    const { storage, resolver } = await setup();
    await saveProfile(storage, 'group-profile', {
      platform_settings: { rate_limit: { count: 5, time: 60 } },
    });
    await saveProfile(storage, 'routed-profile', {
      platform_settings: { rate_limit: { count: 3, time: 60 } },
    });
    await saveProfile(storage, 'rule-profile', {
      provider_settings: { enable: true },
      platform_settings: { rate_limit: { count: 1, time: 30 } },
    });
    await storage.save('v1-misc:session-group:g1', {
      id: 'g1', name: 'g', umos: ['main:GroupMessage:chan-1'],
      profile_id: 'group-profile',
      rules: { config_overrides: { 'platform_settings.unique_session': true } },
      created_at: '', updated_at: '',
    });
    await storage.save('v1-misc:config-routes', { routing: { 'main:GroupMessage:chan-1': 'routed-profile' }, updated_at: '' });

    let policy = await resolver.resolve(message());
    expect(policy?.profileId).toBe('routed-profile');
    expect(policy?.profileSource).toBe('config-route');
    expect(policy?.rateLimit).toEqual({ count: 3, windowMs: 60_000 });
    // Group overrides still layer under the routed profile.
    expect(policy?.uniqueSession).toBe(true);

    await storage.save(`v1-misc:session-rule:${encodeURIComponent('main:GroupMessage:chan-1')}`, {
      umo: 'main:GroupMessage:chan-1',
      profile_id: 'rule-profile',
      user_alias: '',
      rules: { config_overrides: { provider_settings: { enable: false } } },
      updated_at: '',
    });
    policy = await resolver.resolve(message());
    expect(policy?.profileId).toBe('rule-profile');
    expect(policy?.profileSource).toBe('session-rule');
    expect(policy?.providerDisabled).toBe(true); // session override wins
    expect(policy?.rateLimit).toEqual({ count: 1, windowMs: 30_000 });
  });

  it('group default profile applies when no route/rule exists', async () => {
    const { storage, resolver } = await setup();
    await saveProfile(storage, 'group-profile', { provider_settings: { enable: false } });
    await storage.save('v1-misc:session-group:g1', {
      id: 'g1', name: 'g', umos: ['main:GroupMessage:chan-1'], profile_id: 'group-profile',
      rules: {}, created_at: '', updated_at: '',
    });
    const policy = await resolver.resolve(message());
    expect(policy?.profileId).toBe('group-profile');
    expect(policy?.profileSource).toBe('session-group');
    expect(policy?.providerDisabled).toBe(true);
  });

  it('missing routed profile degrades to defaults, storage errors fail open', async () => {
    const { storage, resolver } = await setup();
    await storage.save('v1-misc:config-routes', { routing: { 'main:*:*': 'gone' }, updated_at: '' });
    const policy = await resolver.resolve(message());
    expect(policy?.profileId).toBe('gone');
    expect(policy?.providerDisabled).toBe(false);

    const broken = new SessionPolicyResolver({
      get: async () => { throw new Error('db down'); },
      query: async () => { throw new Error('db down'); },
    });
    expect(await broken.resolve(message())).toBeUndefined();
  });
});

describe('per-session provider/service switches (AstrBot 4.28 batch shapes)', () => {
  it('session_provider + session_service on the rule resolve into the policy', async () => {
    const { storage, resolver } = await setup();
    await storage.save(`v1-misc:session-rule:${encodeURIComponent('main:GroupMessage:chan-1')}`, {
      umo: 'main:GroupMessage:chan-1',
      profile_id: null,
      user_alias: '',
      rules: {
        session_provider: { chat_completion: 'alt/model', text_to_speech: 'tts/voice' },
        session_service: { session_enabled: true, llm_enabled: false, tts_enabled: false },
        config_overrides: { provider_settings: { enable: false, default_provider_id: 'alt/model' } },
      },
      updated_at: '',
    });
    const policy = await resolver.resolve(message());
    expect(policy?.chatProviderId).toBe('alt/model');
    expect(policy?.ttsProviderId).toBe('tts/voice');
    expect(policy?.sessionEnabled).toBe(true);
    expect(policy?.llmEnabled).toBe(false);
    expect(policy?.ttsEnabled).toBe(false);
    expect(policy?.providerDisabled).toBe(true);
  });
});
