<script setup lang="ts">
/**
 * Skeleton loading placeholder (shimmer).
 *
 * Spec sources: M3 has no official skeleton component; the pattern
 * follows AndroidX / Compose placeholder guidance (androidx.compose
 * .material3 has no Skeleton either — community `placeholder` modifier
 * in Accompanist, now deprecated in favour of hand-rolled shimmer).
 * moa mapping: base = surface-variant, highlight = surface-container
 * -highest swept left→right, 1.4s cycle (Accompanist default shimmer
 * duration was 1000ms; slowed slightly so dense lists don't strobe),
 * corner radii from the M3 shape scale tokens. Reduced motion: static
 * surface-variant block, no sweep.
 */
withDefaults(
  defineProps<{
    variant?: 'list' | 'cards' | 'detail' | 'text';
    rows?: number;
  }>(),
  { variant: 'list', rows: 5 },
);
</script>

<template>
  <div class="moa-skeleton" role="status" aria-busy="true" aria-label="loading">
    <template v-if="variant === 'list'">
      <div v-for="i in rows" :key="i" class="sk-row">
        <span class="sk-block sk-avatar" />
        <span class="sk-lines">
          <span class="sk-block sk-line sk-line--title" />
          <span class="sk-block sk-line sk-line--sub" />
        </span>
      </div>
    </template>
    <template v-else-if="variant === 'cards'">
      <div class="sk-cards">
        <div v-for="i in rows" :key="i" class="sk-card">
          <span class="sk-block sk-line sk-line--title" />
          <span class="sk-block sk-line" />
          <span class="sk-block sk-line sk-line--short" />
        </div>
      </div>
    </template>
    <template v-else-if="variant === 'detail'">
      <span class="sk-block sk-line sk-line--headline" />
      <span v-for="i in rows" :key="i" class="sk-block sk-line" :class="{ 'sk-line--short': i === rows }" />
    </template>
    <template v-else>
      <span v-for="i in rows" :key="i" class="sk-block sk-line" :class="{ 'sk-line--short': i === rows }" />
    </template>
  </div>
</template>

<style scoped>
.moa-skeleton { display: flex; flex-direction: column; gap: 12px; width: 100%; }
.sk-block {
  display: block;
  border-radius: var(--moa-radius-sm);
  background: linear-gradient(
    100deg,
    var(--moa-color-surface-variant) 40%,
    var(--moa-color-surface-container-highest, var(--moa-color-surface-variant)) 50%,
    var(--moa-color-surface-variant) 60%
  );
  background-size: 200% 100%;
  animation: moa-shimmer 1.4s linear infinite;
}
@keyframes moa-shimmer {
  from { background-position: 120% 0; }
  to { background-position: -80% 0; }
}
.sk-row { display: flex; align-items: center; gap: 16px; min-height: 56px; padding: 8px 4px; }
.sk-avatar { width: 40px; height: 40px; border-radius: var(--moa-radius-full); flex-shrink: 0; }
.sk-lines { display: flex; flex-direction: column; gap: 8px; flex: 1; min-width: 0; }
.sk-line { height: 14px; width: 100%; }
.sk-line--title { width: 45%; height: 16px; }
.sk-line--sub { width: 70%; height: 12px; }
.sk-line--short { width: 55%; }
.sk-line--headline { width: 40%; height: 28px; border-radius: var(--moa-radius-md); margin-bottom: 8px; }
.sk-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 16px; }
.sk-card {
  display: flex; flex-direction: column; gap: 12px;
  padding: 20px; min-height: 120px;
  border-radius: var(--moa-radius-xl);
  background: var(--moa-color-surface-container-low, transparent);
}
@media (prefers-reduced-motion: reduce) {
  .sk-block { animation: none; background: var(--moa-color-surface-variant); }
}
</style>
