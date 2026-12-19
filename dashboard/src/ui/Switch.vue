<script setup lang="ts">
import { computed, ref } from 'vue';
import Icon from './Icon.vue';

// M3 switch (m3.material.io/components/switch/specs): 52x32 track, 2dp outline,
// handle 16 (off) -> 24 (on) -> 28 (pressed), 40dp state layer, 48dp target,
// 16dp icon. Handle centers sit 16dp / 36dp from the track's inline start.
// hideLabel: label 只作 aria-label（表格行内开关，行首已有名称时用）。
const props = withDefaults(
  defineProps<{
    modelValue?: boolean;
    label?: string;
    /** Keep label as aria-label only (row already shows the text). */
    hideLabel?: boolean;
    disabled?: boolean;
  }>(),
  {},
);
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();

/*
 * 手势跟手（M3 switch 拖拽行为）：handle 中心行程 16→36dp（20dp）。
 * pointerdown 后移动超过 4dp 进入拖拽，handle 跟随指针（pointer
 * capture，touch-action: pan-y 不抢纵向滚动）；释放按位置过半或
 * 甩动速度（>0.3px/ms）吸附到 on/off，吸附动画走既有 short4
 * transition。未拖拽的点按仍走 click 切换，键盘 Space/Enter 不变；
 * 拖拽后的 click 被吞掉防二次切换。aria-checked 只在释放定值后
 * 变化，拖拽中仅视觉预览（轨道色/handle 图标随过半预览）。
 */
const dragFrac = ref<number | null>(null);
const previewOn = computed(() =>
  dragFrac.value === null ? !!props.modelValue : dragFrac.value > 0.5,
);
let dragPointer: number | null = null;
let dragStartX = 0;
let dragStartFrac = 0;
let dragMoved = false;
let dragSamples: { x: number; t: number }[] = [];
let suppressClickUntil = 0;

function isRtl(el: HTMLElement): boolean {
  return el.closest('[dir="rtl"]') != null;
}
function onPointerdown(event: PointerEvent) {
  if (props.disabled || event.button !== 0 || dragPointer !== null) return;
  dragPointer = event.pointerId;
  dragStartX = event.clientX;
  dragStartFrac = props.modelValue ? 1 : 0;
  dragMoved = false;
  dragSamples = [{ x: event.clientX, t: performance.now() }];
  (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
}
function onPointermove(event: PointerEvent) {
  if (event.pointerId !== dragPointer) return;
  const dx = (event.clientX - dragStartX) * (isRtl(event.currentTarget as HTMLElement) ? -1 : 1);
  if (!dragMoved && Math.abs(dx) < 4) return;
  dragMoved = true;
  dragFrac.value = Math.min(1, Math.max(0, dragStartFrac + dx / 20));
  const now = performance.now();
  dragSamples.push({ x: event.clientX, t: now });
  dragSamples = dragSamples.filter((s) => now - s.t <= 120);
}
function endDrag(event: PointerEvent, cancelled: boolean) {
  if (event.pointerId !== dragPointer) return;
  dragPointer = null;
  if (!dragMoved || dragFrac.value === null) {
    dragFrac.value = null;
    return; // 点按：交给 click 切换
  }
  let velocity = 0;
  if (dragSamples.length >= 2) {
    const first = dragSamples[0];
    const last = dragSamples[dragSamples.length - 1];
    if (last.t > first.t) {
      velocity =
        ((last.x - first.x) / (last.t - first.t)) *
        (isRtl(event.currentTarget as HTMLElement) ? -1 : 1);
    }
  }
  const target = cancelled
    ? !!props.modelValue
    : velocity > 0.3
      ? true
      : velocity < -0.3
        ? false
        : dragFrac.value > 0.5;
  dragFrac.value = null; // 释放吸附：transition 把 handle 送到定值位置
  suppressClickUntil = performance.now() + 350;
  if (!cancelled && target !== !!props.modelValue) emit('update:modelValue', target);
}
function onClick() {
  if (performance.now() < suppressClickUntil) return;
  emit('update:modelValue', !props.modelValue);
}
</script>

<template>
  <label class="moa-switch" :class="{ 'is-disabled': disabled }">
    <button
      class="moa-switch-track"
      :class="{ 'is-on': previewOn, 'is-dragging': dragFrac !== null }"
      :style="
        dragFrac !== null ? { '--moa-switch-drag-x': `${dragFrac * 20}px` } : undefined
      "
      type="button"
      role="switch"
      :aria-checked="!!modelValue"
      :aria-label="label"
      :disabled="disabled"
      @click="onClick"
      @pointerdown="onPointerdown"
      @pointermove="onPointermove"
      @pointerup="endDrag($event, false)"
      @pointercancel="endDrag($event, true)"
    >
      <span class="moa-switch-thumb">
        <Icon v-if="previewOn" name="check" :size="16" />
      </span>
    </button>
    <span v-if="!hideLabel && (label || $slots.default)" class="moa-switch-label">
      <slot>{{ label }}</slot>
    </span>
  </label>
</template>

<style scoped>
.moa-switch {
  display: inline-flex; align-items: center; gap: var(--moa-space-3);
  /* 整行（轨道+标签）为一个 ≥48dp 高的触控目标 */
  min-height: var(--moa-touch-target);
  cursor: pointer; user-select: none;
  -webkit-tap-highlight-color: transparent;
}
.moa-switch.is-disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-switch-track {
  position: relative; flex: none;
  /* M3: track 52x32dp, outline 2dp, corner-full. Border-box keeps the
     outer size exact whether the outline is painted or transparent. */
  width: 52px; height: 32px;
  border: 2px solid var(--moa-color-outline);
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-surface-container-highest);
  cursor: inherit;
  padding: 0; margin: 0;
  appearance: none;
  /* 横向拖拽跟手，纵向滚动不抢 */
  touch-action: pan-y;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    border-color var(--moa-duration-short4) var(--moa-ease-standard);
}
/* M3 target is 48dp tall; the track stays 32dp, hit area grows 8dp a side. */
.moa-switch-track::after {
  content: ''; position: absolute; inset: -8px 0;
}
.moa-switch-track.is-on {
  background: var(--moa-color-primary);
  /* Selected track has no outline (Compose checkedBorderColor = Transparent);
     transparent rather than none so the geometry never shifts. */
  border-color: transparent;
}
.moa-switch-thumb {
  /* Off: 16dp handle centered 16dp from the inline start. Absolute offsets
     resolve inside the 2dp border, hence 16 - 8 - 2 = 6px. */
  position: absolute; top: 50%; inset-inline-start: 6px;
  width: 16px; height: 16px;
  transform: translateY(-50%);
  border-radius: 50%;
  background: var(--moa-color-outline);
  color: var(--moa-color-on-primary-container);
  display: flex; align-items: center; justify-content: center;
  transition:
    inset-inline-start var(--moa-duration-short4) var(--moa-ease-standard),
    width var(--moa-duration-short4) var(--moa-ease-standard),
    height var(--moa-duration-short4) var(--moa-ease-standard),
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard);
  /* State layer (below) as a shadow ring: painted behind the handle fill,
     unlike a pseudo-element, which would tint the handle itself. */
  box-shadow: 0 0 0 12px transparent;
}
.moa-switch-track.is-on .moa-switch-thumb {
  /* On: 24dp handle centered 36dp from the inline start: 36 - 12 - 2 = 22px. */
  inset-inline-start: 22px;
  width: 24px; height: 24px;
  background: var(--moa-color-on-primary);
  color: var(--moa-color-on-primary-container);
  box-shadow: 0 0 0 8px transparent;
}
/* Hover / focus / pressed recolor the handle (SwitchTokens hover handle
   colors): off outline -> on-surface-variant, on on-primary -> primary-container. */
.moa-switch-track:not(:disabled):focus-visible .moa-switch-thumb,
.moa-switch-track:not(:disabled):active .moa-switch-thumb {
  background: var(--moa-color-on-surface-variant);
}
.moa-switch-track.is-on:not(:disabled):focus-visible .moa-switch-thumb,
.moa-switch-track.is-on:not(:disabled):active .moa-switch-thumb {
  background: var(--moa-color-primary-container);
}
/* M3 state layer: 40dp circle centered on the handle, so the ring spread is
   (40 - handle) / 2. Off uses on-surface, on uses primary; opacity comes
   from the state tokens (hover .08, focus/pressed .10). */
@media (hover: hover) {
  /* Hover recolor lives here too so a tap on touch cannot stick it on. */
  .moa-switch-track:not(:disabled):hover .moa-switch-thumb {
    background: var(--moa-color-on-surface-variant);
  }
  .moa-switch-track.is-on:not(:disabled):hover .moa-switch-thumb {
    background: var(--moa-color-primary-container);
  }
  .moa-switch-track:not(:disabled):hover .moa-switch-thumb {
    box-shadow: 0 0 0 12px color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-hover) * 100%), transparent);
  }
  .moa-switch-track.is-on:not(:disabled):hover .moa-switch-thumb {
    box-shadow: 0 0 0 8px color-mix(in srgb, var(--moa-color-primary) calc(var(--moa-state-hover) * 100%), transparent);
  }
}
.moa-switch-track:not(:disabled):focus-visible .moa-switch-thumb {
  box-shadow: 0 0 0 12px color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-focus) * 100%), transparent);
}
.moa-switch-track.is-on:not(:disabled):focus-visible .moa-switch-thumb {
  box-shadow: 0 0 0 8px color-mix(in srgb, var(--moa-color-primary) calc(var(--moa-state-focus) * 100%), transparent);
}
/* Pressed handle grows to 28dp around the same center (16dp / 36dp). */
.moa-switch-track:not(:disabled):active .moa-switch-thumb {
  inset-inline-start: 0;
  width: 28px; height: 28px;
  box-shadow: 0 0 0 6px color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-pressed) * 100%), transparent);
}
.moa-switch-track.is-on:not(:disabled):active .moa-switch-thumb {
  inset-inline-start: 20px;
  box-shadow: 0 0 0 6px color-mix(in srgb, var(--moa-color-primary) calc(var(--moa-state-pressed) * 100%), transparent);
}
/* 拖拽跟手：pressed 28dp handle 中心 = 16 + 20*frac，故
   inset-inline-start = 20*frac（--moa-switch-drag-x）；跟手期间
   inset 不走 transition，释放后恢复 short4 吸附动画。 */
.moa-switch-track.is-dragging:not(:disabled):active .moa-switch-thumb {
  inset-inline-start: var(--moa-switch-drag-x, 0px);
}
.moa-switch-track.is-dragging .moa-switch-thumb {
  transition:
    width var(--moa-duration-short4) var(--moa-ease-standard),
    height var(--moa-duration-short4) var(--moa-ease-standard),
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard);
}
@media (prefers-reduced-motion: reduce) {
  .moa-switch-track, .moa-switch-thumb { transition: none; }
}
.moa-switch-label {
  font-size: var(--moa-type-body-large);
  color: var(--moa-color-on-surface);
}
</style>
