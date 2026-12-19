<script setup lang="ts">
import { computed } from 'vue';
import { ICONS, ICONS_FILLED, type IconName } from './icons';

// Material Symbols Rounded glyph. `filled` selects the FILL 1 variant,
// used for active/selected surfaces (QS tile on, nav selected) the way
// AOSP SystemUI fills the on-state tile icon.
const props = withDefaults(
  defineProps<{ name: IconName; size?: number | string; filled?: boolean }>(),
  { size: 20, filled: false },
);
const markup = computed(() =>
  props.filled ? ICONS_FILLED[props.name] : ICONS[props.name],
);
</script>

<template>
  <svg
    class="moa-icon"
    :width="size"
    :height="size"
    viewBox="0 -960 960 960"
    fill="currentColor"
    aria-hidden="true"
    v-html="markup"
  />
</template>

<style scoped>
.moa-icon {
  flex: none;
  display: inline-block;
  vertical-align: middle;
}
</style>
