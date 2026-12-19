<script setup lang="ts">
import Icon from './Icon.vue';
import type { IconName } from './icons';

withDefaults(
  defineProps<{
    variant?: 'filled' | 'tonal' | 'outlined' | 'text' | 'danger';
    size?: 'sm' | 'md' | 'lg';
    icon?: IconName;
    loading?: boolean;
    disabled?: boolean;
    block?: boolean;
    type?: 'button' | 'submit' | 'reset';
  }>(),
  { variant: 'filled', size: 'md', type: 'button' },
);
</script>

<template>
  <button
    class="moa-btn"
    :class="[`is-${variant}`, `is-${size}`, { 'is-block': block }]"
    :type="type"
    :disabled="disabled || loading"
    :aria-busy="loading || undefined"
  >
    <span v-if="loading" class="moa-btn-spinner" aria-hidden="true" />
    <Icon v-else-if="icon" :name="icon" :size="18" />
    <span class="moa-btn-label"><slot /></span>
  </button>
</template>

<style scoped>
.moa-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--moa-space-2);
  border: 1px solid transparent;
  border-radius: var(--moa-radius-full);
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-medium);
  line-height: var(--moa-type-label-large-line);
  cursor: pointer;
  padding: 0 var(--moa-space-5);
  min-height: 40px;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard),
    opacity var(--moa-duration-short4) var(--moa-ease-standard);
  white-space: nowrap;
  user-select: none;
}
.moa-btn.is-sm { min-height: 32px; padding: 0 var(--moa-space-4); font-size: var(--moa-type-label-medium); }
.moa-btn.is-lg { min-height: 48px; padding: 0 var(--moa-space-6); }
.moa-btn.is-block { width: 100%; }
.moa-btn:disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-btn.is-filled { background: var(--moa-color-primary); color: var(--moa-color-on-primary); }
.moa-btn.is-filled:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-primary) 92%, var(--moa-color-on-primary));
}
.moa-btn.is-tonal { background: var(--moa-color-secondary-container); color: var(--moa-color-on-secondary-container); }
.moa-btn.is-tonal:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-secondary-container) 92%, var(--moa-color-on-secondary-container));
}
.moa-btn.is-outlined { background: transparent; color: var(--moa-color-primary); border-color: var(--moa-color-outline); }
.moa-btn.is-outlined:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-primary) 8%, transparent);
}
.moa-btn.is-text { background: transparent; color: var(--moa-color-primary); padding: 0 var(--moa-space-3); }
.moa-btn.is-text:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-primary) 8%, transparent);
}
.moa-btn.is-danger { background: var(--moa-color-error); color: var(--moa-color-on-error); }
.moa-btn.is-danger:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-error) 92%, var(--moa-color-on-error));
}
.moa-btn-spinner {
  width: 16px; height: 16px; flex: none;
  border-radius: 50%;
  border: 2px solid currentColor;
  border-top-color: transparent;
  animation: moa-spin 0.8s linear infinite;
}
@keyframes moa-spin { to { transform: rotate(360deg); } }
</style>
