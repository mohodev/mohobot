<script setup lang="ts">
import Icon from './Icon.vue';

withDefaults(
  defineProps<{ modelValue?: string; placeholder?: string; disabled?: boolean }>(),
  {},
);
const emit = defineEmits<{ 'update:modelValue': [value: string]; submit: [] }>();
</script>

<template>
  <div class="moa-search" :class="{ 'is-disabled': disabled }">
    <Icon name="search" :size="20" class="moa-search-icon" />
    <input
      class="moa-search-input"
      type="search"
      :value="modelValue"
      :placeholder="placeholder"
      :disabled="disabled"
      @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
      @keydown.enter="emit('submit')"
    />
    <button
      v-if="modelValue"
      class="moa-search-clear"
      type="button"
      aria-label="clear search"
      @click="emit('update:modelValue', '')"
    >
      <Icon name="x" :size="16" />
    </button>
  </div>
</template>

<style scoped>
.moa-search {
  display: flex; align-items: center; gap: var(--moa-space-3);
  min-height: 48px;
  padding: 0 var(--moa-space-4);
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface);
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-search:focus-within { background: var(--moa-color-surface-container-highest); }
.moa-search.is-disabled { opacity: var(--moa-disabled-opacity); }
.moa-search-icon { color: var(--moa-color-on-surface-variant); }
.moa-search-input {
  flex: 1; min-width: 0; border: 0; outline: 0; background: transparent;
  font-size: var(--moa-type-body-large);
}
.moa-search-input::placeholder { color: var(--moa-color-on-surface-variant); }
.moa-search-clear {
  display: inline-flex; border: 0; background: transparent;
  padding: var(--moa-space-1); cursor: pointer;
  color: var(--moa-color-on-surface-variant);
  border-radius: var(--moa-radius-full);
}
</style>
