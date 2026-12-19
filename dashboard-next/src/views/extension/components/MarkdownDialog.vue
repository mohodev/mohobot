<script setup lang="ts">
import { ref, watch } from 'vue';
import { Button, Dialog, EmptyState, Progress } from '@/ui';
import { pluginApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { envelopeData, errorMessage } from '../shared';
import MarkdownView from './MarkdownView.vue';

const props = defineProps<{
  modelValue: boolean;
  pluginId: string;
  kind: 'readme' | 'changelog';
  title: string;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();

const { t } = useI18n();
const loading = ref(false);
const content = ref('');
const error = ref('');

watch(
  () => props.modelValue,
  async (open) => {
    if (!open || !props.pluginId) return;
    loading.value = true;
    content.value = '';
    error.value = '';
    try {
      const res =
        props.kind === 'changelog'
          ? await pluginApi.changelog(props.pluginId)
          : await pluginApi.readme(props.pluginId);
      content.value = envelopeData<any>(res)?.content || '';
    } catch (err) {
      error.value = errorMessage(err);
    } finally {
      loading.value = false;
    }
  },
);
</script>

<template>
  <Dialog
    :model-value="modelValue"
    :title="title"
    :width="760"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-if="loading" class="state"><Progress variant="circular" /></div>
    <EmptyState
      v-else-if="error"
      icon="alert"
      :title="t('extension.detail.docLoadFailed')"
      :description="error"
    />
    <EmptyState
      v-else-if="!content.trim()"
      icon="book"
      :title="t('extension.detail.docEmpty')"
    />
    <div v-else class="doc-scroll">
      <MarkdownView :source="content" />
    </div>
    <template #actions>
      <Button variant="text" @click="emit('update:modelValue', false)">
        {{ t('extension.actions.close') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.state {
  display: flex;
  justify-content: center;
  padding: var(--moa-space-7) 0;
}
.doc-scroll {
  max-height: min(65vh, 720px);
  overflow-y: auto;
  padding-right: var(--moa-space-2);
}
</style>
