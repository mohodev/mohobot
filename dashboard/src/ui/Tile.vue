<script setup lang="ts">
import Icon from './Icon.vue';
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
.moa-tile {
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
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-tile.is-active {
  background: var(--moa-tile-active-bg);
  color: var(--moa-tile-active-fg);
}
.moa-tile.is-unavailable { opacity: var(--moa-tile-unavailable-opacity); cursor: not-allowed; }
.moa-tile:disabled:not(.is-unavailable) { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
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
