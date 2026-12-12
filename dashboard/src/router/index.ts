import { createRouter, createWebHashHistory } from 'vue-router';
import MainRoutes from './MainRoutes';
import AuthRoutes from './AuthRoutes';
import ChatBoxRoutes from './ChatBoxRoutes';
import { useAuthStore } from '@/stores/auth';
import { useRouterLoadingStore } from '@/stores/routerLoading';
import {
  LOGIN_ROUTE,
  masterTokenGateBlocks,
  POST_LOGIN_ROUTE,
  setupRedirectFor,
} from '@/utils/authFlow.mjs';

export const router = createRouter({
  history: createWebHashHistory(import.meta.env.BASE_URL),
  routes: [
    MainRoutes,
    AuthRoutes,
    ChatBoxRoutes
  ]
});

router.beforeEach(async (to, from, next) => {
  if (from.name && from.path !== to.path) {
    const loadingStore = useRouterLoadingStore();
    loadingStore.start();
  }

  const publicPages = [LOGIN_ROUTE, '/auth/setup'];
  const auth = useAuthStore();

  // One-time master token gate: after first-run setup the token is shown
  // once on the setup page and must be acknowledged before going anywhere
  // else. Acknowledge/logout clear it first, so those navigations pass.
  if (masterTokenGateBlocks(to.path, auth.masterToken)) {
    return next(false);
  }

  // First-run gate: an uninitialized deployment goes to setup from any
  // page; an initialized one may not sit on the setup page. Unknown
  // status (endpoint unreachable) never redirects by itself.
  const setupRedirect = setupRedirectFor(
    to.path,
    await auth.refreshSetupInitialized(),
  );
  if (setupRedirect) {
    return next(setupRedirect);
  }

  // 如果用户已登录且试图访问登录页面，则重定向到落地页（侧边栏首项）
  if (to.path === LOGIN_ROUTE && auth.has_token()) {
    return next(POST_LOGIN_ROUTE);
  }

  if (to.matched.some((record) => record.meta.requiresAuth)) {
    if (!publicPages.includes(to.path) && !auth.has_token()) {
      auth.returnUrl = to.fullPath;
      return next(LOGIN_ROUTE);
    }
  }
  return next();
});

router.afterEach(() => {
  const loadingStore = useRouterLoadingStore();
  loadingStore.finish();
});
