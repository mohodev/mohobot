<script setup lang="ts">
import { computed } from 'vue';
import Icon from './Icon.vue';
import IconButton from './IconButton.vue';
import type { IconName } from './icons';

// Inline banner (notification-card language, SystemUI §3): tonal container
// surface + leading icon; optional title, #actions trailing slot.
// `tone`, `kind` and `variant` are aliases (page packages used both spellings).
const props = withDefaults(
  defineProps<{
    tone?: 'info' | 'success' | 'warning' | 'error';
    kind?: 'info' | 'success' | 'warning' | 'error';
    variant?: 'info' | 'success' | 'warning' | 'error';
    title?: string;
    icon?: IconName;
    closable?: boolean;
    closeLabel?: string;
  }>(),
  { closeLabel: 'close' },
);
defineEmits<{ close: [] }>();

const effectiveTone = computed(() => props.tone ?? props.kind ?? props.variant ?? 'info');
const TONE_ICONS: Record<string, IconName> = {
  info: 'info',
  success: 'check',
  warning: 'alert',
  error: 'alert',
};
</script>

<template>
  <div class="moa-alert" :class="`is-${effectiveTone}`" role="alert">
    <Icon :name="icon ?? TONE_ICONS[effectiveTone]" :size="20" class="moa-alert-icon" />
    <div class="moa-alert-body">
      <div v-if="title" class="moa-alert-title">{{ title }}</div>
      <div class="moa-alert-text"><slot /></div>
    </div>
    <div v-if="$slots.actions" class="moa-alert-actions">
      <slot name="actions" />
    </div>
    <IconButton
      v-if="closable"
      icon="x"
      size="sm"
      :label="closeLabel"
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
.moa-alert-icon { flex-shrink: 0; margin-top: 1px; }
.moa-alert-body { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.moa-alert-title { font-weight: var(--moa-weight-semibold); }
.moa-alert-actions {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  flex-shrink: 0;
}
</style>
