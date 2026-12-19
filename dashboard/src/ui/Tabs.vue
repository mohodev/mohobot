<script setup lang="ts">
import { computed, ref } from 'vue';
import Icon from './Icon.vue';
import { vRipple } from './ripple';
import type { IconName } from './icons';

export interface TabItem {
  value: string;
  label: string;
  icon?: IconName;
  disabled?: boolean;
  badge?: string | number;
}

// M3 Tabs: 48dp container, 3dp primary active indicator (min length 24dp,
// 3dp top corners), 24dp icon, 1dp outline-variant divider.
// Keyboard follows the WAI-ARIA APG tabs pattern: roving tabindex (the
// tablist is a single Tab stop on the selected tab), ArrowLeft/ArrowRight
// move + activate with wrap-around skipping disabled tabs, Home/End jump
// to the first/last enabled tab. Enter/Space stay native button clicks.
const props = withDefaults(
  defineProps<{
    modelValue: string;
    items: TabItem[];
    variant?: 'primary' | 'segmented';
    ariaLabel?: string;
  }>(),
  { variant: 'primary' },
);
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

const root = ref<HTMLElement | null>(null);

// Roving tabindex anchor: the selected tab, or the first enabled tab when
// the selection is missing/disabled so the tablist stays reachable.
const tabbableValue = computed(() => {
  const selected = props.items.find((item) => item.value === props.modelValue);
  if (selected && !selected.disabled) return selected.value;
  return props.items.find((item) => !item.disabled)?.value;
});

function onKeydown(event: KeyboardEvent, index: number) {
  const rtl = root.value?.closest('[dir="rtl"]') != null;
  const forward = rtl ? 'ArrowLeft' : 'ArrowRight';
  const backward = rtl ? 'ArrowRight' : 'ArrowLeft';
  if (![forward, backward, 'Home', 'End'].includes(event.key)) return;
  const enabled = props.items
    .map((item, i) => (item.disabled ? -1 : i))
    .filter((i) => i >= 0);
  if (enabled.length === 0) return;
  let target: number;
  if (event.key === 'Home') target = enabled[0];
  else if (event.key === 'End') target = enabled[enabled.length - 1];
  else {
    const step = event.key === forward ? 1 : -1;
    const pos = enabled.indexOf(index);
    target = enabled[(pos + step + enabled.length) % enabled.length];
  }
  event.preventDefault();
  emit('update:modelValue', props.items[target].value);
  const el = root.value?.querySelectorAll<HTMLElement>('[role="tab"]')[target];
  el?.focus();
  el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
</script>

<template>
  <div
    ref="root"
    class="moa-tabs"
    :class="`is-${variant}`"
    role="tablist"
    aria-orientation="horizontal"
    :aria-label="ariaLabel"
  >
    <button
      v-for="(item, index) in items"
      v-ripple
      :key="item.value"
      class="moa-tab"
      :class="{ 'is-active': item.value === modelValue }"
      type="button"
      role="tab"
      :aria-selected="item.value === modelValue"
      :tabindex="item.value === tabbableValue ? 0 : -1"
      :disabled="item.disabled"
      @click="emit('update:modelValue', item.value)"
      @keydown="onKeydown($event, index)"
    >
      <Icon v-if="item.icon" :name="item.icon" :size="variant === 'segmented' ? 18 : 24"  :filled="item.value === modelValue" />
      <span>{{ item.label }}</span>
      <span v-if="item.badge !== undefined" class="moa-tab-badge">{{ item.badge }}</span>
    </button>
  </div>
</template>

<style scoped>
.moa-tabs { display: flex; gap: var(--moa-space-1); }
.moa-tabs.is-primary {
  border-bottom: 1px solid var(--moa-color-outline-variant);
  overflow-x: auto;
  scrollbar-width: none;
}
.moa-tabs.is-primary::-webkit-scrollbar { display: none; }
.moa-tab {
  position: relative;
  display: inline-flex; align-items: center; justify-content: center;
  gap: var(--moa-space-2);
  /* 48dp touch target (M3 minimum), also as minimum width. */
  min-width: var(--moa-touch-target);
  min-height: var(--moa-touch-target);
  padding: 0 var(--moa-space-4);
  border: 0; background: transparent;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-large);
  line-height: var(--moa-type-label-large-line);
  /* 未选中 regular、选中 medium（同侧栏导航）：全 500 时子菜单字重过重。 */
  font-weight: var(--moa-weight-regular);
  cursor: pointer; white-space: nowrap;
  -webkit-tap-highlight-color: transparent;
  transition:
    color var(--moa-duration-short4) var(--moa-ease-standard),
    background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
/* M3 state layers: hover 8%, focus 10%, pressed 10%. */
.moa-tab:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent);
}
/* pressed 层由 v-ripple 真扩散替代（10% currentColor，见 ripple.ts）。 */
.moa-tab:disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
/* Focus ring: 2px primary (global token rule). Primary tabs ring inside
   the box so the horizontal scroll container / divider cannot clip it. */
.moa-tabs.is-primary .moa-tab:focus-visible {
  outline-offset: -2px;
  background: color-mix(in srgb, var(--moa-color-primary) 10%, transparent);
}
.moa-tabs.is-primary .moa-tab::after {
  content: '';
  position: absolute; bottom: 0;
  /* Indicator spans the content (16dp padding each side) but never
     shrinks below the M3 24dp minimum length. */
  inset-inline: min(var(--moa-space-4), calc(50% - 12px));
  height: 3px; border-radius: 3px 3px 0 0;
  background: var(--moa-color-primary);
  transform: scaleX(0);
  transition: transform var(--moa-duration-medium1) var(--moa-ease-standard);
}
.moa-tabs.is-primary .moa-tab.is-active { color: var(--moa-color-primary); font-weight: var(--moa-weight-medium); }
.moa-tabs.is-primary .moa-tab.is-active::after { transform: scaleX(1); }
.moa-tabs.is-segmented {
  padding: var(--moa-space-1);
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-surface-container-high);
  width: fit-content;
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}
.moa-tabs.is-segmented::-webkit-scrollbar { display: none; }
.moa-tabs.is-segmented .moa-tab {
  /* 40dp visual pill inside the 4dp-padded container = 48dp row; the
     pseudo-element extends the hit area over that padding to 48dp. */
  min-height: 40px; border-radius: var(--moa-radius-full);
}
.moa-tabs.is-segmented .moa-tab::before {
  content: '';
  position: absolute; inset-block: calc(-1 * var(--moa-space-1)); inset-inline: 0;
}
.moa-tabs.is-segmented .moa-tab:focus-visible {
  background: color-mix(in srgb, var(--moa-color-primary) 10%, transparent);
}
.moa-tabs.is-segmented .moa-tab.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  font-weight: var(--moa-weight-medium);
}
.moa-tabs.is-segmented .moa-tab.is-active:not(:disabled):hover {
  background: color-mix(
    in srgb,
    var(--moa-color-on-secondary-container) 8%,
    var(--moa-color-secondary-container)
  );
}
.moa-tab-badge {
  /* M3: 4dp between inline text and badge (flex gap is 8dp). */
  margin-inline-start: calc(-1 * var(--moa-space-1));
  min-width: 20px; padding: 0 6px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-error);
  color: var(--moa-color-on-error);
  font-size: var(--moa-type-label-small);
  line-height: 18px; text-align: center;
}
</style>
