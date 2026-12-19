<script setup lang="ts">
import Icon from './Icon.vue';
import type { IconName } from './icons';

// Metric tile for overview/statistics grids: QS-tile surface language
// (surface-container-low card, 28px icon circle) with label / value /
// sub-line. Tone only tints the icon circle, never the whole card.
withDefaults(
  defineProps<{
    icon?: IconName;
    label: string;
    value: string;
    sub?: string;
    tone?: 'primary' | 'success' | 'warning' | 'error' | 'tertiary';
    title?: string;
  }>(),
  { tone: 'primary' },
);
</script>

<template>
  <section class="moa-stat" :class="`is-${tone}`">
    <span v-if="icon" class="moa-stat-icon"><Icon :name="icon" :size="22" /></span>
    <div class="moa-stat-text">
      <p class="moa-stat-label">{{ label }}</p>
      <p class="moa-stat-value" :title="title">{{ value }}</p>
      <p v-if="sub" class="moa-stat-sub">{{ sub }}</p>
      <slot />
    </div>
  </section>
</template>

<style scoped>
.moa-stat {
  display: flex;
  align-items: flex-start;
  gap: var(--moa-space-4);
  min-width: 0;
  padding: var(--moa-space-5);
  border-radius: var(--moa-radius-card);
  background: var(--moa-color-surface-container-low);
  color: var(--moa-color-on-surface);
}
.moa-stat-icon {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: var(--moa-notification-icon-circle);
  height: var(--moa-notification-icon-circle);
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
}
.moa-stat.is-success .moa-stat-icon {
  background: var(--moa-color-success-container);
  color: var(--moa-color-on-success-container);
}
.moa-stat.is-warning .moa-stat-icon {
  background: var(--moa-color-warning-container);
  color: var(--moa-color-on-warning-container);
}
.moa-stat.is-error .moa-stat-icon {
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
}
.moa-stat.is-tertiary .moa-stat-icon {
  background: var(--moa-color-tertiary-container);
  color: var(--moa-color-on-tertiary-container);
}
.moa-stat-text { min-width: 0; }
.moa-stat-label {
  margin: 0;
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-medium);
  color: var(--moa-color-on-surface-variant);
}
.moa-stat-value {
  margin: var(--moa-space-1) 0;
  font-size: var(--moa-type-headline-small);
  line-height: var(--moa-type-headline-small-line);
  font-weight: var(--moa-weight-semibold);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.moa-stat-sub {
  margin: 0;
  font-size: var(--moa-type-body-small);
  line-height: var(--moa-type-body-small-line);
  color: var(--moa-color-on-surface-variant);
  overflow-wrap: anywhere;
}
</style>
