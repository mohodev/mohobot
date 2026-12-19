import type { IconName } from '@/ui/icons';
import type { PluginEntry } from '@/stores/shell';

export interface NavItem {
  titleKey?: string;
  /** Raw (already-localized) title, used for plugin pages. */
  rawTitle?: string;
  icon: IconName;
  to: string;
  /** Sub-caption under the title (plugin name/author). */
  subCaption?: string;
}

export type NavEntry =
  | { kind: 'item'; item: NavItem }
  | { kind: 'group'; id: string; titleKey: string };

// Main navigation (order matches the old sidebar).
export const MAIN_NAV: NavItem[] = [
  { titleKey: 'nav.welcome', icon: 'home', to: '/welcome' },
  { titleKey: 'nav.platforms', icon: 'bot', to: '/platforms' },
  { titleKey: 'nav.providers', icon: 'box', to: '/providers' },
  { titleKey: 'nav.extension', icon: 'puzzle', to: '/extension' },
  { titleKey: 'nav.config', icon: 'sliders', to: '/config' },
  { titleKey: 'nav.knowledgeBase', icon: 'book', to: '/knowledge-base' },
  { titleKey: 'nav.persona', icon: 'heart', to: '/persona' },
  { titleKey: 'nav.data', icon: 'database', to: '/data' },
];

export const MORE_GROUP_ID = 'more';
export const MOA_GROUP_ID = 'moa';

export const MORE_NAV: NavItem[] = [
  { titleKey: 'nav.sessionManagement', icon: 'listChecks', to: '/session-management' },
  { titleKey: 'nav.cron', icon: 'clock', to: '/tasks?tab=cron' },
  { titleKey: 'nav.subagent', icon: 'users', to: '/subagents' },
];

export const MOA_NAV: NavItem[] = [
  { titleKey: 'nav.mohoHub', icon: 'sparkles', to: '/moho' },
  { titleKey: 'nav.mohoBots', icon: 'bot', to: '/bots' },
  { titleKey: 'nav.models', icon: 'layers', to: '/models' },
];

function pluginText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function pluginDisplayName(plugin: PluginEntry, locale: string): string {
  return (
    pluginText(plugin.i18n?.[locale]?.metadata?.display_name) ??
    pluginText(plugin.display_name) ??
    plugin.name
  );
}

function pluginPageItem(
  plugin: PluginEntry,
  page: string,
  locale: string,
): NavItem {
  const view = plugin.views?.find((v) => v.name === page);
  const title =
    pluginText(plugin.i18n?.[locale]?.views?.[page]?.title) ??
    pluginText(plugin.i18n?.[locale]?.pages?.[page]?.title) ??
    pluginText(view?.title) ??
    page;
  return {
    rawTitle: title,
    icon: 'puzzle',
    to: `/plugin-view/${encodeURIComponent(plugin.name)}/${encodeURIComponent(page)}`,
    subCaption: pluginDisplayName(plugin, locale),
  };
}

/**
 * Plugin page entries for the "more" group. Flat mode: first page of each
 * plugin. Grouped mode: every page, captioned with its plugin name.
 */
export function pluginNavItems(
  plugins: PluginEntry[],
  locale: string,
  groupByPlugin: boolean,
): NavItem[] {
  if (!groupByPlugin) {
    return plugins.map((plugin) => pluginPageItem(plugin, plugin.pages[0], locale));
  }
  return plugins.flatMap((plugin) =>
    plugin.pages.map((page) => pluginPageItem(plugin, page, locale)),
  );
}

/**
 * Root (top-level) destinations: every sidebar entry plus the section
 * tab roots reachable without drilling into a record. On compact these
 * show the brand in the app bar; anything else is a drill-in page and
 * gets a back arrow instead. Plugin pages count as roots — they are
 * destinations in the navigation list, not records under a section.
 */
export const ROOT_PATHS: ReadonlySet<string> = new Set([
  '/',
  '/chat',
  '/settings',
  ...[...MAIN_NAV, ...MORE_NAV, ...MOA_NAV].map((item) => item.to.split('?')[0]),
  '/extension/plugins',
  '/extension/mcp',
  '/extension/skills',
  '/extension/components',
  '/persona/world',
  '/persona/device',
  '/persona/affinity',
  '/persona/memory',
  '/persona/jargon',
  '/data/statistics',
  '/data/conversations',
  '/data/logs',
  '/data/sessions',
  '/data/trace',
]);

export function isRootPath(path: string): boolean {
  return ROOT_PATHS.has(path) || path.startsWith('/plugin-view/');
}

/** Active-state test for a nav target against the current route path. */
export function isNavActive(to: string, routePath: string): boolean {
  const target = to.split('?')[0];
  if (target === '/welcome') return routePath === '/' || routePath === '/welcome';
  if (target === '/tasks') return routePath === '/tasks';
  return routePath === target || routePath.startsWith(`${target}/`);
}
