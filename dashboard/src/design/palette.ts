// Material You palette generation (seed -> tonal roles).
//
// Implements the AOSP Monet / Material 3 tonalSpot scheme via the official
// @material/material-color-utilities (HCT): accent1 chroma 48, accent2 16,
// accent3 32 at hue+60, neutral 4/8 (SYSTEMUI_PARAMS.md §5.1); roles take
// fixed tones (§5.2) and surface-container tiers (§5.3). Do not hand-pick
// hex values here — on-* contrast pairs depend on the generator.
import {
  Hct,
  MaterialDynamicColors,
  SchemeTonalSpot,
  argbFromHex,
  hexFromArgb,
} from '@material/material-color-utilities';

/** Default seed: M3 baseline purple (params §5.4). */
export const DEFAULT_SEED = '#6750A4';

/** localStorage key for the user-chosen seed color. */
export const SEED_STORAGE_KEY = 'moa-seed-color';
/** Legacy custom primary written by the old dashboard (migration read). */
export const LEGACY_SEED_STORAGE_KEY = 'themePrimary';

/** CSS variable name -> MaterialDynamicColors role accessor. */
const ROLE_ACCESSORS: Record<string, (scheme: SchemeTonalSpot) => number> = {
  primary: (s) => MaterialDynamicColors.primary.getArgb(s),
  'on-primary': (s) => MaterialDynamicColors.onPrimary.getArgb(s),
  'primary-container': (s) => MaterialDynamicColors.primaryContainer.getArgb(s),
  'on-primary-container': (s) =>
    MaterialDynamicColors.onPrimaryContainer.getArgb(s),
  secondary: (s) => MaterialDynamicColors.secondary.getArgb(s),
  'on-secondary': (s) => MaterialDynamicColors.onSecondary.getArgb(s),
  'secondary-container': (s) =>
    MaterialDynamicColors.secondaryContainer.getArgb(s),
  'on-secondary-container': (s) =>
    MaterialDynamicColors.onSecondaryContainer.getArgb(s),
  tertiary: (s) => MaterialDynamicColors.tertiary.getArgb(s),
  'on-tertiary': (s) => MaterialDynamicColors.onTertiary.getArgb(s),
  'tertiary-container': (s) =>
    MaterialDynamicColors.tertiaryContainer.getArgb(s),
  'on-tertiary-container': (s) =>
    MaterialDynamicColors.onTertiaryContainer.getArgb(s),
  error: (s) => MaterialDynamicColors.error.getArgb(s),
  'on-error': (s) => MaterialDynamicColors.onError.getArgb(s),
  'error-container': (s) => MaterialDynamicColors.errorContainer.getArgb(s),
  'on-error-container': (s) =>
    MaterialDynamicColors.onErrorContainer.getArgb(s),
  surface: (s) => MaterialDynamicColors.surface.getArgb(s),
  'on-surface': (s) => MaterialDynamicColors.onSurface.getArgb(s),
  'on-surface-variant': (s) =>
    MaterialDynamicColors.onSurfaceVariant.getArgb(s),
  'surface-variant': (s) => MaterialDynamicColors.surfaceVariant.getArgb(s),
  outline: (s) => MaterialDynamicColors.outline.getArgb(s),
  'outline-variant': (s) => MaterialDynamicColors.outlineVariant.getArgb(s),
  'surface-container-lowest': (s) =>
    MaterialDynamicColors.surfaceContainerLowest.getArgb(s),
  'surface-container-low': (s) =>
    MaterialDynamicColors.surfaceContainerLow.getArgb(s),
  'surface-container': (s) =>
    MaterialDynamicColors.surfaceContainer.getArgb(s),
  'surface-container-high': (s) =>
    MaterialDynamicColors.surfaceContainerHigh.getArgb(s),
  'surface-container-highest': (s) =>
    MaterialDynamicColors.surfaceContainerHighest.getArgb(s),
  'surface-dim': (s) => MaterialDynamicColors.surfaceDim.getArgb(s),
  'surface-bright': (s) => MaterialDynamicColors.surfaceBright.getArgb(s),
  'inverse-surface': (s) => MaterialDynamicColors.inverseSurface.getArgb(s),
  'inverse-on-surface': (s) =>
    MaterialDynamicColors.inverseOnSurface.getArgb(s),
  'inverse-primary': (s) => MaterialDynamicColors.inversePrimary.getArgb(s),
  scrim: (s) => MaterialDynamicColors.scrim.getArgb(s),
  shadow: (s) => MaterialDynamicColors.shadow.getArgb(s),
};

export const PALETTE_ROLES = Object.keys(ROLE_ACCESSORS);

/** Normalize '#rgb' / 'rrggbb' / '#rrggbb' to '#rrggbb', else null. */
export function normalizeSeed(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return (
      '#' +
      raw
        .split('')
        .map((c) => c + c)
        .join('')
        .toUpperCase()
    );
  }
  if (/^[0-9a-fA-F]{6}$/.test(raw)) return '#' + raw.toUpperCase();
  return null;
}

/**
 * Generate the full role map for one brightness.
 * Returns { '--moa-color-primary': '#65558f', ... }.
 * Invalid seeds fall back to DEFAULT_SEED.
 */
export function generatePalette(
  seed: string,
  dark: boolean,
): Record<string, string> {
  const normalized = normalizeSeed(seed) ?? DEFAULT_SEED;
  const scheme = new SchemeTonalSpot(
    Hct.fromInt(argbFromHex(normalized)),
    dark,
    0,
  );
  const vars: Record<string, string> = {};
  for (const [role, getArgb] of Object.entries(ROLE_ACCESSORS)) {
    vars[`--moa-color-${role}`] = hexFromArgb(getArgb(scheme));
  }
  return vars;
}

/** Write a generated palette onto an element (default: <html>). */
export function applyPalette(
  seed: string,
  dark: boolean,
  target?: HTMLElement,
): Record<string, string> {
  const vars = generatePalette(seed, dark);
  const el = target ?? document.documentElement;
  for (const [name, value] of Object.entries(vars)) {
    el.style.setProperty(name, value);
  }
  el.dataset.moaTheme = dark ? 'dark' : 'light';
  return vars;
}

/** Stored user seed (new key first, legacy themePrimary migration read). */
export function loadStoredSeed(
  storage: Pick<Storage, 'getItem'> = localStorage,
): string {
  try {
    return (
      normalizeSeed(storage.getItem(SEED_STORAGE_KEY)) ??
      normalizeSeed(storage.getItem(LEGACY_SEED_STORAGE_KEY)) ??
      DEFAULT_SEED
    );
  } catch {
    return DEFAULT_SEED;
  }
}

export function storeSeed(
  seed: string,
  storage: Pick<Storage, 'setItem'> = localStorage,
): string {
  const normalized = normalizeSeed(seed) ?? DEFAULT_SEED;
  try {
    storage.setItem(SEED_STORAGE_KEY, normalized);
  } catch {
    // Storage failure must not break theming for this session.
  }
  return normalized;
}
