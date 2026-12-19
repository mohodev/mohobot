<script setup lang="ts">
import Icon from './Icon.vue';
import type { IconName } from './icons';

withDefaults(
  defineProps<{
    variant?: 'assist' | 'filter' | 'input' | 'suggestion';
    icon?: IconName;
    selected?: boolean;
    disabled?: boolean;
    closable?: boolean;
    /** Status tint (container surface); overrides the selected tint. */
    tone?: 'neutral' | 'primary' | 'success' | 'warning' | 'error';
  }>(),
  { variant: 'assist' },
);
defineEmits<{ close: [] }>();
</script>

<template>
  <span
    class="moa-chip"
    :class="[
      `is-${variant}`,
      tone && tone !== 'neutral' ? `tone-${tone}` : '',
      { 'is-selected': selected && (!tone || tone === 'neutral'), 'is-disabled': disabled },
    ]"
    :aria-pressed="variant === 'filter' ? !!selected : undefined"
  >
    <Icon v-if="selected && variant === 'filter'" name="check" :size="16" />
    <Icon v-else-if="icon" :name="icon" :size="16" />
    <span class="moa-chip-label"><slot /></span>
    <button
      v-if="closable"
      class="moa-chip-close"
      type="button"
      aria-label="close"
      :disabled="disabled"
      @click.stop="$emit('close')"
    >
      <Icon name="x" :size="14" />
    </button>
  </span>
</template>

<style scoped>
.moa-chip {
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
  gap: var(--moa-space-2);
  min-height: 32px;
  padding: 0 var(--moa-space-3);
  border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-sm);
  background: transparent;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-medium);
  white-space: nowrap;
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-chip.is-selected {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  border-color: transparent;
}
.moa-chip.tone-primary {
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
  border-color: transparent;
}
.moa-chip.tone-success {
  background: var(--moa-color-success-container);
  color: var(--moa-color-on-success-container);
  border-color: transparent;
}
.moa-chip.tone-warning {
  background: var(--moa-color-warning-container);
  color: var(--moa-color-on-warning-container);
  border-color: transparent;
}
.moa-chip.tone-error {
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
  border-color: transparent;
}
.moa-chip.is-disabled { opacity: var(--moa-disabled-opacity); }
.moa-chip-close {
  display: inline-flex;
  border: 0; background: transparent; padding: 2px;
  border-radius: var(--moa-radius-full);
  cursor: pointer; color: inherit;
}
</style>
