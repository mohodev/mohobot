<script setup lang="ts">
import { ref, watch } from 'vue';

/**
 * Image/avatar fade-in over a placeholder block.
 * M3 motion: content fade-through uses duration-medium2 (300ms)
 * standard easing; placeholder = surface-variant so layout holds
 * its box while bytes arrive (no CLS, no white flash).
 */
const props = withDefaults(
  defineProps<{ src?: string; alt?: string; radius?: string }>(),
  { alt: '', radius: 'var(--moa-radius-md)' },
);
const emit = defineEmits<{ error: []; load: [] }>();
const loaded = ref(false);
const failed = ref(false);
watch(
  () => props.src,
  () => { loaded.value = false; failed.value = false; },
);
function onLoad() { loaded.value = true; emit('load'); }
function onError() { failed.value = true; emit('error'); }
</script>

<template>
  <span class="moa-fade-img" :style="{ borderRadius: radius }">
    <img
      v-if="src && !failed"
      :src="src"
      :alt="alt"
      loading="lazy"
      :class="{ 'is-loaded': loaded }"
      @load="onLoad"
      @error="onError"
    />
    <slot v-if="!src || failed" />
  </span>
</template>

<style scoped>
.moa-fade-img {
  display: inline-flex; align-items: center; justify-content: center;
  overflow: hidden; flex-shrink: 0;
  background: var(--moa-color-surface-variant);
}
.moa-fade-img img {
  width: 100%; height: 100%; object-fit: cover; display: block;
  opacity: 0;
  transition: opacity var(--moa-duration-medium2) var(--moa-ease-standard);
}
.moa-fade-img img.is-loaded { opacity: 1; }
@media (prefers-reduced-motion: reduce) {
  .moa-fade-img img { transition: none; }
}
</style>
