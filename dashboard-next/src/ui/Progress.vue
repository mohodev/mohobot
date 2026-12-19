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
    <div
      class="moa-progress-bar"
      :class="{ 'is-indeterminate': clamped === undefined }"
      :style="clamped === undefined ? undefined : { width: `${clamped}%` }"
    />
  </div>
  <svg
    v-else
    class="moa-progress-circular"
    :class="{ 'is-indeterminate': clamped === undefined }"
    :width="size"
    :height="size"
    viewBox="0 0 44 44"
    role="progressbar"
    :aria-valuenow="clamped"
    aria-valuemin="0"
    aria-valuemax="100"
  >
    <circle class="moa-progress-track" cx="22" cy="22" r="18" />
    <circle
      class="moa-progress-arc"
      cx="22"
      cy="22"
      r="18"
      :stroke-dasharray="circumference"
      :stroke-dashoffset="dashOffset"
    />
  </svg>
</template>

<style scoped>
.moa-progress-linear {
  height: 4px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-surface-container-highest);
  overflow: hidden;
}
.moa-progress-bar {
  height: 100%;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary);
  transition: width var(--moa-duration-medium2) var(--moa-ease-standard);
}
.moa-progress-bar.is-indeterminate {
  width: 40%;
  animation: moa-progress-slide 1.4s var(--moa-ease-standard) infinite;
}
@keyframes moa-progress-slide {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(280%); }
}
.moa-progress-circular { transform: rotate(-90deg); }
.moa-progress-circular.is-indeterminate {
  animation: moa-progress-rotate 1.4s linear infinite;
}
@keyframes moa-progress-rotate {
  from { transform: rotate(-90deg); }
  to { transform: rotate(270deg); }
}
.moa-progress-track {
  fill: none;
  stroke: var(--moa-color-surface-container-highest);
  stroke-width: 4;
}
.moa-progress-arc {
  fill: none;
  stroke: var(--moa-color-primary);
  stroke-width: 4;
  stroke-linecap: round;
  transition: stroke-dashoffset var(--moa-duration-medium2) var(--moa-ease-standard);
}
</style>
