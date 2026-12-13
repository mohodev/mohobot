import test from 'node:test';
import assert from 'node:assert/strict';

import {
  availabilityMeta,
  channelKindLabel,
  circuitMeta,
  formatEpoch,
  formatLatencyMs,
  formatSigned,
  guildActionText,
  memoryScopeLabel,
  modelEventKindLabel,
  normalizeBotUsage,
  normalizeDayPlan,
  normalizeGateway,
  normalizeGuildInventory,
  normalizeGuildPlan,
  normalizeHealthByBot,
  normalizeMemoryDetail,
  normalizeModelCatalog,
  normalizeModelDashboard,
  normalizeProviderHealth,
} from '../src/views/moho/displayFormat.mjs';

test('availability / circuit badges map known states and pass through unknown', () => {
  assert.deepEqual(availabilityMeta('available'), { label: '可用', color: 'success' });
  assert.deepEqual(availabilityMeta('open'), { label: '熔断中', color: 'error' });
  assert.deepEqual(availabilityMeta('weird'), { label: 'weird', color: 'default' });
  assert.deepEqual(availabilityMeta(undefined), { label: '未知', color: 'default' });
  assert.deepEqual(circuitMeta('half-open'), { label: '半开', color: 'warning' });
  assert.deepEqual(circuitMeta(''), { label: '—', color: 'default' });
});

test('formatLatencyMs / formatSigned / formatEpoch handle missing values', () => {
  assert.equal(formatLatencyMs(123.6), '124 ms');
  assert.equal(formatLatencyMs(-1), '—');
  assert.equal(formatLatencyMs(null), '—');
  assert.equal(formatSigned(0.18), '+0.18');
  assert.equal(formatSigned(-0.25), '-0.25');
  assert.equal(formatSigned(0), '0');
  assert.equal(formatSigned(undefined), '—');
  assert.match(formatEpoch(1735689600000), /2025/);
  assert.match(formatEpoch(1735689600), /2025/);
  assert.match(formatEpoch('2025-01-01T00:00:00.000Z'), /2025/);
  assert.equal(formatEpoch(null), '—');
  assert.equal(formatEpoch(0), '—');
});

test('normalizeModelDashboard reads envelope overview with bots/providers/events', () => {
  const dashboard = normalizeModelDashboard({
    ok: true,
    dashboard: {
      generatedAt: 1735689600000,
      totals: { bots: 2, running: 1, models: 3, availableModels: 2 },
      bots: [{
        botId: 'b1', botName: 'Bot One', running: true, provider: 'openai', model: 'gpt-x',
        sessions: 4, usage: { calls: 5, input: 10, output: 20 },
        health: { generatedAt: 1, models: [{ modelId: 'gpt-x', availability: 'available', latencyMs: 42 }] },
      }],
      providers: [{
        provider: 'openai', modelCount: 2, availableCount: 1, avgLatencyMs: 50,
        models: [{ modelId: 'gpt-x', availability: 'stale', consecutiveFailures: 1 }],
      }],
      events: [{ at: 1735689600000, kind: 'fallback', lane: 'chat', model: 'gpt-x', detail: 'switched' }],
    },
  });
  assert.deepEqual(dashboard.totals, { bots: 2, running: 1, models: 3, availableModels: 2 });
  assert.equal(dashboard.bots[0].usage.calls, 5);
  assert.equal(dashboard.bots[0].healthModels[0].latencyMs, 42);
  assert.equal(dashboard.providers[0].models[0].availability, 'stale');
  assert.equal(dashboard.events[0].kindLabel, '回退');
  assert.equal(modelEventKindLabel('lane'), '路由');
  assert.deepEqual(normalizeModelDashboard(null).bots, []);
});

test('normalizeHealthByBot groups per-bot snapshots and unconfigured state', () => {
  const groups = normalizeHealthByBot({
    ok: true,
    health: {
      b1: {
        generatedAt: 1735689600000,
        profiles: [{ profileId: 'p1', modelId: 'm1', availability: 'available', circuit: 'closed', latencyMs: 30, consecutiveFailures: 0, checkedAt: 1735689600000 }],
        models: {},
      },
      b2: { configured: false },
    },
  });
  assert.equal(groups.length, 2);
  assert.equal(groups[0].botId, 'b1');
  assert.equal(groups[0].configured, true);
  assert.equal(groups[0].profiles[0].modelId, 'm1');
  assert.deepEqual(groups[1], { botId: 'b2', configured: false, generatedAt: null, profiles: [] });
  assert.deepEqual(normalizeHealthByBot({ health: { configured: false } }), [
    { botId: '', configured: false, generatedAt: null, profiles: [] },
  ]);
});

test('normalizeProviderHealth / normalizeBotUsage unwrap envelopes and total usage', () => {
  const provider = normalizeProviderHealth({
    health: {
      provider: 'openai', avgLatencyMs: null, availableCount: 1, totalCount: 2,
      bots: [{ botId: 'b1', botName: 'Bot One', model: 'gpt-x' }],
      models: [{ modelId: 'gpt-x', availability: 'available', circuit: 'closed' }],
    },
  });
  assert.equal(provider.provider, 'openai');
  assert.equal(provider.avgLatencyMs, null);
  assert.equal(provider.bots[0].botName, 'Bot One');

  const usage = normalizeBotUsage({
    usage: {
      botId: 'b1', botName: 'Bot One', running: true, provider: 'openai', model: 'gpt-x',
      health: null,
      usage: [
        { module: 'chat', name: 'reply', calls: 2, input: 10, output: 5 },
        { module: 'tool', name: 'search', calls: 1, input: 3, output: 2 },
      ],
    },
  });
  assert.deepEqual(usage.totals, { calls: 3, input: 13, output: 7 });
  assert.equal(usage.rows.length, 2);
  // 裸 detail（usage 字段本身是数组）也不能被误拆。
  assert.equal(normalizeBotUsage({ botId: 'b2', usage: [] }).botId, 'b2');
});

test('normalizeModelCatalog reads catalog envelope, not top-level models', () => {
  const catalog = normalizeModelCatalog({
    ok: true,
    catalog: {
      source: 'https://example.com/models', fetchedAt: '2025-01-01T00:00:00.000Z',
      totalModels: 124, freeEndpointCount: 57,
      models: [{
        id: 'meta/muse', publisher: 'Meta', description: 'demo',
        capabilities: ['chat', 'vision'], freeEndpoint: true, downloadable: false,
        sourceUrl: 'https://example.com/muse', observedAt: '2025-01-01',
      }],
    },
  });
  assert.equal(catalog.totalModels, 124);
  assert.equal(catalog.freeEndpointCount, 57);
  assert.deepEqual(catalog.models[0].capabilities, ['chat', 'vision']);
  assert.equal(catalog.models[0].freeEndpoint, true);
  assert.deepEqual(normalizeModelCatalog({}).models, []);
});

test('normalizeGateway treats ping -1 as unknown', () => {
  assert.deepEqual(
    normalizeGateway({ gateway: { connected: true, ping: 42, username: 'moho', guilds: 3, reconnects: 1 } }),
    {
      connected: true, state: 'connected', configured: true, fallback: false,
      fallbackReason: undefined, platform: undefined,
      ping: 42, username: 'moho', guilds: 3, reconnects: 1,
    },
  );
  assert.equal(normalizeGateway({ connected: false, ping: -1, reconnects: 0 }).ping, null);
});

test('guild inventory / plan normalize with digest and action text', () => {
  const inventory = normalizeGuildInventory({
    ok: true,
    digest: 'abc123',
    inventory: {
      guildId: 'g1', name: 'Guild', ownerId: 'u1', communityEnabled: false,
      channels: [{ id: 'c1', name: 'general', kind: 'text', parentId: 'cat1', position: 0, topic: 'hi' }],
      roles: [{ id: 'r1', name: 'admin', position: 5, managed: true }],
    },
  });
  assert.equal(inventory.digest, 'abc123');
  assert.equal(inventory.channels[0].kindLabel, '文字频道');
  assert.equal(channelKindLabel('category'), '分类');
  assert.equal(inventory.roles[0].managed, true);

  const plan = normalizeGuildPlan({
    ok: true,
    inventoryDigest: 'abc123',
    plan: {
      guildId: 'g1', generatedAt: '2025-01-01T00:00:00.000Z', communityEnabled: false,
      summary: { create: 2, move: 1, rename: 0, topic: 1 },
      preservedChannelIds: ['c9'],
      actions: [
        { kind: 'create-category', name: '聊天' },
        { kind: 'create-text', category: '聊天', name: '闲聊', topic: '随便聊' },
        { kind: 'move-channel', channelId: 'c1', category: '聊天' },
        { kind: 'set-topic', channelId: 'c2', topic: '新主题' },
      ],
    },
  });
  assert.equal(plan.digest, 'abc123');
  assert.deepEqual(plan.summary, { create: 2, move: 1, rename: 0, topic: 1 });
  assert.equal(plan.preservedCount, 1);
  assert.equal(plan.actions[1].kindLabel, '创建文字频道');
  assert.match(plan.actions[1].detail, /闲聊/);
  assert.equal(guildActionText({ kind: 'rename-channel', channelId: 'c1', name: 'new' }).detail, 'c1 → new');
  assert.equal(guildActionText({ kind: 'mystery' }).kindLabel, 'mystery');
});

test('normalizeDayPlan labels source and keeps items', () => {
  const plan = normalizeDayPlan({
    plan: {
      date: '2025-01-01', source: 'rules',
      items: [{ at: '08:00', activity: '醒来', location: 'online', reason: '开始', energyCost: 0.08 }],
    },
  });
  assert.equal(plan.sourceLabel, '规则生成');
  assert.equal(plan.items[0].activity, '醒来');
  assert.equal(normalizeDayPlan({ date: '2025-01-02', source: 'model', items: [] }).sourceLabel, '模型生成');
});

test('normalizeMemoryDetail structures metadata, text and messages', () => {
  const detail = normalizeMemoryDetail({
    memory: {
      id: 'm1', key: 'semantic-memory:b1:m1', botId: 'b1', channelId: 'c1', userId: 'u1',
      scope: 'private', createdAt: 1735689600000, textLength: 12, textHash: 'deadbeef',
      hasEmbedding: true, embeddingModel: 'embed-x', text: '记得这件事',
      user: { role: 'user', content: '记住' },
      assistant: { role: 'assistant', content: '好的' },
    },
  });
  assert.equal(detail.scopeLabel, '私有');
  assert.equal(memoryScopeLabel('shared'), '共享');
  assert.equal(detail.text, '记得这件事');
  assert.equal(detail.user.content, '记住');
  assert.equal(detail.assistant.content, '好的');
  // 列表行兜底：无文本/消息时为 null，不抛错。
  const row = normalizeMemoryDetail({ id: 'm2', scope: 'relationship' });
  assert.equal(row.scopeLabel, '关系');
  assert.equal(row.user, null);
  assert.equal(row.text, '');
});
