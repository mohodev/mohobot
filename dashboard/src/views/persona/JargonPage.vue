<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { Alert, Button, Card, Chip, Table, type TableColumn } from '@/ui';

const { t } = useI18n();
const toast = useToastStore();

interface JargonEntry {
  id: string;
  term: string;
  meaning?: string;
  status?: 'approved' | 'rejected' | 'pending';
  botId?: string;
  userId?: string;
}

const loading = ref(false);
const busyId = ref('');
const error = ref('');
const entries = ref<JargonEntry[]>([]);

const columns = computed<TableColumn[]>(() => [
  { key: 'term', label: t('persona.jargon.term') },
  { key: 'meaning', label: t('persona.jargon.meaning') },
  { key: 'status', label: t('persona.jargon.status') },
  { key: 'botId', label: t('persona.jargon.bot') },
  { key: 'userId', label: t('persona.jargon.submittedBy') },
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);

function statusLabel(status?: string) {
  if (status === 'approved') return t('persona.jargon.statusApproved');
  if (status === 'rejected') return t('persona.jargon.statusRejected');
  return t('persona.jargon.statusPending');
}
function errorMessage(e: unknown, fallback: string) {
  const err = e as any;
  return err?.response?.data?.message || err?.message || fallback;
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await mohoV1.jargonList();
    const data = (res.data ?? {}) as Record<string, unknown>;
    entries.value = Array.isArray(data.entries)
      ? (data.entries as JargonEntry[])
      : [];
  } catch (e) {
    error.value = errorMessage(e, t('persona.jargon.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function decide(entry: JargonEntry, action: 'approve' | 'reject') {
  busyId.value = entry.id;
  error.value = '';
  const actionLabel =
    action === 'approve' ? t('persona.jargon.approve') : t('persona.jargon.reject');
  try {
    await confirmed(
      t('persona.jargon.confirmPrompt', { action: actionLabel, term: entry.term }),
      'POST',
      `/api/v1/moho/memory/jargon/${action}`,
      { id: entry.id },
      (headers) =>
        action === 'approve'
          ? mohoV1.jargonApprove({ body: { id: entry.id }, headers })
          : mohoV1.jargonReject({ body: { id: entry.id }, headers }),
    );
    toast.success(t('persona.jargon.done', { action: actionLabel }));
    await load();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = errorMessage(e, t('persona.jargon.failed'));
  } finally {
    busyId.value = '';
  }
}

onMounted(load);
</script>

<template>
  <div class="jargon-page">
    <div class="page-toolbar">
      <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
        {{ t('persona.jargon.refresh') }}
      </Button>
    </div>
    <Alert v-if="error" kind="error" class="page-error">{{ error }}</Alert>

    <Card variant="outlined" padding="lg">
      <Table
        :columns="columns"
        :rows="entries"
        row-key="id"
        :empty-text="t('persona.jargon.empty')"
      >
        <template #cell-meaning="{ row }">{{ row.meaning || '—' }}</template>
        <template #cell-status="{ row }">
          <Chip variant="filter" :selected="row.status === 'approved'">
            {{ statusLabel(row.status) }}
          </Chip>
        </template>
        <template #cell-botId="{ row }">{{ row.botId || '—' }}</template>
        <template #cell-userId="{ row }">{{ row.userId || '—' }}</template>
        <template #cell-actions="{ row }">
          <span class="row-actions">
            <Button
              variant="text"
              size="sm"
              :disabled="row.status === 'approved'"
              :loading="busyId === row.id"
              @click="decide(row, 'approve')"
            >
              {{ t('persona.jargon.approve') }}
            </Button>
            <Button
              variant="text"
              size="sm"
              :disabled="row.status === 'rejected'"
              @click="decide(row, 'reject')"
            >
              {{ t('persona.jargon.reject') }}
            </Button>
          </span>
        </template>
      </Table>
    </Card>
  </div>
</template>

<style scoped>
.page-toolbar {
  display: flex; justify-content: flex-end; flex-wrap: wrap; gap: var(--moa-space-2); margin-bottom: var(--moa-space-4);
}
.page-error { margin-bottom: var(--moa-space-4); }
.row-actions { display: inline-flex; gap: var(--moa-space-1); }
@media (max-width: 599px) {
  .page-toolbar > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
</style>
