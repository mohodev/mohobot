<script setup lang="ts">
// Label + supporting-text shell for form controls.
//
// Default mode keeps the label above the control (Select). `floating`
// mode is the M3 filled text-field anatomy: the label rests inside the
// 56dp container at body-large and floats to body-small at the top when
// the field is focused or populated (TextField / Combobox). The resting
// label's inline inset can be widened past a leading icon via the
// `--moa-field-label-inset` custom property on this component.
// Spec source: https://m3.material.io/components/text-fields
// (filled container/label/supporting-text anatomy; token values
// cross-checked at https://m3e.kyralabs.dev/components/text-field/).
withDefaults(
  defineProps<{
    label?: string;
    hint?: string;
    error?: string;
    required?: boolean;
    htmlFor?: string;
    floating?: boolean;
    populated?: boolean;
    disabled?: boolean;
  }>(),
  {},
);
</script>

<template>
  <div
    class="moa-form-field"
    :class="{
      'has-error': !!error,
      'is-floating': floating,
      'is-populated': populated,
      'is-disabled': disabled,
    }"
  >
    <label v-if="label" class="moa-form-label" :for="htmlFor">
      {{ label }}<span v-if="required" class="moa-form-required" aria-hidden="true">*</span>
    </label>
    <slot />
    <p v-if="error" class="moa-form-error" role="alert">{{ error }}</p>
    <p v-else-if="hint" class="moa-form-hint">{{ hint }}</p>
  </div>
</template>

<style scoped>
.moa-form-field {
  position: relative;
  display: flex;
  flex-direction: column;
}
/* Above-control label (non-floating controls, e.g. Select). */
.moa-form-label {
  margin-bottom: var(--moa-space-2);
  font-size: var(--moa-type-label-large);
  line-height: var(--moa-type-label-large-line);
  font-weight: var(--moa-weight-medium);
  color: var(--moa-color-on-surface);
  transition: color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-form-required { color: var(--moa-color-error); margin-inline-start: 2px; }

/*
 * Floating label (M3 filled text field): rests vertically centred in the
 * 56dp container at body-large / on-surface-variant, floats to
 * body-small 8dp from the top on focus or when populated; focused label
 * takes primary, error label takes error in either position.
 */
.moa-form-field.is-floating .moa-form-label {
  position: absolute;
  z-index: 1;
  inset-inline-start: var(--moa-field-label-inset, var(--moa-space-4));
  top: 28px;
  max-width: calc(100% - var(--moa-field-label-inset, var(--moa-space-4)) - var(--moa-space-4));
  margin-bottom: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  pointer-events: none;
  font-size: var(--moa-type-body-large);
  line-height: var(--moa-type-body-large-line);
  font-weight: var(--moa-weight-regular);
  color: var(--moa-color-on-surface-variant);
  transform: translateY(-50%);
  transition:
    top var(--moa-duration-short4) var(--moa-ease-standard),
    font-size var(--moa-duration-short4) var(--moa-ease-standard),
    line-height var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-form-field.is-floating.is-populated .moa-form-label,
.moa-form-field.is-floating:focus-within .moa-form-label {
  top: var(--moa-space-2);
  font-size: var(--moa-type-body-small);
  line-height: var(--moa-type-body-small-line);
  transform: translateY(0);
}
.moa-form-field.is-floating:focus-within .moa-form-label {
  color: var(--moa-color-primary);
}
.moa-form-field.is-floating.has-error .moa-form-label,
.moa-form-field.is-floating.has-error:focus-within .moa-form-label {
  color: var(--moa-color-error);
}
.moa-form-field.is-disabled .moa-form-label {
  opacity: var(--moa-disabled-opacity);
}

/* Supporting text: body-small. Non-floating controls keep the previous
   8dp gap; the M3 filled field puts it 4dp below the container with a
   16dp inline inset aligned to the input text. */
.moa-form-hint, .moa-form-error {
  margin: var(--moa-space-2) 0 0;
  font-size: var(--moa-type-body-small);
  line-height: var(--moa-type-body-small-line);
}
.moa-form-field.is-floating .moa-form-hint,
.moa-form-field.is-floating .moa-form-error {
  margin-top: var(--moa-space-1);
  padding-inline: var(--moa-space-4);
}
.moa-form-hint { color: var(--moa-color-on-surface-variant); }
.moa-form-error { color: var(--moa-color-error); }
.moa-form-field.is-disabled .moa-form-hint,
.moa-form-field.is-disabled .moa-form-error {
  opacity: var(--moa-disabled-opacity);
}
</style>
