// Pure logic for the extension workspace (P4): install-source
// classification, market payload parsing, version ranges, skill rows,
// pinned plugins, plugin component grouping, and the plugin-page bridge
// protocol helpers. No Vue / DOM imports so node --test can cover it.

// ---------------------------------------------------------------------
// Plugin install sources. Backend contract (POST /api/v1/plugins/install/*):
//   owner/repo | github.com repo page (/tree/<ref>) | git@github.com:o/r
//     -> install/github { repository, ref? }
//   https URL ending in .zip -> install/url { url }
//   other https repository URL -> install/git { repository }
// Anything else is refused here with a reason code instead of being sent
// to an endpoint that would reject it anyway.

const GITHUB_SHORTHAND_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const GITHUB_SSH_RE = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i;

const isDotSegment = (value) => value === '.' || value === '..';
const rejected = (error) => ({ kind: null, error, payload: null });

export function classifyInstallSource(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return rejected('empty');

  const ssh = GITHUB_SSH_RE.exec(value);
  if (ssh) {
    const [, owner, repo] = ssh;
    if (isDotSegment(owner) || isDotSegment(repo)) return rejected('unsupported');
    return { kind: 'github', error: '', payload: { repository: `${owner}/${repo}` } };
  }

  if (!value.includes('://')) {
    const shorthand = GITHUB_SHORTHAND_RE.exec(value);
    if (shorthand) {
      const [, owner, repo] = shorthand;
      if (isDotSegment(owner) || isDotSegment(repo)) return rejected('unsupported');
      return {
        kind: 'github',
        error: '',
        payload: { repository: `${owner}/${repo.replace(/\.git$/i, '')}` },
      };
    }
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    return rejected('unsupported');
  }
  if (url.protocol === 'http:') return rejected('https-required');
  if (url.protocol !== 'https:' || !url.hostname) return rejected('unsupported');
  if (url.username || url.password) return rejected('credentials');

  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean);
  const isZip = url.pathname.toLowerCase().endsWith('.zip');

  if (host === 'github.com' || host === 'www.github.com') {
    if (parts.length >= 2 && !isZip) {
      const [owner, rawRepo] = parts;
      const repo = rawRepo.replace(/\.git$/i, '');
      if (isDotSegment(owner) || isDotSegment(repo)) return rejected('unsupported');
      if (parts.length === 2) {
        return { kind: 'github', error: '', payload: { repository: `${owner}/${repo}` } };
      }
      if (parts[2] === 'tree' && parts.length > 3) {
        return {
          kind: 'github',
          error: '',
          payload: { repository: `${owner}/${repo}`, ref: parts.slice(3).join('/') },
        };
      }
      return rejected('unsupported');
    }
    if (!isZip) return rejected('unsupported');
  }

  if (isZip) return { kind: 'url', error: '', payload: { url: value } };
  if (parts.length < 1) return rejected('unsupported');
  return { kind: 'git', error: '', payload: { repository: value } };
}

/**
 * POST /api/v1/plugins/validate/repo accepts the zip-based locators
 * (url / repository+ref). Git-clone sources have no validate endpoint,
 * so they return null and install directly.
 */
export function buildValidatePayload(raw) {
  const classified = classifyInstallSource(raw);
  if (classified.kind === 'github' || classified.kind === 'url') {
    return { ...classified.payload };
  }
  return null;
}

/** True for locators that name a repository (github page / git clone). */
export function isRepositoryLocator(raw) {
  const kind = classifyInstallSource(raw).kind;
  return kind === 'github' || kind === 'git';
}

export function normalizeLocator(raw) {
  return String(raw ?? '').trim().replace(/\/+$/, '');
}

/**
 * GET /api/v1/plugins/market returns the real (currently empty)
 * catalogue as `data: []` plus an explanatory envelope message.
 * Normalise array and object forms; keep the backend's own message.
 */
export function parseMarketResponse(envelope) {
  const body = envelope && typeof envelope === 'object' ? envelope : {};
  const data = body.data;
  let items = [];
  if (Array.isArray(data)) {
    items = data;
  } else if (data && typeof data === 'object') {
    for (const key of ['plugins', 'items', 'list', 'results']) {
      if (Array.isArray(data[key])) {
        items = data[key];
        break;
      }
    }
  }
  return {
    items: items.filter((item) => item && typeof item === 'object'),
    message: typeof body.message === 'string' ? body.message.trim() : '',
  };
}

// ---------------------------------------------------------------------
// Version ranges (plugin manifests may declare a PEP 440-style
// `astrbot_version` range; the field name is a backend/manifest
// compatibility contract, kept as-is).

function versionParts(value) {
  const core = String(value ?? '').trim().replace(/^v/i, '').split(/[+-]/)[0];
  const parts = core.split('.').map((part) => {
    const match = part.match(/^\d+/);
    return match ? Number.parseInt(match[0], 10) : 0;
  });
  return parts.length ? parts : [0];
}

export function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  const length = Math.max(a.length, b.length, 3);
  for (let i = 0; i < length; i += 1) {
    if ((a[i] || 0) > (b[i] || 0)) return 1;
    if ((a[i] || 0) < (b[i] || 0)) return -1;
  }
  return 0;
}

function compatibleReleaseUpperBound(version) {
  const parts = versionParts(version);
  if (parts.length <= 2) return `${(parts[0] || 0) + 1}.0`;
  return `${parts[0] || 0}.${(parts[1] || 0) + 1}.0`;
}

function checkConstraint(currentVersion, constraint) {
  const match = constraint.match(/^(<=|>=|==|!=|~=|<|>|=)\s*(.+)$/);
  if (!match) return null;
  const [, operator, rawTarget] = match;
  const target = rawTarget.trim();
  if (!/^v?\d+/.test(target)) return null;
  if (operator === '~=') {
    return (
      compareVersions(currentVersion, target) >= 0 &&
      compareVersions(currentVersion, compatibleReleaseUpperBound(target)) < 0
    );
  }
  const cmp = compareVersions(currentVersion, target);
  switch (operator) {
    case '>': return cmp > 0;
    case '>=': return cmp >= 0;
    case '<': return cmp < 0;
    case '<=': return cmp <= 0;
    case '!=': return cmp !== 0;
    default: return cmp === 0;
  }
}

/** -> { checked, supported, reason: '' | 'invalid-spec' | 'out-of-range' } */
export function checkVersionSupport(spec, currentVersion) {
  const normalized = String(spec ?? '').trim();
  if (!normalized || !currentVersion) {
    return { checked: false, supported: true, reason: '' };
  }
  const constraints = normalized.split(',').map((s) => s.trim()).filter(Boolean);
  if (!constraints.length) return { checked: false, supported: true, reason: '' };
  for (const constraint of constraints) {
    const supported = checkConstraint(currentVersion, constraint);
    if (supported === null) {
      return { checked: true, supported: false, reason: 'invalid-spec' };
    }
    if (!supported) {
      return { checked: true, supported: false, reason: 'out-of-range' };
    }
  }
  return { checked: true, supported: true, reason: '' };
}

// ---------------------------------------------------------------------
// Skills rows. scripts_enabled tolerance: when the backend does not
// provide the field, scripts_supported=false and the page disables the
// switch with an explanation instead of pretending it works.
// runtime.scripts_executed is a runtime declaration, not the switch
// state, and is never used as scripts_enabled.

function rec(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function scriptsEnabledOf(skill) {
  const s = rec(skill);
  const runtime = rec(s.runtime);
  for (const value of [
    s.scripts_enabled, s.scriptsEnabled,
    runtime.scripts_enabled, runtime.scriptsEnabled,
  ]) {
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

export function normalizeSkill(row) {
  const s = rec(row);
  const scripts = scriptsEnabledOf(s);
  const name = typeof s.name === 'string' ? s.name : '';
  return {
    ...s,
    name,
    display_name:
      typeof s.display_name === 'string' && s.display_name ? s.display_name : name,
    description: typeof s.description === 'string' ? s.description : '',
    enabled: typeof s.enabled === 'boolean' ? s.enabled : s.active !== false,
    scripts_enabled: scripts ?? false,
    scripts_supported: scripts !== undefined,
  };
}

export function normalizeSkills(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(rec(payload).skills)
      ? rec(payload).skills
      : Array.isArray(rec(payload).items)
        ? rec(payload).items
        : [];
  return rows.map(normalizeSkill).filter((skill) => skill.name);
}

export function skillMatches(skill, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return true;
  const s = rec(skill);
  return [s.name, s.display_name, s.description].some(
    (value) => typeof value === 'string' && value.toLowerCase().includes(q),
  );
}

/**
 * Merge a PATCH response into a skill row: response fields win; when
 * the response omits scripts_enabled but the PATCH was accepted, keep
 * the optimistic value and mark it supported.
 */
export function mergeSkillPatch(skill, patchData, optimistic) {
  const current = normalizeSkill(skill);
  const data = rec(patchData);
  const merged = normalizeSkill({ ...current, ...data, name: current.name });
  if (
    scriptsEnabledOf(data) === undefined &&
    optimistic &&
    typeof optimistic.scripts_enabled === 'boolean'
  ) {
    merged.scripts_enabled = optimistic.scripts_enabled;
    merged.scripts_supported = true;
  }
  if (
    optimistic &&
    typeof optimistic.enabled === 'boolean' &&
    typeof data.enabled !== 'boolean'
  ) {
    merged.enabled = optimistic.enabled;
  }
  return merged;
}

// ---------------------------------------------------------------------
// Pinned plugins (list ordering preference). New key with migration
// read of the legacy key; both are written during the parallel-run
// phase so the old dashboard shares the choice.

export const PINNED_PLUGINS_KEY = 'moa-pinned-extensions';
export const LEGACY_PINNED_PLUGINS_KEY = 'astrbot.pinnedExtensions';

function normalizePinned(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

export function readPinnedPlugins(storage) {
  const store = storage ?? safeLocalStorage();
  if (!store) return [];
  try {
    const raw = store.getItem(PINNED_PLUGINS_KEY) ?? store.getItem(LEGACY_PINNED_PLUGINS_KEY);
    return normalizePinned(raw ? JSON.parse(raw) : []);
  } catch {
    return [];
  }
}

export function writePinnedPlugins(names, storage) {
  const store = storage ?? safeLocalStorage();
  if (!store) return;
  const value = JSON.stringify(normalizePinned(names));
  try {
    store.setItem(PINNED_PLUGINS_KEY, value);
    // Parallel-run sync with the old dashboard; remove at switch-over.
    store.setItem(LEGACY_PINNED_PLUGINS_KEY, value);
  } catch {
    // restricted storage: preference applies for this session only
  }
}

function safeLocalStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------
// Plugin detail component grouping. Backend detail may carry
// `components` (object keyed by group, or a flat list) or legacy
// handler lists whose `type`/`event_type_h` values are Chinese labels
// from the runtime registry; those data values are matched as-is.

export const COMPONENT_GROUPS = ['page', 'skill', 'command', 'llm_tool', 'listener', 'hook'];

function fallbackGroupKey(item) {
  const type = String(item?.type ?? '').trim();
  const eventType = String(item?.event_type ?? '').trim();
  const eventTypeH = String(item?.event_type_h ?? '').trim();
  if (['指令', '指令组', '正则匹配'].includes(type)) return 'command';
  if (eventType === 'OnCallingFuncToolEvent' || eventTypeH === '函数工具') return 'llm_tool';
  if (type === '事件监听器') return 'listener';
  return 'hook';
}

export function componentGroupKey(item) {
  const type = String(item?.type || item?.component_type || '').trim();
  return COMPONENT_GROUPS.includes(type) ? type : fallbackGroupKey(item);
}

function normalizeComponentList(source) {
  if (!source || typeof source !== 'object') return [];
  const { components } = source;
  if (components && typeof components === 'object' && !Array.isArray(components)) {
    return COMPONENT_GROUPS.flatMap((key) =>
      Array.isArray(components[key])
        ? components[key]
            .filter((item) => item && typeof item === 'object')
            .map((item) => ({ ...item, type: key }))
        : [],
    );
  }
  if (Array.isArray(components)) {
    return components
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({ ...item, type: componentGroupKey(item) }));
  }
  const handlers = Array.isArray(source.handlers)
    ? source.handlers
    : Array.isArray(source.command_handlers)
      ? source.command_handlers
      : Array.isArray(source.commands)
        ? source.commands.map((command) =>
            typeof command === 'string' ? { cmd: command, type: '指令' } : command,
          )
        : [];
  return handlers
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({ ...item, type: fallbackGroupKey(item) }));
}

/** -> [{ key, items }] in COMPONENT_GROUPS order, empty groups dropped. */
export function groupPluginComponents(plugin) {
  const groups = new Map(COMPONENT_GROUPS.map((key) => [key, []]));
  for (const item of normalizeComponentList(plugin)) {
    groups.get(componentGroupKey(item))?.push(item);
  }
  return COMPONENT_GROUPS
    .map((key) => ({ key, items: groups.get(key) || [] }))
    .filter((group) => group.items.length > 0);
}

// ---------------------------------------------------------------------
// Plugin-page bridge protocol. Compatibility names are an author-facing
// contract and stay: channel `astrbot-plugin-page`, guest globals
// `window.AstrBotPluginView` / `window.AstrBotPluginPage`, CSS variables
// `--astrbot-color-*`. moa aliases are injected alongside (dual compat):
// channel `moa-plugin-page`, `window.MoaPluginView` /
// `window.MoaPluginPage`, `--moa-color-*`. The host accepts requests on
// either channel and mirrors every host->guest message on both.

export const BRIDGE_CHANNEL_LEGACY = 'astrbot-plugin-page';
export const BRIDGE_CHANNEL_MOA = 'moa-plugin-page';
export const BRIDGE_CHANNELS = [BRIDGE_CHANNEL_LEGACY, BRIDGE_CHANNEL_MOA];

export function isBridgeChannel(channel) {
  return BRIDGE_CHANNELS.includes(channel);
}

/** Validate + encode a plugin-relative bridge endpoint. Throws on abuse. */
export function normalizeBridgeEndpoint(endpoint) {
  if (typeof endpoint !== 'string') {
    throw new Error('Plugin bridge endpoint must be a string.');
  }
  const trimmed = endpoint.trim().replace(/^\/+/, '');
  if (!trimmed) throw new Error('Plugin bridge endpoint cannot be empty.');
  if (
    trimmed.includes('\\') ||
    trimmed.includes('://') ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    throw new Error('Plugin bridge endpoint is invalid.');
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('Plugin bridge endpoint is invalid.');
  }
  return segments.map((segment) => encodeURIComponent(segment)).join('/');
}

export function buildBridgeApiPath(pluginId, endpoint) {
  return `/api/v1/plugins/extensions/${encodeURIComponent(pluginId)}/${normalizeBridgeEndpoint(endpoint)}`;
}

export function filenameFromContentDisposition(headerValue) {
  if (typeof headerValue !== 'string') return 'download.bin';
  const utf8 = headerValue.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8?.[1]) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      return utf8[1];
    }
  }
  const plain = headerValue.match(/filename="?([^";]+)"?/i);
  return plain?.[1] || 'download.bin';
}

/** Parse one SSE block (already split on blank lines). */
export function parseSseBlock(block, previousLastEventId = '') {
  let eventType = 'message';
  let lastEventId = previousLastEventId;
  const dataLines = [];
  for (const rawLine of String(block).split('\n')) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const colon = rawLine.indexOf(':');
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    let value = colon === -1 ? '' : rawLine.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventType = value || 'message';
    else if (field === 'data') dataLines.push(value);
    else if (field === 'id' && !value.includes('\0')) lastEventId = value;
  }
  return {
    eventType,
    lastEventId,
    data: dataLines.join('\n'),
    hasData: dataLines.length > 0,
  };
}

/**
 * Host theme -> bridge themeColors. Keys are camelCase role names; the
 * guest SDK kebab-cases them into `--astrbot-color-<role>` and
 * `--moa-color-<role>`. `text`/`background` are the legacy convenience
 * aliases plugin pages already use.
 */
export const BRIDGE_THEME_ROLES = [
  'primary', 'onPrimary', 'primaryContainer', 'onPrimaryContainer',
  'secondary', 'onSecondary', 'secondaryContainer', 'onSecondaryContainer',
  'tertiary', 'onTertiary', 'tertiaryContainer', 'onTertiaryContainer',
  'error', 'onError', 'errorContainer', 'onErrorContainer',
  'surface', 'onSurface', 'onSurfaceVariant', 'surfaceVariant',
  'surfaceContainerLowest', 'surfaceContainerLow', 'surfaceContainer',
  'surfaceContainerHigh', 'surfaceContainerHighest',
  'outline', 'outlineVariant', 'success', 'warning',
];

const kebab = (name) => name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);

/**
 * readVar(cssVarName) -> string value (e.g. from getComputedStyle).
 * Returns the themeColors object sent in the bridge context.
 */
export function bridgeThemeColors(readVar) {
  const colors = {};
  for (const role of BRIDGE_THEME_ROLES) {
    const value = readVar(`--moa-color-${kebab(role)}`);
    if (typeof value === 'string' && value.trim()) colors[role] = value.trim();
  }
  if (colors.onSurface) colors.text = colors.onSurface;
  if (colors.surface) colors.background = colors.surface;
  return colors;
}
