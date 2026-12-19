<script setup lang="ts">
import AppBar from './AppBar.vue';
import BottomNav from './BottomNav.vue';
import Sidebar from './Sidebar.vue';
</script>

<template>
  <div class="moa-shell">
    <AppBar />
    <div class="moa-shell-body">
      <Sidebar />
      <!-- No :key by breakpoint: the same RouterView (and scroll
           container) survives size-class changes, so page state and
           scroll position are kept when resizing across breakpoints. -->
      <main class="moa-shell-main">
        <RouterView />
      </main>
    </div>
    <BottomNav />
  </div>
</template>

<style scoped>
/*
 * Three-tier adaptive shell, M3 window size classes (width):
 * compact <600 / medium 600–839 / expanded 840–1199 / large 1200–1599 /
 * extra-large ≥1600; page margin compact 16dp, medium and up 24dp,
 * pane spacer 24dp, expanded fixed pane 360dp.
 * https://m3.material.io/foundations/layout/applying-layout/window-size-classes
 *
 * - Compact: single pane + M3 navigation bar (BottomNav); the sidebar
 *   becomes a full-screen navigation sheet opened from "more".
 * - Medium: M3 navigation rail (80dp, Sidebar restyles itself). A rail
 *   was chosen over a narrow list-detail split because a 272dp list at
 *   600dp wide would leave ~328dp of detail — too cramped for the
 *   admin forms/tables — while the rail keeps every destination one
 *   tap away and hands the rest of the width to the content.
 * - Expanded: Pad list-detail split. AOSP com.android.settings
 *   res/values/config.xml: config_activity_embed_split_ratio = 0.3636
 *   (list pane share of window width),
 *   config_activity_embed_split_min_sw_dp = 600,
 *   config_activity_embed_split_min_cur_dp = 720;
 *   ActivityEmbeddingUtils.MIN_REGULAR_HOMEPAGE_LAYOUT_WIDTH_DP = 380
 *   (minimum width for the full homepage layout, used here as the list
 *   pane cap at large widths). moa's list pane is pure navigation (no
 *   Settings search/account cards), so it grows by the 0.3636 ratio
 *   but caps at 360/380px instead of widening without bound; the
 *   detail content caps at --moa-content-max-width (1440px), centred.
 *
 * JS mirrors these breakpoints in utils/windowSize.ts for the chrome
 * CSS cannot express; geometry itself is CSS-only so a resize never
 * remounts anything. Width/padding transitions smooth the crossing;
 * tokens.css already collapses them under prefers-reduced-motion.
 */
.moa-shell {
  /* Current tier's detail-pane page margin (M3 margin). */
  --moa-shell-margin: var(--moa-space-6); /* 24px */
  display: flex; flex-direction: column;
  height: 100dvh;
  background: var(--moa-color-surface);
}
.moa-shell-body {
  display: flex; flex: 1; min-height: 0;
}
.moa-shell-main {
  flex: 1; min-width: 0;
  overflow-y: auto;
  /* Reserve the scrollbar gutter so the split ratio does not jitter
     when the scrollbar appears. */
  scrollbar-gutter: stable;
  padding-block: var(--moa-shell-margin);
  /* Content max width + centred in the pane: spare width becomes side
     margin. The 24px floor is the M3 pane spacer, so no extra gap is
     added between panes (ActivityEmbedding panes abut, gapless). */
  padding-inline: max(
    var(--moa-shell-margin),
    calc((100% - var(--moa-content-max-width)) / 2)
  );
  transition: padding-bottom var(--moa-duration-medium2) var(--moa-ease-standard);
}

/* Compact (<600): single pane, 16dp margin. The fixed navigation bar
   (80dp + safe-area inset) overlays the bottom, so the scroll pane
   reserves that much bottom padding — content can always scroll clear
   of the bar and the gesture area. */
@media (max-width: 599px) {
  .moa-shell { --moa-shell-margin: var(--moa-space-4); }
  .moa-shell-main {
    padding-bottom: calc(
      80px + env(safe-area-inset-bottom, 0px) + var(--moa-shell-margin)
    );
    scroll-padding-bottom: calc(80px + env(safe-area-inset-bottom, 0px));
  }
}

/* Medium (600–839): navigation rail (Sidebar), 24dp margin (default).
   No pane divider — the rail is chrome, not a list pane. */

/* Expanded (≥840): list-detail split takes effect here (previously
   gated behind the old 960px drawer breakpoint). List pane width =
   clamp(272px, 0.3636 × window width, M3 expanded fixed pane 360px):
   at 840px that is ~305px, leaving ~535px of detail — the ratio, not
   the floor, governs, so the detail pane is never squeezed below the
   AOSP split proportion. The collapsed-rail width is unaffected. */
@media (min-width: 840px) {
  .moa-shell {
    --moa-sidebar-width: clamp(272px, 36.36vw, 360px);
  }
  /* Split divider: 1px outline-variant (M3 divider) over the list
     pane's tonal surface. */
  .moa-shell-main {
    border-inline-start: 1px solid var(--moa-color-outline-variant);
  }
}

/* Large (≥1200): list pane cap rises to the AOSP full-homepage width
   380px; extra-large (≥1600) keeps the 380px cap and gives all extra
   width to the detail pane, whose content is centred by the
   max-width formula above instead of stretching. */
@media (min-width: 1200px) {
  .moa-shell {
    --moa-sidebar-width: clamp(320px, 36.36vw, 380px);
  }
}
</style>
