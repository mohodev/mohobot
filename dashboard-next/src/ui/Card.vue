<script setup lang="ts">
withDefaults(
  defineProps<{
    variant?: 'elevated' | 'filled' | 'outlined';
    padding?: 'none' | 'md' | 'lg';
  }>(),
  { variant: 'filled', padding: 'md' },
);
</script>

<template>
  <section class="moa-card" :class="[`is-${variant}`, `pad-${padding}`]">
    <header v-if="$slots.header" class="moa-card-header">
      <slot name="header" />
    </header>
    <slot />
    <footer v-if="$slots.footer" class="moa-card-footer">
      <slot name="footer" />
    </footer>
  </section>
</template>

<style scoped>
.moa-card {
  border-radius: var(--moa-radius-card);
  color: var(--moa-color-on-surface);
}
.moa-card.is-filled { background: var(--moa-color-surface-container-low); }
.moa-card.is-elevated {
  background: var(--moa-color-surface-container-lowest);
  box-shadow: var(--moa-shadow-menu);
}
.moa-card.is-outlined {
  background: var(--moa-color-surface);
  border: 1px solid var(--moa-color-outline-variant);
}
.moa-card.pad-md { padding: var(--moa-space-4); }
.moa-card.pad-lg { padding: var(--moa-space-6); }
.moa-card.pad-none { padding: 0; }
.moa-card-header {
  display: flex; align-items: center; gap: var(--moa-space-3);
  margin-bottom: var(--moa-space-3);
  font-size: var(--moa-type-title-medium);
  font-weight: var(--moa-weight-medium);
}
.moa-card-footer {
  display: flex; align-items: center; gap: var(--moa-space-2);
  margin-top: var(--moa-space-4);
}
</style>
