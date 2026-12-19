<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { knowledgeApi, providerApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { Alert, Button, Card, Select, TextField } from '@/ui';

const props = defineProps<{ kb: Record<string, any> }>();
const emit = defineEmits<{ updated: [] }>();
const { t } = useI18n();
const toast = useToastStore();

type Row = Record<string, any>;

const saving = ref(false);
const embeddingProviders = ref<Row[]>([]);
const rerankProviders = ref<Row[]>([]);
const form = reactive({
  chunk_size: '512',
  chunk_overlap: '50',
  top_k_dense: '50',
  top_k_sparse: '50',
  embedding_provider_id: '',
  rerank_provider_id: '',
});

watch(
  () => props.kb,
  (kb) => {
    if (!kb) return;
    form.chunk_size = String(kb.chunk_size || 512);
    form.chunk_overlap = String(kb.chunk_overlap || 50);
    form.top_k_dense = String(kb.top_k_dense || 50);
    form.top_k_sparse = String(kb.top_k_sparse || 50);
    form.embedding_provider_id = kb.embedding_provider_id || '';
    form.rerank_provider_id = kb.rerank_provider_id || '';
  },
  { immediate: true },
);

const embeddingOptions = computed(() =>
  embeddingProviders.value.map((p) => ({
    value: String(p.id),
    label: `${p.embedding_model || p.id} (${p.id})`,
  })),
);
const rerankOptions = computed(() => [
  { value: '', label: t('knowledge.settings.rerankNone') },
  ...rerankProviders.value.map((p) => ({
    value: String(p.id),
    label: `${p.rerank_model || p.id} (${p.id})`,
  })),
]);

async function loadProviders() {
  try {
    const response = await providerApi.listByProviderType('embedding,rerank');
    if (response.data.status === 'ok') {
      const all = response.data.data || [];
      embeddingProviders.value = all.filter((p: Row) => p.provider_type === 'embedding');
      rerankProviders.value = all.filter((p: Row) => p.provider_type === 'rerank');
    }
  } catch {
    embeddingProviders.value = [];
    rerankProviders.value = [];
  }
}

async function save() {
  saving.value = true;
  try {
    // Embedding provider is locked at creation and intentionally not
    // sent: switching it would invalidate every existing vector.
    const response = await knowledgeApi.update(props.kb.kb_id, {
      chunk_size: Number(form.chunk_size) || 512,
      chunk_overlap: Number(form.chunk_overlap) || 50,
      top_k_dense: Number(form.top_k_dense) || 50,
      top_k_sparse: Number(form.top_k_sparse) || 50,
      rerank_provider_id: form.rerank_provider_id || null,
    });
    if (response.data.status === 'ok') {
      toast.success(t('knowledge.settings.saveSuccess'));
      emit('updated');
    } else {
      toast.error(response.data.message || t('knowledge.settings.saveFailed'));
    }
  } catch {
    toast.error(t('knowledge.settings.saveFailed'));
  } finally {
    saving.value = false;
  }
}

onMounted(loadProviders);
</script>

<template>
  <Card variant="outlined" padding="lg">
    <template #header><h2 class="settings-title">{{ t('knowledge.settings.title') }}</h2></template>

    <h3 class="settings-section">{{ t('knowledge.settings.basic') }}</h3>
    <div class="settings-grid">
      <TextField v-model="form.chunk_size" :label="t('knowledge.settings.chunkSize')" type="number" />
      <TextField v-model="form.chunk_overlap" :label="t('knowledge.settings.chunkOverlap')" type="number" />
    </div>

    <h3 class="settings-section">{{ t('knowledge.settings.retrieval') }}</h3>
    <div class="settings-grid">
      <TextField v-model="form.top_k_dense" :label="t('knowledge.settings.topKDense')" type="number" />
      <TextField v-model="form.top_k_sparse" :label="t('knowledge.settings.topKSparse')" type="number" />
    </div>

    <h3 class="settings-section">{{ t('knowledge.settings.models') }}</h3>
    <div class="settings-grid">
      <Select
        v-model="form.embedding_provider_id"
        :label="t('knowledge.settings.embedding')"
        :options="embeddingOptions"
        :hint="t('knowledge.settings.embeddingLockedHint')"
        disabled
      />
      <Select
        v-model="form.rerank_provider_id"
        :label="t('knowledge.settings.rerank')"
        :options="rerankOptions"
      />
    </div>

    <Alert kind="info" class="settings-tips">{{ t('knowledge.settings.tips') }}</Alert>

    <template #footer>
      <div class="settings-actions">
        <Button icon="check" :loading="saving" @click="save">
          {{ t('knowledge.settings.save') }}
        </Button>
      </div>
    </template>
  </Card>
</template>

<style scoped>
.settings-title {
  margin: 0; font-size: var(--moa-type-title-large);
  color: var(--moa-color-on-surface); font-weight: var(--moa-weight-medium);
}
.settings-section {
  margin: var(--moa-space-6) 0 var(--moa-space-3);
  font-size: var(--moa-type-title-medium); color: var(--moa-color-on-surface);
}
.settings-section:first-of-type { margin-top: 0; }
.settings-grid { display: grid; grid-template-columns: repeat(var(--moa-form-columns), minmax(0, 1fr)); gap: var(--moa-space-3); }
.settings-tips { margin-top: var(--moa-space-4); }
.settings-actions { display: flex; justify-content: flex-end; }
@media (max-width: 599px) {
  .settings-actions > .moa-btn.is-filled { flex: 1 1 100%; }
}
</style>
