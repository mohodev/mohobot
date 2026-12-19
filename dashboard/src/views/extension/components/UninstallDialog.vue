<script setup lang="ts">
import { ref, watch } from 'vue';
import { Button, Checkbox, Dialog } from '@/ui';
import { useI18n } from '@/i18n';

const props = defineProps<{ modelValue: boolean; name: string }>();
const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  confirm: [options: { deleteConfig: boolean; deleteData: boolean }];
}>();

const { t } = useI18n();
const deleteConfig = ref(false);
const deleteData = ref(false);

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      deleteConfig.value = false;
      deleteData.value = false;
    }
  },
);
</script>

<template>
  <Dialog
    :model-value="modelValue"
    :title="t('extension.plugins.uninstallTitle')"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="uninstall-body">
      <p>{{ t('extension.plugins.uninstallBody', { name }) }}</p>
      <Checkbox v-model="deleteConfig" :label="t('extension.plugins.deleteConfig')" />
      <Checkbox v-model="deleteData" :label="t('extension.plugins.deleteData')" />
    </div>
    <template #actions>
      <Button variant="text" @click="emit('update:modelValue', false)">
        {{ t('extension.actions.cancel') }}
      </Button>
      <Button
        variant="danger"
        @click="emit('confirm', { deleteConfig, deleteData })"
      >
        {{ t('extension.actions.uninstall') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.uninstall-body {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-3);
}
.uninstall-body p {
  margin: 0;
}
</style>
