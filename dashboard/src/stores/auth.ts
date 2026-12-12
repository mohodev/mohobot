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

// MohoBot v1 auth (src/admin/v1/domains/auth.ts), AstrBot envelope
// { status: 'ok' | 'error', message?, data }:
//   POST /api/v1/auth/login        { username, password }
//     -> 201 data { token, username, role, auth }
//   POST /api/v1/auth/setup        { username, password, confirm_password }
//     -> 201 data { token, username, masterToken, auth }
//   GET  /api/v1/auth/setup-status -> data { initialized, setup_required, users }
//   POST /api/v1/auth/logout       -> data { loggedOut }（真撤销 session）
// 旧 /api/auth/login 等 legacy 路径不再是前端登录通道（无 fallback）。
// There is no TOTP and no password-upgrade flow in MohoBot, so the
// AstrBot-specific branches were removed.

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

function setupStatus(): Promise<{ initialized: boolean; users: number }> {
  return httpClient
    .get('/api/v1/auth/setup-status', { validateStatus: () => true })
    .then((res) => {
      const data = envelopeData(res);
      return {
        initialized: data.initialized === true,
        users: Number(data.users ?? 0),
      };
    });
}

export const useAuthStore = defineStore("auth", {
  state: () => ({
    username: '',
    returnUrl: null as string | null,
    // Shown once after first-run setup; the server only issues it at init.
    masterToken: '',
  }),
  actions: {
    async finishAuthenticatedSession(data: MohoSessionData): Promise<void> {
      this.username = data.username;
      try {
        sessionStorage.setItem(MOHO_SESSION_KEY, data.token);
        sessionStorage.setItem(MOHO_SESSION_USER_KEY, data.username);
        if (data.masterToken) {
          this.masterToken = data.masterToken;
        }
      } catch {
        // Storage failure surfaces on the next authenticated request.
      }
      useCustomizerStore().chatNavigationInSidebar = chatPreferences().global.navigationInSidebar === true;

      const onboardingCompleted = await this.checkOnboardingCompleted();
      this.returnUrl = null;
      if (onboardingCompleted) {
        router.push('/dashboard/default');
      } else {
        router.push('/welcome');
      }
    },
    async login(username: string, password: string): Promise<void> {
      try {
        const res = await httpClient.post(
          '/api/v1/auth/login',
          { username, password },
          { validateStatus: () => true },
        );
        const data = envelopeData(res);
        if (res.status === 409) {
          return Promise.reject('account locked');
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
    async checkOnboardingCompleted(): Promise<boolean> {
      // MohoBot has no AstrBot-style platform/provider onboarding; a
      // deployment counts as onboarded once first-run setup has run.
      try {
        const status = await setupStatus();
        return status.initialized;
      } catch (e) {
        console.error('Failed to check setup status:', e);
        return false;
      }
    },
    logout() {
      this.username = '';
      this.masterToken = '';
      useCustomizerStore().chatNavigationInSidebar = false;
      // 先抓住 token 并显式带头再清 storage：旧实现先清后发，
      // 拦截器读不到 token，服务端 session 从未被撤销。
      const token = getSessionToken();
      try {
        sessionStorage.removeItem(MOHO_SESSION_KEY);
        sessionStorage.removeItem(MOHO_SESSION_USER_KEY);
      } catch {
        // Storage availability must not prevent logout or the in-memory reset.
      }
      void httpClient
        .post(
          '/api/v1/auth/logout',
          {},
          token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
        )
        .catch(() => undefined);
      router.push('/auth/login');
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
