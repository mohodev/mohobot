<script setup lang="ts">
import Icon from './Icon.vue';
import type { IconName } from './icons';

withDefaults(
  defineProps<{ icon?: IconName; title: string; description?: string }>(),
  { icon: 'box' },
);
</script>

<template>
  <div class="moa-empty">
    <span class="moa-empty-icon"><Icon :name="icon" :size="28" /></span>
    <p class="moa-empty-title">{{ title }}</p>
    <p v-if="description" class="moa-empty-desc">{{ description }}</p>
    <div v-if="$slots.default" class="moa-empty-actions"><slot /></div>
  </div>
</template>

<style scoped>
.moa-empty {
  display: flex; flex-direction: column; align-items: center;
  gap: var(--moa-space-2);
  padding: var(--moa-space-8) var(--moa-space-4);
  text-align: center;
}
.moa-empty-icon {
  display: flex; align-items: center; justify-content: center;
  width: 64px; height: 64px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface-variant);
  margin-bottom: var(--moa-space-2);
}
.moa-empty-title {
  margin: 0;
  font-size: var(--moa-type-title-medium);
  font-weight: var(--moa-weight-medium);
  color: var(--moa-color-on-surface);
}
.moa-empty-desc {
  margin: 0; max-width: 420px;
  font-size: var(--moa-type-body-medium);
  color: var(--moa-color-on-surface-variant);
}
.moa-empty-actions {
  display: flex; gap: var(--moa-space-2);
  margin-top: var(--moa-space-4);
}
</style>
