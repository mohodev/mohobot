import { defineStore } from 'pinia';
import {
  applyPalette,
  CONTRAST_MEDIUM,
  CONTRAST_STANDARD,
  DEFAULT_SEED,
  loadStoredSeed,
  normalizeSeed,
  storeSeed,
} from '@/design/palette';

export type ThemeMode = 'light' | 'dark' | 'system';

/** Legacy keys written by the old dashboard (migration read + sync). */
const LEGACY_THEME_MODE_KEY = 'themeMode';
const THEME_MODE_KEY = 'moa-theme-mode';

function loadThemeMode(): ThemeMode {
  try {
    const saved =
      localStorage.getItem(THEME_MODE_KEY) ??
      localStorage.getItem(LEGACY_THEME_MODE_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') {
      return saved;
    }
  } catch {
    // storage unavailable
  }
  return 'system';
}

function systemPrefersDark(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

function systemPrefersMoreContrast(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-contrast: more)').matches
  );
}

/**
 * Appearance: theme mode (light/dark/system) + Material You seed color.
 * Applying writes --moa-color-* variables and data-moa-theme on <html>.
 */
export const useAppearanceStore = defineStore('appearance', {
  state: () => ({
    mode: loadThemeMode() as ThemeMode,
    seed: loadStoredSeed(),
    systemDark: systemPrefersDark(),
    systemMoreContrast: systemPrefersMoreContrast(),
    listening: false,
  }),
  getters: {
    dark(state): boolean {
      return state.mode === 'dark' || (state.mode === 'system' && state.systemDark);
    },
    /**
     * M3 contrast level: standard (AOSP default) unless the OS asks
     * for more contrast, which steps up to medium (0.5) — in dark
     * mode that lifts on-surface to tone 100 and outline from NV60
     * to ~NV73 while surface stays tone 6.
     */
    contrastLevel(state): number {
      return state.systemMoreContrast ? CONTRAST_MEDIUM : CONTRAST_STANDARD;
    },
  },
  actions: {
    init() {
      if (!this.listening && typeof window !== 'undefined') {
        this.listening = true;
        window
          .matchMedia('(prefers-color-scheme: dark)')
          .addEventListener('change', (event) => {
            this.systemDark = event.matches;
            if (this.mode === 'system') this.apply();
          });
        window
          .matchMedia('(prefers-contrast: more)')
          .addEventListener('change', (event) => {
            this.systemMoreContrast = event.matches;
            this.apply();
          });
      }
      this.apply();
    },
    apply() {
      if (typeof document === 'undefined') return;
      applyPalette(this.seed, this.dark, undefined, this.contrastLevel);
    },
    setMode(mode: ThemeMode) {
      this.mode = mode;
      try {
        localStorage.setItem(THEME_MODE_KEY, mode);
        // Parallel-run sync with the old dashboard; remove at switch-over.
        localStorage.setItem(LEGACY_THEME_MODE_KEY, mode);
      } catch {
        // storage unavailable
      }
      this.apply();
    },
    setSeed(seed: string) {
      this.seed = storeSeed(seed);
      this.apply();
    },
    resetSeed() {
      this.setSeed(DEFAULT_SEED);
    },
    /** Validate + apply a user-typed seed; returns false when invalid. */
    trySetSeed(seed: string): boolean {
      if (!normalizeSeed(seed)) return false;
      this.setSeed(seed);
      return true;
    },
  },
});
