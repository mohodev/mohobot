<script setup lang="ts">
import Icon from './Icon.vue';

withDefaults(
  defineProps<{
    modelValue?: boolean;
    label?: string;
    disabled?: boolean;
    indeterminate?: boolean;
  }>(),
  {},
);
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();
</script>

<template>
  <label class="moa-checkbox" :class="{ 'is-disabled': disabled }">
    <button
      class="moa-checkbox-box"
      :class="{ 'is-on': modelValue || indeterminate }"
      type="button"
      role="checkbox"
      :aria-checked="indeterminate ? 'mixed' : !!modelValue"
      :aria-label="label"
      :disabled="disabled"
      @click="emit('update:modelValue', !modelValue)"
    >
      <Icon v-if="modelValue && !indeterminate" name="check" :size="14" />
      <span v-else-if="indeterminate" class="moa-checkbox-dash" />
    </button>
    <span v-if="label || $slots.default" class="moa-checkbox-label">
      <slot>{{ label }}</slot>
    </span>
  </label>
</template>

<style scoped>
.moa-checkbox {
  display: inline-flex; align-items: center; gap: var(--moa-space-3);
  cursor: pointer; user-select: none;
  min-height: 40px;
}
.moa-checkbox.is-disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-checkbox-box {
  flex: none;
  width: 20px; height: 20px;
  display: flex; align-items: center; justify-content: center;
  border: 2px solid var(--moa-color-on-surface-variant);
  border-radius: var(--moa-radius-xs);
  background: transparent;
  color: var(--moa-color-on-primary);
  cursor: inherit; padding: 0;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    border-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-checkbox-box.is-on {
  background: var(--moa-color-primary);
  border-color: var(--moa-color-primary);
}
.moa-checkbox-dash {
  width: 10px; height: 2px; border-radius: 1px;
  background: var(--moa-color-on-primary);
}
.moa-checkbox-label { font-size: var(--moa-type-body-large); }
</style>
