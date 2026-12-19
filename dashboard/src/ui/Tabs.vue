<script setup lang="ts">
import Icon from './Icon.vue';
import type { IconName } from './icons';

export interface TabItem {
  value: string;
  label: string;
  icon?: IconName;
  disabled?: boolean;
  badge?: string | number;
}

withDefaults(
  defineProps<{ modelValue: string; items: TabItem[]; variant?: 'primary' | 'segmented' }>(),
  { variant: 'primary' },
);
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
</script>

<template>
  <div class="moa-tabs" :class="`is-${variant}`" role="tablist">
    <button
      v-for="item in items"
      :key="item.value"
      class="moa-tab"
      :class="{ 'is-active': item.value === modelValue }"
      type="button"
      role="tab"
      :aria-selected="item.value === modelValue"
      :disabled="item.disabled"
      @click="emit('update:modelValue', item.value)"
    >
      <Icon v-if="item.icon" :name="item.icon" :size="18" :filled="item.value === modelValue" />
      <span>{{ item.label }}</span>
      <span v-if="item.badge !== undefined" class="moa-tab-badge">{{ item.badge }}</span>
    </button>
  </div>
</template>

<style scoped>
.moa-tabs { display: flex; gap: var(--moa-space-1); }
.moa-tabs.is-primary {
  border-bottom: 1px solid var(--moa-color-outline-variant);
  overflow-x: auto;
}
.moa-tab {
  position: relative;
  display: inline-flex; align-items: center; gap: var(--moa-space-2);
  min-height: 48px;
  padding: 0 var(--moa-space-4);
  border: 0; background: transparent;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-medium);
  cursor: pointer; white-space: nowrap;
  transition: color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-tab:disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-tabs.is-primary .moa-tab::after {
  content: '';
  position: absolute; inset-inline: var(--moa-space-4); bottom: 0;
  height: 3px; border-radius: 3px 3px 0 0;
  background: var(--moa-color-primary);
  transform: scaleX(0);
  transition: transform var(--moa-duration-medium1) var(--moa-ease-standard);
}
.moa-tabs.is-primary .moa-tab.is-active { color: var(--moa-color-primary); }
.moa-tabs.is-primary .moa-tab.is-active::after { transform: scaleX(1); }
.moa-tabs.is-segmented {
  padding: var(--moa-space-1);
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-surface-container-high);
  width: fit-content;
}
.moa-tabs.is-segmented .moa-tab {
  min-height: 36px; border-radius: var(--moa-radius-full);
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-tabs.is-segmented .moa-tab.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.moa-tab-badge {
  min-width: 20px; padding: 0 6px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-error);
  color: var(--moa-color-on-error);
  font-size: var(--moa-type-label-small);
  line-height: 18px; text-align: center;
}
</style>
