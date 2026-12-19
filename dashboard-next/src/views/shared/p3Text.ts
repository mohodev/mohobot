// P3 页面文案小工具：p3Pages.mjs 的校验错误带 code，页面按域查 i18n；
// 后端 metadata 的 description/hint 可能是 i18n key（ai_group.name 等）
// 或字面文本（英文/中文），key 命中 config.meta.* 映射才翻译，其余原样。
import { translate, useI18n, type Locale } from '@/i18n';
import { pageErrorMessage } from '@/utils/p3Pages.mjs';

type T = (key: string, params?: Record<string, string | number>) => string;

/** codedError → 本地化文案；普通错误回后端原文或 fallback。 */
export function codedErrorText(
  t: T,
  domain: 'platforms' | 'providers' | 'config',
  error: unknown,
  fallback: string,
): string {
  const code = (error as { code?: string } | null)?.code;
  if (code) {
    const params = { ...((error as { params?: Record<string, string> }).params ?? {}) };
    if (params.label) {
      params.label = t(`${domain}.errors.${params.label}`);
    }
    const text = t(`${domain}.errors.${code}`, params);
    if (text !== `${domain}.errors.${code}`) return text;
  }
  return pageErrorMessage(error, fallback);
}

/** 后端 metadata 文本 → 显示文本（已知 key 翻译，未知原样透传）。 */
const META_TEXT_KEYS: Record<string, string> = {
  'ai_group.name': 'config.meta.aiGroup',
  'platform_group.name': 'config.meta.platformGroup',
  'access_group.name': 'config.meta.accessGroup',
  'plugin_group.name': 'config.meta.pluginGroup',
  'ext_group.name': 'config.meta.extGroup',
  'system_group.name': 'config.meta.systemGroup',
  'ai_group.agent.description': 'config.meta.agentSection',
  'ai_group.agent.hint': 'config.meta.agentHint',
  'ai_group.ai.description': 'config.meta.aiSection',
  'ai_group.agent.provider_settings.enable.description': 'config.meta.providerEnable',
  'ext_group.t2i.description': 'config.meta.t2iSection',
  'ext_group.t2i.t2i.description': 'config.meta.t2i',
  'ext_group.t2i.t2i.hint': 'config.meta.t2iHint',
  'ext_group.t2i.t2i_word_threshold.description': 'config.meta.t2iThreshold',
  'ext_group.t2i.t2i_template.description': 'config.meta.t2iTemplate',
  'ext_group.t2i.t2i_template.hint': 'config.meta.t2iTemplateHint',
  'Platform settings': 'config.meta.platformSection',
  'Access control': 'config.meta.accessSection',
  'Plugin set': 'config.meta.pluginSection',
  'System': 'config.meta.systemGroup',
};

export function metaText(t: T, raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  const key = META_TEXT_KEYS[text];
  return key ? t(key) : text;
}

/** 搜索匹配用的纯文本解析（与 metaText 同口径，绑定当前语言）。 */
export function useMetaText(): (raw: unknown) => string {
  const { t, locale } = useI18n();
  return (raw) => {
    void locale.value;
    return metaText(t, raw);
  };
}

export function translateIn(locale: Locale, key: string): string {
  return translate(locale, key);
}
