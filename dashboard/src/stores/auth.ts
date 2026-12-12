import { defineStore } from 'pinia';
import { useCustomizerStore } from '@/stores/customizer';
import { chatPreferences } from '@/utils/chatPreferences';
import { router } from '@/router';
import {
  getSessionToken,
  httpClient,
  MOHO_SESSION_KEY,
  MOHO_SESSION_USER_KEY,
} from '@/api/http';
import {
  hasPendingMasterToken,
  LOGIN_ROUTE,
  parseSetupStatus,
  POST_LOGIN_ROUTE,
  safeReturnUrl,
  SETUP_STATUS_PATH,
  totpLoginOutcome,
} from '@/utils/authFlow.mjs';

// MohoBot v1 auth (src/admin/v1/domains/auth.ts), AstrBot envelope
// { status: 'ok' | 'error', message?, data }:
//   POST /api/v1/auth/login        { username, password }
//     -> 201 data { token, username, role, auth }
//   POST /api/v1/auth/setup        { username, password, confirm_password }
//     -> 201 data { token, username, masterToken, auth }
//   GET  /api/v1/auth/setup-status -> data { initialized, setup_required, users }
//   POST /api/v1/auth/logout       -> data { loggedOut }（真撤销 session）
// 旧 /api/auth/login 等 legacy 路径不再是前端登录通道（无 fallback）。
// TOTP 已启用账户：密码通过后后端回 totp_required，login() 返回
// 'totp_required' 让登录页进入验证码阶段，再带 code 重登。

interface MohoSessionData {
  username: string;
  token: string;
  masterToken?: string;
}

/** v1 envelope 的 data 载荷；容忍过渡期平铺形状。 */
function envelopeData(res: { data?: unknown }): Record<string, any> {
  const data = (res.data ?? {}) as Record<string, any>;
  return (data.data ?? data) as Record<string, any>;
}

function envelopeError(res: { data?: unknown }, fallback: string): string {
  const data = (res.data ?? {}) as Record<string, any>;
  return String(data.message || data.error || fallback);
}

function setupStatus(): Promise<ReturnType<typeof parseSetupStatus>> {
  return httpClient
    .get(SETUP_STATUS_PATH, { validateStatus: () => true, timeout: 5000 })
    .then((res) => parseSetupStatus(res.data));
}

export const useAuthStore = defineStore("auth", {
  state: () => ({
    username: '',
    returnUrl: null as string | null,
    // Shown once after first-run setup; the server only issues it at init.
    // Memory only: never persisted to local/session storage, never put in
    // the URL. A refresh loses it; acknowledge/discard clears it for good.
    masterToken: '',
    // Cached first-run state: true/false once known, null = unknown.
    setupInitialized: null as boolean | null,
    setupStatusChecked: false,
  }),
  actions: {
    async finishAuthenticatedSession(data: MohoSessionData): Promise<void> {
      this.username = data.username;
      // Set before (and outside) the storage try block: showing the
      // one-time token must not depend on session storage succeeding,
      // and the token itself is never written to any storage.
      this.masterToken = data.masterToken ? String(data.masterToken) : '';
      try {
        sessionStorage.setItem(MOHO_SESSION_KEY, data.token);
        sessionStorage.setItem(MOHO_SESSION_USER_KEY, data.username);
      } catch {
        // Storage failure surfaces on the next authenticated request.
      }
      useCustomizerStore().chatNavigationInSidebar = chatPreferences().global.navigationInSidebar === true;

      // A live session implies first-run setup already happened (login)
      // or just completed (setup token hot-swap): cache it so the router
      // guard does not bounce us back to /auth/setup.
      this.setupInitialized = true;
      this.setupStatusChecked = true;
      if (hasPendingMasterToken(this.masterToken)) {
        // First-run setup issued the one-time master token: stay on the
        // setup page so it can be shown and saved. Navigation happens
        // from acknowledgeMasterToken() once the user confirms.
        return;
      }
      this.navigateAfterAuth();
    },
    navigateAfterAuth() {
      const target = safeReturnUrl(this.returnUrl) ?? POST_LOGIN_ROUTE;
      this.returnUrl = null;
      router.push(target);
    },
    /**
     * User confirmed the one-time master token is saved: drop it from
     * memory and continue to the landing page (or the stored returnUrl).
     */
    acknowledgeMasterToken() {
      this.masterToken = '';
      this.navigateAfterAuth();
    },
    /** Leaving the one-time panel without acknowledging clears the token. */
    discardMasterToken() {
      this.masterToken = '';
    },
    async login(
      username: string,
      password: string,
      code?: string,
    ): Promise<'ok' | 'totp_required'> {
      try {
        const res = await httpClient.post(
          '/api/v1/auth/login',
          { username, password, ...(code ? { code } : {}) },
          { validateStatus: () => true },
        );
        const data = envelopeData(res);
        if (res.status === 409) {
          return Promise.reject('account locked');
        }
        const totp = totpLoginOutcome(res.data);
        if (totp.required && !totp.invalid) {
          // Password verified, second factor still needed: no session
          // was issued; the login page collects the code and retries.
          return 'totp_required';
        }
        if (totp.invalid) {
          return Promise.reject('invalid totp code');
        }
        if (
          (res.status !== 200 && res.status !== 201) ||
          res.data?.status === 'error' ||
          !data.token
        ) {
          return Promise.reject(envelopeError(res, '登录失败'));
        }
        const sessionUsername = String(
          data.username || data.auth?.user?.username || username,
        );
        await this.finishAuthenticatedSession({
          username: sessionUsername,
          token: String(data.token),
        });
        return 'ok';
      } catch (error: any) {
        return Promise.reject(
          error?.response?.data?.message || error?.response?.data?.error || error,
        );
      }
    },
    async setup(
      username: string,
      password: string,
      confirmPassword: string,
    ): Promise<void> {
      try {
        const res = await httpClient.post(
          '/api/v1/auth/setup',
          { username, password, confirm_password: confirmPassword },
          { validateStatus: () => true },
        );
        const data = envelopeData(res);
        if (
          !res.status ||
          res.status >= 400 ||
          res.data?.status === 'error' ||
          !data.token
        ) {
          return Promise.reject(envelopeError(res, '初始化失败'));
        }
        await this.finishAuthenticatedSession({
          username: String(data.username || username),
          token: String(data.token),
          masterToken: data.masterToken ? String(data.masterToken) : undefined,
        });
      } catch (error: any) {
        return Promise.reject(
          error?.response?.data?.message || error?.response?.data?.error || error,
        );
      }
    },
    /**
     * Cached first-run state for the router guard: true = initialized,
     * false = setup required, null = unknown (status endpoint failed).
     * Fetched once per page load unless forced (login/setup pages force
     * a fresh check); a failed fetch never blocks navigation by itself.
     */
    async refreshSetupInitialized(force = false): Promise<boolean | null> {
      if (this.setupStatusChecked && !force) {
        return this.setupInitialized;
      }
      try {
        const status = await setupStatus();
        if (status.initialized !== null) {
          this.setupInitialized = status.initialized;
        }
      } catch (e) {
        console.error('Failed to check setup status:', e);
      }
      this.setupStatusChecked = true;
      return this.setupInitialized;
    },
    async checkOnboardingCompleted(): Promise<boolean> {
      // MohoBot has no AstrBot-style platform/provider onboarding; a
      // deployment counts as onboarded once first-run setup has run.
      return (await this.refreshSetupInitialized(true)) === true;
    },
    clearLocalSession() {
      this.username = '';
      this.masterToken = '';
      useCustomizerStore().chatNavigationInSidebar = false;
      try {
        sessionStorage.removeItem(MOHO_SESSION_KEY);
        sessionStorage.removeItem(MOHO_SESSION_USER_KEY);
      } catch {
        // Storage availability must not prevent the in-memory reset.
      }
    },
    /**
     * Server already revoked every session (account change answers
     * requires_relogin: true): drop the dead local session and return
     * to login with an explanatory notice, no logout call needed.
     */
    forceRelogin() {
      this.clearLocalSession();
      router.push({ path: LOGIN_ROUTE, query: { reason: 'relogin' } });
    },
    async logout(): Promise<void> {
      // 先调服务端撤销 session 再清本地：token 显式带头，避免清
      // storage 后拦截器读不到；服务端失败/超时也不阻断本地登出。
      const token = getSessionToken();
      try {
        await httpClient.post(
          '/api/v1/auth/logout',
          {},
          {
            timeout: 5000,
            ...(token
              ? { headers: { Authorization: `Bearer ${token}` } }
              : {}),
          },
        );
      } catch {
        // Session may already be revoked; local logout proceeds anyway.
      }
      this.clearLocalSession();
      router.push(LOGIN_ROUTE);
    },
    has_token(): boolean {
      try {
        return !!sessionStorage.getItem(MOHO_SESSION_KEY);
      } catch {
        return false;
      }
    }
  }
});
