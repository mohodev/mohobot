<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    /** 0-100; omit for indeterminate. */
    value?: number;
    variant?: 'linear' | 'circular';
    size?: number;
  }>(),
  { variant: 'linear', size: 40 },
);
const clamped = computed(() =>
  props.value === undefined ? undefined : Math.min(100, Math.max(0, props.value)),
);
const circumference = computed(() => 2 * Math.PI * 18);
const dashOffset = computed(() =>
  clamped.value === undefined
    ? circumference.value * 0.75
    : circumference.value * (1 - clamped.value / 100),
);
</script>

<template>
  <div
    v-if="variant === 'linear'"
    class="moa-progress-linear"
    role="progressbar"
    :aria-valuenow="clamped"
    aria-valuemin="0"
    aria-valuemax="100"
  >
    <!-- M3: 4dp track, 4dp gap after the active indicator, 4dp stop dot
         at the trailing end (determinate only). -->
    <div
      class="moa-progress-track-linear"
      :style="clamped === undefined ? undefined : { left: `calc(${clamped}% + 4px)` }"
    />
    <div
      class="moa-progress-bar"
      :class="{ 'is-indeterminate': clamped === undefined }"
      :style="clamped === undefined ? undefined : { width: `${clamped}%` }"
    />
    <div v-if="clamped !== undefined" class="moa-progress-stop" />
  </div>
  <svg
    v-else
    class="moa-progress-circular"
    :class="{ 'is-indeterminate': clamped === undefined }"
    :width="size"
    :height="size"
    viewBox="0 0 40 40"
    role="progressbar"
    :aria-valuenow="clamped"
    aria-valuemin="0"
    aria-valuemax="100"
  >
    <circle class="moa-progress-track" cx="20" cy="20" r="18" />
    <circle
      class="moa-progress-arc"
      cx="20"
      cy="20"
      r="18"
      :stroke-dasharray="circumference"
      :stroke-dashoffset="dashOffset"
    />
  </svg>
</template>

<style scoped>
/* M3 progress: primary active indicator on a secondary-container track,
   4dp thickness, round caps. Circular default size 40dp. */
.moa-progress-linear {
  position: relative;
  height: 4px;
  border-radius: var(--moa-radius-full);
  overflow: hidden;
}
.moa-progress-track-linear {
  position: absolute; inset: 0;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-secondary-container);
  transition: left var(--moa-duration-medium2) var(--moa-ease-standard);
}
.moa-progress-bar {
  position: relative;
  height: 100%;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary);
  transition: width var(--moa-duration-medium2) var(--moa-ease-standard);
}
.moa-progress-stop {
  position: absolute; right: 0; top: 0;
  width: 4px; height: 4px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary);
}
/* Indeterminate linear: segment grows then shrinks as it travels
   (Material indeterminate motion), 1.8s cycle. */
.moa-progress-bar.is-indeterminate {
  width: 40%;
  transform-origin: left center;
  animation: moa-progress-slide 1.8s var(--moa-ease-standard) infinite;
}
@keyframes moa-progress-slide {
  0% { transform: translateX(-110%) scaleX(0.35); }
  45% { transform: translateX(90%) scaleX(1); }
  100% { transform: translateX(260%) scaleX(0.35); }
}
.moa-progress-circular {
  display: block; flex-shrink: 0;
  transform: rotate(-90deg);
}
/* Indeterminate circular (Compose motion): whole ring rotates in
   1332ms while the arc sweep pulses 30°→270° every 666ms. */
.moa-progress-circular.is-indeterminate {
  animation: moa-progress-rotate 1332ms linear infinite;
}
.moa-progress-circular.is-indeterminate .moa-progress-arc {
  animation: moa-progress-sweep 666ms ease-in-out infinite alternate;
}
@keyframes moa-progress-rotate {
  from { transform: rotate(-90deg); }
  to { transform: rotate(270deg); }
}
@keyframes moa-progress-sweep {
  /* circumference = 2π·18 ≈ 113.1; 30° ≈ 9.4, 270° ≈ 84.8 */
  from { stroke-dasharray: 9.4 103.7; stroke-dashoffset: 0; }
  to { stroke-dasharray: 84.8 28.3; stroke-dashoffset: 0; }
}
.moa-progress-track {
  fill: none;
  stroke: var(--moa-color-secondary-container);
  stroke-width: 4;
}
.moa-progress-arc {
  fill: none;
  stroke: var(--moa-color-primary);
  stroke-width: 4;
  stroke-linecap: round;
  transition: stroke-dashoffset var(--moa-duration-medium2) var(--moa-ease-standard);
}
@media (prefers-reduced-motion: reduce) {
  .moa-progress-bar.is-indeterminate,
  .moa-progress-circular.is-indeterminate,
  .moa-progress-circular.is-indeterminate .moa-progress-arc {
    animation: none;
  }
}
</style>
