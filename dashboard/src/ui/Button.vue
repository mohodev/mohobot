<script setup lang="ts">
import Icon from './Icon.vue';
import { vRipple } from './ripple';
import type { IconName } from './icons';

withDefaults(
  defineProps<{
    variant?: 'filled' | 'tonal' | 'outlined' | 'text' | 'danger';
    size?: 'sm' | 'md' | 'lg';
    icon?: IconName;
    loading?: boolean;
    disabled?: boolean;
    block?: boolean;
    type?: 'button' | 'submit' | 'reset';
  }>(),
  { variant: 'filled', size: 'md', type: 'button' },
);
</script>

<template>
  <button
    v-ripple
    class="moa-btn"
    :class="[
      `is-${variant}`,
      `is-${size}`,
      { 'is-block': block, 'has-icon': icon || loading, 'is-loading': loading },
    ]"
    :type="type"
    :disabled="disabled || loading"
    :aria-busy="loading || undefined"
  >
    <span v-if="loading" class="moa-btn-spinner" aria-hidden="true" />
    <Icon v-else-if="icon" :name="icon" :size="18" />
    <span class="moa-btn-label"><slot /></span>
  </button>
</template>

<style scoped>
/*
 * M3 common button（默认档）：高 40、全圆角（full）、label-large
 * （14/20、weight 500、字距 0.1px）、左右内边距 24（带前置图标时
 * 图标侧 16）、图标 18、图标与标签间距 8；text 档内边距 12。
 * 配色：filled=primary/on-primary、tonal=secondary-container/
 * on-secondary-container、outlined=透明+1px outline+primary 标签、
 * text=透明+primary 标签。state layer 以内容色叠加：hover 8%、
 * focus/pressed 10%（--moa-state-*）。disabled：容器 on-surface
 * 12%、内容 on-surface 38%（outlined/text 容器保持透明，描边 12%）。
 * sm（32）/lg（48）为本项目密度档，沿用同一配色与 state layer。
 */
.moa-btn {
  position: relative;
  --btn-container: transparent;
  --btn-content: var(--moa-color-primary);
  --btn-state: var(--btn-content);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--moa-space-2);
  max-width: 100%;
  min-height: 40px;
  padding: 0 var(--moa-space-6);
  border: 1px solid transparent;
  border-radius: var(--moa-radius-full);
  background: var(--btn-container);
  color: var(--btn-content);
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-medium);
  line-height: var(--moa-type-label-large-line);
  letter-spacing: 0.1px;
  white-space: nowrap;
  user-select: none;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    border-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-btn.has-icon { padding-left: var(--moa-space-4); }
.moa-btn.is-sm {
  min-height: 32px;
  padding: 0 var(--moa-space-4);
  font-size: var(--moa-type-label-medium);
  line-height: var(--moa-type-label-medium-line);
}
.moa-btn.is-sm.has-icon { padding-left: var(--moa-space-3); }
.moa-btn.is-lg { min-height: 48px; }
.moa-btn.is-block { width: 100%; }
.moa-btn-label { overflow: hidden; text-overflow: ellipsis; }

/* state layer：inset 阴影叠在容器色之上、内容之下 */
.moa-btn:not(:disabled):hover {
  box-shadow: inset 0 0 0 999px
    color-mix(in srgb, var(--btn-state) calc(var(--moa-state-hover) * 100%), transparent);
}
.moa-btn:not(:disabled):focus-visible {
  box-shadow: inset 0 0 0 999px
    color-mix(in srgb, var(--btn-state) calc(var(--moa-state-focus) * 100%), transparent);
}
/* pressed 层由 v-ripple 真扩散替代（10% currentColor，见 ripple.ts）。 */
/* 48dp 最小触控目标（M3）：视觉容器不变，pseudo 扩靶区到至少 48×48；
   ripple 裁剪层在容器内，不裁 pseudo（见 ripple.ts）。 */
.moa-btn::after {
  content: '';
  position: absolute; left: 50%; top: 50%;
  width: max(100%, var(--moa-touch-target));
  height: max(100%, var(--moa-touch-target));
  transform: translate(-50%, -50%);
}

.moa-btn.is-filled {
  --btn-container: var(--moa-color-primary);
  --btn-content: var(--moa-color-on-primary);
}
.moa-btn.is-tonal {
  --btn-container: var(--moa-color-secondary-container);
  --btn-content: var(--moa-color-on-secondary-container);
}
.moa-btn.is-outlined { border-color: var(--moa-color-outline); }
.moa-btn.is-text { padding: 0 var(--moa-space-3); }
.moa-btn.is-danger {
  --btn-container: var(--moa-color-error);
  --btn-content: var(--moa-color-on-error);
}

/* loading 借用 disabled 阻断点击，但保留容器色强调，只换光标 */
.moa-btn.is-loading { cursor: wait; }
.moa-btn:disabled:not(.is-loading) {
  --btn-container: color-mix(in srgb, var(--moa-color-on-surface) 12%, transparent);
  --btn-content: color-mix(
    in srgb,
    var(--moa-color-on-surface) calc(var(--moa-disabled-opacity) * 100%),
    transparent
  );
  cursor: not-allowed;
}
.moa-btn.is-outlined:disabled:not(.is-loading),
.moa-btn.is-text:disabled:not(.is-loading) {
  --btn-container: transparent;
}
.moa-btn.is-outlined:disabled:not(.is-loading) {
  border-color: color-mix(in srgb, var(--moa-color-on-surface) 12%, transparent);
}

.moa-btn-spinner {
  width: 18px; height: 18px; flex: none;
  border-radius: 50%;
  border: 2px solid currentColor;
  border-top-color: transparent;
  animation: moa-spin 0.8s linear infinite;
}
@keyframes moa-spin { to { transform: rotate(360deg); } }
</style>
