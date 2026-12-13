/**
 * 知识库启用/绑定状态的纯逻辑（后端模型见 src/knowledge/retrieve.ts）：
 * 聊天检索要同时满足两件事——bot 配置 knowledge.enabled 为 true，
 * 且该知识库绑定到这个 bot（target_type=bot）或绑定到该 bot 配置的
 * characterId（target_type=character）。默认关、默认未绑定，UI 必须
 * 把两件事都显形，不能只显示其中一个造成「绑了却不生效」的误判。
 */

/** 上传接受的扩展名，与后端 TEXT_EXTENSIONS + BINARY_EXTENSIONS 对齐。 */
export const KB_SUPPORTED_EXTENSIONS = [
  'txt', 'md', 'markdown', 'rst', 'adoc', 'text', 'log', 'csv', 'tsv',
  'json', 'yaml', 'yml', 'toml', 'ini', 'xml', 'html', 'htm',
  'docx', 'pptx', 'xlsx', 'epub', 'odt', 'ods', 'odp',
];

export const KB_ACCEPT_ATTR = KB_SUPPORTED_EXTENSIONS.map((ext) => `.${ext}`).join(',');

/** 归一化后端 bindings 数组（snake_case 与 camelCase 都收）。 */
export function normalizeBindings(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => ({
      targetType: item?.target_type ?? item?.targetType ?? '',
      targetId: item?.target_id ?? item?.targetId ?? '',
    }))
    .filter((item) => (item.targetType === 'bot' || item.targetType === 'character') && item.targetId);
}

/**
 * 单个 bot 对某个知识库的生效状态。
 * bot.knowledge 为 null = 无配置文件、状态未知（不可经 API 切换），
 * 与「默认关」严格区分。
 */
export function botKnowledgeState(bot, bindings) {
  const list = normalizeBindings(bindings);
  const knowledge = bot?.knowledge ?? null;
  const characterId = knowledge?.character_id ?? null;
  const boundBot = list.some((b) => b.targetType === 'bot' && b.targetId === bot?.id);
  const boundCharacter = Boolean(
    characterId
    && list.some((b) => b.targetType === 'character' && b.targetId === characterId),
  );
  const bound = boundBot || boundCharacter;
  if (knowledge === null) {
    return { enabled: null, characterId, boundBot, boundCharacter, bound, effective: false, status: 'unknown' };
  }
  const enabled = knowledge.enabled === true;
  const effective = enabled && bound;
  const status = effective
    ? 'active'
    : bound
      ? 'bound-disabled'
      : enabled
        ? 'enabled-unbound'
        : 'off';
  return { enabled, characterId, boundBot, boundCharacter, bound, effective, status };
}

/** 列表页摘要：绑定数 + 真正生效（开关开且已绑定）的 bot id。 */
export function kbBindingSummary(kb, bots) {
  const bindings = normalizeBindings(kb?.bindings);
  const bindingCount = typeof kb?.binding_count === 'number' ? kb.binding_count : bindings.length;
  const activeBotIds = (Array.isArray(bots) ? bots : [])
    .filter((bot) => botKnowledgeState(bot, bindings).effective)
    .map((bot) => bot.id);
  const status = activeBotIds.length
    ? 'active'
    : bindingCount > 0
      ? 'bound-disabled'
      : 'unbound';
  return { bindingCount, activeBotIds, status };
}
