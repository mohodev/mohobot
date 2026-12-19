<script setup lang="ts">
withDefaults(
  defineProps<{
    label?: string;
    hint?: string;
    error?: string;
    required?: boolean;
    htmlFor?: string;
  }>(),
  {},
);
</script>

<template>
  <div class="moa-form-field" :class="{ 'has-error': !!error }">
    <label v-if="label" class="moa-form-label" :for="htmlFor">
      {{ label }}<span v-if="required" class="moa-form-required" aria-hidden="true">*</span>
    </label>
    <slot />
    <p v-if="error" class="moa-form-error" role="alert">{{ error }}</p>
    <p v-else-if="hint" class="moa-form-hint">{{ hint }}</p>
  </div>
</template>

<style scoped>
.moa-form-field { display: flex; flex-direction: column; gap: var(--moa-space-2); }
.moa-form-label {
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-medium);
  color: var(--moa-color-on-surface);
}
.moa-form-required { color: var(--moa-color-error); margin-inline-start: 2px; }
.moa-form-hint, .moa-form-error {
  margin: 0;
  font-size: var(--moa-type-body-small);
  line-height: var(--moa-type-body-small-line);
}
.moa-form-hint { color: var(--moa-color-on-surface-variant); }
.moa-form-error { color: var(--moa-color-error); }
</style>
