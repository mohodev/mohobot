<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import {
  Alert,
  Button,
  Card,
  Dialog,
  IconButton,
  Select,
  Table,
  TextField,
  type TableColumn,
} from '@/ui';
import { formatEpoch, normalizeMemoryDetail, type MemoryDetail } from './personaLogic.mjs';

const { t } = useI18n();
const toast = useToastStore();
const confirmStore = useConfirmStore();

interface MemorySummary {
  id: string;
  key: string;
  botId?: string;
  userId?: string;
  channelId?: string;
  scope?: string;
  createdAt?: number;
  textLength?: number;
  hasEmbedding?: boolean;
  embeddingModel?: string;
}

const botId = ref('');
const userId = ref('');
const scope = ref('');
const loading = ref(false);
const detailLoading = ref(false);
const error = ref('');
const memories = ref<MemorySummary[]>([]);
const detailOpen = ref(false);
const detailKey = ref('');
const detail = ref<MemoryDetail | null>(null);

const scopeOptions = computed(() => [
  { value: '', label: t('persona.memory.scopeAll') },
  { value: 'private', label: t('persona.memory.scopePrivate') },
  { value: 'relationship', label: t('persona.memory.scopeRelationship') },
  { value: 'shared', label: t('persona.memory.scopeShared') },
]);
const columns = computed<TableColumn[]>(() => [
  { key: 'id', label: t('persona.memory.id') },
  { key: 'botId', label: t('persona.memory.bot') },
  { key: 'userId', label: t('persona.memory.user') },
  { key: 'scope', label: t('persona.memory.scope') },
  { key: 'textLength', label: t('persona.memory.textLength') },
  { key: 'embedding', label: t('persona.memory.embedding') },
  { key: 'createdAt', label: t('persona.memory.createdAt') },
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);

function scopeLabel(value?: string) {
  if (value === 'private') return t('persona.memory.scopePrivate');
  if (value === 'relationship') return t('persona.memory.scopeRelationship');
  if (value === 'shared') return t('persona.memory.scopeShared');
  return value || '—';
}
function embeddingLabel(row: MemorySummary) {
  if (!row.hasEmbedding) return t('persona.memory.noEmbedding');
  return row.embeddingModel
    ? t('persona.memory.embeddedWithModel', { model: row.embeddingModel })
    : t('persona.memory.embedded');
}
function errorMessage(e: unknown, fallback: string) {
  const err = e as any;
  return err?.response?.data?.message || err?.message || fallback;
}

async function load() {
  loading.value = true;
  error.value = '';
  const query: Record<string, unknown> = { limit: 50 };
  if (botId.value.trim()) query.botId = botId.value.trim();
  if (userId.value.trim()) query.userId = userId.value.trim();
  if (scope.value) query.scope = scope.value;
  try {
    const res = await mohoV1.memoryList({ query });
    const data = (res.data ?? {}) as Record<string, unknown>;
    memories.value = Array.isArray(data.memories)
      ? (data.memories as MemorySummary[])
      : [];
  } catch (e) {
    error.value = errorMessage(e, t('persona.memory.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function openDetail(row: MemorySummary) {
  detailKey.value = row.key;
  detail.value = null;
  detailOpen.value = true;
  detailLoading.value = true;
  try {
    const res = await mohoV1.memoryGet({ path: { memoryKey: row.key } });
    detail.value = normalizeMemoryDetail(res.data ?? {});
  } catch (e) {
    error.value = errorMessage(e, t('persona.memory.detailFailed'));
    detailOpen.value = false;
  } finally {
    detailLoading.value = false;
  }
}

async function deleteMemory(row: MemorySummary) {
  const ok = await confirmStore.confirm({
    title: t('common.delete'),
    message: t('persona.memory.deleteConfirm', { id: row.key }),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  error.value = '';
  try {
    await confirmed(
      t('persona.memory.deleteConfirm', { id: row.key }),
      'DELETE',
      `/api/v1/moho/memory/${encodeURIComponent(row.key)}`,
      undefined,
      (headers) => mohoV1.memoryDelete({ path: { memoryKey: row.key }, headers }),
    );
    toast.success(t('persona.memory.deleted'));
    await load();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = errorMessage(e, t('persona.memory.deleteFailed'));
  }
}

onMounted(load);
</script>

<template>
  <div class="memory-page">
    <div class="page-toolbar">
      <TextField v-model="botId" :label="t('persona.memory.botId')" class="filter-field" @enter="load" />
      <TextField v-model="userId" :label="t('persona.memory.userId')" class="filter-field" @enter="load" />
      <Select
        v-model="scope"
        :label="t('persona.memory.scope')"
        :options="scopeOptions"
        class="filter-field"
      />
      <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
        {{ t('persona.memory.refresh') }}
      </Button>
    </div>
    <Alert v-if="error" kind="error" class="page-error">{{ error }}</Alert>

    <Card variant="outlined" padding="lg">
      <Table
        :columns="columns"
        :rows="memories"
        row-key="key"
        :empty-text="t('persona.memory.empty')"
      >
        <template #cell-id="{ row }"><code class="mono">{{ row.id }}</code></template>
        <template #cell-botId="{ row }">{{ row.botId || '—' }}</template>
        <template #cell-userId="{ row }">{{ row.userId || '—' }}</template>
        <template #cell-scope="{ row }">{{ scopeLabel(row.scope) }}</template>
        <template #cell-textLength="{ row }">
          {{ t('persona.memory.bytes', { count: row.textLength ?? 0 }) }}
        </template>
        <template #cell-embedding="{ row }">{{ embeddingLabel(row) }}</template>
        <template #cell-createdAt="{ row }">{{ formatEpoch(row.createdAt) }}</template>
        <template #cell-actions="{ row }">
          <span class="row-actions">
            <IconButton icon="eye" :label="t('persona.memory.detail')" @click="openDetail(row)" />
            <IconButton icon="trash" :label="t('common.delete')" @click="deleteMemory(row)" />
          </span>
        </template>
      </Table>
    </Card>

    <Dialog
      v-model="detailOpen"
      :title="`${t('persona.memory.detailTitle')} · ${detailKey}`"
      :width="640"
    >
      <div v-if="detailLoading" class="detail-loading">{{ t('common.loading') }}</div>
      <template v-else-if="detail">
        <dl class="state-list">
          <div><dt>{{ t('persona.memory.bot') }}</dt><dd>{{ detail.botId || '—' }}</dd></div>
          <div><dt>{{ t('persona.memory.user') }}</dt><dd>{{ detail.userId || '—' }}</dd></div>
          <div><dt>{{ t('persona.memory.channel') }}</dt><dd>{{ detail.channelId || '—' }}</dd></div>
          <div><dt>{{ t('persona.memory.scope') }}</dt><dd>{{ scopeLabel(detail.scope) }}</dd></div>
          <div><dt>{{ t('persona.memory.createdAt') }}</dt><dd>{{ formatEpoch(detail.createdAt) }}</dd></div>
          <div>
            <dt>{{ t('persona.memory.textLength') }}</dt>
            <dd>{{ t('persona.memory.bytes', { count: detail.textLength ?? 0 }) }}</dd>
          </div>
          <div v-if="detail.textHash">
            <dt>{{ t('persona.memory.textHash') }}</dt>
            <dd><code class="mono">{{ detail.textHash }}</code></dd>
          </div>
        </dl>
        <Alert v-if="!detail.text && !detail.user && !detail.assistant" kind="info" class="detail-alert">
          {{ t('persona.memory.metadataOnly') }}
        </Alert>
        <section v-if="detail.user" class="detail-section">
          <h3>{{ t('persona.memory.userMessage') }}</h3>
          <pre class="result-box">{{ detail.user.content }}</pre>
        </section>
        <section v-if="detail.assistant" class="detail-section">
          <h3>{{ t('persona.memory.assistantMessage') }}</h3>
          <pre class="result-box">{{ detail.assistant.content }}</pre>
        </section>
        <section v-if="detail.text" class="detail-section">
          <h3>{{ t('persona.memory.text') }}</h3>
          <pre class="result-box">{{ detail.text }}</pre>
        </section>
      </template>
      <template #actions>
        <Button variant="text" @click="detailOpen = false">{{ t('common.close') }}</Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.page-toolbar {
  display: flex; align-items: flex-end; gap: var(--moa-space-2);
  margin-bottom: var(--moa-space-4); flex-wrap: wrap;
}
.filter-field { width: min(200px, 100%); }
.page-error { margin-bottom: var(--moa-space-4); }
.mono { font-family: var(--moa-font-mono); overflow-wrap: anywhere; }
.row-actions { display: inline-flex; gap: var(--moa-space-1); }
.detail-loading { color: var(--moa-color-on-surface-variant); }
.state-list { margin: 0; display: flex; flex-direction: column; }
.state-list > div {
  display: grid; grid-template-columns: 140px 1fr; gap: var(--moa-space-3);
  padding: var(--moa-space-2) 0; border-top: 1px solid var(--moa-color-outline-variant);
}
.state-list > div:first-child { border-top: 0; padding-top: 0; }
.state-list dt { color: var(--moa-color-on-surface-variant); }
.state-list dd { margin: 0; color: var(--moa-color-on-surface); overflow-wrap: anywhere; }
.detail-alert { margin-top: var(--moa-space-3); }
.detail-section { margin-top: var(--moa-space-4); }
.detail-section h3 {
  margin: 0 0 var(--moa-space-2);
  font-size: var(--moa-type-title-small); color: var(--moa-color-on-surface);
}
.result-box {
  max-height: 320px; overflow: auto; margin: 0;
  padding: var(--moa-space-3); border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-low);
  color: var(--moa-color-on-surface);
  white-space: pre-wrap; overflow-wrap: anywhere; font-size: var(--moa-type-body-small);
}
@media (max-width: 599px) {
  .page-toolbar > * { flex: 1 1 100%; }
  .state-list > div { grid-template-columns: 96px minmax(0, 1fr); }
}
</style>
