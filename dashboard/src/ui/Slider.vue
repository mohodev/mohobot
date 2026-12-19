<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';

// M3 Expressive slider (XS default size, as in AOSP Settings volume rows)
// on a native range input (keyboard accessible). Spec parameters:
// - track height 16, outer corner 8 (= trackHeight/2), inner corner 2,
//   handle 4 wide x 44 high, thumb-track gap 6, stop indicator 4,
//   value-indicator container 48x44 (m3.material.io/components/sliders/specs;
//   material-components-android Slider.md defaults).
// - handle compresses 4 -> 2 while pressed (M3 Expressive handle behavior).
// - active track / handle: primary; inactive track: secondary-container;
//   stop on active: on-primary, on inactive: on-secondary-container;
//   value indicator: inverse-surface / inverse-on-surface (M3 slider tokens).
// The track is drawn with two segments so the 6px gap and 2px inner
// corners around the handle are exact; the native input on top only
// renders the handle and keeps native drag/keyboard behavior.
const props = withDefaults(
  defineProps<{
    modelValue?: number;
    min?: number;
    max?: number;
    step?: number;
    disabled?: boolean;
    label?: string;
  }>(),
  { modelValue: 0, min: 0, max: 100, step: 1 },
);
const emit = defineEmits<{ 'update:modelValue': [value: number] }>();

const modelFrac = computed(() => {
  const span = props.max - props.min;
  if (span <= 0) return 0;
  return Math.max(0, Math.min(1, (props.modelValue - props.min) / span));
});

/*
 * 手势（M3 slider 交互）：拖拽 handle 跟随指针（pointer capture，
 * touch-action: pan-y）；点击轨道平滑跳变（220ms emphasized-
 * decelerate）而非瞬移；释放吸附到最近步进（150ms short3）。
 * 视觉位置走 displayFrac（可为步进间的小数），emit 始终是吸附后
 * 的步进值；键盘仍走原生 range input（方向键/Home/End/PageUp），
 * ARIA 由原生 input 承担。handle 改为自绘（原生 thumb 透明），
 * 否则原生 thumb 只能停在步进位置、无法跟手/平滑跳变。
 */
const displayFrac = ref<number | null>(null);
const dragging = ref(false);
const fillPercent = computed(() => (displayFrac.value ?? modelFrac.value) * 100);
let dragPointer: number | null = null;
let animFrame = 0;
let animating = false;

function clampFrac(frac: number): number {
  return Math.min(1, Math.max(0, frac));
}
function fracToValue(frac: number): number {
  const raw = props.min + clampFrac(frac) * (props.max - props.min);
  if (props.step <= 0) return raw;
  const snapped = props.min + Math.round((raw - props.min) / props.step) * props.step;
  const decimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(props.step))));
  return Math.min(props.max, Math.max(props.min, Number(snapped.toFixed(decimals))));
}
function valueToFrac(value: number): number {
  const span = props.max - props.min;
  return span <= 0 ? 0 : clampFrac((value - props.min) / span);
}
function emitFrac(frac: number) {
  const value = fracToValue(frac);
  if (value !== props.modelValue) emit('update:modelValue', value);
}
function reducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
function animateFrac(to: number, duration: number, done?: () => void) {
  cancelAnimationFrame(animFrame);
  animating = true;
  const from = displayFrac.value ?? modelFrac.value;
  if (reducedMotion() || duration <= 0 || from === to) {
    displayFrac.value = to;
    emitFrac(to);
    animating = false;
    done?.();
    return;
  }
  const startedAt = performance.now();
  const tick = (now: number) => {
    const t = Math.min(1, (now - startedAt) / duration);
    // emphasized-decelerate cubic-bezier(0.05, 0.7, 0.1, 1) 的近似求值
    const eased = 1 - Math.pow(1 - t, 3);
    displayFrac.value = from + (to - from) * eased;
    emitFrac(displayFrac.value);
    if (t < 1) animFrame = requestAnimationFrame(tick);
    else {
      animating = false;
      done?.();
    }
  };
  animFrame = requestAnimationFrame(tick);
}
function pointerFrac(event: PointerEvent): number {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  // handle 中心行程内缩 2px（handle 半宽），与轨道绘制一致
  return clampFrac((event.clientX - rect.left - 2) / Math.max(1, rect.width - 4));
}
function onPointerdown(event: PointerEvent) {
  if (props.disabled || event.button !== 0 || dragPointer !== null) return;
  event.preventDefault(); // 接管原生拖拽/跳变，改走跟手+平滑动画
  const input = event.currentTarget as HTMLInputElement;
  input.focus({ preventScroll: true });
  input.setPointerCapture?.(event.pointerId);
  dragPointer = event.pointerId;
  dragging.value = true;
  const target = pointerFrac(event);
  const current = displayFrac.value ?? modelFrac.value;
  const rect = input.getBoundingClientRect();
  const nearHandle = Math.abs(target - current) * Math.max(1, rect.width - 4) <= 24;
  if (nearHandle) {
    cancelAnimationFrame(animFrame);
    displayFrac.value = target;
    emitFrac(target);
  } else {
    // 点击轨道：平滑跳变到落点，途中移动则转为跟手拖拽
    animateFrac(valueToFrac(fracToValue(target)), 220);
  }
}
function onPointermove(event: PointerEvent) {
  if (event.pointerId !== dragPointer) return;
  cancelAnimationFrame(animFrame);
  animating = false;
  displayFrac.value = pointerFrac(event);
  emitFrac(displayFrac.value);
}
function endDrag(event: PointerEvent) {
  if (event.pointerId !== dragPointer) return;
  dragPointer = null;
  dragging.value = false;
  // 释放吸附到最近步进，吸附完交还 model 驱动
  const target = valueToFrac(fracToValue(displayFrac.value ?? modelFrac.value));
  animateFrac(target, 150, () => {
    if (dragPointer === null) displayFrac.value = null;
  });
}
watch(
  () => props.modelValue,
  () => {
    if (dragPointer === null && !dragging.value && !animating) displayFrac.value = null;
  },
);
onBeforeUnmount(() => cancelAnimationFrame(animFrame));

// Discrete stop indicators: only when the step grid is coarse enough to
// read as stops (continuous sliders keep just the end stop, per spec).
const stops = computed<number[]>(() => {
  const span = props.max - props.min;
  if (span <= 0 || props.step <= 0) return [];
  const count = Math.round(span / props.step);
  if (count < 2 || count > 24 || Math.abs(count * props.step - span) > 1e-9) return [];
  return Array.from({ length: count + 1 }, (_, i) => (i / count) * 100);
});

const displayValue = computed(() => {
  const decimals = props.step >= 1 ? 0 : Math.min(2, Math.ceil(-Math.log10(props.step)));
  return props.modelValue.toFixed(decimals);
});

function onInput(event: Event) {
  // 键盘步进：取消进行中的跳变/吸附动画，视觉交还 model
  cancelAnimationFrame(animFrame);
  animating = false;
  if (dragPointer === null) displayFrac.value = null;
  emit('update:modelValue', Number((event.target as HTMLInputElement).value));
}
</script>

<template>
  <div
    class="moa-slider"
    :class="{ 'is-disabled': props.disabled, 'is-dragging': dragging }"
    :style="{ '--moa-slider-frac': fillPercent / 100 }"
  >
    <div class="moa-slider-track" aria-hidden="true">
      <div class="moa-slider-track-active" />
      <div class="moa-slider-track-inactive" />
      <span
        v-for="stop in stops"
        :key="stop"
        class="moa-slider-stop"
        :class="{ 'is-active': stop <= fillPercent }"
        :style="{ '--moa-slider-stop': stop / 100 }"
      />
      <span v-if="!stops.length" class="moa-slider-stop moa-slider-stop-end" />
    </div>
    <span class="moa-slider-value" aria-hidden="true">{{ displayValue }}</span>
    <input
      class="moa-slider-input"
      type="range"
      :value="props.modelValue"
      :min="props.min"
      :max="props.max"
      :step="props.step"
      :disabled="props.disabled"
      :aria-label="props.label"
      @input="onInput"
      @pointerdown="onPointerdown"
      @pointermove="onPointermove"
      @pointerup="endDrag"
      @pointercancel="endDrag"
    />
    <span class="moa-slider-handle" aria-hidden="true" />
  </div>
</template>

<style scoped>
.moa-slider {
  position: relative;
  flex: 1;
  min-width: min(var(--moa-touch-target), 100%);
  height: var(--moa-touch-target); /* 48 touch target; handle is 44 */
}
.moa-slider.is-disabled { opacity: var(--moa-disabled-opacity); }

/* Track: 16 high, vertically centered; segments stop 8px (handle half
   2 + gap 6) short of the handle center on each side. */
.moa-slider-track {
  position: absolute;
  left: 0;
  right: 0;
  top: 50%;
  height: 16px;
  transform: translateY(-50%);
  pointer-events: none;
}
.moa-slider-track-active,
.moa-slider-track-inactive {
  position: absolute;
  top: 0;
  bottom: 0;
}
.moa-slider-track-active {
  left: 0;
  width: max(0px, calc(2px + (100% - 4px) * var(--moa-slider-frac, 0) - 8px));
  border-radius: 8px 2px 2px 8px;
  background: var(--moa-color-primary);
}
.moa-slider-track-inactive {
  left: calc(2px + (100% - 4px) * var(--moa-slider-frac, 0) + 8px);
  width: max(0px, calc(100% - 10px - (100% - 4px) * var(--moa-slider-frac, 0)));
  border-radius: 2px 8px 8px 2px;
  background: var(--moa-color-secondary-container);
}

/* Stop indicators: 4px dots centered on the track. Discrete stops sit
   on their step positions (inset by the handle half-width at the ends
   via the same travel the native thumb uses, approximated by clamping
   the dot center inside the track ends). */
.moa-slider-stop {
  position: absolute;
  top: 50%;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  left: calc(2px + (100% - 4px) * var(--moa-slider-stop, 0));
  transform: translate(-50%, -50%);
  background: var(--moa-color-on-secondary-container);
}
.moa-slider-stop.is-active { background: var(--moa-color-on-primary); }
.moa-slider-stop-end { left: calc(100% - 8px); }

/* Value indicator: 48x44 pill above the handle, shown only while
   interacting (hover / focus / press), per M3 guidelines. */
.moa-slider-value {
  position: absolute;
  bottom: calc(100% - 2px);
  left: clamp(24px, calc(2px + (100% - 4px) * var(--moa-slider-frac, 0)), calc(100% - 24px));
  z-index: 2;
  display: grid;
  place-items: center;
  min-width: 48px;
  height: 44px;
  padding: 0 var(--moa-space-2);
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-inverse-surface);
  color: var(--moa-color-inverse-on-surface);
  font-size: var(--moa-type-label-large);
  line-height: var(--moa-type-label-large-line);
  font-weight: var(--moa-weight-medium);
  pointer-events: none;
  opacity: 0;
  transform: translate(-50%, 4px) scale(0.9);
  transition:
    opacity var(--moa-duration-short3) var(--moa-ease-standard),
    transform var(--moa-duration-short3) var(--moa-ease-standard);
}
.moa-slider:hover .moa-slider-value,
.moa-slider:focus-within .moa-slider-value,
.moa-slider:active .moa-slider-value,
.moa-slider.is-dragging .moa-slider-value {
  opacity: 1;
  transform: translate(-50%, 0) scale(1);
}
.moa-slider.is-disabled .moa-slider-value { display: none; }

.moa-slider-input {
  -webkit-appearance: none;
  appearance: none;
  position: relative;
  z-index: 1;
  display: block;
  width: 100%;
  height: 100%;
  margin: 0;
  background: transparent;
  cursor: pointer;
  /* 横向拖拽跟手，纵向滚动不抢 */
  touch-action: pan-y;
  -webkit-tap-highlight-color: transparent;
}
.moa-slider-input:disabled { cursor: not-allowed; }
.moa-slider-input:focus-visible { outline: none; }

/* Handle: 4x44 pill, primary; compresses to 2 wide while pressed. */
.moa-slider-input::-webkit-slider-runnable-track {
  height: 16px;
  background: transparent;
}
.moa-slider-input::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 4px;
  height: 44px;
  margin-top: -14px; /* (16 - 44) / 2 */
  border: 0;
  background: transparent; /* 自绘 handle 见 .moa-slider-handle */
}
.moa-slider-input::-moz-range-track {
  height: 16px;
  background: transparent;
}
.moa-slider-input::-moz-range-progress { background: transparent; }
.moa-slider-input::-moz-range-thumb {
  width: 4px;
  height: 44px;
  border: 0;
  background: transparent; /* 自绘 handle 见 .moa-slider-handle */
}

/* 自绘 handle：4×44 pill、primary，中心行程与轨道绘制一致
   （2px + (100% - 4px) * frac）；pressed/拖拽压缩到 2 宽
   （M3 Expressive handle behavior），键盘聚焦环同原生 thumb 旧样式。 */
.moa-slider-handle {
  position: absolute;
  top: 50%;
  left: calc(2px + (100% - 4px) * var(--moa-slider-frac, 0));
  width: 4px;
  height: 44px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary);
  transform: translate(-50%, -50%);
  pointer-events: none;
  transition: transform var(--moa-duration-short3) var(--moa-ease-standard);
}
.moa-slider.is-dragging .moa-slider-handle,
.moa-slider:active .moa-slider-handle {
  transform: translate(-50%, -50%) scaleX(0.5);
}
.moa-slider-input:focus-visible ~ .moa-slider-handle {
  box-shadow: 0 0 0 2px var(--moa-color-surface), 0 0 0 4px var(--moa-color-primary);
}

@media (prefers-reduced-motion: reduce) {
  .moa-slider-value,
  .moa-slider-handle { transition: none; }
}
</style>
