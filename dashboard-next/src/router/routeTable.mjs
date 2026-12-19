// Route table — mirrors the old dashboard routes item for item
// (dashboard/src/router/{MainRoutes,AuthRoutes,ChatBoxRoutes}.ts),
// including every legacy redirect and the catch-all 404.
//
// Pure data (no Vue imports) so tests can assert coverage under node --test.
// router/index.ts turns entries into RouteRecordRaw:
//   component: 'shell' | 'blank' | 'login' | 'setup' | 'notFound' | 'stub'
//              | page kinds filled by P2-P8 (welcome, dataLayout, ...)
//   stub entries carry `phase` (which page package fills them, P3-P8)
//   component: 'shell' | 'blank' | 'login' | 'setup' | 'notFound' | 'stub' |
//             'chat' | 'chatbox' (P6)
//              | page-package kinds (P7: 'mohoHub' | 'mohoBots' |
//                'mohoModels' | 'sessionManagement' | 'tasks' | 'subagents')
//   stub entries carry `phase` (which page package fills them, P2-P8)
//   and `titleKey` (i18n key for the stub heading).
//   redirect: string path | { name } | { path, query } |
//             { kind: 'extensionRoot' | 'extensionDetails' | 'dataRoot' |
//                     'dataTab', name? }  (function redirects, see index.ts)

export const EXTENSION_ROUTE_NAME = 'Extensions';
export const EXTENSION_DETAILS_ROUTE_NAME = 'ExtensionDetails';
export const PLUGIN_VIEW_ROUTE_NAME = 'PluginView';
export const PLUGIN_VIEW_ROUTE_PATH = '/plugin-view/:pluginId/:viewName';
export const NOT_FOUND_ROUTE_NAME = 'NotFound';
export const NOT_FOUND_ROUTE_PATH = '/:pathMatch(.*)*';

const stub = (phase, titleKey) => ({ component: 'stub', phase, titleKey });

export const mainRoutes = {
  path: '/main',
  meta: { requiresAuth: true },
  redirect: '/welcome',
  component: 'shell',
  children: [
    { name: 'MainPage', path: '/', component: 'welcome' },
    { name: 'Welcome', path: '/welcome', component: 'welcome' },
    {
      path: '/extension',
      component: 'extensionWorkspace',
      children: [
        { path: '', redirect: { kind: 'extensionRoot' } },
        {
          name: EXTENSION_ROUTE_NAME,
          path: 'plugins',
          component: 'extensionPlugins',
          props: { initialTab: 'installed' },
          meta: { extensionTab: 'installed', pluginView: 'installed' },
        },
        {
          name: 'ExtensionMcp',
          path: 'mcp',
          component: 'extensionMcp',
          meta: { extensionTab: 'mcp' },
        },
        {
          name: 'ExtensionSkills',
          path: 'skills',
          component: 'extensionSkills',
          meta: { extensionTab: 'skills' },
        },
        {
          name: 'ExtensionComponents',
          path: 'components',
          component: 'extensionComponents',
          meta: { extensionTab: 'components' },
        },
        {
          name: EXTENSION_DETAILS_ROUTE_NAME,
          path: 'plugins/:pluginId',
          component: 'extensionPluginDetail',
          props: { initialTab: 'installed' },
          meta: { extensionTab: 'installed', pluginView: 'installed' },
        },
      ],
    },
    { path: '/extension/:pluginId', redirect: { kind: 'extensionDetails' } },
    { name: 'Platforms', path: '/platforms', component: 'platforms', titleKey: 'nav.platforms' },
    { name: 'Providers', path: '/providers', component: 'providers', titleKey: 'nav.providers' },
    { name: 'Configs', path: '/config', component: 'config', titleKey: 'nav.config' },
    { path: '/normal', redirect: '/config' },
    { path: '/system', redirect: '/settings#system-config' },
    {
      name: 'SessionManagement',
      path: '/session-management',
      component: 'sessionManagement',
      titleKey: 'nav.sessionManagement',
    },
    {
      name: 'Persona',
      path: '/persona',
      redirect: { name: 'PersonaList' },
      component: 'personaShell',
      children: [
        { name: 'PersonaList', path: '', component: 'personaList' },
        {
          name: 'PersonaWorld',
          path: 'world',
          component: 'personaWorld',
          meta: { personaTab: 'world' },
        },
        {
          name: 'PersonaDevice',
          path: 'device',
          component: 'personaDevice',
          meta: { personaTab: 'device' },
        },
        {
          name: 'PersonaAffinity',
          path: 'affinity',
          component: 'personaAffinity',
          meta: { personaTab: 'affinity' },
        },
        {
          name: 'PersonaMemory',
          path: 'memory',
          component: 'personaMemory',
          meta: { personaTab: 'memory' },
        },
        {
          name: 'PersonaJargon',
          path: 'jargon',
          component: 'personaJargon',
          meta: { personaTab: 'jargon' },
        },
      ],
    },
    {
      name: 'Data',
      path: '/data',
      component: 'dataLayout',
      redirect: { kind: 'dataRoot' },
      children: [
        {
          name: 'DataStatistics',
          path: 'statistics',
          component: 'dataStatistics',
          meta: { dataTab: 'statistics' },
        },
        {
          name: 'Conversation',
          path: 'conversations',
          component: 'dataConversations',
          meta: { dataTab: 'conversations' },
        },
        {
          name: 'Console',
          path: 'logs',
          component: 'dataLogs',
          meta: { dataTab: 'logs' },
        },
        {
          name: 'DataSessions',
          path: 'sessions',
          component: 'dataSessions',
          meta: { dataTab: 'sessions' },
        },
        {
          name: 'DataTrace',
          path: 'trace',
          component: 'dataTrace',
          meta: { dataTab: 'trace' },
        },
      ],
    },
    { path: '/conversation', redirect: { kind: 'dataTab', name: 'Conversation' } },
    { path: '/console', redirect: { kind: 'dataTab', name: 'Console' } },
    {
      name: 'CronJobs',
      path: '/cron',
      redirect: { path: '/tasks', query: { tab: 'cron' } },
    },
    { path: '/world', redirect: { name: 'PersonaWorld' } },
    { path: '/device', redirect: { name: 'PersonaDevice' } },
    { path: '/affinity', redirect: { name: 'PersonaAffinity' } },
    { path: '/memory', redirect: { name: 'PersonaMemory' } },
    { path: '/jargon', redirect: { name: 'PersonaJargon' } },
    {
      name: 'MohoTasks',
      path: '/tasks',
      component: 'tasks',
      titleKey: 'nav.cron',
    },
    { path: '/sessions', redirect: { name: 'DataSessions' } },
    { path: '/users', redirect: '/settings#access' },
    {
      name: 'Subagents',
      path: '/subagents',
      component: 'subagents',
      titleKey: 'nav.subagent',
    },
    {
      name: 'MohoHub',
      path: '/moho',
      component: 'mohoHub',
      titleKey: 'nav.mohoHub',
    },
    {
      name: 'MohoBots',
      path: '/bots',
      component: 'mohoBots',
      titleKey: 'nav.mohoBots',
    },
    {
      name: 'MohoModels',
      path: '/models',
      component: 'mohoModels',
      titleKey: 'nav.models',
    },
    { path: '/debug', redirect: '/chat' },
    { path: '/health', redirect: '/welcome' },
    {
      name: 'NativeKnowledgeBase',
      path: '/knowledge-base',
      component: 'knowledgeShell',
      children: [
        { path: '', name: 'NativeKBList', component: 'kbList' },
        {
          path: ':kbId',
          name: 'NativeKBDetail',
          component: 'kbDetail',
          props: true,
        },
        {
          path: ':kbId/document/:docId',
          name: 'NativeDocumentDetail',
          component: 'kbDocument',
          props: true,
        },
      ],
    },
    { name: 'Chat', path: '/chat', component: 'chat' },
    {
      name: 'ChatDetail',
      path: '/chat/:conversationId',
      component: 'chat',
      props: true,
    },
    { name: 'Settings', path: '/settings', ...stub('P8', 'nav.settings') },
    {
      name: PLUGIN_VIEW_ROUTE_NAME,
      path: PLUGIN_VIEW_ROUTE_PATH,
      component: 'pluginView',
      props: true,
    },
    {
      name: NOT_FOUND_ROUTE_NAME,
      path: NOT_FOUND_ROUTE_PATH,
      component: 'notFound',
    },
  ],
};

export const authRoutes = {
  path: '/auth',
  component: 'blank',
  meta: { requiresAuth: false },
  children: [
    { name: 'Login', path: '/auth/login', component: 'login' },
    { name: 'Setup', path: '/auth/setup', component: 'setup' },
  ],
};

export const chatBoxRoutes = {
  path: '/chatbox',
  component: 'blank',
  children: [
    { name: 'ChatBox', path: '/chatbox', component: 'chatbox' },
    {
      name: 'ChatBoxDetail',
      path: '/chatbox/:conversationId',
      component: 'chatbox',
      props: true,
    },
  ],
};

export const routeTable = [mainRoutes, authRoutes, chatBoxRoutes];

/** Flatten the table into [{ name, path, ... }] with absolute paths. */
export function flattenRoutes(routes = routeTable, parentPath = '') {
  const flat = [];
  for (const route of routes) {
    const path =
      route.path === ''
        ? parentPath
        : route.path.startsWith('/')
          ? route.path
          : `${parentPath.replace(/\/$/, '')}/${route.path}`;
    flat.push({ ...route, path, children: undefined });
    if (route.children) flat.push(...flattenRoutes(route.children, path));
  }
  return flat;
}
