<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import Chip from './Chip.vue';
import FormField from './FormField.vue';
import Icon from './Icon.vue';

// Free-text input with suggestions (native datalist). Single mode binds a
// string; multiple mode binds string[] rendered as closable chips, adding
// on Enter/comma and removing with Backspace on an empty input.
const props = withDefaults(
  defineProps<{
    modelValue?: string | string[];
    options?: string[];
    label?: string;
    hint?: string;
    error?: string;
    placeholder?: string;
    disabled?: boolean;
    multiple?: boolean;
  }>(),
  { options: () => [] },
);
const emit = defineEmits<{ 'update:modelValue': [value: string | string[]] }>();

const id = useId();
const listId = `${id}-options`;
const draft = ref('');

const values = computed<string[]>(() =>
  Array.isArray(props.modelValue) ? props.modelValue : [],
);

// M3 filled field: the label floats once the field holds a value.
const populated = computed(() =>
  props.multiple
    ? values.value.length > 0 || draft.value !== ''
    : typeof props.modelValue === 'string' && props.modelValue !== '',
);

function onSingleInput(event: Event) {
  emit('update:modelValue', (event.target as HTMLInputElement).value);
}

function addDraft() {
  const value = draft.value.trim().replace(/,$/, '').trim();
  draft.value = '';
  if (!value || values.value.includes(value)) return;
  emit('update:modelValue', [...values.value, value]);
}

function onDraftKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' || event.key === ',') {
    event.preventDefault();
    addDraft();
  } else if (
    event.key === 'Backspace' &&
    draft.value === '' &&
    values.value.length
  ) {
    emit('update:modelValue', values.value.slice(0, -1));
  }
}

function remove(value: string) {
  emit(
    'update:modelValue',
    values.value.filter((item) => item !== value),
  );
}
</script>

<template>
  <FormField
    :label="label"
    :hint="hint"
    :error="error"
    :html-for="id"
    floating
    :populated="populated"
    :disabled="disabled"
  >
    <div
      class="moa-combobox"
      :class="{
        'has-error': !!error,
        'has-label': !!label,
        'is-populated': populated,
        'is-disabled': disabled,
        'is-multiple': multiple,
      }"
    >
      <template v-if="multiple">
        <Chip
          v-for="value in values"
          :key="value"
          variant="input"
          closable
          :disabled="disabled"
          @close="remove(value)"
        >
          {{ value }}
        </Chip>
        <input
          :id="id"
          v-model="draft"
          class="moa-combobox-input is-draft"
          :list="listId"
          :placeholder="values.length ? '' : placeholder"
          :disabled="disabled"
          :aria-invalid="error ? true : undefined"
          autocomplete="off"
          @keydown="onDraftKeydown"
          @blur="addDraft"
        />
      </template>
      <template v-else>
        <input
          :id="id"
          class="moa-combobox-input"
          :value="typeof modelValue === 'string' ? modelValue : ''"
          :list="listId"
          :placeholder="placeholder"
          :disabled="disabled"
          :aria-invalid="error ? true : undefined"
          autocomplete="off"
          @input="onSingleInput"
        />
        <Icon name="chevronDown" :size="24" class="moa-combobox-icon" />
      </template>
      <datalist :id="listId">
        <option v-for="option in options" :key="option" :value="option" />
      </datalist>
    </div>
  </FormField>
</template>

<style scoped>
/*
 * M3 filled text field (see TextField): 56dp container on
 * surface-container-highest, 4dp top corners only, 1dp
 * on-surface-variant bottom indicator thickening to 2dp primary on
 * focus / 2dp error on error; 16dp side padding, body-large input.
 * Spec source: https://m3.material.io/components/text-fields
 */
.moa-combobox {
  position: relative;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--moa-space-2) var(--moa-space-4);
  min-height: 56px;
  padding-inline: var(--moa-space-4);
  border-radius: var(--moa-radius-xs) var(--moa-radius-xs) 0 0;
  background: var(--moa-color-surface-container-highest);
  box-shadow: inset 0 -1px 0 var(--moa-color-on-surface-variant);
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-combobox:hover:not(.is-disabled):not(:focus-within):not(.has-error) {
  background: color-mix(
    in srgb,
    var(--moa-color-on-surface) calc(var(--moa-state-hover) * 100%),
    var(--moa-color-surface-container-highest)
  );
  box-shadow: inset 0 -1px 0 var(--moa-color-on-surface);
}
.moa-combobox:focus-within {
  box-shadow: inset 0 -2px 0 var(--moa-color-primary);
}
.moa-combobox.has-error {
  box-shadow: inset 0 -2px 0 var(--moa-color-error);
}
/* Disabled: container drops to a 4% on-surface tint, content at 38%. */
.moa-combobox.is-disabled {
  background: color-mix(in srgb, var(--moa-color-on-surface) 4%, transparent);
  box-shadow: inset 0 -1px 0
    color-mix(in srgb, var(--moa-color-on-surface) 38%, transparent);
}
.moa-combobox.is-disabled .moa-combobox-input,
.moa-combobox.is-disabled .moa-combobox-icon {
  opacity: var(--moa-disabled-opacity);
}
/* Multiple mode: chips (32dp) sit under the floated label when present:
   28dp top + 32dp chip row + 8dp bottom, growing as chips wrap. */
.moa-combobox.is-multiple {
  padding-top: var(--moa-space-3);
  padding-bottom: var(--moa-space-3);
}
.moa-combobox.is-multiple.has-label {
  padding-top: 28px;
  padding-bottom: var(--moa-space-2);
}
.moa-combobox-input {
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
}
/* Single mode with a label: input in the lower half, under the floated
   body-small label (24dp top + 24dp line + 8dp bottom = 56dp). */
.moa-combobox.has-label:not(.is-multiple) .moa-combobox-input {
  padding-top: var(--moa-space-6);
  padding-bottom: var(--moa-space-2);
}
.moa-combobox-input.is-draft {
  min-width: 140px;
  /* 靶区 48dp 高（M3 最小触控目标），负 margin 保持 32dp 布局占位 */
  height: var(--moa-touch-target);
  margin-block: -8px;
  padding: 0;
}
.moa-combobox-input::placeholder { color: var(--moa-color-on-surface-variant); }
/* Placeholder only shows once the label has floated (focus / value). */
.moa-combobox.has-label:not(.is-populated):not(:focus-within)
  .moa-combobox-input::placeholder {
  color: transparent;
}
.moa-combobox-icon {
  flex: none;
  color: var(--moa-color-on-surface-variant);
  pointer-events: none;
}
.moa-combobox.has-error .moa-combobox-icon { color: var(--moa-color-error); }
</style>
