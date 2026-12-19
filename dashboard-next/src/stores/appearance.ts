import { defineStore } from 'pinia';
import {
  applyPalette,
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

/**
 * Appearance: theme mode (light/dark/system) + Material You seed color.
 * Applying writes --moa-color-* variables and data-moa-theme on <html>.
 */
export const useAppearanceStore = defineStore('appearance', {
  state: () => ({
    mode: loadThemeMode() as ThemeMode,
    seed: loadStoredSeed(),
    systemDark: systemPrefersDark(),
    listening: false,
  }),
  getters: {
    dark(state): boolean {
      return state.mode === 'dark' || (state.mode === 'system' && state.systemDark);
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
      }
      this.apply();
    },
    apply() {
      if (typeof document === 'undefined') return;
      applyPalette(this.seed, this.dark);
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
