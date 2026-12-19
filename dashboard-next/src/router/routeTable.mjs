// Route table — mirrors the old dashboard routes item for item
// (dashboard/src/router/{MainRoutes,AuthRoutes,ChatBoxRoutes}.ts),
// including every legacy redirect and the catch-all 404.
//
// Pure data (no Vue imports) so tests can assert coverage under node --test.
// router/index.ts turns entries into RouteRecordRaw:
//   component: 'shell' | 'blank' | 'login' | 'setup' | 'notFound' | 'stub'
//              | page kinds filled by P2-P8 (welcome, dataLayout, ...)
//   stub entries carry `phase` (which page package fills them, P3-P8)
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
      ...stub('P4', 'nav.extension'),
      children: [
        { path: '', redirect: { kind: 'extensionRoot' } },
        {
          name: EXTENSION_ROUTE_NAME,
          path: 'plugins',
          ...stub('P4', 'nav.extension'),
          props: { initialTab: 'installed' },
          meta: { extensionTab: 'installed', pluginView: 'installed' },
        },
        {
          name: 'ExtensionMcp',
          path: 'mcp',
          ...stub('P4', 'nav.extension'),
          meta: { extensionTab: 'mcp' },
        },
        {
          name: 'ExtensionSkills',
          path: 'skills',
          ...stub('P4', 'nav.extension'),
          meta: { extensionTab: 'skills' },
        },
        {
          name: 'ExtensionComponents',
          path: 'components',
          ...stub('P4', 'nav.extension'),
          meta: { extensionTab: 'components' },
        },
        {
          name: EXTENSION_DETAILS_ROUTE_NAME,
          path: 'plugins/:pluginId',
          ...stub('P4', 'nav.extension'),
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
      ...stub('P7', 'nav.sessionManagement'),
    },
    {
      name: 'Persona',
      path: '/persona',
      redirect: { name: 'PersonaList' },
      ...stub('P5', 'nav.persona'),
      children: [
        { name: 'PersonaList', path: '', ...stub('P5', 'nav.persona') },
        {
          name: 'PersonaWorld',
          path: 'world',
          ...stub('P5', 'nav.persona'),
          meta: { personaTab: 'world' },
        },
        {
          name: 'PersonaDevice',
          path: 'device',
          ...stub('P5', 'nav.persona'),
          meta: { personaTab: 'device' },
        },
        {
          name: 'PersonaAffinity',
          path: 'affinity',
          ...stub('P5', 'nav.persona'),
          meta: { personaTab: 'affinity' },
        },
        {
          name: 'PersonaMemory',
          path: 'memory',
          ...stub('P5', 'nav.persona'),
          meta: { personaTab: 'memory' },
        },
        {
          name: 'PersonaJargon',
          path: 'jargon',
          ...stub('P5', 'nav.persona'),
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
    { name: 'MohoTasks', path: '/tasks', ...stub('P7', 'nav.cron') },
    { path: '/sessions', redirect: { name: 'DataSessions' } },
    { path: '/users', redirect: '/settings#access' },
    { name: 'Subagents', path: '/subagents', ...stub('P7', 'nav.subagent') },
    { name: 'MohoHub', path: '/moho', ...stub('P7', 'nav.mohoHub') },
    { name: 'MohoBots', path: '/bots', ...stub('P7', 'nav.mohoBots') },
    { name: 'MohoModels', path: '/models', ...stub('P7', 'nav.models') },
    { path: '/debug', redirect: '/chat' },
    { path: '/health', redirect: '/welcome' },
    {
      name: 'NativeKnowledgeBase',
      path: '/knowledge-base',
      ...stub('P5', 'nav.knowledgeBase'),
      children: [
        { path: '', name: 'NativeKBList', ...stub('P5', 'nav.knowledgeBase') },
        {
          path: ':kbId',
          name: 'NativeKBDetail',
          ...stub('P5', 'nav.knowledgeBase'),
          props: true,
        },
        {
          path: ':kbId/document/:docId',
          name: 'NativeDocumentDetail',
          ...stub('P5', 'nav.knowledgeBase'),
          props: true,
        },
      ],
    },
    {
      name: 'Chat',
      path: '/chat',
      ...stub('P6', 'nav.chat'),
      children: [
        {
          path: ':conversationId',
          name: 'ChatDetail',
          ...stub('P6', 'nav.chat'),
          props: true,
        },
      ],
    },
    { name: 'Settings', path: '/settings', ...stub('P8', 'nav.settings') },
    {
      name: PLUGIN_VIEW_ROUTE_NAME,
      path: PLUGIN_VIEW_ROUTE_PATH,
      ...stub('P4', 'nav.pluginViews'),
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
    {
      name: 'ChatBox',
      path: '/chatbox',
      ...stub('P6', 'nav.chat'),
      children: [
        {
          path: ':conversationId',
          name: 'ChatBoxDetail',
          ...stub('P6', 'nav.chat'),
          props: true,
        },
      ],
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
