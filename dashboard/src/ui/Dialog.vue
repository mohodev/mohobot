<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue';
import IconButton from './IconButton.vue';

// M3 basic dialog (m3.material.io/components/dialogs/specs): 28dp radius,
// surface-container-high, 24dp padding, headline-small / body-medium,
// width 280-560dp for basic dialogs (callers may exceed it for complex
// form dialogs), scrim 32% (material-components-android Dialog.md:
// backgroundDimAmount 32%, background insets 24dp sides / 80dp top-bottom).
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
              class="moa-dialog-close"
              icon="x"
              label="close"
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
  /* Window insets: 24dp sides; top/bottom up to the 80dp alert-dialog
     inset, shrinking on short (landscape Pad) viewports. */
  padding: clamp(var(--moa-space-6), 10dvh, 80px) var(--moa-space-6);
  /* M3 dialog scrim is the scrim role at 32%, not the 50% biometric dim
     behind --moa-scrim-bg. */
  background: color-mix(in srgb, var(--moa-color-scrim) 32%, transparent);
}
.moa-dialog {
  display: flex; flex-direction: column;
  width: 100%;
  /* Basic-dialog width floor 280dp; the 560dp ceiling is the caller's
     width prop (default 480) so complex form dialogs can stay wider. */
  min-width: min(280px, 100%);
  max-height: 100%;
  overflow: hidden;
  border-radius: var(--moa-radius-dialog); /* extra-large, 28px */
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface);
  box-shadow: var(--moa-shadow-dialog); /* level-3 elevation */
  padding: var(--moa-space-6); /* 24px all round */
}
.moa-dialog-header {
  display: flex; align-items: flex-start; gap: var(--moa-space-3);
  margin-bottom: var(--moa-space-4); /* title -> body 16px */
}
.moa-dialog-title {
  flex: 1; min-width: 0;
  /* Headline small (24/32) on on-surface, not title-large. */
  font-size: var(--moa-type-headline-small);
  line-height: var(--moa-type-headline-small-line);
  font-weight: var(--moa-weight-regular);
  color: var(--moa-color-on-surface);
  overflow-wrap: anywhere;
}
/* 40px icon button optically aligned to the 24px padding edge and
   centred on the headline's first 32px line. */
.moa-dialog-close { flex: none; margin: -4px -8px 0 0; }
.moa-dialog-body {
  overflow-y: auto; min-height: 0;
  overscroll-behavior: contain;
  /* Body medium (14/20) on on-surface-variant. */
  font-size: var(--moa-type-body-medium);
  line-height: var(--moa-type-body-medium-line);
  color: var(--moa-color-on-surface-variant);
}
.moa-dialog-actions {
  display: flex; flex-wrap: wrap; align-items: center;
  justify-content: flex-end; /* trailing-aligned, confirm at the edge */
  gap: var(--moa-space-2); /* 8px between buttons */
  margin-top: var(--moa-space-6); /* body -> actions 24px */
}
/* Pad touch target for the action row (48px), buttons stay 40px elsewhere. */
.moa-dialog-actions :deep(.moa-btn) { min-height: var(--moa-touch-target); }
/* Compact widths: stack actions, confirming action above dismissive. */
@media (max-width: 400px) {
  .moa-dialog-actions {
    flex-direction: column-reverse; align-items: flex-end; flex-wrap: nowrap;
  }
}
/* Enter medium4 (400ms) emphasized-decelerate, exit short4 (200ms)
   emphasized-accelerate; fade + gentle scale (kept subtle so wide form
   dialogs do not lurch). */
.moa-dialog-enter-active { transition: opacity var(--moa-duration-medium4) var(--moa-ease-emphasized-decelerate); }
.moa-dialog-leave-active { transition: opacity var(--moa-duration-short4) var(--moa-ease-emphasized-accelerate); }
.moa-dialog-enter-from, .moa-dialog-leave-to { opacity: 0; }
.moa-dialog-enter-active .moa-dialog {
  transition: transform var(--moa-duration-medium4) var(--moa-ease-emphasized-decelerate);
}
.moa-dialog-leave-active .moa-dialog {
  transition: transform var(--moa-duration-short4) var(--moa-ease-emphasized-accelerate);
}
.moa-dialog-enter-from .moa-dialog { transform: translateY(8px) scale(0.96); }
.moa-dialog-leave-to .moa-dialog { transform: scale(0.98); }
@media (prefers-reduced-motion: reduce) {
  .moa-dialog-enter-active, .moa-dialog-leave-active,
  .moa-dialog-enter-active .moa-dialog, .moa-dialog-leave-active .moa-dialog {
    transition-duration: 1ms;
  }
  .moa-dialog-enter-from .moa-dialog, .moa-dialog-leave-to .moa-dialog {
    transform: none;
  }
}
</style>
