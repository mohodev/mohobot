/**
 * Per-bot feature-switch catalog: the single list behind the dashboard
 * BotsPage toggle card, the `features` projection on GET /api/v1/bots,
 * docs/DEFAULTS.md and the defaults-locking test.
 *
 * `default` MUST match src/config/schema.ts; defaults.test.ts parses the
 * schemas and fails if this catalog drifts from them.
 *
 * Scope: switches a bot YAML file can carry. `inherited` entries
 * (ai/media) are partial per-bot overrides over the global config in the
 * loader, so their projected state is the bot-file value when present,
 * otherwise the schema default - a global.yaml opt-in is not visible
 * here and the dashboard labels them as bot-level overrides.
 * Global-only switches (mcp.enabled, extensions.demo,
 * storage.allowEphemeralFallback, supervisor.crashOnUnhandled) are not
 * per-bot and live in docs/DEFAULTS.md only.
 */

export interface BotFeature {
  /** Stable id, also the dotted config path. */
  key: string;
  /** Path inside the bot config object. */
  path: readonly string[];
  label: string;
  /** Schema default (locked by test). */
  default: boolean;
  /** Why it defaults the way it does / what enabling costs. */
  note: string;
  /** Bot-file value overrides a global default (ai/media blocks). */
  inherited?: boolean;
  /**
   * Not offered as a dashboard toggle: flipping the boolean alone is
   * unsafe or inert without companion config, so the UI shows it
   * read-only with the config keys to set in YAML instead.
   */
  configOnly?: boolean;
}

export const BOT_FEATURES: readonly BotFeature[] = [
  { key: 'songs.enabled', path: ['songs', 'enabled'], label: '歌曲库', default: true,
    note: '默认开：本地索引匹配，库为空（未同步）时不注入任何内容；同步走 ?同步歌曲 管理命令。' },
  { key: 'knowledge.enabled', path: ['knowledge', 'enabled'], label: '知识库检索', default: true,
    note: '默认开：只有管理员在知识库页绑定到本 bot/角色的库才会被检索，未绑定不注入。' },
  { key: 'skills.enabled', path: ['skills', 'enabled'], label: 'Skills 注入', default: true,
    note: '默认开：只注入已安装且已启用的 skill 摘要（按不可信数据包裹，脚本永不执行）；无 skill 时无注入。' },
  { key: 'social.talkGovernor.enabled', path: ['social', 'talkGovernor', 'enabled'], label: 'Talk Governor', default: true,
    note: '默认开：子开关关时只约束主动发言预算/冷却，不影响被 @、私聊和群问题。' },
  { key: 'emotion.enabled', path: ['emotion', 'enabled'], label: '情感/好感度', default: false,
    note: '默认关：每轮多一次模型分析调用（有费用与延迟）；好感度页可看数据。' },
  { key: 'messagePlanner.enabled', path: ['messagePlanner', 'enabled'], label: 'Message Planner', default: false,
    note: '默认关：非直接召唤时多一次模型调用决定是否回复，可能压掉本该回的发言。' },
  { key: 'messagePlanner.useDecisionProvider', path: ['messagePlanner', 'useDecisionProvider'], label: '决策 Provider', default: false,
    note: '默认关：把上下文发给外部 decision 端点；需先在供应商页配置 decision 条目，且 messagePlanner.enabled 也要开。' },
  { key: 'jargonMemory.enabled', path: ['jargonMemory', 'enabled'], label: '黑话记忆', default: false,
    note: '默认关：会扫描并存储群聊（非私聊）消息中的候选黑话与例句，属被动采集；黑话页可审核已采集条目。' },
  { key: 'social.proactiveParticipation', path: ['social', 'proactiveParticipation'], label: '主动参与群聊', default: false,
    note: '默认关：没人 @ 也会按概率主动发言，有费用且可能打扰群聊；Talk Governor 会约束其频率。' },
  { key: 'social.talkGovernor.governRoomQuestions', path: ['social', 'talkGovernor', 'governRoomQuestions'], label: 'Governor 约束群问题', default: false,
    note: '默认关：开后群里提问也受发言预算/冷却约束，可能压掉正常回答。' },
  { key: 'social.talkGovernor.governPeerBanter', path: ['social', 'talkGovernor', 'governPeerBanter'], label: 'Governor 约束同伴互聊', default: false,
    note: '默认关：开后与 peer bot 的互聊也受发言预算/冷却约束。' },
  { key: 'presence.enabled', path: ['presence', 'enabled'], label: 'Discord 状态投影', default: false,
    note: '默认关：把粗粒度活动状态公开到 Discord presence，属对外发布。' },
  { key: 'personaAb.enabled', path: ['personaAb', 'enabled'], label: 'Persona A/B 评测', default: false, configOnly: true,
    note: '默认关且需配置：personaAb.testPromptFile 未设置时开了也不运行；评测约多两次模型调用。配置项在 bot YAML。' },
  { key: 'admin.enabled', path: ['admin', 'enabled'], label: '管理员人格（? 命令）', default: false, configOnly: true,
    note: '默认关且需配置：必须同时在 bot YAML 设置 admin.userIds / guildIds；只开开关会让角色名管理在所有服务器生效。' },
  { key: 'ai.stream', path: ['ai', 'stream'], label: '流式回复', default: false, inherited: true,
    note: '默认关：供应商兼容性不一；配置档案页的 streaming_response 是全局开关，这里是 bot 级覆盖。' },
  { key: 'ai.tools.enabled', path: ['ai', 'tools', 'enabled'], label: 'AI 工具调用', default: false, inherited: true,
    note: '默认关：模型可调用已注册工具（歌曲查询、工作区文件、MCP/插件工具），且强制非流式；工具本身另有 commands/tools 策略门。' },
  { key: 'media.enabled', path: ['media', 'enabled'], label: '媒体附件处理', default: false, inherited: true,
    note: '默认关：会下载附件并调用外部 vision/OCR；需同时开 media.vision/ocr 并配置 apiKeyEnv 指向的环境变量。' },
  { key: 'media.vision.enabled', path: ['media', 'vision', 'enabled'], label: 'Vision 图片理解', default: false, inherited: true,
    note: '默认关：外部 API 费用；media.enabled 也要开，密钥走 apiKeyEnv 环境变量。' },
  { key: 'media.ocr.enabled', path: ['media', 'ocr', 'enabled'], label: 'OCR 文字识别', default: false, inherited: true,
    note: '默认关：外部 API 费用；media.enabled 也要开，密钥走 apiKeyEnv 环境变量。' },
];

export interface BotFeatureState extends BotFeature {
  /** Effective bot-file state: explicit value, else the schema default. */
  enabled: boolean;
  /** True when the bot file sets the switch explicitly. */
  explicit: boolean;
}

function readPath(config: Record<string, unknown>, path: readonly string[]): unknown {
  let cur: unknown = config;
  for (const seg of path) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** Project a parsed bot-file config onto the catalog for the dashboard. */
export function botFeatureStates(config: Record<string, unknown>): BotFeatureState[] {
  return BOT_FEATURES.map((feature) => {
    const value = readPath(config, feature.path);
    const explicit = typeof value === 'boolean';
    return { ...feature, enabled: explicit ? value : feature.default, explicit };
  });
}
