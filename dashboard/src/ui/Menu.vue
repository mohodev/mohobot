<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import Icon from './Icon.vue';
import { useSheetDrag, vRipple } from './ripple';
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
// Pad/宽屏为锚定菜单（M3 Expressive vertical menu：容器 large 16 圆角、
// surface-container、项高 48）；窄屏（<600px，M3 compact）呈 modal
// bottom sheet 式：顶部 extra-large 28 圆角 + drag handle + 32% scrim。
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
const sheet = ref<HTMLElement | null>(null);

// 窄屏 bottom sheet 下滑关闭：只从 drag handle 起拖（宽屏锚定菜单
// handle 不显示且 enabled 为 false，不误关）；scrim 点击关闭保留。
const sheetDrag = useSheetDrag({
  sheet,
  enabled: () =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 599px)').matches,
  onDismiss: () => close(),
});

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
      <div v-if="open" class="moa-menu-layer">
        <!-- 窄屏 bottom sheet 的 scrim；宽屏 display:none，点击关闭与外部点击一致 -->
        <div
          class="moa-menu-scrim"
          aria-hidden="true"
          :style="sheetDrag.active.value ? { opacity: sheetDrag.scrimRatio.value } : undefined"
          @click="close"
        />
        <div
          ref="sheet"
          class="moa-menu"
          :class="`align-${align}`"
          role="menu"
          :style="{ minWidth: `${minWidth}px`, ...sheetDrag.sheetStyle.value }"
        >
          <!-- 窄屏 drag handle（32×4，48 高触控区）；宽屏不显示 -->
          <div
            class="moa-menu-handle"
            aria-hidden="true"
            @pointerdown="sheetDrag.handlers.onPointerdown"
            @pointermove="sheetDrag.handlers.onPointermove"
            @pointerup="sheetDrag.handlers.onPointerup"
            @pointercancel="sheetDrag.handlers.onPointercancel"
          >
            <span />
          </div>
          <template v-for="item in items" :key="item.value">
            <div v-if="item.dividerBefore" class="moa-menu-divider" />
            <button
              v-ripple
              class="moa-menu-item"
              :class="{ 'is-danger': item.danger, 'is-selected': item.selected }"
              type="button"
              role="menuitem"
              :disabled="item.disabled"
              @click="choose(item)"
            >
              <Icon v-if="item.icon" :name="item.icon" :size="20" class="moa-menu-item-icon" />
              <span class="moa-menu-item-label">{{ item.label }}</span>
              <Icon v-if="item.selected" name="check" :size="20" class="moa-menu-item-check" />
            </button>
          </template>
          <slot />
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.moa-menu-root { position: relative; display: inline-flex; }
/* 宽屏 layer 不生成盒子，菜单仍以 root 为锚；窄屏 layer 铺满视口承载 scrim+sheet */
.moa-menu-layer { display: contents; }
.moa-menu-scrim { display: none; }
.moa-menu-handle { display: none; }

.moa-menu {
  position: absolute; top: calc(100% + 6px); z-index: 900;
  /* M3 菜单容器宽 112–280；长菜单限高滚动，不撑出视口 */
  max-width: min(280px, calc(100vw - var(--moa-space-8)));
  max-height: min(480px, calc(100dvh - var(--moa-space-8)));
  overflow-y: auto; overscroll-behavior: contain;
  padding: var(--moa-space-2);
  /* Expressive vertical menu 容器 large(16)；--moa-radius-menu 即 lg */
  border-radius: var(--moa-radius-menu);
  background: var(--moa-color-surface-container);
  color: var(--moa-color-on-surface);
  box-shadow: var(--moa-shadow-menu);
  scrollbar-width: thin;
}
.moa-menu.align-start { inset-inline-start: 0; transform-origin: top left; }
.moa-menu.align-end { inset-inline-end: 0; transform-origin: top right; }
.moa-menu-divider {
  /* M3 divider：1 高、上下 8 间距 */
  height: 1px; margin: var(--moa-space-2) var(--moa-space-3);
  background: var(--moa-color-outline-variant);
}
.moa-menu-item {
  position: relative;
  display: flex; align-items: center; gap: var(--moa-space-3);
  width: 100%;
  /* M3 菜单项高 48（= 最小触控目标），左右内边距 12，元素间距 12 */
  min-height: var(--moa-touch-target);
  padding: var(--moa-space-2) var(--moa-space-3);
  border: 0; border-radius: var(--moa-radius-md);
  background: transparent;
  color: var(--moa-color-on-surface);
  /* 菜单标签 label-large 14/20，未选中 regular、选中 medium（同 tab/导航） */
  font-size: var(--moa-type-label-large);
  line-height: var(--moa-type-label-large-line);
  font-weight: var(--moa-weight-regular);
  text-align: start; cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-menu-item-icon { flex: none; color: var(--moa-color-on-surface-variant); }
.moa-menu-item-check { flex: none; }
.moa-menu-item:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-hover) * 100%), transparent);
}
/* pressed 层由 v-ripple 真扩散替代（见 ripple.ts）。 */
.moa-menu-item:focus-visible {
  outline: 2px solid var(--moa-color-primary); outline-offset: -2px;
  background: color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-focus) * 100%), transparent);
}
.moa-menu-item:disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-menu-item.is-danger { color: var(--moa-color-error); }
.moa-menu-item.is-danger .moa-menu-item-icon { color: var(--moa-color-error); }
.moa-menu-item.is-danger:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-error) calc(var(--moa-state-hover) * 100%), transparent);
}
.moa-menu-item.is-selected {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  font-weight: var(--moa-weight-medium);
}
.moa-menu-item.is-selected .moa-menu-item-icon { color: var(--moa-color-on-secondary-container); }
.moa-menu-item.is-selected:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-on-secondary-container) calc(var(--moa-state-hover) * 100%), var(--moa-color-secondary-container));
}
.moa-menu-item-label { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* 入场：emphasized-decelerate 自锚点展开；退场：emphasized-accelerate 收回 */
.moa-menu-enter-active .moa-menu {
  transition: opacity var(--moa-duration-medium1) var(--moa-ease-emphasized-decelerate),
    transform var(--moa-duration-medium1) var(--moa-ease-emphasized-decelerate);
}
.moa-menu-leave-active .moa-menu {
  transition: opacity var(--moa-duration-short3) var(--moa-ease-emphasized-accelerate),
    transform var(--moa-duration-short3) var(--moa-ease-emphasized-accelerate);
}
.moa-menu-enter-from .moa-menu { opacity: 0; transform: translateY(-8px) scale(0.96); }
.moa-menu-leave-to .moa-menu { opacity: 0; transform: translateY(-4px) scale(0.98); }

/* ---- 窄屏（M3 compact <600）：modal bottom sheet 式呈现 ---- */
@media (max-width: 599px) {
  .moa-menu-layer {
    display: flex; align-items: flex-end; justify-content: center;
    position: fixed; inset: 0; z-index: 900;
  }
  .moa-menu-scrim {
    display: block; position: absolute; inset: 0;
    /* modal bottom sheet scrim 32% */
    background: color-mix(in srgb, var(--moa-color-scrim) 32%, transparent);
  }
  .moa-menu {
    position: relative; top: auto; z-index: 1;
    width: 100%; min-width: 0 !important;
    /* bottom sheet 最大宽 640；顶部 extra-large(28) 圆角、底部贴边方角 */
    max-width: 640px;
    max-height: calc(100dvh - 72px);
    padding: 0 var(--moa-space-3) calc(var(--moa-space-4) + env(safe-area-inset-bottom, 0px));
    border-radius: var(--moa-radius-xl) var(--moa-radius-xl) 0 0;
    background: var(--moa-color-surface-container-low);
    transform-origin: bottom center;
  }
  .moa-menu-handle {
    /* drag handle 32×4，置于 48 高触控区（上下各 22）居中；
       touch-action: none 让下滑手势跟手不被滚动抢走 */
    display: flex; align-items: center; justify-content: center;
    height: var(--moa-touch-target); flex: none;
    /* 长菜单滚动时 handle 吸顶，下滑关闭始终可达 */
    position: sticky; top: 0; z-index: 1; background: inherit;
    touch-action: none; cursor: grab; user-select: none;
    -webkit-tap-highlight-color: transparent;
  }
  .moa-menu-handle:active { cursor: grabbing; }
  .moa-menu-handle span {
    width: 32px; height: 4px; border-radius: var(--moa-radius-full);
    background: color-mix(in srgb, var(--moa-color-on-surface-variant) 40%, transparent);
  }
  /* sheet 入场自底边滑入，scrim 同步淡入；退场滑出 */
  .moa-menu-enter-active .moa-menu-scrim,
  .moa-menu-leave-active .moa-menu-scrim {
    transition: opacity var(--moa-duration-scrim) var(--moa-ease-standard);
  }
  .moa-menu-enter-from .moa-menu-scrim,
  .moa-menu-leave-to .moa-menu-scrim { opacity: 0; }
  .moa-menu-enter-from .moa-menu { opacity: 1; transform: translateY(100%); }
  .moa-menu-leave-to .moa-menu { opacity: 1; transform: translateY(100%); }
}

@media (prefers-reduced-motion: reduce) {
  .moa-menu-enter-active .moa-menu,
  .moa-menu-leave-active .moa-menu,
  .moa-menu-enter-active .moa-menu-scrim,
  .moa-menu-leave-active .moa-menu-scrim { transition: none; }
  .moa-menu-enter-from .moa-menu,
  .moa-menu-leave-to .moa-menu { transform: none; }
}
</style>
