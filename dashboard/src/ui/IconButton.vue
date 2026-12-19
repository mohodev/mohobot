<script setup lang="ts">
import Icon from './Icon.vue';
import { vRipple } from './ripple';
import type { IconName } from './icons';

withDefaults(
  defineProps<{
    icon: IconName;
    label: string;
    variant?: 'standard' | 'tonal' | 'filled' | 'outlined';
    size?: 'sm' | 'md' | 'lg';
    active?: boolean;
    disabled?: boolean;
  }>(),
  { variant: 'standard', size: 'md' },
);
</script>

<template>
  <button
    v-ripple
    class="moa-icon-btn"
    :class="[`is-${variant}`, `is-${size}`, { 'is-active': active }]"
    type="button"
    :disabled="disabled"
    :aria-label="label"
    :title="label"
    :aria-pressed="active === undefined ? undefined : active"
  >
    <Icon :name="icon" :size="size === 'sm' ? 20 : 24" :filled="!!active" />
  </button>
</template>

<style scoped>
/*
 * M3 icon button（默认档）：40×40 全圆容器、图标 24。
 * 配色：standard=透明+on-surface-variant、tonal=secondary-container/
 * on-secondary-container、filled=primary/on-primary、outlined=透明+
 * 1px outline-variant+on-surface-variant；选中（active）统一落
 * secondary-container/on-secondary-container。state layer 以内容色
 * 叠加：hover 8%、focus/pressed 10%（--moa-state-*）。disabled：
 * 有容器档容器 on-surface 12%、图标 on-surface 38%（standard/
 * outlined 容器保持透明，outlined 描边 12%）。
 * sm（32，图标 20）/lg（48）为本项目密度档，沿用同一配色。
 */
.moa-icon-btn {
  position: relative;
  --btn-container: transparent;
  --btn-content: var(--moa-color-on-surface-variant);
  --btn-state: var(--btn-content);
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 40px; height: 40px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--moa-radius-full);
  background: var(--btn-container);
  color: var(--btn-content);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    border-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-icon-btn.is-sm { width: 32px; height: 32px; }
.moa-icon-btn.is-lg { width: 48px; height: 48px; }

/* state layer：inset 阴影叠在容器色之上、图标之下 */
.moa-icon-btn:not(:disabled):hover {
  box-shadow: inset 0 0 0 999px
    color-mix(in srgb, var(--btn-state) calc(var(--moa-state-hover) * 100%), transparent);
}
.moa-icon-btn:not(:disabled):focus-visible {
  box-shadow: inset 0 0 0 999px
    color-mix(in srgb, var(--btn-state) calc(var(--moa-state-focus) * 100%), transparent);
}
/* pressed 层由 v-ripple 真扩散替代（10% currentColor，见 ripple.ts）。 */
/* 48dp 最小触控目标（M3）：视觉容器不变，pseudo 扩靶区到至少 48×48；
   ripple 裁剪层在容器内，不裁 pseudo（见 ripple.ts）。 */
.moa-icon-btn::after {
  content: '';
  position: absolute; left: 50%; top: 50%;
  width: max(100%, var(--moa-touch-target));
  height: max(100%, var(--moa-touch-target));
  transform: translate(-50%, -50%);
}

.moa-icon-btn.is-tonal {
  --btn-container: var(--moa-color-secondary-container);
  --btn-content: var(--moa-color-on-secondary-container);
}
.moa-icon-btn.is-filled {
  --btn-container: var(--moa-color-primary);
  --btn-content: var(--moa-color-on-primary);
}
.moa-icon-btn.is-outlined { border-color: var(--moa-color-outline-variant); }
.moa-icon-btn.is-active {
  --btn-container: var(--moa-color-secondary-container);
  --btn-content: var(--moa-color-on-secondary-container);
  border-color: transparent;
}

.moa-icon-btn:disabled {
  --btn-container: color-mix(in srgb, var(--moa-color-on-surface) 12%, transparent);
  --btn-content: color-mix(
    in srgb,
    var(--moa-color-on-surface) calc(var(--moa-disabled-opacity) * 100%),
    transparent
  );
  cursor: not-allowed;
}
.moa-icon-btn.is-standard:disabled,
.moa-icon-btn.is-outlined:disabled {
  --btn-container: transparent;
}
.moa-icon-btn.is-outlined:disabled {
  border-color: color-mix(in srgb, var(--moa-color-on-surface) 12%, transparent);
}
</style>
