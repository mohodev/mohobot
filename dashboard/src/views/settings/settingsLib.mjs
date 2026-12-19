// Pure helpers for the settings page package (P8). No Vue imports so
// node --test can cover the logic directly (tests/settings.test.mjs).

export const SETTINGS_SECTIONS = [
  'general',
  'appearance',
  'security',
  'maintenance',
  'access',
  'resources',
];

/** Canonical route hash per section. #system-config and #access are the
 *  legacy deep links (old /system and /users redirects land there) and
 *  must keep working; the rest keep the old #settings-* spelling. */
export const SECTION_HASHES = {
  general: '#system-config',
  appearance: '#settings-appearance',
  security: '#settings-security',
  maintenance: '#settings-maintenance',
  access: '#access',
  resources: '#settings-resources',
};

/** Map any incoming hash (legacy or canonical) to a section id. */
export function sectionFromHash(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  switch (raw) {
    case 'system-config':
    case 'general':
    case 'settings-general':
      return 'general';
    case 'appearance':
    case 'settings-appearance':
      return 'appearance';
    case 'security':
    case 'settings-security':
      return 'security';
    case 'maintenance':
    case 'settings-maintenance':
      return 'maintenance';
    case 'access':
    case 'settings-access':
    // The old standalone OpenAPI section folded into Access (API keys
    // live next to users now); keep its deep link landing somewhere sane.
    case 'openapi':
    case 'settings-openapi':
      return 'access';
    case 'resources':
    case 'settings-resources':
      return 'resources';
    default:
      return 'general';
  }
}

// ---------------------------------------------------------------------------
// Restart / update opt-in status (safe default: off). The backend reports
// { env, enabled, how_to_enable, behavior } on GET /api/v1/stats/version
// (dashboard_restart / dashboard_update) and GET /api/v1/updates/check.
// Unknown/missing means "not loaded yet" (null), never silently on or off.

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

export function optInsFromVersion(data) {
  const root = data && typeof data === 'object' ? data : {};
  return {
    restart: normalizeOptIn(root.dashboard_restart, RESTART_OPT_IN_ENV),
    update: normalizeOptIn(root.dashboard_update, UPDATE_OPT_IN_ENV),
  };
}

/** Disabled only once the backend told us opt-in is off; a desktop-bridge
 *  restart is a separate capability and stays available. */
export function optInButtonDisabled(optIn, desktopCapable = false) {
  if (desktopCapable) return false;
  return Boolean(optIn) && !optIn.enabled;
}

// ---------------------------------------------------------------------------
// System-config form: dotted metadata keys bind into the nested config.

export function getConfigValue(config, dottedKey) {
  let node = config;
  for (const part of String(dottedKey).split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = node[part];
  }
  return node;
}

/** Return a new config object with the dotted key set (input untouched). */
export function setConfigValue(config, dottedKey, value) {
  const parts = String(dottedKey).split('.');
  const root = { ...(config && typeof config === 'object' ? config : {}) };
  let node = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const next = node[parts[i]];
    node[parts[i]] =
      next && typeof next === 'object' && !Array.isArray(next) ? { ...next } : {};
    node = node[parts[i]];
  }
  node[parts[parts.length - 1]] = value;
  return root;
}

/** Grouping of system-config fields into settings sections. Keys not in
 *  the backend metadata are skipped by the renderer; dashboard.totp.enable
 *  is deliberately absent (TOTP is per-account opt-in, not a global). */
export const SYSTEM_CONFIG_GROUPS = [
  { key: 'runtime', section: 'general', fields: ['timezone', 'callback_api_base'] },
  { key: 'network', section: 'general', fields: ['http_proxy', 'no_proxy', 'pip_install_arg'] },
  {
    key: 'webuiSecurity',
    section: 'security',
    fields: [
      'dashboard.trust_proxy_headers',
      'dashboard.ssl.enable',
      'dashboard.ssl.cert_file',
      'dashboard.ssl.key_file',
      'dashboard.ssl.ca_certs',
      'dashboard.auth_rate_limit.enable',
      'dashboard.auth_rate_limit.average_interval',
      'dashboard.auth_rate_limit.max_burst',
    ],
  },
  {
    key: 'logs',
    section: 'general',
    fields: [
      'log_level',
      'log_file_enable',
      'log_file_path',
      'log_file_max_mb',
      'trace_enable',
      'trace_retention_days',
    ],
  },
  { key: 'tempStorage', section: 'general', fields: ['temp_dir_max_size'] },
];

/** i18n key suffix for a config field label: dashboard.ssl.enable ->
 *  dashboardSslEnable. Labels live under settings.configField.*. */
export function configFieldI18nKey(dottedKey) {
  return String(dottedKey)
    .split(/[._]/)
    .filter(Boolean)
    .map((part, i) => (i === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('');
}

const STORED_ONLY_PREFIX = '仅保存，未生效 (stored only, not applied): ';

/** Split a backend metadata hint into the stored-only honesty flag and
 *  the remaining explanation. The flag is rendered from i18n; the
 *  explanation is backend copy shown verbatim. */
export function splitStoredOnlyHint(hint) {
  const text = typeof hint === 'string' ? hint : '';
  if (text.startsWith(STORED_ONLY_PREFIX)) {
    return { storedOnly: true, rest: text.slice(STORED_ONLY_PREFIX.length) };
  }
  return { storedOnly: false, rest: text };
}

// ---------------------------------------------------------------------------
// API keys: scope tree + the config-scope inclusion rule.

export const API_KEY_SCOPES = [
  { value: 'bot' },
  { value: 'provider' },
  { value: 'persona' },
  { value: 'im' },
  { value: 'config', children: [{ value: 'config:edit_admin' }] },
  { value: 'chat', children: [{ value: 'chat:admin' }] },
  { value: 'data' },
  { value: 'file' },
  { value: 'plugin' },
  { value: 'mcp' },
  { value: 'skill' },
];

export const API_KEY_SCOPE_ORDER = API_KEY_SCOPES.flatMap((scope) => [
  scope.value,
  ...(scope.children || []).map((child) => child.value),
]);

export const CONFIG_INCLUDED_SCOPES = ['bot', 'provider'];
export const SENSITIVE_API_KEY_SCOPES = ['config:edit_admin', 'chat:admin'];

/**
 * Normalize a scope selection after a toggle:
 * - selecting `config` pulls in bot+provider; removing bot/provider while
 *   config was already on drops config instead (the user is narrowing);
 * - a child scope never survives without its parent;
 * - result is deduped and in canonical order.
 */
export function normalizeApiKeyScopes(next, previous) {
  const selected = new Set(next);
  const prev = new Set(previous);
  if (selected.has('config')) {
    const includedRemoved = CONFIG_INCLUDED_SCOPES.some(
      (scope) => prev.has(scope) && !selected.has(scope),
    );
    if (includedRemoved) {
      selected.delete('config');
    } else {
      for (const scope of CONFIG_INCLUDED_SCOPES) selected.add(scope);
    }
  }
  for (const scope of API_KEY_SCOPES) {
    if (!selected.has(scope.value)) {
      for (const child of scope.children || []) selected.delete(child.value);
    }
  }
  return API_KEY_SCOPE_ORDER.filter((scope) => selected.has(scope));
}

// ---------------------------------------------------------------------------
// Chat navigation mode: persisted inside the shared chat-preferences
// record (same key/shape the old dashboard and the chat package use), so
// the choice survives the frontend swap.

export const CHAT_PREFERENCES_KEY = 'astrbot.chat.preferences';

function readChatPrefsRoot(storage) {
  try {
    const parsed = JSON.parse(storage?.getItem(CHAT_PREFERENCES_KEY) || 'null');
    if (
      parsed?.version === 1 &&
      parsed.users &&
      typeof parsed.users === 'object' &&
      !Array.isArray(parsed.users)
    ) {
      return parsed;
    }
  } catch {
    // fall through to a fresh record
  }
  return { version: 1, users: {} };
}

export function readChatNavigationInSidebar(storage, username) {
  const root = readChatPrefsRoot(storage);
  const user = root.users[username || 'guest'];
  return user?.global?.navigationInSidebar === true;
}

export function writeChatNavigationInSidebar(storage, username, value) {
  const root = readChatPrefsRoot(storage);
  const name = username || 'guest';
  const user =
    root.users[name] && typeof root.users[name] === 'object'
      ? root.users[name]
      : { global: {}, sessions: {} };
  user.global =
    user.global && typeof user.global === 'object' ? user.global : {};
  user.global.navigationInSidebar = value === true;
  root.users[name] = user;
  try {
    storage?.setItem(CHAT_PREFERENCES_KEY, JSON.stringify(root));
  } catch {
    // Storage failure must not break the toggle for this session.
  }
  return value === true;
}

// ---------------------------------------------------------------------------
// Formatting / masking.

/** Mask a secret for display: keep a short prefix so the user can tell
 *  which secret it is, hide the rest. Never returns the full value. */
export function maskSecret(value) {
  const text = String(value ?? '');
  if (!text) return '';
  if (text.length <= 8) return '••••••••';
  return `${text.slice(0, 4)}••••••••${text.slice(-2)}`;
}

export function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  const decimals = size >= 10 || unitIndex === 0 ? 0 : 1;
  return `${size.toFixed(decimals)} ${units[unitIndex]}`;
}

/** Epoch seconds or ms (or ISO string) -> locale string, '—' when absent. */
export function formatDateTime(value) {
  if (value === null || value === undefined || value === '') return '—';
  let date;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '—';
    date = new Date(n < 1e12 ? n * 1000 : n);
  } else {
    date = new Date(String(value));
  }
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

/** Backup rename validation: returns an i18n key suffix or null. */
export function backupRenameError(name) {
  const text = String(name ?? '').trim();
  if (!text) return 'renameRequired';
  if (/[\\/:*?"<>|]/.test(text) || text.includes('..')) return 'renameInvalidChars';
  return null;
}

/** Server clock preview from the system-config payload anchor. */
export function serverClockPreview(utcEpochMs, offsetMinutes, elapsedMs) {
  if (
    !Number.isFinite(utcEpochMs) ||
    !Number.isFinite(offsetMinutes) ||
    !Number.isFinite(elapsedMs)
  ) {
    return null;
  }
  const local = new Date(utcEpochMs + Math.max(0, elapsedMs) + offsetMinutes * 60_000);
  const iso = local.toISOString();
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  const offsetLabel =
    offsetMinutes === 0
      ? 'UTC'
      : `UTC${offsetMinutes > 0 ? '+' : '-'}${hours}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''}`;
  return {
    localTime: `${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)} ${iso.slice(11, 16)}`,
    offsetLabel,
  };
}
