import { defineStore } from 'pinia';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

export interface ToastItem {
  id: number;
  kind: ToastKind;
  title: string;
  message?: string;
  /** Auto-dismiss after ms; 0 = sticky. */
  timeout: number;
}

let nextId = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();

/**
 * Toast queue (notification-card style, SystemUI §3). Max 4 visible;
 * older ones are dropped from the head. Page code: useToastStore().success(...)
 */
export const useToastStore = defineStore('toast', {
  state: () => ({ items: [] as ToastItem[] }),
  actions: {
    push(kind: ToastKind, title: string, message?: string, timeout = 5000): number {
      const id = nextId++;
      this.items.push({ id, kind, title, message, timeout });
      while (this.items.length > 4) {
        const dropped = this.items.shift();
        if (dropped) this.clearTimer(dropped.id);
      }
      if (timeout > 0) {
        timers.set(
          id,
          setTimeout(() => this.dismiss(id), timeout),
        );
      }
      return id;
    },
    info(title: string, message?: string) {
      return this.push('info', title, message);
    },
    success(title: string, message?: string) {
      return this.push('success', title, message);
    },
    warning(title: string, message?: string) {
      return this.push('warning', title, message, 7000);
    },
    error(title: string, message?: string) {
      return this.push('error', title, message, 8000);
    },
    clearTimer(id: number) {
      const timer = timers.get(id);
      if (timer) {
        clearTimeout(timer);
        timers.delete(id);
      }
    },
    dismiss(id: number) {
      this.clearTimer(id);
      this.items = this.items.filter((item) => item.id !== id);
    },
    clear() {
      for (const item of this.items) this.clearTimer(item.id);
      this.items = [];
    },
  },
});
