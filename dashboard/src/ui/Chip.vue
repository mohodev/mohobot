<script setup lang="ts">
import Icon from './Icon.vue';
import { vRipple } from './ripple';
import type { IconName } from './icons';

withDefaults(
  defineProps<{
    variant?: 'assist' | 'filter' | 'input' | 'suggestion';
    icon?: IconName;
    selected?: boolean;
    disabled?: boolean;
    closable?: boolean;
    /** Status tint (container surface); overrides the selected tint. */
    tone?: 'neutral' | 'primary' | 'success' | 'warning' | 'error';
  }>(),
  { variant: 'assist' },
);
defineEmits<{ close: [] }>();
</script>

<template>
  <span
    v-ripple="{ disabled: disabled || (!!tone && tone !== 'neutral') }"
    class="moa-chip"
    :class="[
      `is-${variant}`,
      tone && tone !== 'neutral' ? `tone-${tone}` : '',
      { 'is-selected': selected && (!tone || tone === 'neutral'), 'is-disabled': disabled },
    ]"
    :aria-pressed="variant === 'filter' ? !!selected : undefined"
  >
    <Icon v-if="selected && variant === 'filter'" name="check" :size="16" />
    <Icon v-else-if="icon" :name="icon" :size="16" />
    <span class="moa-chip-label"><slot /></span>
    <button
      v-if="closable"
      v-ripple="{ inset: -7 }"
      class="moa-chip-close"
      type="button"
      aria-label="close"
      :disabled="disabled"
      @click.stop="$emit('close')"
    >
      <Icon name="x" :size="14" />
    </button>
  </span>
</template>

<style scoped>
/*
 * State layer (M3): hover 8% / focus 10% / pressed 10% / dragged 16%;
 * disabled content 38% / container 12%.
 * Source: https://m3.material.io/foundations/interaction/states/state-layers
 * Hover/focus/pressed reuse --moa-state-* tokens; dragged is unused
 * (chips are not draggable) and there is no disabled-container token,
 * so the 12% container value is written out below. The layer color is
 * currentColor: on-surface-variant unselected, on-secondary-container
 * selected. Tone chips are status labels, not actions, so they get no
 * state layer. The chip root stays a span (callers may wrap it in a
 * button or nest the close button), so focus also lights up when a
 * wrapping button is :focus-visible; that button keeps the global
 * :focus-visible outline (tokens.css) on top.
 */
.moa-chip {
  position: relative;
  flex-shrink: 0; max-width: 100%;
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
  gap: var(--moa-space-2);
  min-height: 32px;
  padding: 0 var(--moa-space-3);
  border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-sm);
  background: transparent;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-regular);
  white-space: nowrap;
  -webkit-tap-highlight-color: transparent;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    border-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard),
    transform var(--moa-duration-short2) var(--moa-ease-standard);
}
.moa-chip::before {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: currentColor;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--moa-duration-short3) var(--moa-ease-standard);
}
.moa-chip > * { position: relative; }
/* 48dp 最小触控目标（M3）：32dp 视觉 chip 以 pseudo 扩靶区（状态 tone
   chip 是标签不扩）；关闭钮视觉 18dp、靶区 48×48，z-index 压过 chip
   自身的靶区 pseudo，点关闭区不误触 chip 本体。 */
.moa-chip:not(.is-disabled):where(:not(.tone-primary):not(.tone-success):not(.tone-warning):not(.tone-error))::after {
  content: '';
  position: absolute; left: 50%; top: 50%;
  width: max(100%, var(--moa-touch-target));
  height: max(100%, var(--moa-touch-target));
  transform: translate(-50%, -50%);
}
.moa-chip-close { z-index: 1; }
.moa-chip-close::after {
  content: '';
  position: absolute; left: 50%; top: 50%;
  width: var(--moa-touch-target); height: var(--moa-touch-target);
  transform: translate(-50%, -50%);
}
.moa-chip:not(.is-disabled):where(:not(.tone-primary):not(.tone-success):not(.tone-warning):not(.tone-error)):hover::before {
  opacity: var(--moa-state-hover);
}
.moa-chip:not(.is-disabled):where(:not(.tone-primary):not(.tone-success):not(.tone-warning):not(.tone-error)):focus-visible::before,
:global(button:focus-visible) .moa-chip:not(.is-disabled):where(:not(.tone-primary):not(.tone-success):not(.tone-warning):not(.tone-error))::before {
  opacity: var(--moa-state-focus);
}
/* pressed 层由 v-ripple 真扩散替代（见 ripple.ts）；active 缩放保留。 */
.moa-chip:not(.is-disabled):where(:not(.tone-primary):not(.tone-success):not(.tone-warning):not(.tone-error)):active {
  transform: scale(0.97);
}
/* Pressing the close icon is its own target: don't also press the chip. */
.moa-chip:has(> .moa-chip-close:active) { transform: none; }
.moa-chip:has(> .moa-chip-close:active)::before { opacity: 0; }
.moa-chip.is-selected {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  border-color: transparent;
  font-weight: var(--moa-weight-medium);
}
/* tone 状态标签保持 medium（状态可读性），不随未选中降重。 */
.moa-chip:where(.tone-primary, .tone-success, .tone-warning, .tone-error) {
  font-weight: var(--moa-weight-medium);
}
.moa-chip.tone-primary {
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
  border-color: transparent;
}
.moa-chip.tone-success {
  background: var(--moa-color-success-container);
  color: var(--moa-color-on-success-container);
  border-color: transparent;
}
.moa-chip.tone-warning {
  background: var(--moa-color-warning-container);
  color: var(--moa-color-on-warning-container);
  border-color: transparent;
}
.moa-chip.tone-error {
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
  border-color: transparent;
}
/* Disabled (M3): container/outline on-surface 12%, content on-surface
   38% (the close icon inherits the content color). Overrides the
   selected/tone tints above. */
.moa-chip.is-disabled {
  background: color-mix(in srgb, var(--moa-color-on-surface) 12%, transparent);
  border-color: color-mix(in srgb, var(--moa-color-on-surface) 12%, transparent);
  color: color-mix(
    in srgb,
    var(--moa-color-on-surface) calc(var(--moa-disabled-opacity) * 100%),
    transparent
  );
  cursor: not-allowed;
}
.moa-chip-close {
  position: relative;
  display: inline-flex;
  border: 0; background: transparent; padding: 2px;
  border-radius: var(--moa-radius-full);
  cursor: pointer; color: inherit;
  -webkit-tap-highlight-color: transparent;
  transition:
    background-color var(--moa-duration-short3) var(--moa-ease-standard),
    transform var(--moa-duration-short2) var(--moa-ease-standard);
}
.moa-chip-close:not(:disabled):hover {
  background: color-mix(in srgb, currentColor calc(var(--moa-state-hover) * 100%), transparent);
}
.moa-chip-close:not(:disabled):focus-visible {
  background: color-mix(in srgb, currentColor calc(var(--moa-state-focus) * 100%), transparent);
}
.moa-chip-close:not(:disabled):active { transform: scale(0.9); }
.moa-chip-close:disabled { cursor: not-allowed; }
@media (prefers-reduced-motion: reduce) {
  .moa-chip:active, .moa-chip-close:active { transform: none; }
}
</style>
