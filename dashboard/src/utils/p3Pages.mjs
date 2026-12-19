// P3 页面包（机器人 / 模型提供商 / 配置文件）纯逻辑：无 Vue、无网络，
// 页面与 node --test 共用。数据形状以后端 v1 域投影为准
// （src/admin/v1/domains/{bots,providers,config-store}.ts），同时容忍
// bot-config 投影等旧形状。文案不在此层：校验失败抛带 code 的 Error，
// 页面按 code 查 i18n；状态类函数只回 key 后缀。

export const REDACTED_KEY = '__MOHO_KEY_REDACTED__';

const ENV_PLACEHOLDER_RE = /^\$\{([A-Z_][A-Z0-9_]*)\}$/;
const ENV_REF_RE = /^env:([A-Z_][A-Z0-9_]*)$/;

export function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function asString(value) {
  return typeof value === 'string' ? value.trim() : '';
}
function codedError(code, params) {
  const error = new Error(code);
  error.code = code;
  if (params) error.params = params;
  return error;
}

/** 从 axios / envelope 错误里取后端原文（不吞明确错误），无则回 fallback。 */
export function pageErrorMessage(error, fallback) {
  const data = error?.response?.data;
  const message =
    (isRecord(data) && (asString(data.message) || asString(data.error))) ||
    asString(error?.message) ||
    (typeof error === 'string' ? error.trim() : '');
  return message || fallback;
}

/** envelope 是否 ok；后端以 status:'error' 报错时抛原文。 */
export function assertEnvelopeOk(response, fallback) {
  const envelope = response?.data;
  if (isRecord(envelope) && envelope.status === 'error') {
    throw new Error(asString(envelope.message) || fallback);
  }
  return envelope?.data;
}

/* ------------------------------------------------------------------ bots */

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
    // 绑定的人格：列表/详情投影为 persona_id（未绑定为 null），bot yaml
    // 里是 camelCase personaId；两种形状都认，统一成 personaId（'' = 未绑定）。
    personaId: asString(bot.persona_id) || asString(bot.personaId),
    running,
    state: asString(bot.state),
    lastError: asString(bot.last_error),
    restarts: typeof bot.restarts === 'number' ? bot.restarts : undefined,
    // enabled 是配置真值（停用后仍可见、可重新启用），running 是运行时
    // 状态；旧投影无 enabled 时退回 running。
    enabled: typeof bot.enabled === 'boolean' ? bot.enabled : running,
    configured: bot.configured === true,
    configFile: asString(bot.config_file),
    sessions: typeof bot.sessions === 'number' ? bot.sessions : 0,
    gateway: {
      connected: Boolean(gateway.connected),
      state:
        asString(gateway.state) ||
        (gateway.connected ? 'connected' : 'disconnected'),
      configured:
        typeof gateway.configured === 'boolean'
          ? gateway.configured
          : Boolean(gateway.connected),
      fallback: gateway.fallback === true,
      fallbackReason: asString(gateway.fallbackReason) || undefined,
      platform: asString(gateway.platform) || undefined,
      ping: typeof gateway.ping === 'number' ? gateway.ping : undefined,
      username:
        typeof gateway.username === 'string' ? gateway.username : undefined,
      guilds: typeof gateway.guilds === 'number' ? gateway.guilds : undefined,
      reconnects:
        typeof gateway.reconnects === 'number' ? gateway.reconnects : 0,
    },
    plugins: Array.isArray(bot.plugins) ? bot.plugins : [],
    modelHealth: bot.modelHealth,
    // 后端只回掩码，永不回明文 token。
    discordToken: normalizeSecretStatus(bot.discord_token),
  };
}

/** 表单里直接填的明文密钥校验：只查粘贴错误，不查格式细节。 */
export function normalizePlaintextSecret(value, labelCode) {
  const text = asString(value);
  if (!text) return '';
  if (/\s/.test(text)) throw codedError('secretWhitespace', { label: labelCode });
  if (ENV_PLACEHOLDER_RE.test(text) || ENV_REF_RE.test(text)) {
    throw codedError('secretIsEnvPlaceholder', { label: labelCode, value: text });
  }
  return text;
}

// 与后端 bots-store 的 id 校验一致：id 即配置文件名。
const BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function botAiPatch(form) {
  const ai = {};
  const provider = asString(form.provider);
  const model = asString(form.model);
  if (provider) ai.provider = provider;
  if (model) ai.model = model;
  return Object.keys(ai).length ? ai : undefined;
}

/** 新增机器人表单 → POST /api/v1/bots 的 config（botApi.create 再包一层）。 */
export function buildBotCreateConfig(form) {
  const row = isRecord(form) ? form : {};
  const id = asString(row.id);
  if (!id) throw codedError('botIdRequired');
  if (!BOT_ID_RE.test(id) || id.includes('..') || id.toLowerCase().endsWith('.local')) {
    throw codedError('botIdInvalid');
  }
  const config = {
    id,
    name: asString(row.name) || id,
    type: 'discord',
    enabled: row.enabled !== false,
  };
  const ai = botAiPatch(row);
  if (ai) config.ai = ai;
  // 人格绑定写 bot yaml 的 personaId；新建未选 = 不发该字段（用自带提示词）。
  const personaId = asString(row.personaId ?? row.persona_id);
  if (personaId) config.personaId = personaId;
  const token = normalizePlaintextSecret(
    row.discordToken ?? row.discord_token,
    'discordToken',
  );
  if (token) config.discord_token = token;
  return config;
}

/**
 * 编辑机器人表单 → PUT /api/v1/bots/by-id 的 config patch。
 * provider/model 留空 = 不修改；id 不可改，不发。
 * personaId 传了就发（含空字符串 = 解绑、回到自带提示词），
 * undefined = 本次没动人格，不发（页面只在改动过时才传）。
 */
export function buildBotUpdateConfig(form) {
  const row = isRecord(form) ? form : {};
  const config = {};
  if (row.name !== undefined) {
    const name = asString(row.name);
    if (!name) throw codedError('botNameRequired');
    config.name = name;
  }
  if (typeof row.enabled === 'boolean') config.enabled = row.enabled;
  const ai = botAiPatch(row);
  if (ai) config.ai = ai;
  if (row.personaId !== undefined || row.persona_id !== undefined) {
    config.personaId = asString(row.personaId ?? row.persona_id);
  }
  const token = normalizePlaintextSecret(
    row.discordToken ?? row.discord_token,
    'discordToken',
  );
  if (token) config.discord_token = token;
  if (!Object.keys(config).length) throw codedError('nothingToSave');
  return config;
}

/**
 * 写响应里的生效说明：回结构化片段（后端 note 原文 + 密钥保存状态），
 * 页面拼 i18n。后端 note 是事实陈述，原样透传，不美化。
 */
export function botWriteNoteParts(data) {
  const row = isRecord(data) ? data : {};
  const token = isRecord(row.discord_token) ? row.discord_token : null;
  const cleanup = isRecord(row.cleanup) ? row.cleanup : null;
  return {
    note: asString(row.note),
    localOverrideNote: asString(row.local_override_note),
    runtimeError: asString(row.runtime_error),
    strippedSecretFields: Array.isArray(row.stripped_secret_fields)
      ? row.stripped_secret_fields.map(asString).filter(Boolean)
      : [],
    secretEnvHint: asString(row.secret_env_hint),
    tokenSaved:
      token && asString(token.masked)
        ? {
            masked: asString(token.masked),
            envName: asString(token.env_name),
            overriddenByProcessEnv: token.overridden_by_process_env === true,
          }
        : null,
    cleanup: cleanup
      ? {
          requested: Array.isArray(cleanup.requested)
            ? cleanup.requested.map(asString).filter(Boolean)
            : [],
          performed: cleanup.performed === true,
          note: asString(cleanup.note),
        }
      : null,
  };
}

/** 启停开关：以配置 enabled 为真值。 */
export function botTogglePlan(bot, nextEnabled) {
  if (!bot || !bot.id) return { kind: 'noop' };
  const current =
    typeof bot.enabled === 'boolean' ? bot.enabled : Boolean(bot.running);
  if (Boolean(nextEnabled) === current) return { kind: 'noop' };
  return { kind: nextEnabled ? 'enable' : 'disable' };
}

/**
 * 网关状态 key：connected 只代表真平台连接；控制台兜底 / 控制台模式 /
 * 未配置必须明示，不能显示成「已连接」或笼统「未连接」。
 */
export function gatewayStatusKey(gateway) {
  const row = isRecord(gateway) ? gateway : {};
  if (row.connected === true || row.state === 'connected') return 'connected';
  if (row.state === 'console-fallback' || row.fallback === true) {
    return row.fallbackReason === 'missing-discord-token'
      ? 'consoleFallbackNoToken'
      : 'consoleFallback';
  }
  if (row.state === 'console') return 'console';
  if (row.state === 'unconfigured' || row.configured === false) {
    return 'unconfigured';
  }
  return 'disconnected';
}

export function botTestOutcome(data) {
  const row = isRecord(data) ? data : {};
  const ok =
    row.success === true || row.status === 'ok' || row.connected === true;
  return {
    ok,
    statusKey: ok ? 'ok' : gatewayStatusKey(row),
    detail:
      typeof row.error === 'string' && row.error
        ? row.error
        : typeof row.ping === 'number'
          ? `${row.ping} ms`
          : '',
  };
}

/** 删除时可选的清理目标（后端 BotCleanupTarget 全集；当前后端只删
 *  配置文件，清理请求会诚实回 performed:false，页面须明示）。 */
export const BOT_CLEANUP_TARGETS = [
  'custom_rules',
  'preferences',
  'routing',
  'cron_jobs',
  'conversations',
  'message_history',
  'traces',
  'stats',
];

/* -------------------------------------------------------------- providers */

export const CAPABILITY_TABS = [
  'chat_completion',
  'speech_to_text',
  'text_to_speech',
  'embedding',
  'rerank',
];

export const PROVIDER_TYPES = [...CAPABILITY_TABS, 'decision'];

/** 能力页签归属：decision 无对应页签，归入对话页签一并管理。 */
export function inCapabilityTab(providerType, tab) {
  if (tab === 'chat_completion') {
    return providerType === 'chat_completion' || providerType === 'decision';
  }
  return providerType === tab;
}

/**
 * 厂商预设：只填 id/provider/base_url 模板（能力类型随当前页签），
 * 不含任何 key。provider slug 与后端兼容厂商适配名单对齐，其余走
 * openai-compatible 通用运行时。
 */
export const VENDOR_PRESETS = [
  { id: 'openai', title: 'OpenAI', provider: 'openai', apiBase: 'https://api.openai.com/v1' },
  { id: 'deepseek', title: 'DeepSeek', provider: 'deepseek', apiBase: 'https://api.deepseek.com/v1' },
  { id: 'moonshot', title: 'Kimi / Moonshot', provider: 'moonshot', apiBase: 'https://api.moonshot.cn/v1' },
  { id: 'zhipu', title: '智谱 Zhipu', provider: 'zhipu', apiBase: 'https://open.bigmodel.cn/api/paas/v4' },
  { id: 'siliconflow', title: 'SiliconFlow', provider: 'siliconflow', apiBase: 'https://api.siliconflow.cn/v1' },
  { id: 'dashscope', title: 'DashScope（通义兼容模式）', provider: 'dashscope', apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { id: 'openrouter', title: 'OpenRouter', provider: 'openrouter', apiBase: 'https://openrouter.ai/api/v1' },
  { id: 'groq', title: 'Groq', provider: 'groq', apiBase: 'https://api.groq.com/openai/v1' },
  { id: 'xai', title: 'xAI', provider: 'xai', apiBase: 'https://api.x.ai/v1' },
  { id: 'minimax', title: 'MiniMax', provider: 'minimax', apiBase: 'https://api.minimax.chat/v1' },
  { id: 'mistral', title: 'Mistral', provider: 'mistral', apiBase: 'https://api.mistral.ai/v1' },
  { id: 'gemini', title: 'Google Gemini（OpenAI 兼容端点）', provider: 'gemini-openai', apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { id: 'anthropic', title: 'Anthropic（OpenAI 兼容端点）', provider: 'anthropic-openai', apiBase: 'https://api.anthropic.com/v1' },
  { id: 'modelscope', title: 'ModelScope', provider: 'openai-compatible', apiBase: 'https://api-inference.modelscope.cn/v1' },
  { id: 'aihubmix', title: 'AIHubMix', provider: 'openai-compatible', apiBase: 'https://aihubmix.com/v1' },
  { id: '302ai', title: '302.AI', provider: 'openai-compatible', apiBase: 'https://api.302.ai/v1' },
  { id: 'nvidia', title: 'NVIDIA', provider: 'openai-compatible', apiBase: 'https://integrate.api.nvidia.com/v1' },
  { id: 'volcengine', title: '火山引擎 Ark', provider: 'volcengine', apiBase: 'https://ark.cn-beijing.volces.com/api/v3' },
  { id: 'ollama', title: 'Ollama（本地）', provider: 'ollama', apiBase: 'http://127.0.0.1:11434/v1' },
  { id: 'lmstudio', title: 'LM Studio（本地）', provider: 'lmstudio', apiBase: 'http://127.0.0.1:1234/v1' },
];

export function normalizeProviderSource(raw) {
  const source = isRecord(raw) ? raw : {};
  const keyList = Array.isArray(source.key)
    ? source.key
    : source.key
      ? [source.key]
      : [];
  const keyEnv =
    asString(source.key_env) ||
    keyList.map((k) => ENV_PLACEHOLDER_RE.exec(asString(k))?.[1]).find(Boolean) ||
    '';
  return {
    id: asString(source.id),
    provider: asString(source.provider) || 'openai-compatible',
    providerType:
      asString(source.provider_type) || asString(source.type) || 'chat_completion',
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
      typeof source.key_configured === 'boolean'
        ? source.key_configured
        : keyList.length > 0,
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
    typeof provider.provider_source_id === 'string'
      ? provider.provider_source_id
      : '';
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
    // bot-config 投影条目：可物化编辑/启停，但不可删（后端 422）。
    deletable: managedBy !== 'bot-config',
    modalities: Array.isArray(provider.modalities) ? provider.modalities : ['text'],
    maxContextTokens:
      typeof provider.max_context_tokens === 'number'
        ? provider.max_context_tokens
        : 0,
    embeddingDimensions:
      typeof provider.embedding_dimensions === 'number'
        ? provider.embedding_dimensions
        : undefined,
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
  if (!match) throw codedError('envPlaceholderInvalid');
  return `\${${match[1]}}`;
}

/** 模型商（provider source）表单 → POST/PUT /api/v1/provider-sources 的 config。 */
export function buildProviderSourceConfig(form) {
  const row = isRecord(form) ? form : {};
  const id = asString(row.id);
  if (!id) throw codedError('sourceIdRequired');
  const apiBase = asString(row.apiBase ?? row.api_base);
  if (!apiBase) throw codedError('apiBaseRequired');
  let parsed;
  try {
    parsed = new URL(apiBase);
  } catch {
    throw codedError('apiBaseInvalid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw codedError('apiBaseProtocol');
  }
  const key = normalizeEnvPlaceholder(row.keyEnv ?? row.key ?? '');
  const keyPlaintext = normalizePlaintextSecret(
    row.keyPlaintext ?? row.key_plaintext,
    'apiKey',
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
  if (!model) throw codedError('modelRequired');
  const sourceId = asString(row.sourceId ?? row.provider_source_id);
  const id = asString(row.id) || (sourceId ? `${sourceId}/${model}` : '');
  if (!id) throw codedError('providerIdRequired');
  const modalities = Array.isArray(row.modalities)
    ? row.modalities.map(asString).filter(Boolean)
    : asString(row.modalities)
      ? asString(row.modalities).split(/[,\s]+/).filter(Boolean)
      : ['text'];
  const maxContextTokens = Number(row.maxContextTokens ?? row.max_context_tokens ?? 0);
  const config = {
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
  const dims = Number(row.embeddingDimensions ?? row.embedding_dimensions ?? 0);
  if (Number.isFinite(dims) && dims > 0) {
    config.embedding_dimensions = Math.floor(dims);
  }
  return config;
}

/** 从模型商拉到的模型名 → 在该模型商下新建模型的 config（元数据推导
 *  modalities / 上下文；无元数据时给全模态，与旧抽屉行为一致）。 */
export function buildFetchedModelConfig(sourceId, modelName, metadata) {
  const meta = isRecord(metadata) ? metadata : null;
  let modalities;
  if (!meta) {
    modalities = ['text', 'image', 'audio', 'tool_use'];
  } else {
    modalities = ['text'];
    if (meta.modalities?.input?.includes?.('image') || meta.supports_image) {
      modalities.push('image');
    }
    if (meta.modalities?.input?.includes?.('audio') || meta.supports_audio) {
      modalities.push('audio');
    }
    if (meta.tool_call || meta.supports_tool_call) modalities.push('tool_use');
  }
  const context =
    typeof meta?.limit?.context === 'number' ? meta.limit.context : 0;
  return {
    id: `${sourceId}/${modelName}`,
    enable: true,
    provider_source_id: sourceId,
    model: modelName,
    modalities,
    custom_extra_body: {},
    max_context_tokens: context,
  };
}

export function providerTestOutcome(data) {
  const row = isRecord(data) ? data : {};
  const ok = row.status === 'ok' || row.ok === true || row.success === true;
  return {
    ok,
    detail:
      typeof row.error === 'string' && row.error
        ? row.error
        : typeof row.detail === 'string'
          ? row.detail
          : '',
  };
}

export function isProviderDefault(row) {
  const provider = isRecord(row) ? row : {};
  return provider.isDefault === true || provider.is_default === true;
}

/**
 * 「设为默认」前置判定（与后端口径一致）：默认只能是已启用的
 * chat_completion 可管理条目；页面先给明确提示，不发注定被拒或
 * 落盘却不生效的请求。回 code，页面查 i18n。
 */
export function providerDefaultPlan(row) {
  const provider = isRecord(row) ? row : {};
  const id = asString(provider.id);
  if (!id) return { kind: 'blocked', code: 'defaultNoId' };
  if (isProviderDefault(provider)) return { kind: 'noop', code: 'defaultAlready', params: { id } };
  if ((asString(provider.managedBy) || asString(provider.managed_by)) === 'bot-config') {
    return { kind: 'blocked', code: 'defaultBotConfig' };
  }
  const rawType =
    asString(provider.providerType) ||
    asString(provider.provider_type) ||
    asString(provider.type);
  const providerType = rawType.endsWith('_chat_completion')
    ? 'chat_completion'
    : rawType || 'chat_completion';
  if (providerType !== 'chat_completion') {
    return {
      kind: 'blocked',
      code: 'defaultChatOnly',
      params: { id, type: providerType },
    };
  }
  if (provider.enabled === false || provider.enable === false) {
    return { kind: 'blocked', code: 'defaultDisabled', params: { id } };
  }
  return { kind: 'set' };
}

/** 「清除默认」前置判定：只有当前默认行能清。 */
export function providerClearDefaultPlan(row) {
  const provider = isRecord(row) ? row : {};
  const id = asString(provider.id);
  if (!id) return { kind: 'blocked', code: 'defaultNoId' };
  if (!isProviderDefault(provider)) {
    return { kind: 'noop', code: 'defaultNotCurrent', params: { id } };
  }
  return { kind: 'clear' };
}

/**
 * PUT /api/v1/providers/default 响应的诚实解读：effective.applied
 * 才是「运行时已实测切换」，saved 只代表落盘。detail 原文透传。
 * targetId 显式传 null 表示清除。
 */
export function providerDefaultOutcome(data, targetId) {
  const row = isRecord(data) ? data : {};
  const effective = isRecord(row.effective) ? row.effective : {};
  const cleared =
    targetId === null ||
    (targetId === undefined &&
      'default_provider_id' in row &&
      row.default_provider_id === null);
  return {
    saved: effective.saved !== false,
    applied: effective.applied === true,
    cleared,
    restartRequired: effective.restart_required === true,
    defaultProviderId:
      asString(row.default_provider_id) || asString(effective.default_provider_id),
    detail: asString(effective.detail),
  };
}

/** 写响应里的 effective 说明结构化片段（页面拼 i18n，detail 原文优先）。 */
export function effectiveNoteParts(data) {
  const row = isRecord(data) ? data : {};
  const effective = isRecord(row.effective) ? row.effective : {};
  return {
    note: asString(effective.note),
    applies: asString(effective.applies),
    materializedFrom: asString(row.materialized_from),
    secret: isRecord(row.secret)
      ? {
          masked: asString(row.secret.masked),
          envName: asString(row.secret.env_name),
          overriddenByProcessEnv:
            row.secret.overridden_by_process_env === true,
        }
      : null,
  };
}

/* --------------------------------------------------------- schema 表单 */

/** 点号路径取值（配置对象嵌套绑定；段内不含点号的普通键）。 */
export function getPathValue(root, path) {
  let cursor = root;
  for (const part of String(path).split('.')) {
    if (!isRecord(cursor) && !Array.isArray(cursor)) return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

/** 点号路径写值：沿途缺失的中间层建普通对象。 */
export function setPathValue(root, path, value) {
  const parts = String(path).split('.');
  let cursor = root;
  for (const part of parts.slice(0, -1)) {
    if (!isRecord(cursor[part])) cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
  return root;
}

export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * 后端 metadata 形状：{ <group>: { name, metadata: { <section>:
 * { type:'object', description, hint, items: { <点号键>: item } } } } }
 * 展平为 [{ key, name, sections: [{ key, description, hint, fields:
 * [{ key, meta }] }] }]，组序按已知顺序、未知组殿后保持原序；
 * 无字段的组丢弃（plugin_group 除外，它渲染插件集选择器）。
 */
export const CONFIG_GROUP_ORDER = [
  'ai_group',
  'platform_group',
  'access_group',
  'plugin_group',
  'ext_group',
  'system_group',
];

export function flattenConfigMetadata(metadata) {
  if (!isRecord(metadata)) return [];
  const groups = Object.entries(metadata).map(([key, group]) => {
    const sections = isRecord(group?.metadata)
      ? Object.entries(group.metadata).map(([sectionKey, section]) => ({
          key: sectionKey,
          description: asString(section?.description),
          hint: asString(section?.hint),
          fields: isRecord(section?.items)
            ? Object.entries(section.items)
                .filter(([, meta]) => isRecord(meta) && meta.invisible !== true)
                .map(([fieldKey, meta]) => ({ key: fieldKey, meta }))
            : [],
        }))
      : [];
    return { key, name: asString(group?.name) || key, sections };
  });
  const visible = groups.filter(
    (group) =>
      group.key === 'plugin_group' ||
      group.sections.some((section) => section.fields.length > 0),
  );
  return visible.sort((a, b) => {
    const ai = CONFIG_GROUP_ORDER.indexOf(a.key);
    const bi = CONFIG_GROUP_ORDER.indexOf(b.key);
    return (
      (ai === -1 ? CONFIG_GROUP_ORDER.length : ai) -
      (bi === -1 ? CONFIG_GROUP_ORDER.length : bi)
    );
  });
}

/**
 * 字段渲染种类（按后端 schema 动态决定，顺序与旧渲染器语义一致）：
 * _special 专用选择器 > list+options(checkbox/多选) > options 单选 >
 * editor_mode 代码 > 类型分派；object/template_list/dict/list 各有
 * 结构化编辑器；未知类型退回文本框（不丢字段）。
 */
export function schemaFieldKind(meta) {
  const item = isRecord(meta) ? meta : {};
  if (asString(item._special)) return `special:${asString(item._special)}`;
  if (item.type === 'object' || isRecord(item.items)) return 'object';
  if (item.type === 'template_list' || isRecord(item.config_template)) {
    return 'templateList';
  }
  if (item.type === 'list' && Array.isArray(item.options) && item.options.length) {
    return item.render_type === 'checkbox' ? 'checkboxGroup' : 'multiSelect';
  }
  if (Array.isArray(item.options) && item.options.length) return 'select';
  if (item.editor_mode) return 'code';
  switch (item.type) {
    case 'bool':
      return 'bool';
    case 'int':
    case 'float':
      return item.slider ? 'slider' : 'number';
    case 'text':
      return 'textarea';
    case 'file':
      return 'file';
    case 'list':
      return 'list';
    case 'dict':
      return 'dict';
    case 'string':
    default:
      return 'string';
  }
}

/** condition: { <点号键>: 期望值 } 全部相等才显示（对配置根取值）。 */
export function schemaConditionMet(meta, configRoot) {
  const condition = isRecord(meta?.condition) ? meta.condition : null;
  if (!condition) return true;
  return Object.entries(condition).every(
    ([key, expected]) => getPathValue(configRoot, key) === expected,
  );
}

/** 搜索匹配：键名 / 描述 / 提示任一含关键词（描述先经 resolveText 翻译）。 */
export function schemaFieldMatches(field, keyword, resolveText) {
  const q = asString(keyword).toLowerCase();
  if (!q) return true;
  const haystack = [
    field.key,
    resolveText(field.meta?.description),
    resolveText(field.meta?.hint),
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(q);
}

/** 数值字段钳制：slider 边界 + int 取整；nullable 空值回 null。 */
export function coerceSchemaNumber(meta, raw) {
  if ((raw === '' || raw === null || raw === undefined) && meta?.nullable) {
    return null;
  }
  let value = typeof raw === 'number' ? raw : parseFloat(raw);
  if (!Number.isFinite(value)) value = 0;
  if (meta?.type === 'int') value = Math.trunc(value);
  const slider = isRecord(meta?.slider) ? meta.slider : null;
  if (slider) {
    const min = typeof slider.min === 'number' ? slider.min : 0;
    const max = typeof slider.max === 'number' ? slider.max : 100;
    value = Math.max(min, Math.min(max, value));
  }
  return value;
}

/** select 选项归一：options + labels（数组或已翻译数组）配对。 */
export function schemaSelectOptions(meta, labels) {
  const options = Array.isArray(meta?.options) ? meta.options : [];
  const labelList = Array.isArray(labels)
    ? labels
    : Array.isArray(meta?.labels)
      ? meta.labels
      : [];
  return options.map((value, index) => ({
    value: String(value),
    label: asString(labelList[index]) || String(value),
  }));
}

/** template_list 新条目：按 config_template 各字段 default 建对象。 */
export function templateListEntry(meta) {
  const template = isRecord(meta?.config_template) ? meta.config_template : {};
  const entry = {};
  for (const [key, fieldMeta] of Object.entries(template)) {
    entry[key] =
      isRecord(fieldMeta) && 'default' in fieldMeta
        ? cloneJson(fieldMeta.default)
        : defaultForSchemaType(fieldMeta?.type);
  }
  return entry;
}

export function defaultForSchemaType(type) {
  switch (type) {
    case 'bool':
      return false;
    case 'int':
    case 'float':
      return 0;
    case 'list':
    case 'template_list':
    case 'file':
      return [];
    case 'object':
    case 'dict':
      return {};
    default:
      return '';
  }
}

/** dict 字段条目视图：template_schema 决定每键的字段 meta。 */
export function dictEntries(meta, value) {
  const record = isRecord(value) ? value : {};
  const template = isRecord(meta?.template_schema) ? meta.template_schema : {};
  return Object.entries(record).map(([key, entryValue]) => ({
    key,
    value: entryValue,
    meta: isRecord(template[key])
      ? template[key]
      : { type: typeof entryValue === 'boolean' ? 'bool' : typeof entryValue === 'number' ? 'float' : 'string' },
  }));
}

/* ------------------------------------------- 会话绑定 / 路由 / 覆盖 */

/**
 * 绑定列表行：会话规则行 + 路由模式行（umop）。bot 级路由
 * （<bot>:*:* 形）与已有会话行重复的目标不重复列；路由行带 order
 * （匹配顺序即 routing 对象序）。
 */
export function buildMappingRows({ sessions = [], routes = {}, profiles = [] }) {
  const profileById = new Map(profiles.map((p) => [p.id, p]));
  const sessionRows = sessions.map((session) => ({
    ...session,
    key: `umo:${session.umo}`,
    targetType: 'umo',
    target: session.umo,
    overrides: session.rules?.config_overrides || {},
  }));
  const routeRows = Object.entries(routes).flatMap(([target, profileId], order) => {
    const parts = target.split(':');
    const isBotRoute =
      parts.length === 3 &&
      Boolean(parts[0]) &&
      !/[*?[\]]/.test(parts[0]) &&
      parts.slice(1).every((part) => part === '' || part === '*');
    if (isBotRoute || sessions.some((session) => session.umo === target)) {
      return [];
    }
    return [
      {
        key: `umop:${target}`,
        targetType: 'umop',
        target,
        display_name: target,
        profile_id: profileId,
        profile: profileById.get(profileId),
        overrides: {},
        order,
      },
    ];
  });
  return [...sessionRows, ...routeRows];
}

/** 覆盖编辑字段表（分组 + 专用选择器种类），runtime 决定人格/模型路径。 */
export function overrideFields(runtime) {
  const fields = [
    { path: 'platform_settings.id_blacklist', label: 'sessionStatus', group: 'session', meta: { type: 'bool' } },
    { path: 'wake_prefix', label: 'wakePrefix', group: 'session', meta: { type: 'list' } },
    { path: 'provider_settings.enable', label: 'aiEnabled', group: 'ai', meta: { type: 'bool' } },
  ];
  if (runtime === 'astrbot') {
    fields.push({
      path: 'agent.config.model.provider_id',
      label: 'chatModel',
      group: 'ai',
      meta: { type: 'string', _special: 'select_provider' },
    });
  }
  fields.push(
    {
      path:
        runtime === 'astrbot'
          ? 'agent.config.persona.persona_id'
          : 'agent.config.persona_id',
      label: 'persona',
      group: 'ai',
      meta: { type: 'string', _special: 'select_persona' },
    },
    { path: 'provider_stt_settings.enable', label: 'sttEnabled', group: 'voice', meta: { type: 'bool' } },
    { path: 'provider_stt_settings.provider_id', label: 'sttModel', group: 'voice', meta: { type: 'string', _special: 'select_provider_stt' } },
    { path: 'provider_tts_settings.enable', label: 'ttsEnabled', group: 'voice', meta: { type: 'bool' } },
    { path: 'provider_tts_settings.provider_id', label: 'ttsModel', group: 'voice', meta: { type: 'string', _special: 'select_provider_tts' } },
    { path: 'kb_names', label: 'knowledgeBases', group: 'knowledge', meta: { type: 'list', _special: 'select_knowledgebase' } },
    { path: 'kb_final_top_k', label: 'retrievalCount', group: 'knowledge', meta: { type: 'int' } },
    { path: 'plugin_set', label: 'allowedPlugins', group: 'plugins', meta: { type: 'list', _special: 'select_plugin_set' } },
    { path: 'disabled_plugins', label: 'disabledPlugins', group: 'plugins', meta: { type: 'list', _special: 'select_plugin_set', selection_only: true } },
  );
  return fields;
}

export const BLACKLIST_PATH = 'platform_settings.id_blacklist';

/**
 * 黑名单在覆盖编辑器里呈现为「会话启用」布尔：该 umo（或群 id）
 * 在黑名单里 = 停用。保存时按每会话自己的名单反推（见
 * applyBlacklistToggle），绝不把一个会话的名单抄给另一个。
 */
export function editorOverrideValues(values, umo) {
  const result = { ...(isRecord(values) ? values : {}) };
  if (BLACKLIST_PATH in result) {
    const blocked = new Set(
      (Array.isArray(result[BLACKLIST_PATH]) ? result[BLACKLIST_PATH] : []).map(
        (item) => String(item).trim(),
      ),
    );
    const parts = String(umo).split(':');
    result[BLACKLIST_PATH] =
      !blocked.has(umo) &&
      !(parts[1] === 'GroupMessage' && blocked.has(parts.slice(2).join(':')));
  }
  return result;
}

export function applyBlacklistToggle(currentList, umo, enabled) {
  const blocked = new Set(
    (Array.isArray(currentList) ? currentList : []).map((item) =>
      String(item).trim(),
    ),
  );
  if (enabled) {
    blocked.delete(umo);
    const parts = String(umo).split(':');
    if (parts[1] === 'GroupMessage') blocked.delete(parts.slice(2).join(':'));
  } else {
    blocked.add(umo);
  }
  return [...blocked];
}

/** 覆盖值展示种类（页面拼 i18n）：bool/list/empty/raw。 */
export function overrideDisplayKind(value, path) {
  if (path === BLACKLIST_PATH && typeof value === 'boolean') {
    return { kind: value ? 'sessionEnabled' : 'sessionStopped' };
  }
  if (value === true) return { kind: 'on' };
  if (value === false) return { kind: 'off' };
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) {
    return { kind: 'empty' };
  }
  if (Array.isArray(value)) {
    if (path === 'plugin_set' && value.includes('*')) return { kind: 'allPlugins' };
    return { kind: 'raw', text: value.join(', ') };
  }
  return { kind: 'raw', text: String(value) };
}

/** 配置档名校验：非空 + 不与其它档重名（改名时排除自己）。 */
export function configNamePlan(name, profiles, excludeId = null) {
  const normalized = asString(name);
  if (!normalized) return { kind: 'blocked', code: 'profileNameRequired' };
  const duplicate = (profiles || []).some(
    (profile) =>
      profile &&
      profile.id !== excludeId &&
      asString(profile.name) === normalized,
  );
  if (duplicate) return { kind: 'blocked', code: 'profileNameExists' };
  return { kind: 'ok', name: normalized };
}
