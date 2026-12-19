<script setup lang="ts">
import { computed } from 'vue';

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

const fillPercent = computed(() => {
  const span = props.max - props.min;
  if (span <= 0) return 0;
  return Math.max(0, Math.min(100, ((props.modelValue - props.min) / span) * 100));
});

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
  emit('update:modelValue', Number((event.target as HTMLInputElement).value));
}
</script>

<template>
  <div
    class="moa-slider"
    :class="{ 'is-disabled': props.disabled }"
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
    />
  </div>
</template>

<style scoped>
.moa-slider {
  position: relative;
  flex: 1;
  min-width: 0;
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
.moa-slider:active .moa-slider-value {
  opacity: 1;
  transform: translate(-50%, 0) scale(1);
}
.moa-slider.is-disabled .moa-slider-value { display: none; }

.moa-slider-input {
  -webkit-appearance: none;
  appearance: none;
  position: relative;
  display: block;
  width: 100%;
  height: 100%;
  margin: 0;
  background: transparent;
  cursor: pointer;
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
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary);
  transition: transform var(--moa-duration-short3) var(--moa-ease-standard);
}
.moa-slider-input:active::-webkit-slider-thumb { transform: scaleX(0.5); }
.moa-slider-input:focus-visible::-webkit-slider-thumb {
  box-shadow: 0 0 0 2px var(--moa-color-surface), 0 0 0 4px var(--moa-color-primary);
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
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary);
  transition: transform var(--moa-duration-short3) var(--moa-ease-standard);
}
.moa-slider-input:active::-moz-range-thumb { transform: scaleX(0.5); }
.moa-slider-input:focus-visible::-moz-range-thumb {
  box-shadow: 0 0 0 2px var(--moa-color-surface), 0 0 0 4px var(--moa-color-primary);
}

@media (prefers-reduced-motion: reduce) {
  .moa-slider-value,
  .moa-slider-input::-webkit-slider-thumb,
  .moa-slider-input::-moz-range-thumb { transition: none; }
}
</style>
