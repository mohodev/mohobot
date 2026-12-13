// 平台页 / 模型商页的纯逻辑（无 Vue / 无网络），供页面与 node --test 共用。
// 数据形状以 src/admin/v1/domains/bots.ts、providers.ts 的投影为准，
// 同时容忍旧只读投影（bot-config 合成条目）。

export const REDACTED_KEY = '__MOHO_KEY_REDACTED__';

const ENV_PLACEHOLDER_RE = /^\$\{([A-Z_][A-Z0-9_]*)\}$/;
const ENV_REF_RE = /^env:([A-Z_][A-Z0-9_]*)$/;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function asString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/* ------------------------------------------------------------------ bots */

export function normalizeBot(raw) {
  const bot = isRecord(raw) ? raw : {};
  const gateway = isRecord(bot.gateway) ? bot.gateway : {};
  const running = Boolean(bot.running);
  return {
    id: asString(bot.id),
    name: asString(bot.name) || asString(bot.id),
    adapter: asString(bot.adapter) || asString(bot.type) || 'discord',
    type: asString(bot.type) || asString(bot.adapter) || 'discord',
    provider: typeof bot.provider === 'string' ? bot.provider : null,
    model: typeof bot.model === 'string' ? bot.model : null,
    running,
    // enabled 是配置真值（停用后仍可见、可重新启用），running 是运行时状态；
    // 旧投影无 enabled 时退回 running。
    enabled: typeof bot.enabled === 'boolean' ? bot.enabled : running,
    configured: bot.configured === true,
    configFile: asString(bot.config_file),
    sessions: typeof bot.sessions === 'number' ? bot.sessions : 0,
    gateway: {
      connected: Boolean(gateway.connected),
      state: asString(gateway.state) || (gateway.connected ? 'connected' : 'disconnected'),
      configured: typeof gateway.configured === 'boolean' ? gateway.configured : Boolean(gateway.connected),
      fallback: gateway.fallback === true,
      fallbackReason: asString(gateway.fallbackReason) || undefined,
      platform: asString(gateway.platform) || undefined,
      ping: typeof gateway.ping === 'number' ? gateway.ping : undefined,
      username: typeof gateway.username === 'string' ? gateway.username : undefined,
      guilds: typeof gateway.guilds === 'number' ? gateway.guilds : undefined,
      reconnects: typeof gateway.reconnects === 'number' ? gateway.reconnects : 0,
    },
    plugins: Array.isArray(bot.plugins) ? bot.plugins : [],
    modelHealth: bot.modelHealth,
    // 后端只回掩码，永不回明文 token。
    discordToken: normalizeSecretStatus(bot.discord_token),
  };
}

/** 密钥状态投影（掩码/env 名/来源），后端形状见 secret-env.ts。 */
export function normalizeSecretStatus(raw) {
  const row = isRecord(raw) ? raw : {};
  return {
    configured: row.configured === true,
    masked: asString(row.masked),
    envName: asString(row.env_name),
    source: asString(row.source),
    overriddenByProcessEnv: row.overridden_by_process_env === true,
  };
}

/** 表单里直接填的明文密钥校验：只查粘贴错误，不查格式细节。 */
export function normalizePlaintextSecret(value, label) {
  const text = asString(value);
  if (!text) return '';
  if (/\s/.test(text)) {
    throw new Error(`${label} 不能含空格或换行：只粘贴密钥本身，不要带引号或说明文字。`);
  }
  if (ENV_PLACEHOLDER_RE.test(text) || ENV_REF_RE.test(text)) {
    throw new Error(`${label} 填的是 env 占位（${text}）：请填到 env 占位字段，或在此粘贴明文密钥。`);
  }
  return text;
}

/**
 * 平台写操作（后端 bots 域已 real）：create/update/delete 写
 * data/config/bots/<id>.yaml，enabled 即时停/起并持久化，配置变更靠
 * 热重载（默认开）或重启进程生效，响应 note 明示。Discord token 可在
 * 表单直接填：后端写入 <DATA_DIR>/.env.local（0600）的
 * MOHO_BOT_<ID>_DISCORD_TOKEN，YAML 不落明文，API 只回掩码；
 * 表单留空 = 不修改已有 token。
 */

// 与后端 bots-store assertValidBotId 一致：id 即配置文件名。
const BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function botAiPatch(form) {
  const ai = {};
  const provider = asString(form.provider);
  const model = asString(form.model);
  if (provider) ai.provider = provider;
  if (model) ai.model = model;
  return Object.keys(ai).length ? ai : undefined;
}

/** 新增平台表单 → POST /api/v1/bots 的 config（botApi.create 再包一层）。
 * @returns {Record<string, unknown>} */
export function buildBotCreateConfig(form) {
  const row = isRecord(form) ? form : {};
  const id = asString(row.id);
  if (!id) throw new Error('请填写平台 ID。');
  if (!BOT_ID_RE.test(id) || id.includes('..') || id.toLowerCase().endsWith('.local')) {
    throw new Error(
      '平台 ID 只能用字母/数字开头，含 . _ -，最长 64 字符（它会成为配置文件名）。',
    );
  }
  const config = {
    id,
    name: asString(row.name) || id,
    type: 'discord',
    enabled: row.enabled !== false,
  };
  const ai = botAiPatch(row);
  if (ai) config.ai = ai;
  const token = normalizePlaintextSecret(row.discordToken ?? row.discord_token, 'Discord token');
  if (token) config.discord_token = token;
  return config;
}

/**
 * 编辑平台表单 → PUT /api/v1/bots/by-id 的 config patch。
 * provider/model 留空 = 不修改（不发空值覆盖已有配置）；id 不可改，不发。
 * @returns {Record<string, unknown>}
 */
export function buildBotUpdateConfig(form) {
  const row = isRecord(form) ? form : {};
  const config = {};
  if (row.name !== undefined) {
    const name = asString(row.name);
    if (!name) throw new Error('平台名称不能为空。');
    config.name = name;
  }
  if (typeof row.enabled === 'boolean') config.enabled = row.enabled;
  const ai = botAiPatch(row);
  if (ai) config.ai = ai;
  const token = normalizePlaintextSecret(row.discordToken ?? row.discord_token, 'Discord token');
  if (token) config.discord_token = token;
  if (!Object.keys(config).length) throw new Error('没有可保存的修改。');
  return config;
}

/** 写响应里的生效说明原样拼接展示（note / 密钥提示 / 运行时错误等）。 */
export function botWriteNote(data) {
  const row = isRecord(data) ? data : {};
  const parts = [];
  if (asString(row.note)) parts.push(asString(row.note));
  if (asString(row.local_override_note)) parts.push(asString(row.local_override_note));
  if (asString(row.runtime_error)) parts.push(`运行时错误：${asString(row.runtime_error)}`);
  if (Array.isArray(row.stripped_secret_fields) && row.stripped_secret_fields.length) {
    parts.push(`已剥离密钥字段（不落盘）：${row.stripped_secret_fields.join(', ')}`);
  }
  if (asString(row.secret_env_hint)) parts.push(asString(row.secret_env_hint));
  const token = isRecord(row.discord_token) ? row.discord_token : null;
  if (token && asString(token.masked)) {
    parts.push(
      `Discord token 已保存到 <DATA_DIR>/.env.local（${asString(token.env_name)}，掩码 ${asString(token.masked)}）` +
        (token.overridden_by_process_env
          ? '；但进程环境变量同名覆盖它，需移除该变量并重启进程才生效。'
          : '，经配置热重载生效（热重载关闭时需重启进程）。'),
    );
  }
  return parts.join(' ');
}

/** 启停开关：以配置 enabled 为真值，启用/停用都走 PATCH /api/v1/bots/enabled。 */
export function botTogglePlan(bot, nextEnabled) {
  if (!bot || !bot.id) return { kind: 'noop' };
  const current = typeof bot.enabled === 'boolean' ? bot.enabled : Boolean(bot.running);
  if (Boolean(nextEnabled) === current) return { kind: 'noop' };
  return { kind: nextEnabled ? 'enable' : 'disable' };
}

/**
 * 网关状态文案：connected 只代表真平台连接；控制台兜底/控制台模式/
 * 未配置必须明示，不能显示成「已连接」或笼统「未连接」。
 */
export function gatewayStatusLabel(gateway) {
  const row = isRecord(gateway) ? gateway : {};
  if (row.connected === true || row.state === 'connected') return '已连接';
  if (row.state === 'console-fallback' || row.fallback === true) {
    return row.fallbackReason === 'missing-discord-token'
      ? '未连接 · 控制台兜底（未配置 Discord token）'
      : '未连接 · 控制台兜底';
  }
  if (row.state === 'console') return '控制台模式';
  if (row.state === 'unconfigured' || row.configured === false) return '未配置';
  return '未连接';
}

export function botTestOutcome(data) {
  const row = isRecord(data) ? data : {};
  const ok = row.success === true || row.status === 'ok' || row.connected === true;
  return {
    ok,
    label: ok ? '连接正常' : gatewayStatusLabel(row),
    detail:
      typeof row.error === 'string' && row.error
        ? row.error
        : typeof row.ping === 'number'
          ? `${row.ping} ms`
          : '',
  };
}

/* -------------------------------------------------------------- providers */

export function normalizeProviderSource(raw) {
  const source = isRecord(raw) ? raw : {};
  const keyList = Array.isArray(source.key) ? source.key : source.key ? [source.key] : [];
  const keyEnv =
    asString(source.key_env) ||
    keyList.map((k) => ENV_PLACEHOLDER_RE.exec(asString(k))?.[1]).find(Boolean) ||
    '';
  return {
    id: asString(source.id),
    provider: asString(source.provider) || 'openai-compatible',
    providerType: asString(source.provider_type) || asString(source.type) || 'chat_completion',
    type: asString(source.type) || asString(source.provider_type) || 'chat_completion',
    apiBase: asString(source.api_base) || asString(source.baseUrl),
    apiBaseConfigured:
      typeof source.api_base_configured === 'boolean'
        ? source.api_base_configured
        : Boolean(asString(source.api_base)),
    keyEnv,
    keyMasked: asString(source.key_masked),
    keySource: asString(source.key_source),
    adaptedFrom: asString(source.adapted_from),
    keyConfigured:
      typeof source.key_configured === 'boolean' ? source.key_configured : keyList.length > 0,
    enabled: source.enable !== false && source.enabled !== false,
    managedBy: asString(source.managed_by) || 'config',
    botId: asString(source.bot_id),
    runtimeSupport: asString(source.runtime_support),
    raw: source,
  };
}

export function normalizeProvider(raw, sourcesById = {}) {
  const provider = isRecord(raw) ? raw : {};
  const sourceId =
    typeof provider.provider_source_id === 'string' ? provider.provider_source_id : '';
  const source = sourceId ? sourcesById[sourceId] : undefined;
  const managedBy = asString(provider.managed_by) || 'config';
  return {
    id: asString(provider.id),
    model: asString(provider.model) || asString(provider.embedding_model),
    providerType:
      asString(provider.provider_type) || asString(provider.type) || 'chat_completion',
    capability: asString(provider.capability) || 'chat',
    sourceId,
    source: source || null,
    apiBase: asString(provider.api_base) || source?.apiBase || '',
    keyEnv: asString(provider.key_env) || source?.keyEnv || '',
    keyMasked: asString(provider.key_masked) || source?.keyMasked || '',
    keySource: asString(provider.key_source) || source?.keySource || '',
    keyConfigured:
      typeof provider.api_key_configured === 'boolean'
        ? provider.api_key_configured
        : Boolean(source?.keyConfigured),
    enabled: provider.enable !== false && provider.enabled !== false,
    isDefault: provider.is_default === true,
    managedBy,
    // bot-config 投影条目：可 materialize 编辑/启停，但不可删（后端 422）。
    deletable: managedBy !== 'bot-config',
    modalities: Array.isArray(provider.modalities) ? provider.modalities : ['text'],
    maxContextTokens:
      typeof provider.max_context_tokens === 'number' ? provider.max_context_tokens : 0,
    runtimeSupport: asString(provider.runtime_support),
    botId: asString(provider.botId) || asString(provider.bot_id),
    taskRoutes: isRecord(provider.task_routes)
      ? provider.task_routes
      : isRecord(provider.taskRoutes)
        ? provider.taskRoutes
        : {},
    raw: provider,
  };
}

/**
 * env 占位字段：`${NAME}` 或 `env:NAME`，统一成 `${NAME}`。
 * 空 = 不设置/保留原值；脱敏哨兵原样透传（后端表示保留）。
 * 明文 key 走单独的 keyPlaintext 字段（后端分流到 .env.local）。
 */
export function normalizeEnvPlaceholder(value) {
  const text = asString(value);
  if (!text) return '';
  if (text === REDACTED_KEY) return REDACTED_KEY;
  const match = ENV_PLACEHOLDER_RE.exec(text) || ENV_REF_RE.exec(text);
  if (!match) {
    throw new Error(
      'env 占位字段只接受环境变量占位（如 ${AI_API_KEY} 或 env:AI_API_KEY）；明文 key 请填到「API Key（直接填）」字段。',
    );
  }
  return `\${${match[1]}}`;
}

export function isEnvPlaceholder(value) {
  try {
    return normalizeEnvPlaceholder(value) !== '';
  } catch {
    return false;
  }
}

/** 模型商（provider source）表单 → POST/PUT /api/v1/provider-sources 的 config。 */
export function buildProviderSourceConfig(form) {
  const row = isRecord(form) ? form : {};
  const id = asString(row.id);
  if (!id) throw new Error('请填写模型商 ID。');
  const apiBase = asString(row.apiBase ?? row.api_base);
  if (!apiBase) throw new Error('请填写 API Base URL。');
  let parsed;
  try {
    parsed = new URL(apiBase);
  } catch {
    throw new Error('API Base URL 不是合法 URL。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('API Base URL 只支持 http/https。');
  }
  const key = normalizeEnvPlaceholder(row.keyEnv ?? row.key ?? '');
  const keyPlaintext = normalizePlaintextSecret(
    row.keyPlaintext ?? row.key_plaintext,
    'API Key',
  );
  const config = {
    id,
    type: asString(row.type) || 'openai_chat_completion',
    provider_type: asString(row.providerType ?? row.provider_type) || 'chat_completion',
    provider: asString(row.provider) || 'openai-compatible',
    api_base: apiBase.replace(/\/+$/, ''),
    // 空数组 = 不改/未配置；后端对空/哨兵保留原值。
    // 明文 + 占位同时给时后端把明文写入占位命名的 env 变量。
    key: key ? [key] : [],
    enable: row.enabled !== false,
  };
  if (keyPlaintext) config.key_plaintext = keyPlaintext;
  return config;
}

/** 模型（provider）表单 → POST/PUT /api/v1/providers 的 config。 */
export function buildProviderConfig(form) {
  const row = isRecord(form) ? form : {};
  const model = asString(row.model);
  if (!model) throw new Error('请填写模型名。');
  const sourceId = asString(row.sourceId ?? row.provider_source_id);
  const id = asString(row.id) || (sourceId ? `${sourceId}/${model}` : '');
  if (!id) throw new Error('请填写模型 ID，或选择模型商后自动生成。');
  const modalities = Array.isArray(row.modalities)
    ? row.modalities.map(asString).filter(Boolean)
    : asString(row.modalities)
      ? asString(row.modalities).split(/[,\s]+/).filter(Boolean)
      : ['text'];
  const maxContextTokens = Number(row.maxContextTokens ?? row.max_context_tokens ?? 0);
  return {
    id,
    model,
    provider_source_id: sourceId || null,
    provider_type: asString(row.providerType ?? row.provider_type) || 'chat_completion',
    enable: row.enabled !== false,
    modalities: modalities.length ? modalities : ['text'],
    max_context_tokens:
      Number.isFinite(maxContextTokens) && maxContextTokens > 0
        ? Math.floor(maxContextTokens)
        : 0,
  };
}

export function providerTestOutcome(data) {
  const row = isRecord(data) ? data : {};
  const ok = row.status === 'ok' || row.ok === true || row.success === true;
  return {
    ok,
    label: ok ? '通过' : '失败',
    detail:
      typeof row.error === 'string' && row.error
        ? row.error
        : typeof row.detail === 'string'
          ? row.detail
          : '',
  };
}

/**
 * 默认状态的唯一读法：入口页 /providers 用 normalizeProvider 的
 * isDefault，聊天抽屉 AstrBot 原版面板用后端 schema 原始行 is_default；
 * 两处都经此判定，避免一处认默认、另一处不认。
 */
export function isProviderDefault(row) {
  const provider = isRecord(row) ? row : {};
  return provider.isDefault === true || provider.is_default === true;
}

/**
 * 「设为默认」的前置判定（与后端 providers 域口径一致，入口页与
 * 聊天抽屉共用；接受 normalizeProvider 行与后端原始行两种形状）：
 * 默认模型只能是已启用的 chat_completion 可管理条目，后端在落盘前
 * 还会校验 source/api_base/密钥 env，失败 422 不落盘、原默认继续运行。
 * 页面据此先给明确提示，不发注定被拒或落盘却不生效的请求：
 * - bot-config 投影条目后端 422（须先创建可管理模型）；
 * - 非 chat 类型后端 422（默认会投影进每个 bot 的对话配置）；
 * - 已停用条目后端虽落盘但运行时回退 bot/env 配置，徽标会误导。
 */
export function providerDefaultPlan(row) {
  const provider = isRecord(row) ? row : {};
  const id = asString(provider.id);
  if (!id) return { kind: 'blocked', message: '该模型缺少 ID，无法设为默认。' };
  if (isProviderDefault(provider)) return { kind: 'noop', message: `${id} 已是默认模型。` };
  if ((asString(provider.managedBy) || asString(provider.managed_by)) === 'bot-config') {
    return {
      kind: 'blocked',
      message:
        '该模型是从机器人配置投影的，不能直接设为默认；请先创建可管理模型（模型商 + 模型 + env 密钥占位），再选为默认。',
    };
  }
  const rawType =
    asString(provider.providerType) || asString(provider.provider_type) || asString(provider.type);
  // 后端原始行 type 可能是 openai_chat_completion 等实现名，归一到能力类型。
  const providerType = rawType.endsWith('_chat_completion') ? 'chat_completion' : rawType || 'chat_completion';
  if (providerType !== 'chat_completion') {
    return {
      kind: 'blocked',
      message: `只有 chat_completion（对话）模型能设为默认，${id} 是 ${providerType}，由其专用路径使用。`,
    };
  }
  if (provider.enabled === false || provider.enable === false) {
    return {
      kind: 'blocked',
      message: `${id} 已停用：请先启用再设为默认（停用状态设默认不会让运行时切换）。`,
    };
  }
  return { kind: 'set' };
}

/**
 * 「清除默认」的前置判定（与设默认同一端点 PUT /api/v1/providers/default，
 * provider_id=null）：只有当前默认行能清；清掉后运行时回退 bot/env 配置。
 */
export function providerClearDefaultPlan(row) {
  const provider = isRecord(row) ? row : {};
  const id = asString(provider.id);
  if (!id) return { kind: 'blocked', message: '该模型缺少 ID，无法清除默认。' };
  if (!isProviderDefault(provider)) {
    return { kind: 'noop', message: `${id} 不是当前默认模型，无需清除。` };
  }
  return { kind: 'clear' };
}

/**
 * PUT /api/v1/providers/default 响应的诚实解读（设默认与清除默认共用，
 * 入口页与聊天抽屉口径一致）：后端 effective 里 applied 才是「运行时
 * 已实测切换」，saved 只代表落盘。清除默认后端目前恒 applied=false
 * （回退 bot/env 未实测），不得报成功。detail 是后端原文，原样透传。
 * targetId 显式传 null 表示清除；不传时按响应 default_provider_id 判。
 */
export function providerDefaultOutcome(data, targetId) {
  const row = isRecord(data) ? data : {};
  const effective = isRecord(row.effective) ? row.effective : {};
  const applied = effective.applied === true;
  const restartRequired = effective.restart_required === true;
  const detail = asString(effective.detail);
  const cleared =
    targetId === null ||
    (targetId === undefined && 'default_provider_id' in row && row.default_provider_id === null);
  return {
    saved: effective.saved !== false,
    applied,
    cleared,
    restartRequired,
    defaultProviderId:
      asString(row.default_provider_id) || asString(effective.default_provider_id),
    note:
      detail ||
      (applied
        ? cleared
          ? '运行时已回退到 bot/env 配置。'
          : '运行时已切换到新默认模型。'
        : cleared
          ? '已落盘清除默认，但运行时尚未确认回退到 bot/env 配置。'
          : '已落盘，但运行时尚未确认切换到新默认模型。'),
  };
}

/** 写响应里的 effective 说明（hot-reload / on-selection 等），有则展示。 */
export function effectiveNote(data) {
  const row = isRecord(data) ? data : {};
  const effective = isRecord(row.effective) ? row.effective : {};
  if (typeof effective.note === 'string' && effective.note) return effective.note;
  if (effective.applies === 'hot-reload') return '已落盘，将经热重载生效。';
  if (effective.applies === 'on-selection') {
    return '已落盘；选为默认模型后才影响运行时。';
  }
  if (typeof row.materialized_from === 'string' && row.materialized_from) {
    return `已从 ${row.materialized_from} 投影物化为可编辑条目。`;
  }
  return '';
}

/** 从 axios / envelope 错误里取可读信息（不吞后端明确错误）。 */
export function pageErrorMessage(error, fallback) {
  const data = error?.response?.data;
  const message =
    (isRecord(data) && (asString(data.message) || asString(data.error))) ||
    asString(error?.message) ||
    (typeof error === 'string' ? error.trim() : '');
  return message || fallback;
}
