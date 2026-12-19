<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import FormField from './FormField.vue';
import Icon from './Icon.vue';
import { vRipple } from './ripple';
import type { IconName } from './icons';

const props = withDefaults(
  defineProps<{
    modelValue?: string | number;
    label?: string;
    hint?: string;
    error?: string;
    placeholder?: string;
    type?: string;
    icon?: IconName;
    disabled?: boolean;
    readonly?: boolean;
    required?: boolean;
    multiline?: boolean;
    rows?: number;
    autocomplete?: string;
    inputmode?: string;
    name?: string;
    /** Show an eye toggle for type=password fields. */
    revealable?: boolean;
  }>(),
  { type: 'text', rows: 3 },
);
const emit = defineEmits<{
  'update:modelValue': [value: string];
  enter: [];
}>();

const id = useId();
const revealed = ref(false);
const effectiveType = computed(() =>
  props.type === 'password' && revealed.value ? 'text' : props.type,
);
// M3 filled field: the label floats once the field holds a value.
const populated = computed(
  () => props.modelValue !== undefined && props.modelValue !== null && props.modelValue !== '',
);
function onInput(event: Event) {
  emit('update:modelValue', (event.target as HTMLInputElement).value);
}
</script>

<template>
  <FormField
    :label="label"
    :hint="hint"
    :error="error"
    :required="required"
    :html-for="id"
    floating
    :populated="populated"
    :disabled="disabled"
    :style="icon ? { '--moa-field-label-inset': '52px' } : undefined"
  >
    <div
      class="moa-textfield"
      :class="{
        'has-error': !!error,
        'has-label': !!label,
        'has-icon': !!icon,
        'is-populated': populated,
        'is-disabled': disabled,
        'is-multiline': multiline,
      }"
    >
      <Icon v-if="icon" :name="icon" :size="24" class="moa-textfield-icon" />
      <textarea
        v-if="multiline"
        :id="id"
        class="moa-textfield-input"
        :value="modelValue"
        :placeholder="placeholder"
        :disabled="disabled"
        :readonly="readonly"
        :aria-invalid="error ? true : undefined"
        :rows="rows"
        :name="name"
        @input="onInput"
      />
      <input
        v-else
        :id="id"
        class="moa-textfield-input"
        :value="modelValue"
        :type="effectiveType"
        :placeholder="placeholder"
        :disabled="disabled"
        :readonly="readonly"
        :aria-invalid="error ? true : undefined"
        :autocomplete="autocomplete"
        :inputmode="inputmode as never"
        :name="name"
        @input="onInput"
        @keydown.enter="emit('enter')"
      />
      <button
        v-if="revealable && type === 'password'"
        v-ripple
        class="moa-textfield-reveal"
        type="button"
        tabindex="-1"
        :aria-label="revealed ? 'hide password' : 'show password'"
        @click="revealed = !revealed"
      >
        <Icon :name="revealed ? 'eyeOff' : 'eye'" :size="24" />
      </button>
      <slot name="trailing" />
    </div>
  </FormField>
</template>

<style scoped>
/*
 * M3 filled text field: 56dp container on surface-container-highest,
 * extra-small (4dp) top corners only, 1dp on-surface-variant bottom
 * indicator thickening to 2dp primary on focus / 2dp error on error.
 * Side padding 16dp (12dp at a leading icon), 16dp icon-to-text gap,
 * 24dp icons, body-large input text.
 * Spec source: https://m3.material.io/components/text-fields
 * (token values cross-checked at
 * https://m3e.kyralabs.dev/components/text-field/).
 */
.moa-textfield {
  display: flex;
  align-items: center;
  gap: var(--moa-space-4);
  min-height: 56px;
  padding-inline: var(--moa-space-4);
  border-radius: var(--moa-radius-xs) var(--moa-radius-xs) 0 0;
  background: var(--moa-color-surface-container-highest);
  box-shadow: inset 0 -1px 0 var(--moa-color-on-surface-variant);
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-textfield.has-icon { padding-inline-start: var(--moa-space-3); }
/* Hover: on-surface state layer (8%) + on-surface indicator. */
.moa-textfield:hover:not(.is-disabled):not(:focus-within):not(.has-error) {
  background: color-mix(
    in srgb,
    var(--moa-color-on-surface) calc(var(--moa-state-hover) * 100%),
    var(--moa-color-surface-container-highest)
  );
  box-shadow: inset 0 -1px 0 var(--moa-color-on-surface);
}
.moa-textfield:focus-within {
  box-shadow: inset 0 -2px 0 var(--moa-color-primary);
}
.moa-textfield.has-error {
  box-shadow: inset 0 -2px 0 var(--moa-color-error);
}
/* Disabled: container drops to a 4% on-surface tint, content at 38%. */
.moa-textfield.is-disabled {
  background: color-mix(in srgb, var(--moa-color-on-surface) 4%, transparent);
  box-shadow: inset 0 -1px 0
    color-mix(in srgb, var(--moa-color-on-surface) 38%, transparent);
}
.moa-textfield.is-disabled .moa-textfield-icon,
.moa-textfield.is-disabled .moa-textfield-input,
.moa-textfield.is-disabled .moa-textfield-reveal {
  opacity: var(--moa-disabled-opacity);
}
.moa-textfield.is-multiline { align-items: flex-start; }
.moa-textfield-icon {
  flex: none;
  color: var(--moa-color-on-surface-variant);
}
.moa-textfield.is-multiline .moa-textfield-icon { margin-top: var(--moa-space-4); }
.moa-textfield.is-multiline.has-label .moa-textfield-icon { margin-top: var(--moa-space-6); }
.moa-textfield.has-error .moa-textfield-icon { color: var(--moa-color-error); }
.moa-textfield-input {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  border: 0;
  outline: 0;
  background: transparent;
  padding: var(--moa-space-4) 0;
  font-size: var(--moa-type-body-large);
  line-height: var(--moa-type-body-large-line);
  color: var(--moa-color-on-surface);
  caret-color: var(--moa-color-primary);
  resize: vertical;
}
/* With a label the input sits in the lower half, under the floated
   body-small label: 24dp top + 24dp line + 8dp bottom = 56dp. */
.moa-textfield.has-label .moa-textfield-input {
  padding-top: var(--moa-space-6);
  padding-bottom: var(--moa-space-2);
}
.moa-textfield-input::placeholder { color: var(--moa-color-on-surface-variant); }
/* Placeholder only shows once the label has floated (focus / value). */
.moa-textfield.has-label:not(.is-populated):not(:focus-within)
  .moa-textfield-input::placeholder {
  color: transparent;
}
.moa-textfield-reveal {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 40px;
  height: 40px;
  margin-inline-end: calc(var(--moa-space-1) * -1);
  border: 0;
  background: transparent;
  padding: 0;
  cursor: pointer;
  color: var(--moa-color-on-surface-variant);
  border-radius: var(--moa-radius-full);
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
/* 视觉 40×40，靶区 pseudo 扩到 48×48（M3 最小触控目标） */
.moa-textfield-reveal::after {
  content: '';
  position: absolute; left: 50%; top: 50%;
  width: var(--moa-touch-target); height: var(--moa-touch-target);
  transform: translate(-50%, -50%);
}
.moa-textfield-reveal:hover {
  background: color-mix(
    in srgb,
    var(--moa-color-on-surface-variant) calc(var(--moa-state-hover) * 100%),
    transparent
  );
}
</style>
