<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import Icon from './Icon.vue';
import type { IconName } from './icons';

export interface MenuItem {
  value: string;
  label: string;
  icon?: IconName;
  disabled?: boolean;
  danger?: boolean;
  selected?: boolean;
  dividerBefore?: boolean;
}

// Anchored dropdown menu. Usage:
//   <Menu :items="items" @select="..."><template #activator="{ toggle }">…</template></Menu>
withDefaults(
  defineProps<{
    items: MenuItem[];
    align?: 'start' | 'end';
    minWidth?: number;
  }>(),
  { align: 'start', minWidth: 200 },
);
const emit = defineEmits<{ select: [value: string] }>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);

function toggle() {
  open.value = !open.value;
}
function close() {
  open.value = false;
}
function choose(item: MenuItem) {
  if (item.disabled) return;
  close();
  emit('select', item.value);
}
function onDocumentClick(event: MouseEvent) {
  if (root.value && !root.value.contains(event.target as Node)) close();
}
function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') close();
}
watch(open, (value) => {
  if (typeof document === 'undefined') return;
  if (value) {
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onKeydown);
  } else {
    document.removeEventListener('click', onDocumentClick);
    document.removeEventListener('keydown', onKeydown);
  }
});
onBeforeUnmount(() => {
  if (typeof document === 'undefined') return;
  document.removeEventListener('click', onDocumentClick);
  document.removeEventListener('keydown', onKeydown);
});
defineExpose({ open, toggle, close });
</script>

<template>
  <div ref="root" class="moa-menu-root">
    <slot name="activator" :toggle="toggle" :open="open" />
    <Transition name="moa-menu">
      <div
        v-if="open"
        class="moa-menu"
        :class="`align-${align}`"
        role="menu"
        :style="{ minWidth: `${minWidth}px` }"
      >
        <template v-for="item in items" :key="item.value">
          <div v-if="item.dividerBefore" class="moa-menu-divider" />
          <button
            class="moa-menu-item"
            :class="{ 'is-danger': item.danger, 'is-selected': item.selected }"
            type="button"
            role="menuitem"
            :disabled="item.disabled"
            @click="choose(item)"
          >
            <Icon v-if="item.icon" :name="item.icon" :size="18" />
            <span class="moa-menu-item-label">{{ item.label }}</span>
            <Icon v-if="item.selected" name="check" :size="16" />
          </button>
        </template>
        <slot />
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.moa-menu-root { position: relative; display: inline-flex; }
.moa-menu {
  position: absolute; top: calc(100% + 6px); z-index: 900;
  padding: var(--moa-space-2);
  border-radius: var(--moa-radius-menu);
  background: var(--moa-color-surface-container);
  color: var(--moa-color-on-surface);
  box-shadow: var(--moa-shadow-menu);
}
.moa-menu.align-start { inset-inline-start: 0; }
.moa-menu.align-end { inset-inline-end: 0; }
.moa-menu-divider {
  height: 1px; margin: var(--moa-space-2) var(--moa-space-3);
  background: var(--moa-color-outline-variant);
}
.moa-menu-item {
  display: flex; align-items: center; gap: var(--moa-space-3);
  width: 100%; min-height: 44px;
  padding: 0 var(--moa-space-3);
  border: 0; border-radius: var(--moa-radius-md);
  background: transparent;
  color: var(--moa-color-on-surface);
  font-size: var(--moa-type-body-large);
  text-align: start; cursor: pointer;
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-menu-item:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent);
}
.moa-menu-item:disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-menu-item.is-danger { color: var(--moa-color-error); }
.moa-menu-item.is-selected { background: var(--moa-color-secondary-container); color: var(--moa-color-on-secondary-container); }
.moa-menu-item-label { flex: 1; white-space: nowrap; }
.moa-menu-enter-active { transition: opacity var(--moa-duration-short4) var(--moa-ease-emphasized-decelerate), transform var(--moa-duration-short4) var(--moa-ease-emphasized-decelerate); }
.moa-menu-leave-active { transition: opacity var(--moa-duration-short3) var(--moa-ease-emphasized-accelerate); }
.moa-menu-enter-from { opacity: 0; transform: translateY(-6px) scale(0.98); }
.moa-menu-leave-to { opacity: 0; }
</style>
