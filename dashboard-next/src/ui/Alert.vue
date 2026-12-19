<script setup lang="ts">
import Icon from './Icon.vue';
import IconButton from './IconButton.vue';
import type { IconName } from './icons';

// Inline notice banner (notification-card language: tonal container
// surface, 16px radius in dense areas, no shadow). kind picks the
// container/on-container pair; closable emits close.
const props = withDefaults(
  defineProps<{
    kind?: 'info' | 'success' | 'warning' | 'error';
    title?: string;
    icon?: IconName;
    closable?: boolean;
    closeLabel?: string;
  }>(),
  { kind: 'info', closeLabel: 'close' },
);
defineEmits<{ close: [] }>();

const DEFAULT_ICONS: Record<string, IconName> = {
  info: 'info',
  success: 'check',
  warning: 'alert',
  error: 'alert',
};
</script>

<template>
  <div class="moa-alert" :class="`is-${props.kind}`" role="status">
    <Icon :name="props.icon ?? DEFAULT_ICONS[props.kind]" :size="20" class="moa-alert-icon" />
    <div class="moa-alert-body">
      <div v-if="props.title" class="moa-alert-title">{{ props.title }}</div>
      <div class="moa-alert-text"><slot /></div>
    </div>
    <IconButton
      v-if="props.closable"
      icon="x"
      :label="props.closeLabel"
      size="sm"
      @click="$emit('close')"
    />
  </div>
</template>

<style scoped>
.moa-alert {
  display: flex;
  align-items: flex-start;
  gap: var(--moa-space-3);
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-card);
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
.moa-alert-icon { flex: none; margin-top: 1px; }
.moa-alert-body { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.moa-alert-title { font-weight: var(--moa-weight-semibold); }
</style>
