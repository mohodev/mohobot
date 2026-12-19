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
  <div class="moa-alert" :class="`is-${effectiveTone}`" :role="effectiveTone === 'error' ? 'alert' : 'status'">
    <span class="moa-alert-icon" aria-hidden="true"><Icon :name="icon ?? TONE_ICONS[effectiveTone]" :size="24" /></span>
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
/* Settings inline banner / notification-card language: tonal container
   surface, 20px (large-increased) corners, leading icon in a tinted disc. */
.moa-alert {
  display: flex;
  align-items: flex-start;
  gap: var(--moa-space-3);
  padding: var(--moa-space-4);
  border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
  border-radius: var(--moa-radius-lg-increased);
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
.moa-alert-icon {
  display: flex; align-items: center; justify-content: center;
  width: 40px; height: 40px; flex-shrink: 0;
  margin: -4px 0 -4px -4px;
  border-radius: var(--moa-radius-full);
  background: color-mix(in srgb, currentColor 12%, transparent);
}
.moa-alert-body { flex: 1; min-width: 0; overflow-wrap: anywhere; align-self: center; }
.moa-alert-title {
  font-size: var(--moa-type-title-small);
  line-height: var(--moa-type-title-small-line);
  font-weight: var(--moa-weight-semibold);
  margin-bottom: 2px;
}
.moa-alert-actions {
  display: flex;
  align-items: center;
  align-self: center;
  gap: var(--moa-space-2);
  flex-shrink: 0;
}
</style>
