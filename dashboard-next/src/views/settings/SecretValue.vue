<script setup lang="ts">
import { ref } from 'vue';
import { Button } from '@/ui';
import { useI18n } from '@/i18n';
import { copyToClipboard } from '@/utils/clipboard';
import { useToastStore } from '@/stores/toast';
import { maskSecret } from './settingsLib.mjs';

// One-time secret display: masked by default, explicit reveal, copy
// without revealing. The value lives only in the parent's ref.
const props = withDefaults(
  defineProps<{ value: string; revealKey?: string; hideKey?: string }>(),
  { revealKey: 'settings.apiKey.reveal', hideKey: 'settings.apiKey.hide' },
);
const { t } = useI18n();
const toast = useToastStore();
const revealed = ref(false);

async function copy() {
  if (await copyToClipboard(props.value)) {
    toast.success(t('common.copied'));
  } else {
    revealed.value = true;
  }
}
</script>

<template>
  <span class="set-secret">
    <code>{{ revealed ? value : maskSecret(value) }}</code>
    <Button variant="text" size="sm" :icon="revealed ? 'eyeOff' : 'eye'" @click="revealed = !revealed">
      {{ t(revealed ? hideKey : revealKey) }}
    </Button>
    <Button variant="text" size="sm" icon="copy" @click="copy">
      {{ t('common.copy') }}
    </Button>
  </span>
</template>
