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
    <span class="moa-empty-icon" aria-hidden="true"><Icon :name="icon" :size="32" /></span>
    <p class="moa-empty-title">{{ title }}</p>
    <p v-if="description" class="moa-empty-desc">{{ description }}</p>
    <div v-if="$slots.default" class="moa-empty-actions"><slot /></div>
  </div>
</template>

<style scoped>
/* Settings 空状态语言：居中大图标盘 → 标题 → 说明 → 单一行动，
   文本限宽居中（Pad 大面也不拉满）。 */
.moa-empty {
  display: flex; flex-direction: column; align-items: center;
  padding: 48px var(--moa-space-6);
  text-align: center;
}
.moa-empty-icon {
  display: flex; align-items: center; justify-content: center;
  width: 72px; height: 72px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  margin-bottom: var(--moa-space-5);
}
.moa-empty-title {
  margin: 0; max-width: 480px;
  font-size: var(--moa-type-title-large);
  line-height: var(--moa-type-title-large-line);
  font-weight: var(--moa-weight-medium);
  color: var(--moa-color-on-surface);
  text-wrap: balance;
}
.moa-empty-desc {
  margin: var(--moa-space-2) 0 0; max-width: 400px;
  font-size: var(--moa-type-body-medium);
  line-height: var(--moa-type-body-medium-line);
  color: var(--moa-color-on-surface-variant);
  text-wrap: balance;
}
.moa-empty-actions {
  display: flex; flex-wrap: wrap; justify-content: center;
  gap: var(--moa-space-3);
  margin-top: var(--moa-space-6);
}
</style>
