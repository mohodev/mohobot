import {
  createRouter,
  createWebHashHistory,
  type LocationQuery,
  type RouteRecordRaw,
} from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import {
  LOGIN_ROUTE,
  masterTokenGateBlocks,
  POST_LOGIN_ROUTE,
  setupRedirectFor,
} from '@/utils/authFlow.mjs';
import {
  EXTENSION_DETAILS_ROUTE_NAME,
  EXTENSION_ROUTE_NAME,
  routeTable,
  type RouteTableEntry,
} from './routeTable.mjs';

// Component kinds from the route table -> lazy page components.
// Page packages (P2-P8) replace 'stub' entries with real components by
// editing routeTable.mjs (component kind) + this map, nothing else.
const COMPONENTS: Record<string, () => Promise<unknown>> = {
  shell: () => import('@/layouts/AppShell.vue'),
  blank: () => import('@/layouts/BlankLayout.vue'),
  login: () => import('@/views/LoginPage.vue'),
  setup: () => import('@/views/SetupPage.vue'),
  notFound: () => import('@/views/NotFoundPage.vue'),
  stub: () => import('@/views/StubPage.vue'),
  // P2: welcome + data pages.
  welcome: () => import('@/views/welcome/WelcomePage.vue'),
  dataLayout: () => import('@/views/data/DataLayout.vue'),
  dataStatistics: () => import('@/views/data/StatisticsPage.vue'),
  dataConversations: () => import('@/views/data/ConversationsPage.vue'),
  dataLogs: () => import('@/views/data/LogsPage.vue'),
  dataSessions: () => import('@/views/data/SessionsPage.vue'),
  dataTrace: () => import('@/views/data/TracePage.vue'),
  // P3 page package: bots + model providers + config profiles.
  platforms: () => import('@/views/platforms/PlatformsPage.vue'),
  providers: () => import('@/views/providers/ProvidersPage.vue'),
  config: () => import('@/views/config/ConfigPage.vue'),
  extensionWorkspace: () => import('@/views/extension/ExtensionWorkspacePage.vue'),
  extensionPlugins: () => import('@/views/extension/PluginsPage.vue'),
  extensionMcp: () => import('@/views/extension/McpPage.vue'),
  extensionSkills: () => import('@/views/extension/SkillsPage.vue'),
  extensionComponents: () => import('@/views/extension/BehaviorPage.vue'),
  extensionPluginDetail: () => import('@/views/extension/PluginDetailPage.vue'),
  pluginView: () => import('@/views/extension/PluginViewPage.vue'),
  knowledgeShell: () => import('@/views/knowledge/KnowledgeShell.vue'),
  kbList: () => import('@/views/knowledge/KbListPage.vue'),
  kbDetail: () => import('@/views/knowledge/KbDetailPage.vue'),
  kbDocument: () => import('@/views/knowledge/DocumentDetailPage.vue'),
  personaShell: () => import('@/views/persona/PersonaShell.vue'),
  personaList: () => import('@/views/persona/PersonaListPage.vue'),
  personaWorld: () => import('@/views/persona/WorldPage.vue'),
  personaDevice: () => import('@/views/persona/DevicePage.vue'),
  personaAffinity: () => import('@/views/persona/AffinityPage.vue'),
  personaMemory: () => import('@/views/persona/MemoryPage.vue'),
  personaJargon: () => import('@/views/persona/JargonPage.vue'),
  chat: () => import('@/views/ChatPage.vue'),
  chatbox: () => import('@/views/ChatBoxPage.vue'),
  // P7: moa-exclusive + more pages.
  mohoHub: () => import('@/views/moho/MohoHubPage.vue'),
  mohoBots: () => import('@/views/moho/BotsPage.vue'),
  mohoModels: () => import('@/views/moho/ModelsPage.vue'),
  sessionManagement: () => import('@/views/more/SessionManagementPage.vue'),
  tasks: () => import('@/views/more/TasksPage.vue'),
  subagents: () => import('@/views/more/SubagentPage.vue'),
  settings: () => import('@/views/settings/SettingsPage.vue'),
};

type Redirect = RouteRecordRaw['redirect'];
// Structural subset of the redirect target location we actually read.
interface RedirectTarget {
  hash: string;
  query: LocationQuery;
  params: Record<string, string | string[]>;
}

function buildRedirect(entry: RouteTableEntry): Redirect {
  const redirect = entry.redirect as
    | string
    | { name?: string; path?: string; query?: Record<string, string>; kind?: string }
    | undefined;
  if (!redirect) return undefined;
  if (typeof redirect === 'string') return redirect;
  switch (redirect.kind) {
    case 'extensionRoot':
      // Legacy hash tabs: /extension#mcp|skills|components|plugin-components
      return (to: RedirectTarget) => {
        const legacyTab = String(to.hash || '').replace(/^#/, '');
        const routeNames: Record<string, string> = {
          mcp: 'ExtensionMcp',
          skills: 'ExtensionSkills',
          components: 'ExtensionComponents',
          'plugin-components': 'ExtensionComponents',
        };
        return {
          name: routeNames[legacyTab] || EXTENSION_ROUTE_NAME,
          query: to.query,
        };
      };
    case 'extensionDetails':
      return (to: RedirectTarget) => ({
        name: EXTENSION_DETAILS_ROUTE_NAME,
        params: { pluginId: to.params.pluginId },
        query: to.query,
        hash: to.hash,
      });
    case 'dataRoot':
      // Reopen the last visited data tab, falling back to Statistics.
      return (to: RedirectTarget) => {
        let lastTab: string | null = null;
        try {
          lastTab = localStorage.getItem('data_last_tab');
        } catch {
          lastTab = null;
        }
        const name =
          lastTab &&
          ['DataStatistics', 'Conversation', 'Console', 'DataSessions', 'DataTrace'].includes(
            lastTab,
          )
            ? lastTab
            : 'DataStatistics';
        return { name, query: to.query, hash: to.hash };
      };
    case 'dataTab':
      return (to: RedirectTarget) => ({
        name: redirect.name as string,
        query: to.query,
        hash: to.hash,
      });
    default:
      return redirect as Redirect;
  }
}

function toRouteRecord(entry: RouteTableEntry): RouteRecordRaw {
  const record: RouteRecordRaw = {
    path: entry.path,
    ...(entry.name ? { name: entry.name } : {}),
    ...(entry.component
      ? { component: COMPONENTS[entry.component] as RouteRecordRaw['component'] }
      : {}),
    ...(entry.redirect ? { redirect: buildRedirect(entry) } : {}),
    ...(entry.props !== undefined
      ? { props: entry.props as RouteRecordRaw['props'] }
      : {}),
    meta: {
      ...(entry.meta ?? {}),
      ...(entry.phase ? { phase: entry.phase } : {}),
      ...(entry.titleKey ? { titleKey: entry.titleKey } : {}),
    },
    ...(entry.children ? { children: entry.children.map(toRouteRecord) } : {}),
  } as RouteRecordRaw;
  return record;
}

export const router = createRouter({
  history: createWebHashHistory(import.meta.env.BASE_URL),
  routes: routeTable.map(toRouteRecord),
});

router.beforeEach(async (to) => {
  const publicPages = [LOGIN_ROUTE, '/auth/setup'];
  const auth = useAuthStore();

  // One-time master token gate: after first-run setup the token is shown
  // once on the setup page and must be acknowledged before going anywhere
  // else. Acknowledge/logout clear it first, so those navigations pass.
  if (masterTokenGateBlocks(to.path, auth.masterToken)) {
    return false;
  }

  // First-run gate: an uninitialized deployment goes to setup from any
  // page; an initialized one may not sit on the setup page. Unknown
  // status (endpoint unreachable) never redirects by itself.
  const setupRedirect = setupRedirectFor(
    to.path,
    await auth.refreshSetupInitialized(),
  );
  if (setupRedirect) {
    return setupRedirect;
  }

  if (to.path === LOGIN_ROUTE && auth.has_token()) {
    return POST_LOGIN_ROUTE;
  }

  if (to.matched.some((record) => record.meta.requiresAuth)) {
    if (!publicPages.includes(to.path) && !auth.has_token()) {
      auth.returnUrl = to.fullPath;
      return LOGIN_ROUTE;
    }
  }
  return true;
});
