<script setup lang="ts">
import { useId } from 'vue';
import FormField from './FormField.vue';
import Icon from './Icon.vue';

export interface SelectOption {
  value: string | number;
  label: string;
  disabled?: boolean;
}

withDefaults(
  defineProps<{
    modelValue?: string | number;
    options: SelectOption[];
    label?: string;
    hint?: string;
    error?: string;
    placeholder?: string;
    disabled?: boolean;
    required?: boolean;
  }>(),
  {},
);
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const id = useId();
</script>

<template>
  <FormField :label="label" :hint="hint" :error="error" :required="required" :html-for="id">
    <div class="moa-select" :class="{ 'has-error': !!error, 'is-disabled': disabled }">
      <select
        :id="id"
        class="moa-select-input"
        :value="modelValue"
        :disabled="disabled"
        @change="emit('update:modelValue', ($event.target as HTMLSelectElement).value)"
      >
        <option v-if="placeholder" value="" disabled>{{ placeholder }}</option>
        <option
          v-for="option in options"
          :key="String(option.value)"
          :value="option.value"
          :disabled="option.disabled"
        >
          {{ option.label }}
        </option>
      </select>
      <Icon name="chevronDown" :size="20" class="moa-select-icon" />
    </div>
  </FormField>
</template>

<style scoped>
.moa-select {
  position: relative;
  display: flex; align-items: center;
  min-height: 52px;
  border: 1px solid var(--moa-color-outline);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-lowest);
  transition: border-color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-select:focus-within {
  border-color: var(--moa-color-primary);
  box-shadow: 0 0 0 1px var(--moa-color-primary);
}
.moa-select.has-error { border-color: var(--moa-color-error); }
.moa-select.is-disabled { opacity: var(--moa-disabled-opacity); }
.moa-select-input {
  flex: 1; min-width: 0;
  appearance: none;
  border: 0; outline: 0; background: transparent;
  padding: 0 calc(var(--moa-space-4) + 24px) 0 var(--moa-space-4);
  min-height: 50px;
  font-size: var(--moa-type-body-large);
  color: var(--moa-color-on-surface);
  cursor: pointer;
}
.moa-select-icon {
  position: absolute; inset-inline-end: var(--moa-space-3);
  pointer-events: none;
  color: var(--moa-color-on-surface-variant);
}
</style>
