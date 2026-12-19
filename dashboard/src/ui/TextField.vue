<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import FormField from './FormField.vue';
import Icon from './Icon.vue';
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
function onInput(event: Event) {
  emit('update:modelValue', (event.target as HTMLInputElement).value);
}
</script>

<template>
  <FormField :label="label" :hint="hint" :error="error" :required="required" :html-for="id">
    <div
      class="moa-textfield"
      :class="{ 'has-error': !!error, 'is-disabled': disabled, 'is-multiline': multiline }"
    >
      <Icon v-if="icon" :name="icon" :size="20" class="moa-textfield-icon" />
      <textarea
        v-if="multiline"
        :id="id"
        class="moa-textfield-input"
        :value="modelValue"
        :placeholder="placeholder"
        :disabled="disabled"
        :readonly="readonly"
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
        :autocomplete="autocomplete"
        :inputmode="inputmode as never"
        :name="name"
        @input="onInput"
        @keydown.enter="emit('enter')"
      />
      <button
        v-if="revealable && type === 'password'"
        class="moa-textfield-reveal"
        type="button"
        tabindex="-1"
        :aria-label="revealed ? 'hide password' : 'show password'"
        @click="revealed = !revealed"
      >
        <Icon :name="revealed ? 'eyeOff' : 'eye'" :size="20" />
      </button>
      <slot name="trailing" />
    </div>
  </FormField>
</template>

<style scoped>
.moa-textfield {
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
  min-height: 52px;
  padding: 0 var(--moa-space-4);
  border: 1px solid var(--moa-color-outline);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-lowest);
  transition:
    border-color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-textfield:focus-within {
  border-color: var(--moa-color-primary);
  box-shadow: 0 0 0 1px var(--moa-color-primary);
}
.moa-textfield.has-error { border-color: var(--moa-color-error); }
.moa-textfield.has-error:focus-within { box-shadow: 0 0 0 1px var(--moa-color-error); }
.moa-textfield.is-disabled { opacity: var(--moa-disabled-opacity); }
.moa-textfield.is-multiline { align-items: flex-start; padding-top: var(--moa-space-3); padding-bottom: var(--moa-space-3); }
.moa-textfield-icon { color: var(--moa-color-on-surface-variant); }
.moa-textfield-input {
  flex: 1; min-width: 0;
  border: 0; outline: 0; background: transparent;
  font-size: var(--moa-type-body-large);
  line-height: var(--moa-type-body-large-line);
  color: var(--moa-color-on-surface);
  resize: vertical;
}
.moa-textfield-input::placeholder { color: var(--moa-color-on-surface-variant); }
.moa-textfield-reveal {
  display: inline-flex; border: 0; background: transparent;
  padding: var(--moa-space-1); cursor: pointer;
  color: var(--moa-color-on-surface-variant);
  border-radius: var(--moa-radius-full);
}
</style>
