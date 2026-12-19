<script setup lang="ts">
import { computed } from 'vue';
import IconButton from './IconButton.vue';

const props = withDefaults(
  defineProps<{ modelValue: number; totalPages: number; siblings?: number }>(),
  { siblings: 1 },
);
const emit = defineEmits<{ 'update:modelValue': [page: number] }>();

const pages = computed<(number | '…')[]>(() => {
  const total = props.totalPages;
  const current = props.modelValue;
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const result: (number | '…')[] = [1];
  const start = Math.max(2, current - props.siblings);
  const end = Math.min(total - 1, current + props.siblings);
  if (start > 2) result.push('…');
  for (let p = start; p <= end; p++) result.push(p);
  if (end < total - 1) result.push('…');
  result.push(total);
  return result;
});
function go(page: number) {
  const target = Math.min(props.totalPages, Math.max(1, page));
  if (target !== props.modelValue) emit('update:modelValue', target);
}
</script>

<template>
  <nav class="moa-pagination" aria-label="pagination">
    <IconButton
      icon="chevronLeft"
      label="previous page"
      size="sm"
      :disabled="modelValue <= 1"
      @click="go(modelValue - 1)"
    />
    <template v-for="(page, index) in pages" :key="`${page}-${index}`">
      <span v-if="page === '…'" class="moa-pagination-gap">…</span>
      <button
        v-else
        class="moa-pagination-page"
        :class="{ 'is-active': page === modelValue }"
        type="button"
        :aria-current="page === modelValue ? 'page' : undefined"
        @click="go(page)"
      >
        {{ page }}
      </button>
    </template>
    <IconButton
      icon="chevronRight"
      label="next page"
      size="sm"
      :disabled="modelValue >= totalPages"
      @click="go(modelValue + 1)"
    />
  </nav>
</template>

<style scoped>
.moa-pagination { display: flex; align-items: center; gap: var(--moa-space-1); }
.moa-pagination-page {
  min-width: 36px; height: 36px;
  padding: 0 var(--moa-space-2);
  border: 0; border-radius: var(--moa-radius-full);
  background: transparent;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-medium);
  cursor: pointer;
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-pagination-page:hover {
  background: color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent);
}
.moa-pagination-page.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.moa-pagination-gap { color: var(--moa-color-on-surface-variant); padding: 0 var(--moa-space-1); }
</style>
