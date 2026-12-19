<script setup lang="ts">
import { computed } from 'vue';

// M3-style slider on a native range input (keyboard accessible).
// Track fill uses primary up to the thumb, surface-container-highest
// after it; thumb is a 20px primary circle.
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

function onInput(event: Event) {
  emit('update:modelValue', Number((event.target as HTMLInputElement).value));
}
</script>

<template>
  <input
    class="moa-slider"
    type="range"
    :value="props.modelValue"
    :min="props.min"
    :max="props.max"
    :step="props.step"
    :disabled="props.disabled"
    :aria-label="props.label"
    :style="{ '--moa-slider-fill': `${fillPercent}%` }"
    @input="onInput"
  />
</template>

<style scoped>
.moa-slider {
  -webkit-appearance: none;
  appearance: none;
  flex: 1;
  min-width: 0;
  height: 40px;
  background: transparent;
  cursor: pointer;
}
.moa-slider:disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-slider::-webkit-slider-runnable-track {
  height: 4px;
  border-radius: var(--moa-radius-full);
  background: linear-gradient(
    to right,
    var(--moa-color-primary) var(--moa-slider-fill, 0%),
    var(--moa-color-surface-container-highest) var(--moa-slider-fill, 0%)
  );
}
.moa-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 20px;
  height: 20px;
  margin-top: -8px;
  border-radius: 50%;
  border: 0;
  background: var(--moa-color-primary);
  transition: transform var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-slider:active::-webkit-slider-thumb { transform: scale(1.15); }
.moa-slider::-moz-range-track {
  height: 4px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-surface-container-highest);
}
.moa-slider::-moz-range-progress {
  height: 4px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary);
}
.moa-slider::-moz-range-thumb {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 0;
  background: var(--moa-color-primary);
}
</style>
