<script setup lang="ts">
import Icon from './Icon.vue';
import { vRipple } from './ripple';
import type { IconName } from './icons';

// QS quick-settings tile (SystemUI §2): 80px tall, 28px radius, icon 20,
// label 14px/500; active = primary + on-primary, inactive =
// surface-container-high + on-surface, unavailable = inactive at alpha.
withDefaults(
  defineProps<{
    icon: IconName;
    label: string;
    sublabel?: string;
    active?: boolean;
    disabled?: boolean;
    unavailable?: boolean;
  }>(),
  {},
);
</script>

<template>
  <button
    v-ripple
    class="moa-tile"
    :class="{ 'is-active': active, 'is-unavailable': unavailable }"
    type="button"
    :disabled="disabled || unavailable"
    :aria-pressed="active === undefined ? undefined : active"
  >
    <span class="moa-tile-icon"><Icon :name="icon" :size="20" :filled="!!active" /></span>
    <span class="moa-tile-text">
      <span class="moa-tile-label">{{ label }}</span>
      <span v-if="sublabel" class="moa-tile-sublabel">{{ sublabel }}</span>
    </span>
    <span v-if="$slots.trailing" class="moa-tile-trailing">
      <slot name="trailing" />
    </span>
  </button>
</template>

<style scoped>
/*
 * State layer (M3): hover 8% / focus 10% / pressed 10% / dragged 16%;
 * disabled content 38% / container 12%.
 * Source: https://m3.material.io/foundations/interaction/states/state-layers
 * Hover/focus/pressed reuse --moa-state-* tokens; dragged is unused
 * (tiles are not draggable) and there is no disabled-container token,
 * so the 12% container value is written out below. The layer color is
 * currentColor: on-surface when inactive, on-primary when active.
 * Focus keeps the global :focus-visible outline (tokens.css) on top.
 */
.moa-tile {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
  width: 100%;
  min-height: var(--moa-tile-height);
  padding: var(--moa-tile-padding) var(--moa-tile-padding-start);
  border: 0;
  border-radius: var(--moa-radius-tile);
  background: var(--moa-tile-inactive-bg);
  color: var(--moa-tile-inactive-fg);
  text-align: start;
  cursor: pointer;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard),
    transform var(--moa-duration-short2) var(--moa-ease-standard);
}
.moa-tile::before {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: currentColor;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--moa-duration-short3) var(--moa-ease-standard);
}
.moa-tile > * { position: relative; }
.moa-tile:not(:disabled):hover::before { opacity: var(--moa-state-hover); }
.moa-tile:not(:disabled):focus-visible::before { opacity: var(--moa-state-focus); }
/* pressed 层由 v-ripple 真扩散替代（见 ripple.ts）；active 缩放保留。 */
.moa-tile:not(:disabled):active { transform: scale(0.98); }
.moa-tile.is-active {
  background: var(--moa-tile-active-bg);
  color: var(--moa-tile-active-fg);
}
.moa-tile.is-unavailable { opacity: var(--moa-tile-unavailable-opacity); cursor: not-allowed; }
/* Disabled (M3): container on-surface 12%, content on-surface 38%.
   Unavailable keeps the QS whole-tile alpha above instead. */
.moa-tile:disabled:not(.is-unavailable) {
  background: color-mix(in srgb, var(--moa-color-on-surface) 12%, transparent);
  color: color-mix(
    in srgb,
    var(--moa-color-on-surface) calc(var(--moa-disabled-opacity) * 100%),
    transparent
  );
  cursor: not-allowed;
}
@media (prefers-reduced-motion: reduce) {
  .moa-tile:not(:disabled):active { transform: none; }
}
.moa-tile-icon { display: inline-flex; flex: none; }
.moa-tile-text { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.moa-tile-label {
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-medium);
  line-height: var(--moa-type-label-large-line);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.moa-tile-sublabel {
  font-size: var(--moa-type-body-small);
  line-height: var(--moa-type-body-small-line);
  opacity: 0.75;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.moa-tile-trailing { display: inline-flex; flex: none; }
</style>
