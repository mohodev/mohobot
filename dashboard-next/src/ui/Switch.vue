<script setup lang="ts">
import Icon from './Icon.vue';

// M3 switch: 52x32 track, thumb grows 16 -> 24 when on.
// hideLabel: label 只作 aria-label（表格行内开关，行首已有名称时用）。
withDefaults(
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
</script>

<template>
  <label class="moa-switch" :class="{ 'is-disabled': disabled }">
    <button
      class="moa-switch-track"
      :class="{ 'is-on': modelValue }"
      type="button"
      role="switch"
      :aria-checked="!!modelValue"
      :aria-label="label"
      :disabled="disabled"
      @click="emit('update:modelValue', !modelValue)"
    >
      <span class="moa-switch-thumb">
        <Icon v-if="modelValue" name="check" :size="14" />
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
  cursor: pointer; user-select: none;
}
.moa-switch.is-disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-switch-track {
  position: relative; flex: none;
  width: 52px; height: 32px;
  border: 2px solid var(--moa-color-outline);
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-surface-container-highest);
  cursor: inherit;
  padding: 0;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    border-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-switch-track.is-on {
  background: var(--moa-color-primary);
  border-color: var(--moa-color-primary);
}
.moa-switch-thumb {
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
    background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-switch-track.is-on .moa-switch-thumb {
  inset-inline-start: calc(100% - 28px);
  width: 24px; height: 24px;
  background: var(--moa-color-on-primary);
  color: var(--moa-color-on-primary-container);
}
.moa-switch-label { font-size: var(--moa-type-body-large); }
</style>
