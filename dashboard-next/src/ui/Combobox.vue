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
  <FormField :label="label" :hint="hint" :error="error" :html-for="id">
    <div
      class="moa-combobox"
      :class="{ 'has-error': !!error, 'is-disabled': disabled, 'is-multiple': multiple }"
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
          autocomplete="off"
          @input="onSingleInput"
        />
        <Icon name="chevronDown" :size="20" class="moa-combobox-icon" />
      </template>
      <datalist :id="listId">
        <option v-for="option in options" :key="option" :value="option" />
      </datalist>
    </div>
  </FormField>
</template>

<style scoped>
.moa-combobox {
  position: relative;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
  min-height: 52px;
  padding: var(--moa-space-2) var(--moa-space-4);
  border: 1px solid var(--moa-color-outline);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-lowest);
  transition: border-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-combobox:focus-within {
  border-color: var(--moa-color-primary);
  box-shadow: inset 0 0 0 1px var(--moa-color-primary);
}
.moa-combobox.has-error { border-color: var(--moa-color-error); }
.moa-combobox.is-disabled { opacity: var(--moa-disabled-opacity); }
.moa-combobox-input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  font-size: var(--moa-type-body-large);
  color: var(--moa-color-on-surface);
}
.moa-combobox-input.is-draft { min-width: 140px; }
.moa-combobox-input::placeholder { color: var(--moa-color-on-surface-variant); }
.moa-combobox-icon {
  flex: none;
  color: var(--moa-color-on-surface-variant);
  pointer-events: none;
}
</style>
