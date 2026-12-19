import { nextTick } from 'vue';
import type { Router } from 'vue-router';

/**
 * Android-Settings-style page transitions for the dashboard shell.
 *
 * The inner pages swap inside AppShell's plain <RouterView> (layouts/ is
 * not ours to change), so there is no outgoing component to animate.
 * For the compact (phone) shared-axis drill we therefore snapshot the
 * outgoing page's DOM before the swap and animate that static clone
 * ("ghost") against the entering page:
 *   forward: new page slides in from the right on top, ghost parallaxes
 *            left (-25%) and dims underneath;
 *   back:    ghost (the detail page) slides out to the right on top,
 *            new page parallaxes in from -25% underneath.
 * Approximation, honestly: the ghost is a frozen clone — live widgets,
 * canvas/video/iframe content and in-flight page animations do not
 * continue in it, and it is removed after the 300ms transition.
 *
 * Medium/expanded (Pad) keep the pane-local fade-through: swapping the
 * detail pane never slides the whole page, like com.android.settings
 * in two-pane mode.
 *
 * Direction comes from history first (popstate + vue-router's
 * history.state.position tells browser back from browser forward),
 * falling back to path-depth delta for pushes.
 */

export type NavKind = 'through' | 'forward' | 'back';
export type NavTier = 'compact' | 'pad';

// M3 compact is <600dp; medium (600-839) already behaves like the Pad
// detail pane for transitions (fade-through, no full-page slide).
const COMPACT_QUERY = '(max-width: 599px)';
const REDUCED_QUERY = '(prefers-reduced-motion: reduce)';
const SCROLL_KEY = 'moa-nav-scroll';
const SCROLL_MAX_ENTRIES = 50;
const STAGGER_MAX_ITEMS = 8;
const TRANSITION_MS = 300; // --moa-duration-medium2, M3 shared-axis budget
const STAGGER_TOTAL_MS = 500; // 7 * 30ms delay + 250ms duration, capped

function depth(path: string): number {
  return path.split('/').filter(Boolean).length;
}

export function navKindFor(
  fromPath: string,
  toPath: string,
  popDirection: 'forward' | 'back' | null,
): NavKind {
  if (popDirection) return popDirection;
  const delta = depth(toPath) - depth(fromPath);
  return delta > 0 ? 'forward' : delta < 0 ? 'back' : 'through';
}

interface Snapshot {
  clones: Node[];
  scrollTop: number;
}

function paneOf(stage: HTMLElement): HTMLElement | null {
  return stage.querySelector<HTMLElement>('.moa-shell-main');
}

function sanitizeClone(root: HTMLElement): void {
  root.removeAttribute('id');
  root.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
  root.querySelectorAll('[autofocus]').forEach((el) => el.removeAttribute('autofocus'));
  // Frozen media would either restart loading or paint blank; swap in a
  // same-size placeholder so layout (and the parallax read) stays put.
  root.querySelectorAll('video, iframe, canvas').forEach((el) => {
    const rect = el.getBoundingClientRect();
    const placeholder = document.createElement('div');
    placeholder.className = el.className;
    placeholder.style.width = `${rect.width}px`;
    placeholder.style.height = `${rect.height}px`;
    el.replaceWith(placeholder);
  });
  root.classList.remove('moa-stagger-item');
  root.style.removeProperty('--moa-stagger-i');
  root.querySelectorAll('.moa-stagger-item').forEach((el) => {
    el.classList.remove('moa-stagger-item');
    (el as HTMLElement).style.removeProperty('--moa-stagger-i');
  });
}

function takeSnapshot(pane: HTMLElement): Snapshot | null {
  if (!pane.children.length) return null;
  const clones = Array.from(pane.children).map((child) => {
    const clone = child.cloneNode(true) as HTMLElement;
    sanitizeClone(clone);
    return clone;
  });
  return { clones, scrollTop: pane.scrollTop };
}

function buildGhost(pane: HTMLElement, snapshot: Snapshot, kind: NavKind): HTMLElement {
  const rect = pane.getBoundingClientRect();
  const style = getComputedStyle(pane);
  const padTop = parseFloat(style.paddingTop) || 0;
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const padBottom = parseFloat(style.paddingBottom) || 0;

  const ghost = document.createElement('div');
  ghost.className = 'moa-nav-ghost';
  ghost.dataset.dir = kind;
  ghost.setAttribute('aria-hidden', 'true');
  // Fixed over the pane's content box; the shell (app bar, sidebar)
  // stays put and visible around it.
  ghost.style.left = `${rect.left + padLeft}px`;
  ghost.style.top = `${rect.top + padTop}px`;
  ghost.style.width = `${rect.width - padLeft - padRight}px`;
  ghost.style.height = `${rect.height - padTop - padBottom}px`;

  const inner = document.createElement('div');
  inner.className = 'moa-nav-ghost-inner';
  // Reproduce the outgoing page's scroll offset inside the snapshot.
  inner.style.transform = `translateY(${-snapshot.scrollTop}px)`;
  snapshot.clones.forEach((clone) => inner.appendChild(clone));
  ghost.appendChild(inner);
  if ('inert' in ghost) (ghost as HTMLElement & { inert: boolean }).inert = true;
  return ghost;
}

function loadScrollMap(): Map<string, number> {
  try {
    const raw = sessionStorage.getItem(SCROLL_KEY);
    if (raw) return new Map(Object.entries(JSON.parse(raw) as Record<string, number>));
  } catch {
    // sessionStorage unavailable (privacy mode): in-memory only.
  }
  return new Map();
}

export function installNavTransition(
  router: Router,
  stage: () => HTMLElement | null,
): () => void {
  const compactMq = window.matchMedia(COMPACT_QUERY);
  const reducedMq = window.matchMedia(REDUCED_QUERY);
  const scrollMap = loadScrollMap();
  const timers: number[] = [];

  let lastPosition: number | null =
    typeof window.history.state?.position === 'number'
      ? window.history.state.position
      : null;
  let pendingPop: { dir: 'forward' | 'back'; at: number } | null = null;
  let pendingNav: { kind: NavKind; fullPath: string; snapshot: Snapshot | null } | null =
    null;
  let ghost: HTMLElement | null = null;

  try {
    window.history.scrollRestoration = 'manual';
  } catch {
    // Non-fatal: the pane is the scroller, not the window.
  }

  const tier = (): NavTier => (compactMq.matches ? 'compact' : 'pad');

  function later(ms: number, fn: () => void): void {
    timers.push(window.setTimeout(fn, ms));
  }

  function clearTimers(): void {
    timers.splice(0).forEach((id) => window.clearTimeout(id));
  }

  function removeGhost(): void {
    ghost?.remove();
    ghost = null;
  }

  function cancelRunning(): void {
    clearTimers();
    removeGhost();
    const el = stage();
    el?.classList.remove('is-nav-anim');
    if (el) paneOf(el)?.classList.remove('moa-nav-lock');
  }

  function applyTier(): void {
    const el = stage();
    if (el) el.dataset.moaTier = tier();
  }

  // Crossing a breakpoint only retargets future transitions; it must
  // never replay one. Cancelling a mid-flight animation snaps to the
  // final state instead of restarting under the other tier's keyframes.
  const onTierChange = (): void => {
    cancelRunning();
    applyTier();
  };
  compactMq.addEventListener('change', onTierChange);

  const onPopState = (): void => {
    const position =
      typeof window.history.state?.position === 'number'
        ? window.history.state.position
        : null;
    if (position !== null && lastPosition !== null && position !== lastPosition) {
      pendingPop = {
        dir: position < lastPosition ? 'back' : 'forward',
        at: Date.now(),
      };
    }
    if (position !== null) lastPosition = position;
  };
  window.addEventListener('popstate', onPopState);

  function saveScroll(fullPath: string): void {
    const el = stage();
    const pane = el ? paneOf(el) : null;
    if (!pane) return;
    scrollMap.delete(fullPath);
    scrollMap.set(fullPath, pane.scrollTop);
    while (scrollMap.size > SCROLL_MAX_ENTRIES) {
      const oldest = scrollMap.keys().next().value;
      if (oldest === undefined) break;
      scrollMap.delete(oldest);
    }
    try {
      sessionStorage.setItem(SCROLL_KEY, JSON.stringify(Object.fromEntries(scrollMap)));
    } catch {
      // Quota/privacy: keep the in-memory map.
    }
  }

  function stagger(pane: HTMLElement): void {
    if (reducedMq.matches) return;
    let items = Array.from(pane.children) as HTMLElement[];
    // Descend through single-child wrappers (page root > section > list)
    // so the stagger lands on list rows/cards, not one big container.
    for (let level = 0; level < 2 && items.length === 1; level += 1) {
      const children = Array.from(items[0].children) as HTMLElement[];
      if (!children.length) break;
      items = children;
    }
    const paneRect = pane.getBoundingClientRect();
    const visible = items
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.height > 0 && rect.top < paneRect.bottom && rect.bottom > paneRect.top;
      })
      .slice(0, STAGGER_MAX_ITEMS);
    if (visible.length < 2) return;
    visible.forEach((el, index) => {
      el.style.setProperty('--moa-stagger-i', String(index));
      el.classList.add('moa-stagger-item');
    });
    later(STAGGER_TOTAL_MS, () => {
      visible.forEach((el) => {
        el.classList.remove('moa-stagger-item');
        el.style.removeProperty('--moa-stagger-i');
      });
    });
  }

  function play(kind: NavKind, fullPath: string, snapshot: Snapshot | null): void {
    const el = stage();
    if (!el) return;
    cancelRunning();
    el.dataset.moaNav = kind;
    el.dataset.moaTier = tier();

    const pane = paneOf(el);
    if (!pane) return; // login/setup layout: App.vue's <Transition> owns it

    // Scroll: back restores where that page was left, forward/through
    // start at the top. Async page content may still be shorter than
    // the target here, clamping the restore; one rAF retry covers the
    // common already-rendered case without fighting the user later.
    const restoreTo = kind === 'back' ? (scrollMap.get(fullPath) ?? 0) : 0;
    pane.scrollTop = restoreTo;
    if (restoreTo > 0) {
      requestAnimationFrame(() => {
        if (pane.scrollTop === 0) pane.scrollTop = restoreTo;
      });
    }

    if (snapshot && kind !== 'through' && tier() === 'compact' && !reducedMq.matches) {
      ghost = buildGhost(pane, snapshot, kind);
      el.appendChild(ghost);
    }

    if (!reducedMq.matches) {
      pane.classList.add('moa-nav-lock');
      // Restart the enter keyframes on the just-swapped page.
      void el.offsetWidth;
      el.classList.add('is-nav-anim');
      stagger(pane);
      later(TRANSITION_MS + 50, () => {
        el.classList.remove('is-nav-anim');
        pane.classList.remove('moa-nav-lock');
        removeGhost();
      });
    }
  }

  const removeBefore = router.beforeEach((to, from) => {
    if (to.path === from.path) return true;
    saveScroll(from.fullPath);
    // A popstate immediately precedes its guard run; anything older is
    // a stale flag from a cancelled traversal.
    const pop =
      pendingPop && Date.now() - pendingPop.at < 1500 ? pendingPop.dir : null;
    pendingPop = null;
    const kind = navKindFor(from.path, to.path, pop);
    // Snapshot only for same-layout (shell -> shell) compact drills;
    // layout swaps keep the existing <Transition> in App.vue.
    const sameLayout =
      from.matched.length > 0 && to.matched[0]?.path === from.matched[0]?.path;
    let snapshot: Snapshot | null = null;
    if (sameLayout && kind !== 'through' && tier() === 'compact' && !reducedMq.matches) {
      const el = stage();
      const pane = el ? paneOf(el) : null;
      if (pane) snapshot = takeSnapshot(pane);
    }
    pendingNav = { kind, fullPath: to.fullPath, snapshot };
    return true;
  });

  const removeAfter = router.afterEach((to, from, failure) => {
    if (typeof window.history.state?.position === 'number') {
      lastPosition = window.history.state.position;
    }
    if (failure || to.path === from.path) {
      pendingNav = null;
      return;
    }
    const nav =
      pendingNav && pendingNav.fullPath === to.fullPath
        ? pendingNav
        : { kind: navKindFor(from.path, to.path, null), snapshot: null };
    pendingNav = null;
    // Wait for the RouterView patch so the enter animation and scroll
    // restore land on the new page, before paint.
    void nextTick(() => play(nav.kind, to.fullPath, nav.snapshot));
  });

  applyTier();
  // If the initial navigation already confirmed before App mounted,
  // afterEach will not fire for it; still give the first page its
  // fade-through + stagger.
  if (router.currentRoute.value.matched.length > 0) {
    const fullPath = router.currentRoute.value.fullPath;
    void nextTick(() => play('through', fullPath, null));
  }

  return () => {
    cancelRunning();
    compactMq.removeEventListener('change', onTierChange);
    window.removeEventListener('popstate', onPopState);
    removeBefore();
    removeAfter();
  };
}
