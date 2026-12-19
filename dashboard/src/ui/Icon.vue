<script setup lang="ts">
import { computed } from 'vue';
import { ICONS, type IconName } from './icons';

const props = withDefaults(
  defineProps<{ name: IconName; size?: number | string }>(),
  { size: 20 },
);
const markup = computed(() => ICONS[props.name]);
</script>

<template>
  <svg
    class="moa-icon"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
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
