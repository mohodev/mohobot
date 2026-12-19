<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { Alert, Button, Card, Dialog, Select, Table, TextField, type TableColumn } from '@/ui';
import { formatEpoch, formatSigned } from './personaLogic.mjs';

const { t } = useI18n();
const toast = useToastStore();

interface AffinityEntry {
  userId: string;
  botId?: string;
  value?: number;
  reason?: string;
  note?: string;
  updatedAt?: number;
}

const botId = ref('');
const loading = ref(false);
const submitting = ref(false);
const error = ref('');
const entries = ref<AffinityEntry[]>([]);
const dialogOpen = ref(false);
const form = reactive({ botId: '', userId: '', delta: '', reason: 'manual', note: '' });

const reasonOptions = computed(() => [
  { value: 'helpful', label: t('persona.affinity.reasonHelpful') },
  { value: 'kind', label: t('persona.affinity.reasonKind') },
  { value: 'shared-interest', label: t('persona.affinity.reasonSharedInterest') },
  { value: 'conflict', label: t('persona.affinity.reasonConflict') },
  { value: 'ignored', label: t('persona.affinity.reasonIgnored') },
  { value: 'manual', label: t('persona.affinity.reasonManual') },
]);
const columns = computed<TableColumn[]>(() => [
  { key: 'userId', label: t('persona.affinity.user') },
  { key: 'botId', label: t('persona.affinity.bot') },
  { key: 'value', label: t('persona.affinity.value') },
  { key: 'reason', label: t('persona.affinity.reason') },
  { key: 'note', label: t('persona.affinity.note') },
  { key: 'updatedAt', label: t('persona.affinity.updatedAt') },
]);

function errorMessage(e: unknown, fallback: string) {
  const err = e as any;
  return err?.response?.data?.message || err?.message || fallback;
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const query = botId.value.trim() ? { botId: botId.value.trim() } : {};
    const res = await mohoV1.affinityRead({ query });
    const data = (res.data ?? {}) as Record<string, unknown>;
    entries.value = Array.isArray(data.affinity)
      ? (data.affinity as AffinityEntry[])
      : [];
  } catch (e) {
    error.value = errorMessage(e, t('persona.affinity.loadFailed'));
  } finally {
    loading.value = false;
  }
}

function openAdjust(entry?: AffinityEntry) {
  Object.assign(form, {
    botId: entry?.botId || botId.value.trim(),
    userId: entry?.userId || '',
    delta: '',
    reason: 'manual',
    note: '',
  });
  dialogOpen.value = true;
}

async function submit() {
  const delta = Number(form.delta);
  if (!form.userId.trim()) {
    error.value = t('persona.affinity.userRequired');
    return;
  }
  if (!form.delta || Number.isNaN(delta) || delta === 0) {
    error.value = t('persona.affinity.deltaRequired');
    return;
  }
  submitting.value = true;
  error.value = '';
  const body: Record<string, unknown> = {
    userId: form.userId.trim(),
    delta,
    reason: form.reason,
  };
  if (form.botId.trim()) body.botId = form.botId.trim();
  if (form.note.trim()) body.note = form.note.trim();
  try {
    await confirmed(
      t('persona.affinity.confirmPrompt', { id: form.userId.trim() }),
      'POST',
      '/api/v1/moho/affinity/adjust',
      body,
      (headers) => mohoV1.affinityAdjust({ body, headers }),
    );
    toast.success(t('persona.affinity.done'));
    dialogOpen.value = false;
    await load();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = errorMessage(e, t('persona.affinity.failed'));
  } finally {
    submitting.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="affinity-page">
    <div class="page-toolbar">
      <TextField
        v-model="botId"
        :label="t('persona.affinity.botId')"
        class="bot-field"
        @enter="load"
      />
      <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
        {{ t('persona.affinity.refresh') }}
      </Button>
      <Button icon="heart" @click="openAdjust()">{{ t('persona.affinity.adjust') }}</Button>
    </div>
    <Alert v-if="error" kind="error" class="page-error">{{ error }}</Alert>

    <Card variant="outlined" padding="lg">
      <Table
        :columns="columns"
        :rows="entries"
        row-key="userId"
        :empty-text="t('persona.affinity.empty')"
      >
        <template #cell-botId="{ row }">{{ row.botId || '—' }}</template>
        <template #cell-value="{ row }">{{ formatSigned(row.value) }}</template>
        <template #cell-reason="{ row }">{{ row.reason || '—' }}</template>
        <template #cell-note="{ row }">{{ row.note || '—' }}</template>
        <template #cell-updatedAt="{ row }">{{ formatEpoch(row.updatedAt) }}</template>
      </Table>
    </Card>

    <Dialog v-model="dialogOpen" :title="t('persona.affinity.adjust')" :width="440" persistent>
      <div class="dialog-form">
        <TextField v-model="form.botId" :label="t('persona.affinity.botId')" />
        <TextField v-model="form.userId" :label="t('persona.affinity.userId')" required />
        <TextField v-model="form.delta" :label="t('persona.affinity.delta')" type="number" required />
        <Select v-model="form.reason" :label="t('persona.affinity.reason')" :options="reasonOptions" />
        <TextField v-model="form.note" :label="t('persona.affinity.noteOptional')" />
      </div>
      <template #actions>
        <Button variant="text" @click="dialogOpen = false">{{ t('common.cancel') }}</Button>
        <Button :loading="submitting" @click="submit">{{ t('persona.affinity.submit') }}</Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.page-toolbar {
  display: flex; align-items: flex-end; gap: var(--moa-space-2);
  margin-bottom: var(--moa-space-4); flex-wrap: wrap;
}
.bot-field { width: min(220px, 100%); }
.page-error { margin-bottom: var(--moa-space-4); }
.dialog-form { display: flex; flex-direction: column; gap: var(--moa-space-4); }
@media (max-width: 599px) {
  .page-toolbar > * { flex: 1 1 100%; }
}
</style>
