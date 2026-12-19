<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { ConfirmDialog, ToastHost } from '@/ui';

// Page motion (M3): top-level section swaps are fade-through (unrelated
// content), drill-in/out is shared-axis X. The shell (app bar + sidebar)
// stays put like com.android.settings on Pad; only the content pane moves.
// Inner pages swap inside AppShell's own RouterView, so from here we
// re-trigger a CSS enter animation on the pane's child instead of
// remounting the shell. Layout swaps (login <-> shell) use a real
// <Transition> keyed by the top-level matched record.
const route = useRoute();
const stage = ref<HTMLElement | null>(null);

type NavKind = 'through' | 'forward' | 'back';
const navKind = ref<NavKind>('through');

function depth(path: string): number {
  return path.split('/').filter(Boolean).length;
}

function play(kind: NavKind) {
  navKind.value = kind;
  const el = stage.value;
  if (!el) return;
  el.classList.remove('is-nav-anim');
  // Restart the keyframe animation on the (possibly just-swapped) page.
  void el.offsetWidth;
  el.classList.add('is-nav-anim');
}

watch(
  () => route.path,
  (to, from) => {
    if (!from || to === from) return;
    const delta = depth(to) - depth(from);
    play(delta > 0 ? 'forward' : delta < 0 ? 'back' : 'through');
  },
);

onMounted(() => play('through'));
</script>

<template>
  <div ref="stage" class="moa-route-stage" :data-moa-nav="navKind">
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

/* Inner page enter. Enter-only approximation of fade-through / shared
   axis: the outgoing page is already swapped by the shell's RouterView,
   so there is no exit half; total stays at M3 medium2 (300ms), the
   fade-through budget (90ms out + 210ms in). */
.is-nav-anim :deep(.moa-shell-main > *) {
  animation-duration: var(--moa-duration-medium2);
  animation-timing-function: var(--moa-ease-emphasized-decelerate);
  animation-fill-mode: backwards;
}
[data-moa-nav='through'].is-nav-anim :deep(.moa-shell-main > *) {
  animation-name: moa-page-through;
}
[data-moa-nav='forward'].is-nav-anim :deep(.moa-shell-main > *) {
  animation-name: moa-page-forward;
}
[data-moa-nav='back'].is-nav-anim :deep(.moa-shell-main > *) {
  animation-name: moa-page-back;
}

@keyframes moa-page-through {
  from {
    opacity: 0;
    transform: scale(0.98) translateY(4px);
  }
}
@keyframes moa-page-forward {
  from {
    opacity: 0;
    transform: translateX(24px);
  }
}
@keyframes moa-page-back {
  from {
    opacity: 0;
    transform: translateX(-24px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .moa-layout-enter-active,
  .moa-layout-leave-active {
    transition: none;
  }
  .is-nav-anim :deep(.moa-shell-main > *) {
    animation: none;
  }
}
</style>
