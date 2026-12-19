<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import IconButton from './IconButton.vue';
import { useSheetDrag } from './ripple';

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

const sheet = ref<HTMLElement | null>(null);
// 窄屏（<600，M3 compact）对话框呈 modal bottom sheet 形态：顶部
// drag handle 下滑关闭（阈值+速度，见 ripple.ts useSheetDrag）。
// persistent 对话框手势禁用、宽屏居中形态不响应，防误关；
// scrim 点击关闭与 Escape 行为不变。
const sheetDrag = useSheetDrag({
  sheet,
  enabled: () =>
    !props.persistent &&
    typeof window !== 'undefined' &&
    window.matchMedia('(max-width: 599px)').matches,
  onDismiss: () => close(),
});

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
      <div
        v-if="modelValue"
        class="moa-dialog-scrim"
        :style="
          sheetDrag.active.value
            ? { '--moa-sheet-scrim-ratio': sheetDrag.scrimRatio.value }
            : undefined
        "
        @click.self="close"
      >
        <div
          ref="sheet"
          class="moa-dialog"
          role="dialog"
          aria-modal="true"
          :aria-label="title"
          :style="{
            maxWidth: typeof width === 'number' ? `${width}px` : width,
            ...sheetDrag.sheetStyle.value,
          }"
        >
          <!-- 窄屏 sheet 的 drag handle（32×4，48 高触控区）；宽屏不显示 -->
          <div
            class="moa-dialog-handle"
            aria-hidden="true"
            @pointerdown="sheetDrag.handlers.onPointerdown"
            @pointermove="sheetDrag.handlers.onPointermove"
            @pointerup="sheetDrag.handlers.onPointerup"
            @pointercancel="sheetDrag.handlers.onPointercancel"
          >
            <span />
          </div>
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
  background: color-mix(
    in srgb,
    var(--moa-color-scrim) calc(32% * var(--moa-sheet-scrim-ratio, 1)),
    transparent
  );
}
.moa-dialog-handle { display: none; }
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
/* ---- 窄屏（M3 compact <600）：modal bottom sheet 形态 ----
   贴底全宽（最大 640，M3 bottom sheet 上限）、顶部 extra-large 28
   圆角、底部贴边方角 + safe-area；入场自底边滑入、退场滑出，
   与 Menu 的 sheet 形态一致。persistent 亦同形但无下滑手势。 */
@media (max-width: 599px) {
  .moa-dialog-scrim {
    align-items: flex-end;
    padding: 0;
  }
  .moa-dialog {
    max-width: 640px !important; /* 压过 width prop 的内联 maxWidth */
    max-height: calc(100dvh - 72px);
    padding-top: 0;
    padding-bottom: calc(var(--moa-space-6) + env(safe-area-inset-bottom, 0px));
    border-radius: var(--moa-radius-dialog) var(--moa-radius-dialog) 0 0;
  }
  .moa-dialog-handle {
    display: flex; align-items: center; justify-content: center;
    height: var(--moa-touch-target); flex: none;
    margin-inline: calc(-1 * var(--moa-space-6));
    touch-action: none; cursor: grab; user-select: none;
    -webkit-tap-highlight-color: transparent;
  }
  .moa-dialog-handle:active { cursor: grabbing; }
  .moa-dialog-handle span {
    width: 32px; height: 4px; border-radius: var(--moa-radius-full);
    background: color-mix(in srgb, var(--moa-color-on-surface-variant) 40%, transparent);
  }
  .moa-dialog-enter-from .moa-dialog { transform: translateY(100%); }
  .moa-dialog-leave-to .moa-dialog { transform: translateY(100%); }
}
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
