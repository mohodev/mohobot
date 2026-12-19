<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/i18n';
import { useShellStore } from '@/stores/shell';
import { useWindowSizeClass } from '@/utils/windowSize';
import { Icon } from '@/ui';
import { isNavActive, type NavItem } from './navItems';

// Compact (<600dp) primary navigation: M3 navigation bar.
// Specs (https://m3.material.io/components/navigation-bar/specs):
// 80dp container height, surface-container colour, 24dp icons, active
// indicator pill 64×32dp in secondary-container (icon
// on-secondary-container), label-medium text (active on-surface,
// inactive on-surface-variant), 3–5 destinations. The bar sits above
// the system gesture area, so its height grows by
// env(safe-area-inset-bottom) and the content pane reserves the same
// space (AppShell). Every destination is a full-height flex item, far
// above the 48dp minimum touch target.
//
// Four destinations only: the three places a phone user actually
// returns to (welcome / chat / hub) plus "more", which opens the full
// navigation list (Sidebar as a full-screen sheet) instead of cramming
// a dozen admin sections into the bar. "More" stays highlighted on any
// route outside the other three, so orientation is never lost.
const { t } = useI18n();
const shell = useShellStore();
const route = useRoute();
const router = useRouter();
const { isCompact } = useWindowSizeClass();

const DESTINATIONS: NavItem[] = [
  { titleKey: 'nav.welcome', icon: 'home', to: '/welcome' },
  { titleKey: 'nav.chat', icon: 'message', to: '/chat' },
  { titleKey: 'nav.hubShort', icon: 'sparkles', to: '/moho' },
];

function destinationActive(item: NavItem): boolean {
  if (item.to === '/chat') {
    return route.path === '/chat' || route.path.startsWith('/chat/');
  }
  return isNavActive(item.to, route.path);
}

const moreActive = computed(
  () =>
    shell.mobileOpen ||
    !DESTINATIONS.some((item) => destinationActive(item)),
);

function go(item: NavItem) {
  shell.setMobileOpen(false);
  if (destinationActive(item) && route.path === item.to) {
    // Re-tapping the current destination scrolls back to the top,
    // the usual navigation-bar reselection behaviour.
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document
      .querySelector('.moa-shell-main')
      ?.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
    return;
  }
  router.push(item.to);
}
</script>

<template>
  <!-- Always mounted so crossing the 600dp breakpoint slides it in/out
       instead of remounting chrome; inert + visibility keep it out of
       the tab order and accessibility tree when hidden. -->
  <nav
    class="moa-bottom-nav"
    :class="{ 'is-hidden': !isCompact }"
    :inert="!isCompact"
    :aria-hidden="!isCompact || undefined"
    :aria-label="t('nav.primaryNavigation')"
  >
    <button
      v-for="item in DESTINATIONS"
      :key="item.to"
      class="moa-bottom-nav-item"
      :class="{ 'is-active': destinationActive(item) }"
      type="button"
      :aria-current="destinationActive(item) ? 'page' : undefined"
      @click="go(item)"
    >
      <span class="moa-bottom-nav-pill">
        <Icon :name="item.icon" :size="24" :filled="destinationActive(item)" />
      </span>
      <span class="moa-bottom-nav-label">{{ t(item.titleKey!) }}</span>
    </button>
    <button
      class="moa-bottom-nav-item"
      :class="{ 'is-active': moreActive }"
      type="button"
      data-moa-more-btn
      aria-controls="moa-nav-sheet"
      :aria-expanded="shell.mobileOpen"
      @click="shell.setMobileOpen(!shell.mobileOpen)"
    >
      <span class="moa-bottom-nav-pill">
        <Icon name="grid" :size="24" :filled="moreActive" />
      </span>
      <span class="moa-bottom-nav-label">{{ t('nav.moreShort') }}</span>
    </button>
  </nav>
</template>

<style scoped>
.moa-bottom-nav {
  position: fixed;
  inset-inline: 0;
  bottom: 0;
  /* Below the full-screen nav sheet (950), above the app bar (800). */
  z-index: 900;
  display: flex;
  /* 80dp M3 container + gesture-area inset. */
  height: calc(80px + env(safe-area-inset-bottom, 0px));
  padding-bottom: env(safe-area-inset-bottom, 0px);
  background: var(--moa-color-surface-container);
  transform: translateY(0);
  visibility: visible;
  /* Slide on breakpoint crossing; visibility flips after the slide so
     the bar is neither visible nor focusable once hidden. The global
     reduced-motion rule in tokens.css collapses these durations. */
  transition:
    transform var(--moa-duration-medium2) var(--moa-ease-emphasized-decelerate),
    visibility 0s;
}
.moa-bottom-nav.is-hidden {
  transform: translateY(110%);
  visibility: hidden;
  transition:
    transform var(--moa-duration-medium2) var(--moa-ease-emphasized-accelerate),
    visibility 0s linear var(--moa-duration-medium2);
}
.moa-bottom-nav-item {
  flex: 1;
  min-width: 0;
  min-height: 48px;
  display: flex;
  flex-direction: column;
  align-items: center;
  /* 12 top + 32 pill + 4 gap + 16 label = 64, leaving 16 below the
     label inside the 80dp container. */
  padding: var(--moa-space-3) var(--moa-space-1) 0;
  border: 0;
  background: transparent;
  color: var(--moa-color-on-surface-variant);
  cursor: pointer;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
}
.moa-bottom-nav-pill {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 64px;
  height: 32px;
  border-radius: var(--moa-radius-full);
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard);
}
/* M3 state layers on the indicator, in the content colour:
   hover 8%, focus/pressed 10%. */
.moa-bottom-nav-item:hover .moa-bottom-nav-pill {
  background: color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-hover) * 100%), transparent);
}
.moa-bottom-nav-item:focus-visible .moa-bottom-nav-pill,
.moa-bottom-nav-item:active .moa-bottom-nav-pill {
  background: color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-pressed) * 100%), transparent);
}
.moa-bottom-nav-item.is-active {
  color: var(--moa-color-on-surface);
}
.moa-bottom-nav-item.is-active .moa-bottom-nav-label {
  font-weight: var(--moa-weight-medium);
}
.moa-bottom-nav-item.is-active .moa-bottom-nav-pill {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.moa-bottom-nav-item.is-active:hover .moa-bottom-nav-pill {
  background: color-mix(in srgb, var(--moa-color-on-secondary-container) calc(var(--moa-state-hover) * 100%), var(--moa-color-secondary-container));
}
.moa-bottom-nav-item.is-active:focus-visible .moa-bottom-nav-pill,
.moa-bottom-nav-item.is-active:active .moa-bottom-nav-pill {
  background: color-mix(in srgb, var(--moa-color-on-secondary-container) calc(var(--moa-state-pressed) * 100%), var(--moa-color-secondary-container));
}
.moa-bottom-nav-label {
  margin-top: var(--moa-space-1);
  max-width: 100%;
  font-size: var(--moa-type-label-medium);
  line-height: var(--moa-type-label-medium-line);
  font-weight: var(--moa-weight-regular);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
