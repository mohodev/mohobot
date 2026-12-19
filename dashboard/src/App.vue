<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ConfirmDialog, ToastHost } from '@/ui';
import { installNavTransition } from '@/utils/navTransition';

// Page motion (M3 / com.android.settings): the shell (app bar + sidebar)
// stays put, only the content pane moves. Compact (<600dp) drills use
// shared-axis X with a snapshot ghost of the outgoing page; medium and
// expanded (Pad) swap the detail pane with fade-through. Direction,
// tier selection, scroll restore and list stagger live in
// utils/navTransition.ts; this file owns the keyframes. Layout swaps
// (login <-> shell) use a real <Transition> keyed by the top-level
// matched record.
const router = useRouter();
const stage = ref<HTMLElement | null>(null);
let uninstall: (() => void) | null = null;

onMounted(() => {
  uninstall = installNavTransition(router, () => stage.value);
});
onBeforeUnmount(() => uninstall?.());
</script>

<template>
  <div ref="stage" class="moa-route-stage" data-moa-nav="through" data-moa-tier="pad">
    <RouterView v-slot="{ Component, route: viewRoute }">
      <Transition name="moa-layout">
        <component
          :is="Component"
          :key="viewRoute.matched[0]?.path ?? viewRoute.path"
        />
      </Transition>
    </RouterView>
  </div>
  <ToastHost />
  <ConfirmDialog />
</template>

<style scoped>
.moa-route-stage {
  min-height: 100dvh;
}

/* Layout swap (login <-> shell): fade + slight scale, enter longer than
   leave (M3 medium3 emphasized-decelerate in, short4 emphasized-accelerate
   out). Both layouts are 100dvh, so overlap them instead of out-in. */
.moa-layout-enter-active {
  transition:
    opacity var(--moa-duration-medium3) var(--moa-ease-emphasized-decelerate),
    transform var(--moa-duration-medium3) var(--moa-ease-emphasized-decelerate);
}
.moa-layout-leave-active {
  position: fixed;
  inset: 0;
  transition:
    opacity var(--moa-duration-short4) var(--moa-ease-emphasized-accelerate),
    transform var(--moa-duration-short4) var(--moa-ease-emphasized-accelerate);
}
.moa-layout-enter-from {
  opacity: 0;
  transform: scale(0.99);
}
.moa-layout-leave-to {
  opacity: 0;
  transform: scale(1.01);
}

/* Inner page enter, driven by data-moa-nav / data-moa-tier on the stage
   (see utils/navTransition.ts). Default and Pad behavior is M3
   fade-through at medium2 (300ms): the detail pane swaps in place. */
.is-nav-anim :deep(.moa-shell-main > *) {
  animation-duration: var(--moa-duration-medium2);
  animation-timing-function: var(--moa-ease-emphasized-decelerate);
  animation-fill-mode: backwards;
  animation-name: moa-page-through;
}

@keyframes moa-page-through {
  from {
    opacity: 0;
    transform: scale(0.98) translateY(4px);
  }
}

/* Compact shared-axis X (Android Settings activity transition, M3
   medium2 300ms emphasized = --moa-ease-standard): forward slides the
   new page in from the right over the outgoing snapshot ghost, which
   parallaxes to -25% and dims; back reverses the pair. */
[data-moa-tier='compact'][data-moa-nav='forward'].is-nav-anim
  :deep(.moa-shell-main > *),
[data-moa-tier='compact'][data-moa-nav='back'].is-nav-anim
  :deep(.moa-shell-main > *) {
  position: relative;
  z-index: 2;
  background-color: var(--moa-color-surface);
  animation-timing-function: var(--moa-ease-standard);
}
[data-moa-tier='compact'][data-moa-nav='forward'].is-nav-anim
  :deep(.moa-shell-main > *) {
  animation-name: moa-page-forward;
  box-shadow: -12px 0 24px rgb(0 0 0 / 0.18);
}
[data-moa-tier='compact'][data-moa-nav='back'].is-nav-anim
  :deep(.moa-shell-main > *) {
  animation-name: moa-page-back;
}

@keyframes moa-page-forward {
  from {
    transform: translateX(100%);
  }
}
@keyframes moa-page-back {
  from {
    opacity: 0.6;
    transform: translateX(-25%);
  }
}

/* Outgoing-page snapshot (built by navTransition.ts, hence :deep).
   Forward it sits under the entering page; back it slides out on top. */
:deep(.moa-nav-ghost) {
  position: fixed;
  overflow: hidden;
  background-color: var(--moa-color-surface);
  pointer-events: none;
  animation-duration: var(--moa-duration-medium2);
  animation-timing-function: var(--moa-ease-standard);
  animation-fill-mode: both;
}
:deep(.moa-nav-ghost[data-dir='forward']) {
  z-index: 1;
  animation-name: moa-ghost-forward;
}
:deep(.moa-nav-ghost[data-dir='back']) {
  z-index: 3;
  box-shadow: -12px 0 24px rgb(0 0 0 / 0.18);
  animation-name: moa-ghost-back;
}

@keyframes moa-ghost-forward {
  to {
    opacity: 0.55;
    transform: translateX(-25%);
  }
}
@keyframes moa-ghost-back {
  to {
    transform: translateX(100%);
  }
}

/* While a page slides, the pane must not grow a horizontal scrollbar
   or accept scroll input; scrollbar-gutter keeps the width stable. */
:deep(.moa-shell-main.moa-nav-lock) {
  overflow: hidden;
}

/* First-screen list stagger: fade + 8px rise, 30ms apart, first 8
   items, so the last one lands by ~460ms (30ms * 7 + medium1 250ms). */
:deep(.moa-stagger-item) {
  animation: moa-stagger-in var(--moa-duration-medium1)
    var(--moa-ease-emphasized-decelerate) backwards;
  animation-delay: calc(var(--moa-stagger-i, 0) * 30ms);
}

@keyframes moa-stagger-in {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .moa-layout-enter-active,
  .moa-layout-leave-active {
    transition: none;
  }
  .is-nav-anim :deep(.moa-shell-main > *),
  :deep(.moa-nav-ghost),
  :deep(.moa-stagger-item) {
    animation: none;
  }
}
</style>
