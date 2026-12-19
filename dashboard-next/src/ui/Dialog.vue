<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue';
import IconButton from './IconButton.vue';

// M3 dialog: 28px radius, surface-container-high, scrim 50% black.
const props = withDefaults(
  defineProps<{
    modelValue?: boolean;
    title?: string;
    width?: number | string;
    persistent?: boolean;
    hideClose?: boolean;
  }>(),
  { width: 480 },
);
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; close: [] }>();

function close() {
  if (props.persistent) return;
  emit('update:modelValue', false);
  emit('close');
}
function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') close();
}
watch(
  () => props.modelValue,
  (open) => {
    if (typeof document === 'undefined') return;
    if (open) {
      document.addEventListener('keydown', onKeydown);
      document.body.style.overflow = 'hidden';
    } else {
      document.removeEventListener('keydown', onKeydown);
      document.body.style.overflow = '';
    }
  },
);
onBeforeUnmount(() => {
  if (typeof document === 'undefined') return;
  document.removeEventListener('keydown', onKeydown);
  document.body.style.overflow = '';
});
</script>

<template>
  <Teleport to="body">
    <Transition name="moa-dialog">
      <div v-if="modelValue" class="moa-dialog-scrim" @click.self="close">
        <div
          class="moa-dialog"
          role="dialog"
          aria-modal="true"
          :aria-label="title"
          :style="{ maxWidth: typeof width === 'number' ? `${width}px` : width }"
        >
          <header v-if="title || $slots.header || !hideClose" class="moa-dialog-header">
            <div class="moa-dialog-title"><slot name="header">{{ title }}</slot></div>
            <IconButton
              v-if="!hideClose && !persistent"
              icon="x"
              label="close"
              size="sm"
              @click="close"
            />
          </header>
          <div class="moa-dialog-body"><slot /></div>
          <footer v-if="$slots.actions" class="moa-dialog-actions">
            <slot name="actions" />
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.moa-dialog-scrim {
  position: fixed; inset: 0; z-index: 1000;
  display: flex; align-items: center; justify-content: center;
  padding: var(--moa-space-4);
  background: var(--moa-scrim-bg);
}
.moa-dialog {
  display: flex; flex-direction: column;
  width: 100%;
  max-height: calc(100dvh - 32px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--moa-radius-dialog);
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface);
  box-shadow: var(--moa-shadow-dialog);
  padding: var(--moa-space-6);
}
.moa-dialog-header {
  display: flex; align-items: flex-start; gap: var(--moa-space-3);
  margin-bottom: var(--moa-space-4);
}
.moa-dialog-title {
  flex: 1;
  font-size: var(--moa-type-title-large);
  line-height: var(--moa-type-title-large-line);
  font-weight: var(--moa-weight-regular);
}
.moa-dialog-body {
  overflow-y: auto; min-height: 0;
  overflow-y: auto;
  min-height: 0;
  font-size: var(--moa-type-body-medium);
  line-height: var(--moa-type-body-medium-line);
  color: var(--moa-color-on-surface-variant);
}
.moa-dialog-actions {
  display: flex; justify-content: flex-end; gap: var(--moa-space-2);
  margin-top: var(--moa-space-6);
}
.moa-dialog-enter-active { transition: opacity var(--moa-duration-medium2) var(--moa-ease-emphasized-decelerate); }
.moa-dialog-leave-active { transition: opacity var(--moa-duration-short4) var(--moa-ease-emphasized-accelerate); }
.moa-dialog-enter-from, .moa-dialog-leave-to { opacity: 0; }
.moa-dialog-enter-active .moa-dialog {
  transition: transform var(--moa-duration-medium2) var(--moa-ease-emphasized-decelerate);
}
.moa-dialog-enter-from .moa-dialog { transform: translateY(16px) scale(0.98); }
</style>
