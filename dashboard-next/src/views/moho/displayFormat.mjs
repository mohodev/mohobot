// moa 专属页（views/moho）的纯展示格式化：无 Vue / 无网络，
// 供页面与 node --test 共用。只回状态码/数值，文案由页面经 i18n
// （moho.* 域）渲染，本模块不含用户可见文案。
// 数据形状以后端投影为准，容忍信封（{ ok, ...payload }）与裸 payload 两种入参：
// - 模型总览 / 供应商健康 / Bot 用量：src/ai/model-operations.ts
// - 模型健康（按 botId 分组的 HealthSnapshot）：src/ai/health-coordinator.ts
// - 模型目录（/api/v1/moho/models 的 catalog）：src/ai/model-catalog.ts
// - 网关 GatewayControlView：src/admin/bot-control.ts
// - Discord 清单 / 规划 GuildInventory / GuildPlan：src/platform/guild.ts

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function asString(value) {
  return typeof value === 'string' ? value : '';
}
function asNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function asCount(value) {
  const n = asNumber(value);
  return n === null ? 0 : n;
}
function asArray(value) {
  return Array.isArray(value) ? value : [];
}
/** 信封里取字段；没有就把入参本身当 payload。 */
function unwrap(raw, key) {
  const row = isRecord(raw) ? raw : {};
  return isRecord(row[key]) ? row[key] : row;
}

/* ------------------------------------------------------------ 通用徽标/格式 */

const AVAILABILITY_TONES = {
  available: 'success',
  stale: 'warning',
  unknown: 'default',
  unavailable: 'error',
  open: 'error',
};

/** 可用性状态码 → 徽标色调；文案键 moho.models.availability.<code>。 */
export function availabilityTone(state) {
  return AVAILABILITY_TONES[state] || 'default';
}

const CIRCUIT_TONES = {
  closed: 'success',
  'half-open': 'warning',
  open: 'error',
};

/** 熔断器状态码 → 徽标色调；文案键 moho.models.circuit.<code>。 */
export function circuitTone(circuit) {
  return CIRCUIT_TONES[circuit] || 'default';
}

/** 延迟毫秒 → "123 ms"；缺失/负数（后端用 -1 表示未知）→ "—"。 */
export function formatLatencyMs(value) {
  const n = asNumber(value);
  if (n === null || n < 0) return '—';
  return `${Math.round(n)} ms`;
}

/** epoch 秒/毫秒或 ISO 字符串 → 本地时间字符串；无法解析 → "—"。 */
export function formatEpoch(value) {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toLocaleString();
    return value;
  }
  const n = asNumber(value) ?? (typeof value === 'string' ? asNumber(Number(value)) : null);
  if (n === null || n <= 0) return '—';
  return new Date(n < 1e12 ? n * 1000 : n).toLocaleString();
}

/* ------------------------------------------------------------------ 模型页 */

function normalizeProfileRow(raw) {
  const row = isRecord(raw) ? raw : {};
  return {
    profileId: asString(row.profileId),
    modelId: asString(row.modelId),
    availability: asString(row.availability) || 'unknown',
    circuit: asString(row.circuit),
    latencyMs: asNumber(row.latencyMs),
    consecutiveFailures: asCount(row.consecutiveFailures),
    checkedAt: asNumber(row.checkedAt),
    nextProbeAt: asNumber(row.nextProbeAt),
    retryAt: asNumber(row.retryAt),
  };
}

/** ModelOperationsSnapshot（{ models: [...] }）→ 档案行。 */
function profileRowsFromOps(snapshot) {
  const row = isRecord(snapshot) ? snapshot : {};
  return asArray(row.models).map(normalizeProfileRow);
}

export function normalizeModelDashboard(raw) {
  const overview = unwrap(raw, 'dashboard');
  const totals = isRecord(overview.totals) ? overview.totals : {};
  return {
    generatedAt: asNumber(overview.generatedAt),
    totals: {
      bots: asCount(totals.bots),
      running: asCount(totals.running),
      models: asCount(totals.models),
      availableModels: asCount(totals.availableModels),
    },
    bots: asArray(overview.bots).map((rawBot) => {
      const bot = isRecord(rawBot) ? rawBot : {};
      const usage = isRecord(bot.usage) ? bot.usage : null;
      return {
        botId: asString(bot.botId),
        botName: asString(bot.botName) || asString(bot.botId),
        running: bot.running === true,
        provider: asString(bot.provider),
        model: asString(bot.model),
        sessions: asCount(bot.sessions),
        usage: usage
          ? { calls: asCount(usage.calls), input: asCount(usage.input), output: asCount(usage.output) }
          : null,
        healthModels: profileRowsFromOps(bot.health),
      };
    }),
    providers: asArray(overview.providers).map((rawProvider) => {
      const provider = isRecord(rawProvider) ? rawProvider : {};
      return {
        provider: asString(provider.provider),
        modelCount: asCount(provider.modelCount),
        availableCount: asCount(provider.availableCount),
        avgLatencyMs: asNumber(provider.avgLatencyMs),
        models: asArray(provider.models).map(normalizeProfileRow),
      };
    }),
    events: asArray(overview.events).map((rawEvent) => {
      const event = isRecord(rawEvent) ? rawEvent : {};
      return {
        at: asNumber(event.at),
        kind: asString(event.kind),
        lane: asString(event.lane),
        model: asString(event.model),
        detail: asString(event.detail),
      };
    }),
  };
}

/**
 * /api/v1/moho/models/health 的 health 字段：{ [botId]: HealthSnapshot | { configured:false } }，
 * 未配置时整体为 { configured:false }。统一成按 Bot 分组列表。
 */
export function normalizeHealthByBot(raw) {
  const health = unwrap(raw, 'health');
  if (!isRecord(health)) return [];
  if (health.configured === false) {
    return [{ botId: '', configured: false, generatedAt: null, profiles: [] }];
  }
  if (Array.isArray(health.profiles)) {
    return [healthGroup('', health)];
  }
  return Object.entries(health).map(([botId, snapshot]) => healthGroup(botId, snapshot));
}

function healthGroup(botId, snapshot) {
  const row = isRecord(snapshot) ? snapshot : {};
  if (row.configured === false) {
    return { botId, configured: false, generatedAt: null, profiles: [] };
  }
  return {
    botId,
    configured: true,
    generatedAt: asNumber(row.generatedAt),
    profiles: asArray(row.profiles).map(normalizeProfileRow),
  };
}

export function normalizeProviderHealth(raw) {
  const detail = unwrap(raw, 'health');
  return {
    provider: asString(detail.provider),
    avgLatencyMs: asNumber(detail.avgLatencyMs),
    availableCount: asCount(detail.availableCount),
    totalCount: asCount(detail.totalCount),
    bots: asArray(detail.bots).map((rawBot) => {
      const bot = isRecord(rawBot) ? rawBot : {};
      return {
        botId: asString(bot.botId),
        botName: asString(bot.botName) || asString(bot.botId),
        model: asString(bot.model),
      };
    }),
    models: asArray(detail.models).map(normalizeProfileRow),
  };
}

export function normalizeBotUsage(raw) {
  const detail = unwrap(raw, 'usage');
  const rows = asArray(detail.usage).map((rawRow) => {
    const row = isRecord(rawRow) ? rawRow : {};
    return {
      module: asString(row.module),
      name: asString(row.name),
      calls: asCount(row.calls),
      input: asCount(row.input),
      output: asCount(row.output),
    };
  });
  return {
    botId: asString(detail.botId),
    botName: asString(detail.botName) || asString(detail.botId),
    running: detail.running === true,
    provider: asString(detail.provider),
    model: asString(detail.model),
    rows,
    totals: {
      calls: rows.reduce((sum, row) => sum + row.calls, 0),
      input: rows.reduce((sum, row) => sum + row.input, 0),
      output: rows.reduce((sum, row) => sum + row.output, 0),
    },
    healthModels: profileRowsFromOps(detail.health),
  };
}

/** /api/v1/moho/models 的 catalog（ModelCatalogSnapshot）。 */
export function normalizeModelCatalog(raw) {
  const catalog = unwrap(raw, 'catalog');
  const models = asArray(catalog.models).map((rawModel) => {
    const model = isRecord(rawModel) ? rawModel : {};
    return {
      id: asString(model.id),
      publisher: asString(model.publisher),
      description: asString(model.description),
      capabilities: asArray(model.capabilities).map(asString).filter(Boolean),
      freeEndpoint: model.freeEndpoint === true,
      downloadable: model.downloadable === true,
      sourceUrl: asString(model.sourceUrl),
      observedAt: asString(model.observedAt),
    };
  });
  return {
    source: asString(catalog.source),
    fetchedAt: asString(catalog.fetchedAt),
    totalModels: asNumber(catalog.totalModels) ?? models.length,
    freeEndpointCount:
      asNumber(catalog.freeEndpointCount) ?? models.filter((m) => m.freeEndpoint).length,
    models,
  };
}

/* ---------------------------------------------------------------- 机器人页 */

export function normalizeGateway(raw) {
  const gateway = unwrap(raw, 'gateway');
  const ping = asNumber(gateway.ping);
  return {
    connected: gateway.connected === true,
    state: asString(gateway.state) || (gateway.connected === true ? 'connected' : 'disconnected'),
    configured: typeof gateway.configured === 'boolean' ? gateway.configured : gateway.connected === true,
    fallback: gateway.fallback === true,
    fallbackReason: asString(gateway.fallbackReason) || undefined,
    platform: asString(gateway.platform) || undefined,
    ping: ping !== null && ping >= 0 ? ping : null,
    username: asString(gateway.username),
    guilds: asNumber(gateway.guilds),
    reconnects: asCount(gateway.reconnects),
  };
}

export function normalizeGuildInventory(raw) {
  const envelope = isRecord(raw) ? raw : {};
  const inventory = unwrap(raw, 'inventory');
  return {
    guildId: asString(inventory.guildId),
    name: asString(inventory.name),
    ownerId: asString(inventory.ownerId),
    communityEnabled: inventory.communityEnabled === true,
    digest: asString(envelope.digest),
    channels: asArray(inventory.channels).map((rawChannel) => {
      const channel = isRecord(rawChannel) ? rawChannel : {};
      return {
        id: asString(channel.id),
        name: asString(channel.name),
        kind: asString(channel.kind) || 'other',
        parentId: asString(channel.parentId),
        position: asCount(channel.position),
        topic: asString(channel.topic),
      };
    }),
    roles: asArray(inventory.roles).map((rawRole) => {
      const role = isRecord(rawRole) ? rawRole : {};
      return {
        id: asString(role.id),
        name: asString(role.name),
        position: asCount(role.position),
        managed: role.managed === true,
      };
    }),
  };
}

/** GuildPlanAction → { kind, detail }；动作名文案键 moho.bots.guildAction.<kind>。 */
export function guildActionText(action) {
  const row = isRecord(action) ? action : {};
  const kind = asString(row.kind);
  switch (kind) {
    case 'create-category':
      return { kind, detail: asString(row.name) };
    case 'create-text': {
      const base = `${asString(row.category)} / #${asString(row.name)}`;
      return {
        kind,
        detail: asString(row.topic) ? `${base} · ${asString(row.topic)}` : base,
      };
    }
    case 'create-voice':
      return {
        kind,
        detail: `${asString(row.category)} / ${asString(row.name)}`,
      };
    case 'move-channel':
      return {
        kind,
        detail: `${asString(row.channelId)} → ${asString(row.category)}`,
      };
    case 'rename-channel':
      return {
        kind,
        detail: `${asString(row.channelId)} → ${asString(row.name)}`,
      };
    case 'set-topic':
      return {
        kind,
        detail: `${asString(row.channelId)}：${asString(row.topic)}`,
      };
    default:
      return { kind: kind || 'unknown', detail: '' };
  }
}

export function normalizeGuildPlan(raw) {
  const envelope = isRecord(raw) ? raw : {};
  const plan = unwrap(raw, 'plan');
  const summary = isRecord(plan.summary) ? plan.summary : {};
  return {
    guildId: asString(plan.guildId),
    generatedAt: asString(plan.generatedAt),
    digest: asString(envelope.inventoryDigest),
    summary: {
      create: asCount(summary.create),
      move: asCount(summary.move),
      rename: asCount(summary.rename),
      topic: asCount(summary.topic),
    },
    preservedCount: asArray(plan.preservedChannelIds).length,
    actions: asArray(plan.actions).map(guildActionText),
  };
}
