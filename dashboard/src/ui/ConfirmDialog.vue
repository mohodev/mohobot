<script setup lang="ts">
import { computed } from 'vue';
import { useConfirmStore } from '@/stores/confirm';
import { useI18n } from '@/i18n';
import Button from './Button.vue';
import Dialog from './Dialog.vue';

const confirm = useConfirmStore();
const { t } = useI18n();
const open = computed({
  get: () => confirm.pending !== null,
  set: (value: boolean) => {
    if (!value) confirm.answer(false);
  },
});
</script>

<template>
  <Dialog v-model="open" :title="confirm.pending?.title" :width="420" hide-close>
    <p v-if="confirm.pending?.message" class="moa-confirm-message">
      {{ confirm.pending.message }}
    </p>
    <template #actions>
      <Button variant="text" @click="confirm.answer(false)">
        {{ confirm.pending?.cancelText ?? t('common.cancel') }}
      </Button>
      <!-- M3 alert dialog: both actions are text buttons; a destructive
           confirm is error-coloured text, not a filled button. -->
      <Button
        :class="{ 'moa-confirm-danger': confirm.pending?.danger }"
        :variant="confirm.pending?.danger ? 'danger' : 'text'"
        @click="confirm.answer(true)"
      >
        {{ confirm.pending?.confirmText ?? t('common.confirm') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
/* Supporting text inherits Dialog's body-medium / on-surface-variant. */
.moa-confirm-message {
  margin: 0; white-space: pre-wrap; overflow-wrap: anywhere;
}
/* Restyle the filled danger variant into M3's destructive text button
   (Button.vue has no text-danger variant; scoped here only). */
/* Class falls through to Button root (carries this scope id);
   repeated class beats Button.vue's scoped .is-danger rule. */
.moa-btn.moa-confirm-danger.moa-confirm-danger {
  background: transparent;
  color: var(--moa-color-error);
  padding: 0 var(--moa-space-3); /* text-button padding, as .is-text */
}
.moa-btn.moa-confirm-danger.moa-confirm-danger:not(:disabled):hover {
  background: color-mix(in srgb, var(--moa-color-error) 8%, transparent);
}
</style>
