import { defineStore } from 'pinia';

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (value: boolean) => void;
}

/**
 * Promise-based confirm dialog queue (one at a time).
 * Page code: if (await useConfirmStore().confirm({ title, danger: true })) …
 * Rendered by ui/ConfirmDialog.vue mounted once in App.vue.
 */
export const useConfirmStore = defineStore('confirm', {
  state: () => ({ pending: null as PendingConfirm | null }),
  actions: {
    confirm(options: ConfirmOptions): Promise<boolean> {
      // A new request supersedes a still-open one (resolves it as cancelled).
      this.pending?.resolve(false);
      return new Promise<boolean>((resolve) => {
        this.pending = { ...options, resolve };
      });
    },
    answer(value: boolean) {
      const pending = this.pending;
      this.pending = null;
      pending?.resolve(value);
    },
  },
});
