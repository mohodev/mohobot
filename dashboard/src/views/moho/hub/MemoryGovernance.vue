<script setup lang="ts">
import { computed, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { Alert, Button, Card, Chip, Select, Table, TextField, type TableColumn } from '@/ui';
import JsonBox from '../components/JsonBox.vue';
import { downloadText, errorMessage, isCancelled } from '../shared';
import '../page.css';

interface Row {
  id?: string;
  userId?: string;
  status?: string;
  text?: string;
  normalized?: string;
  kind?: string;
  [k: string]: unknown;
}

const { t } = useI18n();
const botId = ref('');
const userId = ref('');
const channelId = ref('');
const status = ref('');
const statusItems = computed(() => [
  { label: t('moho.memory.statusAll'), value: '' },
  { label: t('moho.memory.statusPending'), value: 'pending' },
  { label: t('moho.memory.statusApproved'), value: 'approved' },
  { label: t('moho.memory.statusRejected'), value: 'rejected' },
  { label: t('moho.memory.statusSuperseded'), value: 'superseded' },
]);
const rows = ref<Row[]>([]);
const mode = ref<'list' | 'recycle'>('list');
const busy = ref('');
const error = ref('');
const notice = ref('');
const importText = ref('');
const result = ref('');
const columns = computed<TableColumn[]>(() => [
  { key: 'kind', label: t('moho.memory.colKind') },
  { key: 'userId', label: t('moho.memory.colUser') },
  { key: 'status', label: t('moho.memory.colStatus') },
  { key: 'text', label: t('moho.memory.colText') },
  { key: 'id', label: t('moho.memory.colId') },
  { key: 'actions', label: t('common.actions') },
]);

function needBot(): boolean {
  if (botId.value.trim()) return true;
  error.value = t('moho.memory.needBot');
  return false;
}
function fail(e: unknown, fallback: string) {
  if (!isCancelled(e)) error.value = errorMessage(e, fallback);
}

async function loadExpressions() {
  if (!needBot()) return;
  busy.value = 'list';
  error.value = '';
  try {
    const query: Record<string, string> = { botId: botId.value.trim() };
    if (userId.value.trim()) query.userId = userId.value.trim();
    if (status.value) query.status = status.value;
    const res = await mohoV1.expressionsList({ query });
    const d = (res.data ?? {}) as Record<string, unknown>;
    rows.value = (Array.isArray(d.records) ? d.records : []).map((r) => ({
      kind: 'expression',
      ...(r as Row),
    }));
    mode.value = 'list';
    notice.value = t('moho.memory.exprCount', { count: rows.value.length });
  } catch (e) {
    fail(e, t('moho.memory.loadExprFailed'));
  } finally {
    busy.value = '';
  }
}

async function loadRecycle() {
  if (!needBot()) return;
  busy.value = 'recycle';
  error.value = '';
  try {
    const [expr, sem] = await Promise.all([
      mohoV1.expressionsRecycleBin({ query: { botId: botId.value.trim() } }),
      mohoV1.semanticRecycleBin({ query: { botId: botId.value.trim() } }),
    ]);
    const pick = (res: { data?: Record<string, unknown> }, kind: string) =>
      (Array.isArray(res.data?.records) ? res.data.records : []).map((r) => ({
        kind,
        ...(r as Row),
      }));
    rows.value = [...pick(expr, 'expression'), ...pick(sem, 'semantic')];
    mode.value = 'recycle';
    notice.value = t('moho.memory.recycleCount', { count: rows.value.length });
  } catch (e) {
    fail(e, t('moho.memory.loadRecycleFailed'));
  } finally {
    busy.value = '';
  }
}

async function decide(row: Row, approve: boolean) {
  const body = {
    botId: botId.value.trim(),
    userId: String(row.userId ?? userId.value.trim()),
    id: String(row.id ?? ''),
  };
  if (!body.userId || !body.id) {
    error.value = t('moho.memory.decideMissing');
    return;
  }
  const path = approve
    ? '/api/v1/moho/memory/expressions/approve'
    : '/api/v1/moho/memory/expressions/reject';
  try {
    await confirmed(
      t(approve ? 'moho.memory.approveConfirm' : 'moho.memory.rejectConfirm', { id: body.id }),
      'POST',
      path,
      body,
      (h) =>
        approve
          ? mohoV1.expressionsApprove({ body, headers: h })
          : mohoV1.expressionsReject({ body, headers: h }),
    );
    notice.value = t(approve ? 'moho.memory.approved' : 'moho.memory.rejected');
    await loadExpressions();
  } catch (e) {
    fail(e, t('moho.memory.decideFailed'));
  }
}

async function restore(row: Row) {
  const body = {
    botId: botId.value.trim(),
    userId: String(row.userId ?? ''),
    id: String(row.id ?? ''),
  };
  if (!body.userId || !body.id) {
    error.value = t('moho.memory.restoreMissing');
    return;
  }
  const semantic = row.kind === 'semantic';
  const path = semantic
    ? '/api/v1/moho/memory/semantic/restore'
    : '/api/v1/moho/memory/expressions/restore';
  try {
    await confirmed(
      t(semantic ? 'moho.memory.restoreSemConfirm' : 'moho.memory.restoreExprConfirm', {
        id: body.id,
      }),
      'POST',
      path,
      body,
      (h) =>
        semantic
          ? mohoV1.semanticRestore({ body, headers: h })
          : mohoV1.expressionsRestore({ body, headers: h }),
    );
    notice.value = t('moho.memory.restored');
    await loadRecycle();
  } catch (e) {
    fail(e, t('moho.memory.restoreFailed'));
  }
}

async function exportBoth() {
  if (!needBot()) return;
  busy.value = 'export';
  error.value = '';
  try {
    const [expr, sem] = await Promise.all([
      mohoV1.expressionsExport({
        query: {
          botId: botId.value.trim(),
          ...(status.value ? { status: status.value } : {}),
        },
      }),
      mohoV1.semanticExport({ query: { botId: botId.value.trim() } }),
    ]);
    downloadText(`expressions-${botId.value.trim()}.jsonl`, String(expr.data?.data ?? ''));
    downloadText(`semantic-${botId.value.trim()}.jsonl`, String(sem.data?.data ?? ''));
    notice.value = t('moho.memory.exported');
  } catch (e) {
    fail(e, t('moho.memory.exportFailed'));
  } finally {
    busy.value = '';
  }
}

async function bulkDelete(kind: 'expressions' | 'semantic') {
  if (!needBot()) return;
  const body: Record<string, unknown> = { botId: botId.value.trim() };
  if (userId.value.trim()) body.userId = userId.value.trim();
  if (channelId.value.trim()) body.channelId = channelId.value.trim();
  if (kind === 'semantic' && !body.userId && !body.channelId) {
    error.value = t('moho.memory.bulkSemNeed');
    return;
  }
  const path = `/api/v1/moho/memory/${kind}/bulk-delete`;
  busy.value = kind === 'expressions' ? 'bulk-expr' : 'bulk-sem';
  error.value = '';
  try {
    const res = await confirmed(
      t(kind === 'expressions' ? 'moho.memory.bulkExprConfirm' : 'moho.memory.bulkSemConfirm'),
      'POST',
      path,
      body,
      (h) =>
        kind === 'expressions'
          ? mohoV1.expressionsBulkDelete({ body, headers: h })
          : mohoV1.semanticBulkDelete({ body, headers: h }),
    );
    notice.value = t('moho.memory.bulkDone', {
      count: String(res.data?.deleted ?? '?'),
    });
  } catch (e) {
    fail(e, t('moho.memory.bulkFailed'));
  } finally {
    busy.value = '';
  }
}

async function importDryRun() {
  busy.value = 'import';
  error.value = '';
  try {
    const res = await mohoV1.semanticImportDryRun({ body: { data: importText.value } });
    result.value = JSON.stringify(res.data?.result ?? res.data, null, 2);
    notice.value = t('moho.memory.previewDone');
  } catch (e) {
    fail(e, t('moho.memory.previewFailed'));
  } finally {
    busy.value = '';
  }
}
</script>

<template>
  <Card>
    <template #header>{{ t('moho.memory.title') }}</template>
    <div class="p7-stack">
      <Alert v-if="error" variant="error">{{ error }}</Alert>
      <Alert v-if="notice" variant="success">{{ notice }}</Alert>
      <p class="p7-subtitle">{{ t('moho.memory.intro') }}</p>
      <div class="p7-row p7-row-end">
        <div class="p7-field-narrow">
          <TextField v-model="botId" :label="t('moho.memory.botRequired')" />
        </div>
        <div class="p7-field-narrow">
          <TextField v-model="userId" :label="t('moho.memory.userOptional')" />
        </div>
        <div class="p7-field-narrow">
          <Select v-model="status" :options="statusItems" :label="t('moho.memory.status')" />
        </div>
        <Button variant="tonal" :loading="busy === 'list'" @click="loadExpressions">
          {{ t('moho.memory.loadExpressions') }}
        </Button>
        <Button variant="tonal" :loading="busy === 'recycle'" @click="loadRecycle">
          {{ t('moho.memory.recycle') }}
        </Button>
        <Button variant="tonal" icon="download" :loading="busy === 'export'" @click="exportBoth">
          {{ t('moho.memory.export') }}
        </Button>
      </div>
      <Table
        v-if="rows.length"
        :columns="columns"
        :rows="rows as Record<string, unknown>[]"
        :empty-text="t('moho.memory.emptyRows')"
      >
        <template #cell-kind="{ row }">
          {{ t(row.kind === 'semantic' ? 'moho.memory.kindSemantic' : 'moho.memory.kindExpression') }}
        </template>
        <template #cell-status="{ row }">
          <Chip>{{ row.status || '—' }}</Chip>
        </template>
        <template #cell-text="{ row }">{{ row.text || row.normalized || '—' }}</template>
        <template #cell-actions="{ row }">
          <div class="p7-actions">
            <Button v-if="mode === 'list'" variant="text" size="sm" @click="decide(row as Row, true)">
              {{ t('moho.shared.approve') }}
            </Button>
            <Button v-if="mode === 'list'" variant="text" size="sm" @click="decide(row as Row, false)">
              {{ t('moho.shared.reject') }}
            </Button>
            <Button v-if="mode === 'recycle'" variant="text" size="sm" @click="restore(row as Row)">
              {{ t('moho.shared.restore') }}
            </Button>
          </div>
        </template>
      </Table>
      <p v-else class="p7-muted">{{ t('moho.memory.emptyHint') }}</p>
      <hr class="p7-divider" />
      <div>
        <h3 class="p7-section-title">{{ t('moho.memory.bulkTitle') }}</h3>
        <div class="p7-row p7-row-end">
          <div class="p7-field-narrow">
            <TextField v-model="channelId" :label="t('moho.memory.channelOptional')" />
          </div>
          <Button variant="danger" :loading="busy === 'bulk-expr'" @click="bulkDelete('expressions')">
            {{ t('moho.memory.bulkExpr') }}
          </Button>
          <Button variant="danger" :loading="busy === 'bulk-sem'" @click="bulkDelete('semantic')">
            {{ t('moho.memory.bulkSem') }}
          </Button>
        </div>
        <p class="p7-small p7-muted" style="margin-top: var(--moa-space-2)">
          {{ t('moho.memory.bulkNote') }}
        </p>
      </div>
      <div>
        <h3 class="p7-section-title">{{ t('moho.memory.importTitle') }}</h3>
        <TextField v-model="importText" :label="t('moho.memory.importLabel')" multiline :rows="4" />
        <div style="margin-top: var(--moa-space-3)">
          <Button
            variant="tonal"
            :loading="busy === 'import'"
            :disabled="!importText.trim()"
            @click="importDryRun"
          >
            {{ t('moho.memory.preview') }}
          </Button>
        </div>
      </div>
      <JsonBox v-if="result" :value="result" />
    </div>
  </Card>
</template>
