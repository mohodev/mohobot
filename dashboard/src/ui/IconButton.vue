<script setup lang="ts">
import Icon from './Icon.vue';
import type { IconName } from './icons';

withDefaults(
  defineProps<{
    icon: IconName;
    label: string;
    variant?: 'standard' | 'tonal' | 'filled' | 'outlined';
    size?: 'sm' | 'md' | 'lg';
    active?: boolean;
    disabled?: boolean;
  }>(),
  { variant: 'standard', size: 'md' },
);
</script>

<template>
  <button
    class="moa-icon-btn"
    :class="[`is-${variant}`, `is-${size}`, { 'is-active': active }]"
    type="button"
    :disabled="disabled"
    :aria-label="label"
    :title="label"
    :aria-pressed="active === undefined ? undefined : active"
  >
    <Icon :name="icon" :size="size === 'sm' ? 18 : 20" :filled="!!active" />
  </button>
</template>

<style scoped>
.moa-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px; height: 40px;
  border: 1px solid transparent;
  border-radius: var(--moa-radius-full);
  background: transparent;
  color: var(--moa-color-on-surface-variant);
  cursor: pointer;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-icon-btn.is-sm { width: 32px; height: 32px; }
.moa-icon-btn.is-lg { width: 48px; height: 48px; }
.moa-icon-btn:disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-icon-btn:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent);
  color: var(--moa-color-on-surface);
}
.moa-icon-btn.is-tonal { background: var(--moa-color-secondary-container); color: var(--moa-color-on-secondary-container); }
.moa-icon-btn.is-filled { background: var(--moa-color-primary); color: var(--moa-color-on-primary); }
.moa-icon-btn.is-outlined { border-color: var(--moa-color-outline-variant); }
.moa-icon-btn.is-active { background: var(--moa-color-secondary-container); color: var(--moa-color-on-secondary-container); }
</style>
