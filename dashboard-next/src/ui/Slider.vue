<script setup lang="ts">
// M3-style slider on a native range input (keyboard + a11y for free),
// themed with --moa-* tokens only.
withDefaults(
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

function onInput(event: Event) {
  const value = Number((event.target as HTMLInputElement).value);
  if (Number.isFinite(value)) emit('update:modelValue', value);
}
</script>

<template>
  <input
    class="moa-slider"
    type="range"
    :min="min"
    :max="max"
    :step="step"
    :value="modelValue"
    :disabled="disabled"
    :aria-label="label"
    @input="onInput"
  />
</template>

<style scoped>
.moa-slider {
  width: 100%;
  height: var(--moa-touch-target);
  margin: 0;
  accent-color: var(--moa-color-primary);
  cursor: pointer;
}
.moa-slider:disabled {
  opacity: var(--moa-disabled-opacity);
  cursor: not-allowed;
}
</style>
