// MohoBot auth flow constants + pure decision helpers.
//
// Single source for the v1 auth endpoints/routes the dashboard depends on,
// shared by the auth store, router guard, login/setup pages and the http
// interceptor. Kept dependency-free (.mjs) so dashboard/tests can import it
// under plain node --test, same as brand.mjs / routerReadiness.mjs.
//
// Backend contract (src/admin/v1/domains/auth.ts + account.ts), AstrBot
// envelope { status: 'ok' | 'error' | 'degraded', message?, data }:
//   GET  /api/v1/auth/setup-status -> data { initialized, setup_required, users }
//   POST /api/v1/auth/login|setup  -> data { token, username, ... }
//   POST /api/v1/auth/logout       -> revokes the session server-side
//   PATCH /api/v1/auth/account     -> data { ..., requires_relogin: true }
//   POST /api/v1/auth/totp/*       -> 501 degraded (TOTP is a cut feature)

/** Real v1 setup-status endpoint (the legacy /api/setup/status is gone). */
export const SETUP_STATUS_PATH = '/api/v1/auth/setup-status';

export const LOGIN_ROUTE = '/auth/login';
export const SETUP_ROUTE = '/auth/setup';

/**
 * Landing page after login/setup. Must be a real route and match the first
 * sidebar entry (sidebarItem.ts) and MainRoutes' redirect: /welcome.
 * (The old AstrBot-era dashboard/default target never existed here.)
 */
export const POST_LOGIN_ROUTE = '/welcome';

/**
 * Pre-auth / credential endpoints whose 401 must NOT trigger the http
 * interceptor's "clear session + jump to login" handling: a failed login
 * is shown inline, and logout may legitimately 401 when the session was
 * already revoked (e.g. after a password change).
 */
export const AUTH_CHALLENGE_PATHS = [
  '/api/v1/auth/login',
  '/api/v1/auth/setup',
  '/api/v1/auth/setup-status',
  '/api/v1/auth/logout',
  // Legacy MohoBot auth endpoints still used elsewhere (api/moho.ts).
  '/api/auth/login',
  '/api/auth/session',
  '/api/auth/bootstrap/session',
];

/** Envelope `data` payload; tolerates transitional flat shapes. */
function envelopeData(payload) {
  if (!payload || typeof payload !== 'object') return {};
  const data = payload.data;
  return data && typeof data === 'object' && !Array.isArray(data)
    ? data
    : payload;
}

/**
 * Parse a setup-status response body.
 * `initialized` is null when the payload says nothing trustworthy, so
 * callers can distinguish "not initialized" from "status unknown" and
 * avoid bouncing users to setup on a malformed/unavailable response.
 */
export function parseSetupStatus(payload) {
  const data = envelopeData(payload);
  const initialized =
    typeof data.initialized === 'boolean'
      ? data.initialized
      : typeof data.setup_required === 'boolean'
        ? !data.setup_required
        : null;
  return {
    initialized,
    setupRequired: initialized === null ? null : !initialized,
    users: Number(data.users ?? 0) || 0,
  };
}

/**
 * Where first-run setup state forces navigation, or null to stay.
 * Uninitialized deployments go to setup from any page (login included);
 * initialized deployments may not sit on the setup page. Unknown status
 * (null) never redirects.
 */
export function setupRedirectFor(path, initialized) {
  if (initialized === false && path !== SETUP_ROUTE) return SETUP_ROUTE;
  if (initialized === true && path === SETUP_ROUTE) return LOGIN_ROUTE;
  return null;
}

/**
 * Honor a stored returnUrl only when it is a same-app path outside the
 * auth pages; anything else falls back to the landing page.
 */
export function safeReturnUrl(returnUrl) {
  if (typeof returnUrl !== 'string') return null;
  if (!returnUrl.startsWith('/') || returnUrl.startsWith('//')) return null;
  if (returnUrl === LOGIN_ROUTE || returnUrl.startsWith(`${LOGIN_ROUTE}?`)) {
    return null;
  }
  if (returnUrl === SETUP_ROUTE || returnUrl.startsWith(`${SETUP_ROUTE}?`)) {
    return null;
  }
  return returnUrl;
}

/**
 * Outcome of PATCH /api/v1/auth/account. The backend revokes every
 * session on account change (including the caller's) and answers
 * requires_relogin: true; the frontend must clear its local session and
 * send the user back to login instead of pretending the old token works.
 */
export function accountUpdateOutcome(payload) {
  const data = envelopeData(payload);
  return {
    requiresRelogin: data.requires_relogin === true,
    passwordChanged: data.password_changed === true,
    usernameChanged: data.username_changed === true,
  };
}

export const TOTP_UNSUPPORTED_MESSAGE =
  'TOTP 两步验证在此版本中不受支持（MohoBot 已阉割该功能），请勿在此配置。';

/**
 * Detect the backend's degraded TOTP answer (501, status 'degraded',
 * data { supported: false, feature: 'totp' }) in either a resolved
 * response or an axios-style error, and return the user-facing message.
 * Returns null for anything that is not a degraded TOTP result.
 */
export function degradedTotpMessage(errorOrPayload) {
  if (!errorOrPayload || typeof errorOrPayload !== 'object') return null;
  const status = errorOrPayload.response?.status ?? errorOrPayload.status;
  const body =
    errorOrPayload.response?.data ?? errorOrPayload.data ?? errorOrPayload;
  const data = envelopeData(body);
  const degraded =
    status === 501 ||
    body?.status === 'degraded' ||
    (data?.supported === false && data?.feature === 'totp');
  return degraded ? TOTP_UNSUPPORTED_MESSAGE : null;
}

/**
 * One-time master token (deployment token issued only by first-run setup).
 *
 * Security contract: the token lives in memory only (auth store state) --
 * never in localStorage/sessionStorage and never in the URL. Setup success
 * stays on the setup page showing it once; navigation away is blocked
 * until the user acknowledges saving it, and a refresh/close loses it for
 * good (it can be viewed/reset via the server-side .env.local config).
 */
export function hasPendingMasterToken(masterToken) {
  return typeof masterToken === 'string' && masterToken.length > 0;
}

/**
 * While the one-time token is pending acknowledgement, leaving the setup
 * page is blocked so the user cannot navigate past it unsaved. The
 * acknowledge action clears the token before navigating, so it passes.
 */
export function masterTokenGateBlocks(path, masterToken) {
  return hasPendingMasterToken(masterToken) && path !== SETUP_ROUTE;
}

/**
 * Copy the token via the injected writer (the dashboard clipboard helper,
 * which itself falls back to execCommand on non-secure contexts).
 * Returns 'copied', or 'manual' when copying is unavailable/failed so the
 * UI can select the token text for manual copying instead.
 */
export async function attemptMasterTokenCopy(masterToken, writeText) {
  if (!hasPendingMasterToken(masterToken) || typeof writeText !== 'function') {
    return 'manual';
  }
  try {
    const ok = await writeText(masterToken);
    return ok === false ? 'manual' : 'copied';
  } catch {
    return 'manual';
  }
}
