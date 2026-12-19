// Material You palette generation (seed -> tonal roles).
//
// Implements the AOSP Monet / Material 3 tonalSpot scheme via the official
// @material/material-color-utilities (HCT): accent1 chroma 48, accent2 16,
// accent3 32 at hue+60, neutral 4/8 (SYSTEMUI_PARAMS.md §5.1); roles take
// fixed tones (§5.2) and surface-container tiers (§5.3). Do not hand-pick
// hex values here — on-* contrast pairs depend on the generator.
//
// Dark scheme audit (pad-18, tones verified against the generator output
// for the default seed and extreme seeds — yellow/blue/red/green/black/
// white/grey — all pairs keep their tone distances):
//   surface N6 (near-black, never pure black), surface-dim N6,
//   surface-bright N24, container tiers lowest/low/container/high/highest
//   = N4/N10/N12/N17/N22, on-surface N90, on-surface-variant NV80,
//   primary/secondary/tertiary/error tone 80 with on-* tone 20,
//   *-container tone 30 with on-*-container tone 90, outline NV60
//   (important boundaries, >3:1 on surface), outline-variant NV30
//   (decorative dividers only), inverse-surface N90, scrim/shadow tone 0.
// Sources: M3 color roles (m3.material.io/styles/color/roles — accessible
// pairs, outline vs outline-variant roles) and "Introducing Tone-based
// Surfaces in Material 3" (m3.material.io/blog/tone-based-surface-color-m3
// — five container tiers, dark surfaces slightly darkened).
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
  // Legacy aliases: background/on-background are surface/on-surface
  // (N98/N10 light, N6/N90 dark); surface-tint is primary. Kept so
  // components ported from Android attrs (colorBackground, surfaceTint)
  // resolve to the same generated values instead of a static fallback.
  background: (s) => MaterialDynamicColors.background.getArgb(s),
  'on-background': (s) => MaterialDynamicColors.onBackground.getArgb(s),
  'surface-tint': (s) => MaterialDynamicColors.surfaceTint.getArgb(s),
  // Fixed roles (API 34+ color set): identical in light and dark
  // (fixed tone 90, fixed-dim tone 80, on-fixed tone 10,
  // on-fixed-variant tone 30), for fills that must not flip with the
  // theme. Not a substitute for primary where contrast is needed.
  'primary-fixed': (s) => MaterialDynamicColors.primaryFixed.getArgb(s),
  'primary-fixed-dim': (s) =>
    MaterialDynamicColors.primaryFixedDim.getArgb(s),
  'on-primary-fixed': (s) =>
    MaterialDynamicColors.onPrimaryFixed.getArgb(s),
  'on-primary-fixed-variant': (s) =>
    MaterialDynamicColors.onPrimaryFixedVariant.getArgb(s),
  'secondary-fixed': (s) => MaterialDynamicColors.secondaryFixed.getArgb(s),
  'secondary-fixed-dim': (s) =>
    MaterialDynamicColors.secondaryFixedDim.getArgb(s),
  'on-secondary-fixed': (s) =>
    MaterialDynamicColors.onSecondaryFixed.getArgb(s),
  'on-secondary-fixed-variant': (s) =>
    MaterialDynamicColors.onSecondaryFixedVariant.getArgb(s),
  'tertiary-fixed': (s) => MaterialDynamicColors.tertiaryFixed.getArgb(s),
  'tertiary-fixed-dim': (s) =>
    MaterialDynamicColors.tertiaryFixedDim.getArgb(s),
  'on-tertiary-fixed': (s) =>
    MaterialDynamicColors.onTertiaryFixed.getArgb(s),
  'on-tertiary-fixed-variant': (s) =>
    MaterialDynamicColors.onTertiaryFixedVariant.getArgb(s),
};

/**
 * M3 user-controlled contrast levels, as MCU contrastLevel values:
 * standard 0, medium 0.5, high 1 (Flutter ColorScheme.fromSeed docs,
 * api.flutter.dev — "medium and high contrast correspond to 0.5 and
 * 1.0"). Standard is the AOSP default; appearance.ts steps up to
 * medium when the OS asks for more contrast.
 */
export const CONTRAST_STANDARD = 0;
export const CONTRAST_MEDIUM = 0.5;
export const CONTRAST_HIGH = 1;

/**
 * Dialog/sheet scrim opacity. The scrim role itself is tone 0 (black)
 * in both schemes; Material Components Android dims the window behind
 * a dialog by 32% (mtrl_scrim_color #52000000, backgroundDimAmount
 * default 32% — material-components-android Dialog docs). The heavier
 * SystemUI shade dim does not apply to Settings-style dialogs, and in
 * dark mode 50% black over a tone-6 surface only crushes the container
 * tiers behind the dialog.
 */
export const SCRIM_OPACITY = 0.32;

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
  contrastLevel: number = CONTRAST_STANDARD,
): Record<string, string> {
  const normalized = normalizeSeed(seed) ?? DEFAULT_SEED;
  const scheme = new SchemeTonalSpot(
    Hct.fromInt(argbFromHex(normalized)),
    dark,
    Math.min(CONTRAST_HIGH, Math.max(-1, contrastLevel)),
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
  contrastLevel: number = CONTRAST_STANDARD,
): Record<string, string> {
  const vars = generatePalette(seed, dark, contrastLevel);
  const el = target ?? document.documentElement;
  for (const [name, value] of Object.entries(vars)) {
    el.style.setProperty(name, value);
  }
  el.dataset.moaTheme = dark ? 'dark' : 'light';
  // Native chrome follows the scheme even where tokens.css is not the
  // cascade winner: scrollbars, form controls and date/time pickers
  // render dark instead of flashing light widgets on a tone-6 surface.
  el.style.setProperty('color-scheme', dark ? 'dark' : 'light');
  // Scrim at the M3 dialog dim (see SCRIM_OPACITY), derived from the
  // generated scrim role so the pair can never drift apart.
  const scrim = vars['--moa-color-scrim'];
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(scrim.slice(i, i + 2), 16));
  el.style.setProperty(
    '--moa-scrim-bg',
    `rgb(${r} ${g} ${b} / ${SCRIM_OPACITY})`,
  );
  // Browser/PWA chrome matches the surface role (tone 6 dark, tone 98
  // light) like the Android status bar over Settings; without this the
  // chrome stays light around a dark page.
  if (typeof document !== 'undefined' && el === document.documentElement) {
    let meta = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    );
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.content = vars['--moa-color-surface'];
  }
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
