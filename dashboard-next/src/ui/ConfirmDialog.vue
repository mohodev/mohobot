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
      <Button
        :variant="confirm.pending?.danger ? 'danger' : 'filled'"
        @click="confirm.answer(true)"
      >
        {{ confirm.pending?.confirmText ?? t('common.confirm') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.moa-confirm-message { margin: 0; white-space: pre-wrap; word-break: break-word; }
</style>
