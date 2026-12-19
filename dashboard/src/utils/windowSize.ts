import { computed, readonly, ref, type ComputedRef, type Ref } from 'vue';

/**
 * M3 window size classes (width only; height classes are not used):
 * compact <600dp, medium 600–839dp, expanded ≥840dp. (M3 further splits
 * expanded into large 1200–1599 / extra-large ≥1600; moa keeps those as
 * CSS-only refinements of the expanded layout, see AppShell.)
 * Source: https://m3.material.io/foundations/layout/applying-layout/window-size-classes
 *
 * CSS media queries cannot read these constants, so the breakpoints in
 * layouts/*.vue mirror them literally — keep the two in sync:
 *   compact  @media (max-width: 599px)
 *   medium   @media (min-width: 600px) and (max-width: 839px)
 *   expanded @media (min-width: 840px)
 * Layout geometry lives in CSS; this composable only drives the bits CSS
 * cannot express (which chrome is rendered/focusable, back-button logic).
 * The shell never keys RouterView by size class, so crossing a breakpoint
 * restyles the same DOM and keeps page state and scroll position.
 */
export type WindowSizeClass = 'compact' | 'medium' | 'expanded';

export const MEDIUM_MIN_WIDTH = 600;
export const EXPANDED_MIN_WIDTH = 840;

export function windowSizeClassForWidth(width: number): WindowSizeClass {
  if (width < MEDIUM_MIN_WIDTH) return 'compact';
  if (width < EXPANDED_MIN_WIDTH) return 'medium';
  return 'expanded';
}

const QUERIES: Record<WindowSizeClass, string> = {
  compact: `(max-width: ${MEDIUM_MIN_WIDTH - 1}px)`,
  medium: `(min-width: ${MEDIUM_MIN_WIDTH}px) and (max-width: ${EXPANDED_MIN_WIDTH - 1}px)`,
  expanded: `(min-width: ${EXPANDED_MIN_WIDTH}px)`,
};

// One shared ref for the whole shell: every layout component reads the
// same class, and the matchMedia listeners are registered exactly once.
const sizeClass = ref<WindowSizeClass>(
  typeof window === 'undefined'
    ? 'expanded'
    : windowSizeClassForWidth(window.innerWidth),
);
let listening = false;

function ensureListening() {
  if (listening || typeof window === 'undefined' || !window.matchMedia) return;
  listening = true;
  for (const [name, query] of Object.entries(QUERIES) as [
    WindowSizeClass,
    string,
  ][]) {
    const mql = window.matchMedia(query);
    if (mql.matches) sizeClass.value = name;
    mql.addEventListener('change', (event) => {
      if (event.matches) sizeClass.value = name;
    });
  }
}

export interface WindowSize {
  sizeClass: Readonly<Ref<WindowSizeClass>>;
  isCompact: ComputedRef<boolean>;
  isMedium: ComputedRef<boolean>;
  isExpanded: ComputedRef<boolean>;
}

export function useWindowSizeClass(): WindowSize {
  ensureListening();
  return {
    sizeClass: readonly(sizeClass),
    isCompact: computed(() => sizeClass.value === 'compact'),
    isMedium: computed(() => sizeClass.value === 'medium'),
    isExpanded: computed(() => sizeClass.value === 'expanded'),
  };
}
