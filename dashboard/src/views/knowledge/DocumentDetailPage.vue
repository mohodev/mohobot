<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { knowledgeApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import {
  Alert,
  Button,
  Card,
  Chip,
  Dialog,
  EmptyState,
  IconButton,
  Pagination,
  Progress,
  Select,
  Table,
  type TableColumn,
} from '@/ui';
import { formatFileSize } from './kbLogic.mjs';

const props = defineProps<{ kbId: string; docId: string }>();
const emit = defineEmits<{ 'title-change': [title: string] }>();
const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const toast = useToastStore();
const confirmStore = useConfirmStore();

type Row = Record<string, any>;

const kbId = computed(() => props.kbId || String(route.params.kbId || ''));
const docId = computed(() => props.docId || String(route.params.docId || ''));

const loading = ref(true);
const loadingChunks = ref(false);
const loadError = ref(false);
const chunksLoadError = ref(false);
const document = ref<Row>({});
const chunks = ref<Row[]>([]);
const page = ref(1);
const pageSize = ref(10);
const totalChunks = ref(0);
const viewOpen = ref(false);
const selectedChunk = ref<Row | null>(null);

const columns = computed<TableColumn[]>(() => [
  { key: 'chunk_index', label: t('knowledge.document.index'), width: '96px' },
  { key: 'content', label: t('knowledge.document.content') },
  { key: 'char_count', label: t('knowledge.document.charCount'), width: '140px' },
  { key: 'actions', label: t('common.actions'), align: 'end', width: '120px' },
]);
const pageSizeOptions = [10, 25, 50, 100].map((n) => ({
  value: String(n),
  label: String(n),
}));
const totalPages = computed(() => Math.max(1, Math.ceil(totalChunks.value / pageSize.value)));

function formatDate(value: string) {
  if (!value) return '-';
  return new Date(value).toLocaleString(locale.value, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function loadDocument() {
  loading.value = true;
  loadError.value = false;
  try {
    const response = await knowledgeApi.document(kbId.value, docId.value);
    if (response.data.status === 'ok') {
      document.value = response.data.data;
      emit('title-change', document.value.doc_name || '');
    } else {
      loadError.value = true;
      toast.error(response.data.message || t('knowledge.document.loadError'));
    }
  } catch {
    loadError.value = true;
    toast.error(t('knowledge.document.loadError'));
  } finally {
    loading.value = false;
  }
}

async function loadChunks() {
  loadingChunks.value = true;
  chunksLoadError.value = false;
  try {
    const response = await knowledgeApi.chunks(kbId.value, {
      document_id: docId.value,
      page: page.value,
      page_size: pageSize.value,
    });
    if (response.data.status === 'ok') {
      chunks.value = response.data.data.items || [];
      totalChunks.value = response.data.data.total || 0;
    } else {
      chunksLoadError.value = true;
    }
  } catch {
    chunksLoadError.value = true;
  } finally {
    loadingChunks.value = false;
  }
}

function viewChunk(chunk: Row) {
  selectedChunk.value = chunk;
  viewOpen.value = true;
}

async function deleteChunk(chunk: Row) {
  const ok = await confirmStore.confirm({
    title: t('common.delete'),
    message: t('knowledge.document.deleteConfirm'),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  try {
    const response = await knowledgeApi.deleteChunk(kbId.value, chunk.chunk_id, docId.value);
    if (response.data.status === 'ok') {
      toast.success(t('knowledge.document.deleteSuccess'));
      await loadChunks();
    } else {
      toast.error(response.data.message || t('knowledge.document.deleteFailed'));
    }
  } catch {
    toast.error(t('knowledge.document.deleteFailed'));
  }
}

watch([kbId, docId], () => {
  page.value = 1;
  void loadDocument();
  void loadChunks();
});
onMounted(() => {
  void loadDocument();
  void loadChunks();
});
</script>

<template>
  <div class="doc-detail">
    <div class="doc-head">
      <IconButton
        icon="arrowLeft"
        :label="t('knowledge.document.backToKb')"
        @click="router.push({ name: 'NativeKBDetail', params: { kbId } })"
      />
      <div>
        <h2 class="doc-title">{{ document.doc_name || t('knowledge.document.title') }}</h2>
        <p class="doc-subtitle">{{ t('knowledge.document.title') }}</p>
      </div>
    </div>

    <div v-if="loading" class="doc-loading">
      <Progress variant="circular" :size="48" />
    </div>
    <Card v-else-if="loadError" variant="filled" padding="lg">
      <EmptyState icon="alert" :title="t('knowledge.document.loadError')">
        <Button variant="tonal" icon="refresh" @click="loadDocument">{{ t('common.retry') }}</Button>
      </EmptyState>
    </Card>
    <template v-else>
      <Card variant="outlined" padding="lg" class="doc-info-card">
        <template #header><h3 class="doc-section">{{ t('knowledge.document.info') }}</h3></template>
        <div class="doc-info-grid">
          <div><span>{{ t('knowledge.document.name') }}</span><strong>{{ document.doc_name }}</strong></div>
          <div><span>{{ t('knowledge.document.type') }}</span><strong>{{ document.file_type || '-' }}</strong></div>
          <div><span>{{ t('knowledge.document.size') }}</span><strong>{{ formatFileSize(document.file_size) }}</strong></div>
          <div><span>{{ t('knowledge.document.chunkCount') }}</span><strong>{{ document.chunk_count || 0 }}</strong></div>
          <div><span>{{ t('knowledge.document.createdAt') }}</span><strong>{{ formatDate(document.created_at) }}</strong></div>
        </div>
      </Card>

      <Card variant="outlined" padding="lg">
        <template #header>
          <div class="chunks-head">
            <h3 class="doc-section">{{ t('knowledge.document.chunksTitle') }}</h3>
            <Chip variant="filter" selected>{{ totalChunks }}</Chip>
          </div>
        </template>
        <Alert v-if="chunksLoadError" kind="error">
          {{ t('knowledge.document.chunksLoadError') }}
          <template #actions>
            <Button variant="text" size="sm" @click="loadChunks">{{ t('common.retry') }}</Button>
          </template>
        </Alert>
        <template v-else>
          <Progress v-if="loadingChunks" />
          <Table
            :columns="columns"
            :rows="chunks"
            row-key="chunk_id"
            :empty-text="t('knowledge.document.emptyChunks')"
          >
            <template #cell-chunk_index="{ row }">
              <Chip variant="filter" selected>#{{ (row.chunk_index ?? 0) + 1 }}</Chip>
            </template>
            <template #cell-content="{ row }">
              <div class="chunk-preview">{{ row.content }}</div>
            </template>
            <template #cell-char_count="{ row }">
              <Chip>{{ t('knowledge.document.chars', { count: row.char_count }) }}</Chip>
            </template>
            <template #cell-actions="{ row }">
              <span class="chunk-actions">
                <IconButton icon="eye" :label="t('common.actions')" size="sm" @click="viewChunk(row)" />
                <IconButton icon="trash" :label="t('common.delete')" size="sm" @click="deleteChunk(row)" />
              </span>
            </template>
          </Table>
          <div v-if="totalChunks > 0" class="chunks-pager">
            <span>
              {{
                t('knowledge.document.showing', {
                  from: (page - 1) * pageSize + 1,
                  to: Math.min(page * pageSize, totalChunks),
                  total: totalChunks,
                })
              }}
            </span>
            <Select
              :model-value="String(pageSize)"
              :options="pageSizeOptions"
              class="chunks-pagesize"
              @update:model-value="
                pageSize = Number($event);
                page = 1;
                loadChunks();
              "
            />
            <Pagination v-model="page" :total-pages="totalPages" @update:model-value="loadChunks()" />
          </div>
        </template>
      </Card>
    </template>

    <Dialog v-model="viewOpen" :title="t('knowledge.document.viewTitle')" :width="800">
      <template v-if="selectedChunk">
        <dl class="chunk-meta">
          <div>
            <dt>{{ t('knowledge.document.index') }}</dt>
            <dd>#{{ (selectedChunk.chunk_index ?? 0) + 1 }}</dd>
          </div>
          <div>
            <dt>{{ t('knowledge.document.charCount') }}</dt>
            <dd>{{ t('knowledge.document.chars', { count: selectedChunk.char_count || 0 }) }}</dd>
          </div>
          <div>
            <dt>{{ t('knowledge.document.chunkId') }}</dt>
            <dd>{{ selectedChunk.chunk_id || '-' }}</dd>
          </div>
        </dl>
        <p class="chunk-content-label">{{ t('knowledge.document.content') }}</p>
        <div class="chunk-content">{{ selectedChunk.content }}</div>
      </template>
      <template #actions>
        <Button variant="text" @click="viewOpen = false">{{ t('common.close') }}</Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.doc-head { display: flex; align-items: flex-start; gap: var(--moa-space-2); margin-bottom: var(--moa-space-5); }
.doc-title {
  margin: 0; font-size: var(--moa-type-title-large);
  color: var(--moa-color-on-surface); overflow-wrap: anywhere;
}
.doc-subtitle { margin: var(--moa-space-1) 0 0; color: var(--moa-color-on-surface-variant); }
.doc-loading { display: flex; justify-content: center; padding: var(--moa-space-8); }
.doc-info-card { margin-bottom: var(--moa-space-4); }
.doc-section {
  margin: 0; font-size: var(--moa-type-title-medium); color: var(--moa-color-on-surface);
}
.doc-info-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
  gap: var(--moa-space-4);
}
.doc-info-grid div { display: flex; flex-direction: column; gap: var(--moa-space-1); min-width: 0; }
.doc-info-grid span { color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small); }
.doc-info-grid strong {
  color: var(--moa-color-on-surface); font-weight: var(--moa-weight-medium);
  overflow-wrap: anywhere;
}
.chunks-head { display: flex; align-items: center; gap: var(--moa-space-2); }
.chunk-preview {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3;
  overflow: hidden; overflow-wrap: anywhere;
}
.chunk-actions { display: inline-flex; gap: var(--moa-space-1); }
.chunks-pager {
  display: flex; align-items: center; gap: var(--moa-space-3);
  margin-top: var(--moa-space-3); flex-wrap: wrap;
  color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small);
}
.chunks-pagesize { width: 96px; }
.chunk-meta { margin: 0 0 var(--moa-space-4); display: flex; flex-direction: column; }
.chunk-meta div {
  display: grid; grid-template-columns: 140px 1fr; gap: var(--moa-space-3);
  padding: var(--moa-space-2) 0; border-top: 1px solid var(--moa-color-outline-variant);
}
.chunk-meta div:first-child { border-top: 0; }
.chunk-meta dt { color: var(--moa-color-on-surface-variant); }
.chunk-meta dd { margin: 0; color: var(--moa-color-on-surface); overflow-wrap: anywhere; }
.chunk-content-label { color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small); }
.chunk-content {
  padding: var(--moa-space-4); border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-low); color: var(--moa-color-on-surface);
  white-space: pre-wrap; overflow-wrap: anywhere; max-height: 420px; overflow: auto;
}
@media (max-width: 599px) {
  .doc-info-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--moa-space-3); }
  .chunk-meta div { grid-template-columns: 96px minmax(0, 1fr); }
  .chunk-content { padding: var(--moa-space-3); }
  .chunks-head { flex-wrap: wrap; }
}
</style>
