import { defineStore } from 'pinia';
import { httpClient } from '@/api/http';
import { pluginApi } from '@/api/v1';
import { versionFromStatsPayload } from '@/brand';

// Sidebar preference keys keep their old names (local-preference contract:
// upgrading must not lose pinned items / collapsed groups).
const COLLAPSED_GROUPS_KEY = 'sidebar_collapsed_groups';
const PINNED_ITEMS_KEY = 'sidebar_pinned_items';
const GROUP_BY_PLUGIN_KEY = 'sidebar_group_by_plugin';
const RAIL_KEY = 'moa-sidebar-rail';

export interface PluginEntry {
  name: string;
  display_name?: string | null;
  author?: string | null;
  version?: string;
  activated: boolean;
  pages: string[];
  views?: { name: string; title?: string; description?: string }[];
  i18n?: Record<
    string,
    {
      metadata?: { display_name?: unknown };
      views?: Record<string, { title?: unknown }>;
      pages?: Record<string, { title?: unknown }>;
    }
  > | null;
}

function loadStringArray(key: string): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === 'string')
      : [];
  } catch {
    return [];
  }
}

function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable: preference applies for this session only
  }
}

/**
 * Shell state: sidebar layout preferences, backend version, and the
 * plugin-page entries shown in the sidebar (dynamic nav items).
 */
export const useShellStore = defineStore('shell', {
  state: () => ({
    rail: (() => {
      try {
        return localStorage.getItem(RAIL_KEY) === '1';
      } catch {
        return false;
      }
    })(),
    // Compact only: full-screen navigation sheet (Sidebar) open state,
    // toggled from BottomNav's "more". Name kept from the drawer era.
    mobileOpen: false,
    collapsedGroups: loadStringArray(COLLAPSED_GROUPS_KEY),
    pinnedItems: loadStringArray(PINNED_ITEMS_KEY),
    groupByPlugin: (() => {
      try {
        return localStorage.getItem(GROUP_BY_PLUGIN_KEY) === '1';
      } catch {
        return false;
      }
    })(),
    version: '',
    dashboardVersion: '',
    plugins: [] as PluginEntry[],
    pluginsLoaded: false,
  }),
  getters: {
    /** Activated plugins that ship at least one page view. */
    pluginsWithPages(state): PluginEntry[] {
      return state.plugins.filter(
        (p) => p.activated && Array.isArray(p.pages) && p.pages.length > 0,
      );
    },
  },
  actions: {
    toggleRail() {
      this.rail = !this.rail;
      save(RAIL_KEY, this.rail ? '1' : '0');
    },
    setMobileOpen(open: boolean) {
      this.mobileOpen = open;
    },
    isGroupCollapsed(group: string): boolean {
      return this.collapsedGroups.includes(group);
    },
    toggleGroup(group: string) {
      this.collapsedGroups = this.collapsedGroups.includes(group)
        ? this.collapsedGroups.filter((g) => g !== group)
        : [...this.collapsedGroups, group];
      save(COLLAPSED_GROUPS_KEY, JSON.stringify(this.collapsedGroups));
    },
    isPinned(to: string): boolean {
      return this.pinnedItems.includes(to);
    },
    togglePin(to: string) {
      this.pinnedItems = this.pinnedItems.includes(to)
        ? this.pinnedItems.filter((item) => item !== to)
        : [...this.pinnedItems, to];
      save(PINNED_ITEMS_KEY, JSON.stringify(this.pinnedItems));
    },
    toggleGroupByPlugin() {
      this.groupByPlugin = !this.groupByPlugin;
      save(GROUP_BY_PLUGIN_KEY, this.groupByPlugin ? '1' : '0');
    },
    /** Real version from GET /api/v1/stats/version; never fabricated. */
    async fetchVersion(force = false): Promise<string> {
      if (this.version && !force) return this.version;
      try {
        const res = await httpClient.get('/api/v1/stats/version');
        const { version, dashboardVersion } = versionFromStatsPayload(res.data);
        if (version) this.version = version;
        if (dashboardVersion) this.dashboardVersion = dashboardVersion;
      } catch {
        // Keep the previous (possibly empty) value; footer hides empty.
      }
      return this.version;
    },
    /** Plugin list for sidebar page entries; silent on failure. */
    async fetchPlugins(force = false): Promise<void> {
      if (this.pluginsLoaded && !force) return;
      try {
        const res = await pluginApi.list();
        if (res.data?.status === 'ok' && Array.isArray(res.data.data)) {
          this.plugins = res.data.data as PluginEntry[];
        }
      } catch {
        // Sidebar simply shows no plugin entries.
      }
      this.pluginsLoaded = true;
    },
    /** Page packages call this after install/uninstall to refresh nav. */
    setPlugins(plugins: PluginEntry[]) {
      this.plugins = plugins;
      this.pluginsLoaded = true;
    },
  },
});
