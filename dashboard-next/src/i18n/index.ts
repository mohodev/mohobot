// Lightweight self-developed i18n (no vue-i18n dependency).
//
// Key convention (page packages must follow; see README):
//   <domain>.<camelCaseKey>            e.g. nav.welcome, auth.login
//   <domain>.<group>.<camelCaseKey>    e.g. settings.backup.export
// Domains: common / nav / shell / auth / stub / notFound (foundation),
// then one domain per page area (welcome, platforms, providers, ...).
// Every key must exist in all four locales; tests/i18n.test.mjs enforces
// key parity. Interpolation is {name} placeholders. Missing keys fall back
// to en-US, then to the key itself (visible, never blank).
import { ref, type Ref } from 'vue';
import zhCN from './locales/zh-CN.ts';
import enUS from './locales/en-US.ts';
import ruRU from './locales/ru-RU.ts';
import jaJP from './locales/ja-JP.ts';

export const LOCALES = ['zh-CN', 'en-US', 'ru-RU', 'ja-JP'] as const;
export type Locale = (typeof LOCALES)[number];

export const LOCALE_LABELS: Record<Locale, string> = {
  'zh-CN': '简体中文',
  'en-US': 'English',
  'ru-RU': 'Русский',
  'ja-JP': '日本語',
};

type MessageTree = { [key: string]: string | MessageTree };

export const MESSAGES: Record<Locale, MessageTree> = {
  'zh-CN': zhCN as MessageTree,
  'en-US': enUS as MessageTree,
  'ru-RU': ruRU as MessageTree,
  'ja-JP': jaJP as MessageTree,
};

/** New storage key; the legacy key is read for migration and kept in sync
 *  during the parallel-run phase so the old dashboard shares the choice. */
export const LOCALE_STORAGE_KEY = 'moa-locale';
export const LEGACY_LOCALE_STORAGE_KEY = 'astrbot-locale';

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

export function detectLocale(
  storage: Pick<Storage, 'getItem'> | null = safeStorage(),
  navigatorLanguage?: string | null,
): Locale {
  try {
    const saved =
      storage?.getItem(LOCALE_STORAGE_KEY) ??
      storage?.getItem(LEGACY_LOCALE_STORAGE_KEY);
    if (isLocale(saved)) return saved;
  } catch {
    // fall through to navigator
  }
  const navLanguage =
    navigatorLanguage === undefined
      ? typeof navigator !== 'undefined'
        ? navigator.language
        : undefined
      : navigatorLanguage;
  if (navLanguage) {
    const exact = LOCALES.find(
      (l) => l.toLowerCase() === navLanguage.toLowerCase(),
    );
    if (exact) return exact;
    const prefix = navLanguage.split('-')[0].toLowerCase();
    const byPrefix = LOCALES.find((l) => l.split('-')[0] === prefix);
    if (byPrefix) return byPrefix;
  }
  return 'zh-CN';
}

function safeStorage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

const localeRef: Ref<Locale> = ref(detectLocale());

export function useLocale(): Ref<Locale> {
  return localeRef;
}

export function getLocale(): Locale {
  return localeRef.value;
}

export function setLocale(next: Locale): void {
  if (!isLocale(next)) return;
  localeRef.value = next;
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, next);
    // Parallel-run sync with the old dashboard; remove at switch-over.
    localStorage.setItem(LEGACY_LOCALE_STORAGE_KEY, next);
  } catch {
    // storage unavailable: locale still applies for this session
  }
  if (typeof document !== 'undefined') {
    document.documentElement.lang = next;
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('moa-locale-changed', { detail: { locale: next } }),
    );
  }
}

function lookup(tree: MessageTree, key: string): string | undefined {
  let node: string | MessageTree | undefined = tree;
  for (const part of key.split('.')) {
    if (!node || typeof node === 'string') return undefined;
    node = node[part];
  }
  return typeof node === 'string' ? node : undefined;
}

export function translate(
  locale: Locale,
  key: string,
  params?: Record<string, string | number>,
): string {
  const raw =
    lookup(MESSAGES[locale], key) ?? lookup(MESSAGES['en-US'], key) ?? key;
  if (!params) return raw;
  return raw.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}

/** Reactive translator bound to the current locale. */
export function useI18n(): {
  t: (key: string, params?: Record<string, string | number>) => string;
  locale: Ref<Locale>;
  setLocale: typeof setLocale;
} {
  return {
    t: (key, params) => translate(localeRef.value, key, params),
    locale: localeRef,
    setLocale,
  };
}

/** All leaf keys of a message tree, sorted (used by parity tests). */
export function collectKeys(tree: MessageTree, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [name, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${name}` : name;
    if (typeof value === 'string') keys.push(path);
    else keys.push(...collectKeys(value, path));
  }
  return keys.sort();
}
