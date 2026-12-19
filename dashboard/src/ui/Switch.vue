<script setup lang="ts">
import Icon from './Icon.vue';

// M3 switch (m3.material.io/components/switch/specs): 52x32 track, 2dp outline,
// handle 16 (off) -> 24 (on) -> 28 (pressed), 40dp state layer, 48dp target,
// 16dp icon. Handle centers sit 16dp / 36dp from the track's inline start.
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
        <Icon v-if="modelValue" name="check" :size="16" />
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
  -webkit-tap-highlight-color: transparent;
}
.moa-switch.is-disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-switch-track {
  position: relative; flex: none;
  /* M3: track 52x32dp, outline 2dp, corner-full. Border-box keeps the
     outer size exact whether the outline is painted or transparent. */
  width: 52px; height: 32px;
  border: 2px solid var(--moa-color-outline);
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-surface-container-highest);
  cursor: inherit;
  padding: 0; margin: 0;
  appearance: none;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    border-color var(--moa-duration-short4) var(--moa-ease-standard);
}
/* M3 target is 48dp tall; the track stays 32dp, hit area grows 8dp a side. */
.moa-switch-track::after {
  content: ''; position: absolute; inset: -8px 0;
}
.moa-switch-track.is-on {
  background: var(--moa-color-primary);
  /* Selected track has no outline (Compose checkedBorderColor = Transparent);
     transparent rather than none so the geometry never shifts. */
  border-color: transparent;
}
.moa-switch-thumb {
  /* Off: 16dp handle centered 16dp from the inline start. Absolute offsets
     resolve inside the 2dp border, hence 16 - 8 - 2 = 6px. */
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
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard);
  /* State layer (below) as a shadow ring: painted behind the handle fill,
     unlike a pseudo-element, which would tint the handle itself. */
  box-shadow: 0 0 0 12px transparent;
}
.moa-switch-track.is-on .moa-switch-thumb {
  /* On: 24dp handle centered 36dp from the inline start: 36 - 12 - 2 = 22px. */
  inset-inline-start: 22px;
  width: 24px; height: 24px;
  background: var(--moa-color-on-primary);
  color: var(--moa-color-on-primary-container);
  box-shadow: 0 0 0 8px transparent;
}
/* Hover / focus / pressed recolor the handle (SwitchTokens hover handle
   colors): off outline -> on-surface-variant, on on-primary -> primary-container. */
.moa-switch-track:not(:disabled):focus-visible .moa-switch-thumb,
.moa-switch-track:not(:disabled):active .moa-switch-thumb {
  background: var(--moa-color-on-surface-variant);
}
.moa-switch-track.is-on:not(:disabled):focus-visible .moa-switch-thumb,
.moa-switch-track.is-on:not(:disabled):active .moa-switch-thumb {
  background: var(--moa-color-primary-container);
}
/* M3 state layer: 40dp circle centered on the handle, so the ring spread is
   (40 - handle) / 2. Off uses on-surface, on uses primary; opacity comes
   from the state tokens (hover .08, focus/pressed .10). */
@media (hover: hover) {
  /* Hover recolor lives here too so a tap on touch cannot stick it on. */
  .moa-switch-track:not(:disabled):hover .moa-switch-thumb {
    background: var(--moa-color-on-surface-variant);
  }
  .moa-switch-track.is-on:not(:disabled):hover .moa-switch-thumb {
    background: var(--moa-color-primary-container);
  }
  .moa-switch-track:not(:disabled):hover .moa-switch-thumb {
    box-shadow: 0 0 0 12px color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-hover) * 100%), transparent);
  }
  .moa-switch-track.is-on:not(:disabled):hover .moa-switch-thumb {
    box-shadow: 0 0 0 8px color-mix(in srgb, var(--moa-color-primary) calc(var(--moa-state-hover) * 100%), transparent);
  }
}
.moa-switch-track:not(:disabled):focus-visible .moa-switch-thumb {
  box-shadow: 0 0 0 12px color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-focus) * 100%), transparent);
}
.moa-switch-track.is-on:not(:disabled):focus-visible .moa-switch-thumb {
  box-shadow: 0 0 0 8px color-mix(in srgb, var(--moa-color-primary) calc(var(--moa-state-focus) * 100%), transparent);
}
/* Pressed handle grows to 28dp around the same center (16dp / 36dp). */
.moa-switch-track:not(:disabled):active .moa-switch-thumb {
  inset-inline-start: 0;
  width: 28px; height: 28px;
  box-shadow: 0 0 0 6px color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-pressed) * 100%), transparent);
}
.moa-switch-track.is-on:not(:disabled):active .moa-switch-thumb {
  inset-inline-start: 20px;
  box-shadow: 0 0 0 6px color-mix(in srgb, var(--moa-color-primary) calc(var(--moa-state-pressed) * 100%), transparent);
}
.moa-switch-label {
  font-size: var(--moa-type-body-large);
  color: var(--moa-color-on-surface);
}
</style>
