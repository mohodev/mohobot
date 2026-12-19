// Shared shapes + helpers for the extension workspace pages.
import type { AxiosResponse } from 'axios';

export interface ApiEnvelope<T = any> {
  status?: string;
  message?: string | null;
  data?: T;
}

export interface PluginRow {
  name: string;
  display_name?: string;
  dir_name?: string;
  desc?: string;
  description?: string;
  author?: string;
  version?: string;
  activated?: boolean;
  enabled?: boolean;
  reserved?: boolean;
  state?: string;
  errors?: string[];
  error?: string;
  tags?: string[];
  pages?: string[];
  views?: Array<{ name: string; title?: string }>;
  log_level?: string | null;
  repo?: string;
  has_update?: boolean;
  online_version?: string;
  updates_enabled?: boolean;
  update_disabled_reason?: string;
  install_source?: Record<string, any>;
  i18n?: Record<string, any>;
  logo?: string;
  astrbot_version?: string;
  support_platforms?: string[];
  [key: string]: any;
}

export function envelope<T = any>(res: AxiosResponse<ApiEnvelope<T>>): ApiEnvelope<T> {
  return res?.data ?? {};
}

export function envelopeData<T = any>(res: AxiosResponse<ApiEnvelope<T>>): T {
  return (res?.data?.data ?? undefined) as T;
}

export function envelopeMessage(res: AxiosResponse<ApiEnvelope>): string {
  const message = res?.data?.message;
  return typeof message === 'string' ? message.trim() : '';
}

/** Human-readable message from an axios / bridge / plain error. */
export function errorMessage(err: unknown): string {
  const anyErr = err as any;
  const candidates = [
    anyErr?.response?.data?.message,
    anyErr?.response?.data?.error,
    anyErr?.message,
    typeof err === 'string' ? err : '',
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return String(err ?? '');
}

function pluginI18nValue(plugin: PluginRow, locale: string, path: string): string {
  const locales = [locale, 'zh-CN', 'en-US'];
  for (const loc of locales) {
    let node: any = plugin?.i18n?.[loc];
    for (const part of path.split('.')) {
      node = node && typeof node === 'object' ? node[part] : undefined;
    }
    if (typeof node === 'string' && node.trim()) return node.trim();
  }
  return '';
}

export function pluginDisplayName(plugin: PluginRow, locale: string): string {
  return (
    pluginI18nValue(plugin, locale, 'metadata.display_name') ||
    plugin.display_name ||
    plugin.name
  );
}

export function pluginDescription(plugin: PluginRow, locale: string): string {
  return (
    pluginI18nValue(plugin, locale, 'metadata.desc') ||
    pluginI18nValue(plugin, locale, 'metadata.short_desc') ||
    plugin.desc ||
    plugin.description ||
    ''
  );
}

export function pluginViewTitle(
  plugin: PluginRow,
  locale: string,
  viewName: string,
): string {
  for (const prefix of ['views', 'pages']) {
    const title = pluginI18nValue(plugin, locale, `${prefix}.${viewName}.title`);
    if (title) return title;
  }
  const view = plugin.views?.find((item) => item.name === viewName);
  return view?.title || viewName;
}

export function formatBytes(bytes: unknown): string {
  const value = typeof bytes === 'number' ? bytes : Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDateTime(value: unknown, locale: string): string {
  if (!value) return '';
  const date = new Date(value as string);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

/** GitHub proxy preference shared with the old dashboard. */
export function githubProxy(): string | undefined {
  try {
    if (localStorage.getItem('githubProxyRadioValue') === '1') {
      return localStorage.getItem('selectedGitHubProxy') || undefined;
    }
  } catch {
    // restricted storage: no proxy
  }
  return undefined;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
