<script setup lang="ts">
import Icon from './Icon.vue';
import type { IconName } from './icons';

// Inline notice banner (notification-card surface, tonal container colors).
const props = withDefaults(
  defineProps<{
    kind?: 'info' | 'success' | 'warning' | 'error';
    icon?: IconName;
  }>(),
  { kind: 'info' },
);
const defaultIcons: Record<string, IconName> = {
  info: 'info',
  success: 'check',
  warning: 'alert',
  error: 'alert',
};
</script>

<template>
  <div class="moa-alert" :class="`is-${props.kind}`" role="status">
    <Icon :name="props.icon ?? defaultIcons[props.kind]" :size="18" class="moa-alert-icon" />
    <div class="moa-alert-body"><slot /></div>
    <div v-if="$slots.actions" class="moa-alert-actions"><slot name="actions" /></div>
  </div>
</template>

<style scoped>
.moa-alert {
  display: flex;
  align-items: flex-start;
  gap: var(--moa-space-3);
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-md);
  font-size: var(--moa-type-body-medium);
  line-height: var(--moa-type-body-medium-line);
}
.moa-alert.is-info {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.moa-alert.is-success {
  background: var(--moa-color-success-container);
  color: var(--moa-color-on-success-container);
}
.moa-alert.is-warning {
  background: var(--moa-color-warning-container);
  color: var(--moa-color-on-warning-container);
}
.moa-alert.is-error {
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
}
.moa-alert-icon { flex: none; margin-top: 2px; }
.moa-alert-body { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.moa-alert-actions { flex: none; display: flex; gap: var(--moa-space-2); }
</style>
