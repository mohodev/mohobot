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
/*
 * 分组卡（pad-10 精修）：
 * - 外角 28px（--moa-radius-xl）/ 内角 4px（--moa-radius-xs）是 Android
 *   Settings expressive 分组列表的视觉语言（首/末项大圆角、中间项小内角），
 *   出处为二手观察（https://julespvx.fr/en/works/compose-settings-ui），
 *   不是 M3 官方 card token，也未核实为 AOSP 公开常量，不冒充官方数值；
 *   本卡是单个分组容器，故四角统一取外角 28，内角仅以变量暴露给
 *   slot 内的分组行自取。
 * - footer 分隔线遵循 M3 divider：1px、outline-variant，且只横跨内容区
 *   （卡片 padding 即 inset，对齐内容起止），不贴卡片边缘全宽出血
 *   （https://m3.material.io/components/dividers）。
 */
.moa-card {
  --moa-card-inner-radius: var(--moa-radius-xs);
  min-width: 0;
  border-radius: var(--moa-radius-xl);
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
  line-height: var(--moa-type-title-medium-line);
  font-weight: var(--moa-weight-medium);
}
.moa-card-footer {
  display: flex; align-items: center; gap: var(--moa-space-2);
  margin-top: var(--moa-space-4);
  padding-top: var(--moa-space-3);
  border-top: 1px solid var(--moa-color-outline-variant);
}
/* pad-none 时内容贴边，footer 自行补回内容 inset，分隔线随之 inset。 */
.moa-card.pad-none .moa-card-footer {
  margin-inline: var(--moa-space-4);
  margin-bottom: var(--moa-space-4);
}
</style>
