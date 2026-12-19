<script setup lang="ts">
import { computed } from 'vue';
import IconButton from './IconButton.vue';
import { vRipple } from './ripple';

// Targets follow the M3 48dp minimum with a 40dp state-layer visual;
// the current page is exposed with aria-current="page" and every page
// button carries an explicit "Page N" accessible name.
const props = withDefaults(
  defineProps<{
    modelValue: number;
    totalPages: number;
    siblings?: number;
    ariaLabel?: string;
  }>(),
  { siblings: 1, ariaLabel: 'pagination' },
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
  <nav class="moa-pagination" :aria-label="ariaLabel">
    <IconButton
      class="moa-pagination-nav"
      icon="chevronLeft"
      label="previous page"
      size="sm"
      :disabled="modelValue <= 1"
      @click="go(modelValue - 1)"
    />
    <template v-for="(page, index) in pages" :key="`${page}-${index}`">
      <span v-if="page === '…'" class="moa-pagination-gap" aria-hidden="true">…</span>
      <button
        v-else
        v-ripple="{ inset: 4 }"
        class="moa-pagination-page"
        :class="{ 'is-active': page === modelValue }"
        type="button"
        :aria-label="`Page ${page}`"
        :aria-current="page === modelValue ? 'page' : undefined"
        @click="go(page)"
      >
        {{ page }}
      </button>
    </template>
    <IconButton
      class="moa-pagination-nav"
      icon="chevronRight"
      label="next page"
      size="sm"
      :disabled="modelValue >= totalPages"
      @click="go(modelValue + 1)"
    />
  </nav>
</template>

<style scoped>
.moa-pagination {
  display: flex; align-items: center; justify-content: center;
  flex-wrap: wrap;
}
/* Prev/next: widen IconButton's 32dp small box to the 48dp target while
   keeping the hover/focus state layer at 40dp. */
.moa-pagination :deep(.moa-pagination-nav) {
  width: var(--moa-touch-target); height: var(--moa-touch-target);
  -webkit-tap-highlight-color: transparent;
}
.moa-pagination :deep(.moa-pagination-nav:not(:disabled):hover) {
  box-shadow: none; /* 40dp 视觉层由下面的径向渐变画，不铺满 48dp 靶区 */
  background: radial-gradient(
    circle 20px at center,
    color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent) 20px,
    transparent 20px
  );
}
.moa-pagination :deep(.moa-pagination-nav:focus-visible) {
  box-shadow: none;
  outline-offset: -4px;
  background: radial-gradient(
    circle 20px at center,
    color-mix(in srgb, var(--moa-color-primary) 10%, transparent) 20px,
    transparent 20px
  );
}
.moa-pagination-page {
  position: relative;
  isolation: isolate;
  /* 48dp target; the painted circle below is the 40dp state layer. */
  min-width: var(--moa-touch-target); height: var(--moa-touch-target);
  padding: 0 var(--moa-space-2);
  border: 0; border-radius: var(--moa-radius-full);
  background: transparent;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-large);
  line-height: var(--moa-type-label-large-line);
  font-weight: var(--moa-weight-regular);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition: color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-pagination-page::before {
  content: '';
  position: absolute; z-index: -1; top: 50%; left: 50%;
  width: 40px; height: 40px;
  /* Wide page numbers (3+ digits) grow the pill past 40dp. */
  min-width: calc(100% - 8px);
  transform: translate(-50%, -50%);
  border-radius: var(--moa-radius-full);
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-pagination-page:hover::before {
  background: color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent);
}
/* pressed 层由 v-ripple 真扩散替代（见 ripple.ts）。 */
/* 2px primary focus ring (global rule) on the 40dp visual. */
.moa-pagination-page:focus-visible { outline-offset: -4px; }
.moa-pagination-page:focus-visible::before {
  background: color-mix(in srgb, var(--moa-color-primary) 10%, transparent);
}
.moa-pagination-page.is-active {
  color: var(--moa-color-on-secondary-container);
  font-weight: var(--moa-weight-medium);
}
.moa-pagination-page.is-active::before {
  background: var(--moa-color-secondary-container);
}
.moa-pagination-page.is-active:hover::before {
  background: color-mix(
    in srgb,
    var(--moa-color-on-secondary-container) 8%,
    var(--moa-color-secondary-container)
  );
}
.moa-pagination-gap {
  color: var(--moa-color-on-surface-variant);
  padding: 0 var(--moa-space-1);
  user-select: none;
}
</style>
