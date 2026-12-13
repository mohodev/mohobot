// Dashboard update/restart opt-in status (safe default: off).
//
// The backend reports the current state on GET /api/v1/stats/version
// (dashboard_restart / dashboard_update) and GET /api/v1/updates/check
// (dashboard_update): { env, enabled, how_to_enable, behavior }.
// The UI renders that state and disables the button while off instead
// of letting the click bounce off a 409. Unknown/missing status means
// "not loaded yet" (null), never silently enabled or disabled.

export const RESTART_OPT_IN_ENV = 'MOHO_ALLOW_DASHBOARD_RESTART';
export const UPDATE_OPT_IN_ENV = 'MOHO_ALLOW_DASHBOARD_UPDATE';

export function normalizeOptIn(raw, fallbackEnv) {
  if (!raw || typeof raw !== 'object' || typeof raw.enabled !== 'boolean') {
    return null;
  }
  return {
    env: typeof raw.env === 'string' && raw.env ? raw.env : fallbackEnv,
    enabled: raw.enabled,
    howToEnable: typeof raw.how_to_enable === 'string' ? raw.how_to_enable : '',
    behavior: typeof raw.behavior === 'string' ? raw.behavior : '',
  };
}

/** Extract { restart, update } opt-in status from a version payload. */
export function optInsFromVersion(data) {
  const root = data && typeof data === 'object' ? data : {};
  return {
    restart: normalizeOptIn(root.dashboard_restart, RESTART_OPT_IN_ENV),
    update: normalizeOptIn(root.dashboard_update, UPDATE_OPT_IN_ENV),
  };
}

/**
 * Whether a restart/update button may be clicked. Desktop-bridge
 * restart is a separate capability and stays available; otherwise the
 * button is disabled only once the backend has told us opt-in is off.
 */
export function optInButtonDisabled(optIn, desktopCapable = false) {
  if (desktopCapable) return false;
  return Boolean(optIn) && !optIn.enabled;
}
