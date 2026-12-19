<script setup lang="ts">
import { useId } from 'vue';
import Icon from './Icon.vue';

// M3 Checkbox: 18dp container with 2dp corners and 2dp outline
// (on-surface-variant), selected/indeterminate = primary fill with
// on-primary glyph, 40dp state layer, 48dp touch target, label
// body-large / on-surface regardless of selection, disabled 38%.
withDefaults(
  defineProps<{
    modelValue?: boolean;
    label?: string;
    ariaLabel?: string;
    disabled?: boolean;
    indeterminate?: boolean;
  }>(),
  {},
);
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();
const labelId = useId();
</script>

<template>
  <label class="moa-checkbox" :class="{ 'is-disabled': disabled }">
    <button
      class="moa-checkbox-box"
      :class="{ 'is-on': modelValue || indeterminate }"
      type="button"
      role="checkbox"
      :aria-checked="indeterminate ? 'mixed' : !!modelValue"
      :aria-labelledby="label || $slots.default ? labelId : undefined"
      :aria-label="label || $slots.default ? undefined : ariaLabel"
      :disabled="disabled"
      @click="emit('update:modelValue', !modelValue)"
    >
      <span class="moa-checkbox-visual" aria-hidden="true">
        <Icon v-if="modelValue && !indeterminate" name="check" :size="18" />
        <span v-else-if="indeterminate" class="moa-checkbox-dash" />
      </span>
    </button>
    <span v-if="label || $slots.default" :id="labelId" class="moa-checkbox-label">
      <slot>{{ label }}</slot>
    </span>
  </label>
</template>

<style scoped>
.moa-checkbox {
  display: inline-flex; align-items: center; gap: var(--moa-space-3);
  cursor: pointer; user-select: none;
  /* Whole row (box + label) is one >=48dp-tall target. */
  min-height: var(--moa-touch-target);
  -webkit-tap-highlight-color: transparent;
}
.moa-checkbox.is-disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-checkbox-box {
  /* 48dp target; negative inline margins keep the layout footprint at
     the 18dp visual box so surrounding rows do not shift. */
  flex: none;
  position: relative;
  width: var(--moa-touch-target); height: var(--moa-touch-target);
  margin-inline: -15px;
  display: flex; align-items: center; justify-content: center;
  border: 0; border-radius: var(--moa-radius-full);
  background: transparent;
  color: var(--moa-color-on-primary);
  cursor: inherit; padding: 0;
}
/* 40dp circular state layer: hover 8%, focus/pressed 10%. */
.moa-checkbox-box::before {
  content: '';
  position: absolute; inset: 4px;
  border-radius: var(--moa-radius-full);
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-checkbox:not(.is-disabled):hover .moa-checkbox-box::before,
.moa-checkbox-box:not(:disabled):hover::before {
  background: color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent);
}
.moa-checkbox-box.is-on:not(:disabled):hover::before {
  background: color-mix(in srgb, var(--moa-color-primary) 8%, transparent);
}
.moa-checkbox-box:not(:disabled):active::before {
  background: color-mix(in srgb, var(--moa-color-on-surface) 10%, transparent);
}
.moa-checkbox-box.is-on:not(:disabled):active::before {
  background: color-mix(in srgb, var(--moa-color-primary) 10%, transparent);
}
/* 2px primary focus ring (global rule) pulled onto the 40dp state
   layer instead of the full 48dp target. */
.moa-checkbox-box:focus-visible {
  outline-offset: -4px;
}
.moa-checkbox-box:focus-visible::before {
  background: color-mix(in srgb, var(--moa-color-primary) 10%, transparent);
}
.moa-checkbox-visual {
  position: relative;
  width: 18px; height: 18px;
  display: flex; align-items: center; justify-content: center;
  border: 2px solid var(--moa-color-on-surface-variant);
  border-radius: 2px;
  background: transparent;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    border-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-checkbox-box.is-on .moa-checkbox-visual {
  background: var(--moa-color-primary);
  border-color: var(--moa-color-primary);
}
.moa-checkbox-dash {
  width: 10px; height: 2px; border-radius: 1px;
  background: var(--moa-color-on-primary);
}
.moa-checkbox-label {
  font-size: var(--moa-type-body-large);
  line-height: var(--moa-type-body-large-line);
  color: var(--moa-color-on-surface);
}
</style>
