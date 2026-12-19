<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Progress from './Progress.vue';

/**
 * Pull-to-refresh for compact (phone) list pages.
 *
 * Spec sources: AndroidX SwipeRefreshLayout (trigger distance 64dp,
 * 40dp indicator disc) and M3 pull-to-refresh (circular indicator
 * grows/rotates with pull fraction, snaps to refreshing state at
 * threshold, retracts with emphasized-decelerate). moa mapping:
 * threshold 72px, resistance 0.5, indicator = M3 circular Progress
 * (determinate = pull fraction, indeterminate while refreshing) on a
 * surface-container disc with elevation shadow.
 *
 * Only arms on coarse pointers below the 600px compact breakpoint
 * and only when the shell scroll pane is at the top — desktop/mouse
 * never triggers. Emits `refresh`; parent sets `refreshing` while
 * its real load runs.
 */
const props = withDefaults(defineProps<{ refreshing?: boolean }>(), { refreshing: false });
const emit = defineEmits<{ refresh: [] }>();

const THRESHOLD = 72;
const pull = ref(0); // damped px
const dragging = ref(false);
// Only show the refreshing disc for pulls this component triggered —
// a page's initial load also flips `refreshing` and has its own
// skeleton/Progress; duplicating the disc there is noise.
const engaged = ref(false);
watch(() => props.refreshing, (v) => { if (!v) { engaged.value = false; pull.value = 0; } });
let startY = 0;
let armed = false;
let scroller: HTMLElement | null = null;
const root = ref<HTMLElement | null>(null);

function eligible(): boolean {
  return (
    window.matchMedia('(pointer: coarse)').matches &&
    window.innerWidth < 600 &&
    !props.refreshing
  );
}
function onTouchStart(e: TouchEvent) {
  if (!eligible() || (scroller && scroller.scrollTop > 0)) { armed = false; return; }
  armed = true;
  startY = e.touches[0].clientY;
  dragging.value = false;
}
function onTouchMove(e: TouchEvent) {
  if (!armed) return;
  const dy = e.touches[0].clientY - startY;
  if (dy <= 0) { pull.value = 0; return; }
  if (scroller && scroller.scrollTop > 0) { armed = false; pull.value = 0; return; }
  dragging.value = true;
  pull.value = Math.min(dy * 0.5, THRESHOLD * 1.6);
  if (e.cancelable) e.preventDefault();
}
function onTouchEnd() {
  if (!armed) return;
  armed = false;
  dragging.value = false;
  if (pull.value >= THRESHOLD) {
    pull.value = THRESHOLD;
    engaged.value = true;
    emit('refresh');
  } else {
    pull.value = 0;
  }
}
onMounted(() => {
  scroller = root.value?.closest('.moa-shell-main') as HTMLElement | null;
  const el = root.value;
  if (!el) return;
  el.addEventListener('touchstart', onTouchStart, { passive: true });
  el.addEventListener('touchmove', onTouchMove, { passive: false });
  el.addEventListener('touchend', onTouchEnd, { passive: true });
  el.addEventListener('touchcancel', onTouchEnd, { passive: true });
});
onBeforeUnmount(() => {
  const el = root.value;
  if (!el) return;
  el.removeEventListener('touchstart', onTouchStart);
  el.removeEventListener('touchmove', onTouchMove);
  el.removeEventListener('touchend', onTouchEnd);
  el.removeEventListener('touchcancel', onTouchEnd);
});
</script>

<template>
  <div ref="root" class="moa-ptr">
    <div
      class="moa-ptr-indicator"
      :class="{ 'is-refreshing': refreshing, 'is-dragging': dragging }"
      :style="{
        transform: `translate(-50%, ${Math.max(pull, refreshing && engaged ? THRESHOLD : 0) - 52}px) rotate(${pull * 3}deg)`,
        opacity: (refreshing && engaged) || pull > 8 ? 1 : 0,
      }"
      aria-hidden="true"
    >
      <Progress
        variant="circular"
        :size="24"
        :value="refreshing && engaged ? undefined : Math.min(100, (pull / THRESHOLD) * 100)"
      />
    </div>
    <div
      class="moa-ptr-content"
      :class="{ 'is-dragging': dragging }"
      :style="{ transform: `translateY(${refreshing && engaged ? Math.min(pull, THRESHOLD) : pull}px)` }"
    >
      <slot />
    </div>
  </div>
</template>

<style scoped>
.moa-ptr { position: relative; }
.moa-ptr-indicator {
  position: absolute; top: 0; left: 50%; z-index: 5;
  width: 40px; height: 40px; border-radius: var(--moa-radius-full);
  display: flex; align-items: center; justify-content: center;
  background: var(--moa-color-surface-container);
  box-shadow: 0 2px 8px rgb(0 0 0 / 0.18);
  pointer-events: none;
  transition: opacity var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-ptr-indicator:not(.is-dragging) {
  transition:
    transform var(--moa-duration-medium2) var(--moa-ease-emphasized-decelerate),
    opacity var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-ptr-content:not(.is-dragging) {
  transition: transform var(--moa-duration-medium2) var(--moa-ease-emphasized-decelerate);
}
@media (prefers-reduced-motion: reduce) {
  .moa-ptr-indicator, .moa-ptr-content { transition: none; }
}
</style>
