<script setup lang="ts">
import { useToastStore, type ToastKind } from '@/stores/toast';
import Icon from './Icon.vue';
import { vRipple } from './ripple';
import type { IconName } from './icons';

// Notification cards (SystemUI §3): 28px radius, 40px icon circle,
// title/body 14px, secondary 12px, surface-container-high, no heavy shadow.
// Enter like a heads-up notification: flies down from above the app bar
// (translateY(-32px) + scale .98 -> rest) while alpha settles first —
// SystemUI HUN enter is ~233ms total with alpha done in ~83ms, exit
// ~150ms; mapped onto the M3 ladder as short2 alpha / medium2 travel in,
// short3 out, emphasized curves both ways.
const toast = useToastStore();
const KIND_ICON: Record<ToastKind, IconName> = {
  info: 'info',
  success: 'check',
  warning: 'alert',
  error: 'alert',
};
</script>

<template>
  <Teleport to="body">
    <div class="moa-toast-host" aria-live="polite">
      <TransitionGroup name="moa-toast">
        <article
          v-for="item in toast.items"
          :key="item.id"
          class="moa-toast"
          :class="`is-${item.kind}`"
          role="status"
        >
          <span class="moa-toast-icon">
            <Icon :name="KIND_ICON[item.kind]" :size="20" />
          </span>
          <div class="moa-toast-text">
            <p class="moa-toast-title">{{ item.title }}</p>
            <p v-if="item.message" class="moa-toast-message">{{ item.message }}</p>
          </div>
          <button
            v-ripple="{ inset: -8 }"
            class="moa-toast-close"
            type="button"
            aria-label="dismiss"
            @click="toast.dismiss(item.id)"
          >
            <Icon name="x" :size="16" />
          </button>
        </article>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<style scoped>
.moa-toast-host {
  position: fixed;
  top: calc(var(--moa-appbar-height) + var(--moa-space-2));
  inset-inline-end: var(--moa-space-4);
  z-index: 1100;
  display: flex; flex-direction: column; gap: var(--moa-space-2);
  width: min(380px, calc(100vw - 32px));
  pointer-events: none;
}
.moa-toast {
  pointer-events: auto;
  display: flex; align-items: flex-start; gap: var(--moa-space-3);
  padding: var(--moa-notification-padding);
  border-radius: var(--moa-radius-notification);
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface);
  box-shadow: var(--moa-shadow-menu);
}
.moa-toast-icon {
  flex: none;
  width: var(--moa-notification-icon-circle);
  height: var(--moa-notification-icon-circle);
  display: flex; align-items: center; justify-content: center;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
}
.moa-toast.is-success .moa-toast-icon {
  background: var(--moa-color-success-container);
  color: var(--moa-color-on-success-container);
}
.moa-toast.is-warning .moa-toast-icon {
  background: var(--moa-color-warning-container);
  color: var(--moa-color-on-warning-container);
}
.moa-toast.is-error .moa-toast-icon {
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
}
.moa-toast-text { flex: 1; min-width: 0; padding-top: 2px; }
.moa-toast-title {
  margin: 0;
  font-size: var(--moa-type-body-medium);
  line-height: var(--moa-type-body-medium-line);
  font-weight: var(--moa-weight-semibold);
}
.moa-toast-message {
  margin: 2px 0 0;
  font-size: var(--moa-type-body-medium);
  line-height: var(--moa-type-body-medium-line);
  color: var(--moa-color-on-surface-variant);
  word-break: break-word;
}
.moa-toast-close {
  position: relative;
  flex: none;
  display: inline-flex;
  border: 0; background: transparent; cursor: pointer;
  padding: var(--moa-space-1);
  border-radius: var(--moa-radius-full);
  color: var(--moa-color-on-surface-variant);
}
/* 视觉 24×24，靶区 pseudo 扩到 48×48（M3 最小触控目标）；
   hover/focus state layer 8%/10%（pressed 由 v-ripple 扩散）。 */
.moa-toast-close::after {
  content: '';
  position: absolute; left: 50%; top: 50%;
  width: var(--moa-touch-target); height: var(--moa-touch-target);
  transform: translate(-50%, -50%);
}
.moa-toast-close:hover {
  background: color-mix(in srgb, currentColor calc(var(--moa-state-hover) * 100%), transparent);
}
.moa-toast-close:focus-visible {
  background: color-mix(in srgb, currentColor calc(var(--moa-state-focus) * 100%), transparent);
}
.moa-toast-enter-active {
  transition:
    opacity var(--moa-duration-short2) var(--moa-ease-emphasized-decelerate),
    transform var(--moa-duration-medium2) var(--moa-ease-emphasized-decelerate);
}
.moa-toast-leave-active {
  /* Take the card out of flow so siblings glide up (move) instead of
     jumping once the leave finishes. */
  position: absolute;
  inset-inline: 0;
  transition:
    opacity var(--moa-duration-short3) var(--moa-ease-emphasized-accelerate),
    transform var(--moa-duration-short3) var(--moa-ease-emphasized-accelerate);
}
.moa-toast-enter-from {
  opacity: 0;
  transform: translateY(-32px) scale(0.98);
  transform-origin: top center;
}
.moa-toast-leave-to {
  opacity: 0;
  transform: translateY(-16px) scale(0.98);
  transform-origin: top center;
}
.moa-toast-move {
  transition: transform var(--moa-duration-medium1) var(--moa-ease-standard);
}

@media (prefers-reduced-motion: reduce) {
  .moa-toast-enter-active,
  .moa-toast-leave-active,
  .moa-toast-move {
    transition: none;
  }
}
</style>
