import {
  EXTENSION_DETAILS_ROUTE_NAME,
  EXTENSION_ROUTE_NAME,
  NOT_FOUND_ROUTE_NAME,
  NOT_FOUND_ROUTE_PATH,
  PLUGIN_VIEW_ROUTE_NAME,
  PLUGIN_VIEW_ROUTE_PATH
} from './routeConstants.mjs';
import type { RouteLocationNormalized } from 'vue-router';

const redirectToDataTab = (name: string) => (to: RouteLocationNormalized) => ({
  name,
  query: to.query,
  hash: to.hash
});

const MainRoutes = {
  path: '/main',
  meta: {
    requiresAuth: true
  },
  redirect: '/welcome',
  component: () => import('@/layouts/full/FullLayout.vue'),
  children: [
    {
      name: 'MainPage',
      path: '/',
      component: () => import('@/views/WelcomePage.vue')
    },
    {
      name: 'Welcome',
      path: '/welcome',
      component: () => import('@/views/WelcomePage.vue')
    },
    {
      path: '/extension',
      component: () => import('@/views/extension/PluginWorkspacePage.vue'),
      children: [
        {
          path: '',
          redirect: (to: RouteLocationNormalized) => {
            const legacyTab = String(to.hash || '').replace(/^#/, '');
            const routeNames: Record<string, string> = {
              mcp: 'ExtensionMcp',
              skills: 'ExtensionSkills',
              components: 'ExtensionComponents',
              'plugin-components': 'ExtensionComponents',
            };
            return {
              name: routeNames[legacyTab] || EXTENSION_ROUTE_NAME,
              query: to.query
            };
          }
        },
        {
          name: EXTENSION_ROUTE_NAME,
          path: 'plugins',
          component: () => import('@/views/ExtensionPage.vue'),
          props: { initialTab: 'installed' },
          meta: { extensionTab: 'installed', pluginView: 'installed' }
        },
        {
          name: 'ExtensionMcp',
          path: 'mcp',
          component: () => import('@/views/extension/McpServersPage.vue'),
          meta: { extensionTab: 'mcp' }
        },
        {
          name: 'ExtensionSkills',
          path: 'skills',
          component: () => import('@/views/extension/SkillsPage.vue'),
          meta: { extensionTab: 'skills' }
        },
        {
          name: 'ExtensionComponents',
          path: 'components',
          component: () => import('@/views/extension/ComponentsPage.vue'),
          meta: { extensionTab: 'components' }
        },
        {
          name: EXTENSION_DETAILS_ROUTE_NAME,
          path: 'plugins/:pluginId',
          component: () => import('@/views/ExtensionPage.vue'),
          props: { initialTab: 'installed' },
          meta: { extensionTab: 'installed', pluginView: 'installed' }
        }
      ]
    },
    {
      path: '/extension/:pluginId',
      redirect: (to: RouteLocationNormalized) => ({
        name: EXTENSION_DETAILS_ROUTE_NAME,
        params: { pluginId: to.params.pluginId },
        query: to.query,
        hash: to.hash
      })
    },
    {
      name: 'Platforms',
      path: '/platforms',
      component: () => import('@/views/PlatformPage.vue')
    },
    {
      name: 'Providers',
      path: '/providers',
      component: () => import('@/views/ProviderPage.vue')
    },
    {
      name: 'Configs',
      path: '/config',
      component: () => import('@/views/ConfigPage.vue')
    },
    {
      path: '/normal',
      redirect: '/config'
    },
    {
      path: '/system',
      redirect: '/settings#system-config'
    },
    {
      name: 'SessionManagement',
      path: '/session-management',
      component: () => import('@/views/SessionManagementPage.vue')
    },
    {
      name: 'Persona',
      path: '/persona',
      redirect: { name: 'PersonaList' },
      component: () => import('@/views/PersonaPage.vue'),
      children: [
        {
          name: 'PersonaList',
          path: '',
          component: () => import('@/views/persona/PersonaManager.vue')
        },
        // MohoBot persona-domain views live under the Persona workspace
        // (AstrBot has one Persona entry; no separate top-level routes).
        {
          name: 'PersonaWorld',
          path: 'world',
          component: () => import('@/views/moho/WorldPage.vue'),
          meta: { personaTab: 'world' }
        },
        {
          name: 'PersonaDevice',
          path: 'device',
          component: () => import('@/views/moho/DevicePage.vue'),
          meta: { personaTab: 'device' }
        },
        {
          name: 'PersonaAffinity',
          path: 'affinity',
          component: () => import('@/views/moho/AffinityPage.vue'),
          meta: { personaTab: 'affinity' }
        },
        {
          name: 'PersonaMemory',
          path: 'memory',
          component: () => import('@/views/moho/MemoryPage.vue'),
          meta: { personaTab: 'memory' }
        },
        {
          name: 'PersonaJargon',
          path: 'jargon',
          component: () => import('@/views/moho/JargonPage.vue'),
          meta: { personaTab: 'jargon' }
        }
      ]
    },
    {
      name: 'Data',
      path: '/data',
      component: () => import('@/views/DataPage.vue'),
      // Reopen the last visited tab, falling back to Statistics (AstrBot default).
      redirect: (to: RouteLocationNormalized) => {
        const lastTab = localStorage.getItem('data_last_tab');
        return redirectToDataTab(
          lastTab && ['DataStatistics', 'Conversation', 'Console', 'DataSessions', 'DataTrace'].includes(lastTab) ? lastTab : 'DataStatistics'
        )(to);
      },
      children: [
        {
          name: 'DataStatistics',
          path: 'statistics',
          component: () => import('@/views/StatisticsPage.vue'),
          meta: { dataTab: 'statistics' }
        },
        {
          name: 'Conversation',
          path: 'conversations',
          component: () => import('@/views/conversation/ConversationWorkspacePage.vue'),
          meta: { dataTab: 'conversations' }
        },
        {
          name: 'Console',
          path: 'logs',
          component: () => import('@/views/ConsolePage.vue'),
          meta: { dataTab: 'logs' }
        },
        {
          name: 'DataSessions',
          path: 'sessions',
          component: () => import('@/views/moho/SessionsPage.vue'),
          meta: { dataTab: 'sessions' }
        },
        {
          name: 'DataTrace',
          path: 'trace',
          component: () => import('@/views/TracePage.vue'),
          meta: { dataTab: 'trace' }
        },
      ]
    },
    {
      path: '/conversation',
      redirect: redirectToDataTab('Conversation')
    },
    {
      path: '/console',
      redirect: redirectToDataTab('Console')
    },
    {
      name: 'CronJobs',
      path: '/cron',
      redirect: { path: '/tasks', query: { tab: 'cron' } }
    },
    { path: '/world', redirect: { name: 'PersonaWorld' } },
    { path: '/device', redirect: { name: 'PersonaDevice' } },
    { path: '/affinity', redirect: { name: 'PersonaAffinity' } },
    { path: '/memory', redirect: { name: 'PersonaMemory' } },
    { path: '/jargon', redirect: { name: 'PersonaJargon' } },
    {
      name: 'MohoTasks',
      path: '/tasks',
      component: () => import('@/views/moho/TasksPage.vue')
    },
    { path: '/sessions', redirect: { name: 'DataSessions' } },
    { path: '/users', redirect: '/settings#access' },
    {
      name: 'Subagents',
      path: '/subagents',
      component: () => import('@/views/SubagentPage.vue')
    },
    {
      name: 'MohoHub',
      path: '/moho',
      component: () => import('@/views/moho/MohoHubPage.vue')
    },
    {
      name: 'MohoBots',
      path: '/bots',
      component: () => import('@/views/moho/BotsPage.vue')
    },
    {
      name: 'MohoModels',
      path: '/models',
      component: () => import('@/views/moho/ModelsPage.vue')
    },
    { path: '/debug', redirect: '/chat' },
    { path: '/health', redirect: '/welcome' },
    {
      name: 'NativeKnowledgeBase',
      path: '/knowledge-base',
      component: () => import('@/views/knowledge-base/index.vue'),
      children: [
        {
          path: '',
          name: 'NativeKBList',
          component: () => import('@/views/knowledge-base/KBList.vue')
        },
        {
          path: ':kbId',
          name: 'NativeKBDetail',
          component: () => import('@/views/knowledge-base/KBDetail.vue'),
          props: true
        },
        {
          path: ':kbId/document/:docId',
          name: 'NativeDocumentDetail',
          component: () => import('@/views/knowledge-base/DocumentDetail.vue'),
          props: true
        }
      ]
    },

    {
      name: 'Chat',
      path: '/chat',
      component: () => import('@/views/ChatPage.vue'),
      children: [
        {
          path: ':conversationId',
          name: 'ChatDetail',
          component: () => import('@/views/ChatPage.vue'),
          props: true
        }
      ]
    },
    {
      name: 'Settings',
      path: '/settings',
      component: () => import('@/views/Settings.vue')
    },
    {
      // Sidebar plugin pages (usePluginSidebarItems) link here; the page
      // renders the plugin's static view via PluginViewFrame, backed by
      // GET /api/v1/plugins/view (content_path + token-scoped assets).
      name: PLUGIN_VIEW_ROUTE_NAME,
      path: PLUGIN_VIEW_ROUTE_PATH,
      component: () => import('@/views/PluginViewPage.vue'),
      props: true
    },
    {
      // Catch-all: unknown paths render an honest 404 inside the shell
      // instead of a blank screen. Must stay last; vue-router ranks it
      // below every concrete route (incl. /auth/* and /chatbox/*).
      // Inherits requiresAuth from MainRoutes, so unauthenticated
      // visitors are sent to login first and land here after sign-in.
      name: NOT_FOUND_ROUTE_NAME,
      path: NOT_FOUND_ROUTE_PATH,
      component: () => import('@/views/NotFoundPage.vue')
    },
  ]
};

export default MainRoutes;
