<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { traceApi } from '@/api/v1';
import {
  Alert, Button, Card, Chip, Dialog, Icon, Pagination, Progress,
  SearchInput, Select, Switch, Table, TextField,
} from '@/ui';
import {
  errorMessage, fmtBytes, fmtDateTime, fmtDurationMs, fmtNum,
} from '@/utils/format';

// Trace: searchable/filterable history list, detail dialog (summary
// record + root span + events; sub-spans are not instrumented yet and
// the page says so), and recording settings (enabled/level/retention).
const { t, locale } = useI18n();
const toast = useToastStore();

type Row = Record<string, any>;

const loading = ref(false);
const error = ref('');
const query = ref('');
const errorsOnly = ref(false);
const modelsOnly = ref(false);
const pluginsOnly = ref(false);
const rows = ref<Row[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = 20;
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)));

const detailOpen = ref(false);
const detailLoading = ref(false);
const detail = ref<Row | null>(null);

const settings = ref({ enabled: true, level: 'info', retention_days: '30', max_entries: '5000' });
const storage = ref<Row | null>(null);
const settingsSaving = ref(false);

const columns = computed(() => [
  { key: 'time', label: t('data.trace.columns.time'), width: '150px' },
  { key: 'id', label: t('data.trace.columns.id'), width: '110px' },
  { key: 'source', label: t('data.trace.columns.source'), width: '76px' },
  { key: 'session', label: t('data.trace.columns.session'), width: '230px' },
  { key: 'model', label: t('data.trace.columns.model'), width: '116px' },
  { key: 'status', label: t('data.trace.columns.status'), width: '84px' },
  { key: 'duration', label: t('data.trace.columns.duration'), align: 'end' as const, width: '84px' },
  { key: 'tokens', label: t('data.trace.columns.tokens'), align: 'end' as const, width: '84px' },
  { key: 'summary', label: t('data.trace.columns.summary') },
]);

function normalize(item: Row): Row {
  return {
    ...item,
    _rowId: String(item.trace_id ?? item.id ?? ''),
    time: item.started_at ?? item.created_at ?? item.timestamp ?? item.time,
    session: item.session_id ?? item.umo ?? item.unified_msg_origin,
    model: item.model ?? item.provider_id,
    status: item.status ?? (item.error ? 'error' : 'ok'),
    duration: item.duration_ms ?? item.elapsed_ms,
    tokens: item.total_tokens ??
      ((Number(item.input_tokens ?? 0) + Number(item.output_tokens ?? 0)) || undefined),
    summary: item.error_summary ?? item.summary ?? item.error ?? item.outcome ?? '',
  };
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await traceApi.history({
      limit: pageSize,
      page: page.value,
      ...(query.value.trim() ? { query: query.value.trim() } : {}),
      ...(errorsOnly.value ? { errors: true } : {}),
      ...(modelsOnly.value ? { models: true } : {}),
      ...(pluginsOnly.value ? { plugins: true } : {}),
    });
    const data = res.data.data as Row;
    const items = Array.isArray(data) ? data : (data.traces ?? data.items ?? data.history ?? []);
    rows.value = (items as Row[]).map(normalize);
    total.value = Number(data.total ?? rows.value.length);
    if (data.settings) applySettings(data.settings, data.storage);
  } catch (e) {
    error.value = errorMessage(e, t('data.trace.loadFailed'));
  } finally {
    loading.value = false;
  }
}

function applySettings(raw: Row, rawStorage?: Row) {
  settings.value = {
    enabled: raw.enabled !== false,
    level: raw.level === 'error' ? 'error' : 'info',
    retention_days: String(raw.retention_days ?? 30),
    max_entries: String(raw.max_entries ?? 5000),
  };
  if (rawStorage) storage.value = rawStorage;
}

async function loadSettings() {
  try {
    const res = await traceApi.getSettings();
    const data = res.data.data as Row;
    applySettings(data, data.storage);
  } catch {
    // Settings are secondary; the list error surface covers failures.
  }
}

async function saveSettings() {
  settingsSaving.value = true;
  try {
    const res = await traceApi.updateSettings({
      enabled: settings.value.enabled,
      level: settings.value.level,
      retention_days: Number(settings.value.retention_days),
      max_entries: Number(settings.value.max_entries),
    });
    const data = res.data.data as Row;
    applySettings(data, data.storage);
    toast.success(t('data.trace.settings.saved'));
    await load();
  } catch (e) {
    toast.error(errorMessage(e, t('data.trace.settings.saveFailed')));
  } finally {
    settingsSaving.value = false;
  }
}

async function openDetail(row: Row) {
  const traceId = String(row.trace_id ?? row.id ?? '');
  if (!traceId) return;
  detailOpen.value = true;
  detailLoading.value = true;
  detail.value = null;
  try {
    const res = await traceApi.detail(traceId);
    detail.value = res.data.data as Row;
  } catch (e) {
    toast.error(errorMessage(e, t('data.trace.detail.loadFailed')));
    detailOpen.value = false;
  } finally {
    detailLoading.value = false;
  }
}

function search() {
  page.value = 1;
  void load();
}
function changePage(next: number) {
  page.value = next;
  void load();
}

const detailFields = computed<Array<{ label: string; value: string }>>(() => {
  const d = detail.value;
  if (!d) return [];
  const text = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v));
  const num = (v: unknown) => (v === null || v === undefined ? '—' : fmtNum(v, locale.value));
  return [
    { label: t('data.trace.columns.source'), value: text(d.source) },
    { label: t('data.trace.detail.outcome'), value: text(d.outcome) },
    { label: t('data.trace.detail.bot'), value: text(d.bot_id) },
    { label: t('data.trace.detail.session'), value: text(d.session_id) },
    { label: t('data.trace.detail.actor'), value: text(d.actor_id ?? d.sender_id) },
    { label: t('data.trace.detail.provider'), value: text(d.provider) },
    { label: t('data.trace.detail.model'), value: text(d.model) },
    { label: t('data.trace.detail.started'), value: fmtDateTime(d.started_at, locale.value) },
    { label: t('data.trace.detail.finished'), value: fmtDateTime(d.finished_at, locale.value) },
    { label: t('data.trace.detail.duration'), value: fmtDurationMs(d.duration_ms) },
    { label: t('data.trace.detail.inputTokens'), value: num(d.input_tokens) },
    { label: t('data.trace.detail.outputTokens'), value: num(d.output_tokens) },
    { label: t('data.trace.detail.cachedTokens'), value: num(d.cached_input_tokens) },
    { label: t('data.trace.detail.totalTokens'), value: num(d.total_tokens) },
    { label: t('data.trace.detail.toolCalls'), value: num(d.tool_calls) },
    { label: t('data.trace.detail.pluginCalls'), value: num(d.plugin_calls) },
    { label: t('data.trace.detail.inputChars'), value: num(d.input_chars) },
    { label: t('data.trace.detail.outputChars'), value: num(d.output_chars) },
    { label: t('data.trace.detail.errorCode'), value: text(d.error_code) },
    { label: t('data.trace.detail.errorSummary'), value: text(d.error_summary) },
  ];
});
const detailSpans = computed<Row[]>(() =>
  Array.isArray(detail.value?.spans) ? detail.value.spans : [],
);
const detailEvents = computed<Row[]>(() =>
  Array.isArray(detail.value?.events) ? detail.value.events : [],
);

onMounted(() => {
  void load();
  void loadSettings();
});
</script>

<template>
  <div class="trace">
    <header class="page-head">
      <h1>{{ t('data.trace.title') }}</h1>
      <span class="muted">{{ t('data.trace.total', { total: fmtNum(total, locale) }) }}</span>
      <span class="spacer" />
      <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
        {{ t('common.refresh') }}
      </Button>
    </header>

    <div class="filters">
      <SearchInput
        v-model="query"
        :placeholder="t('data.trace.searchPlaceholder')"
        class="search"
        @submit="search"
      />
      <Switch v-model="errorsOnly" :label="t('data.trace.errorsOnly')" @update:model-value="search" />
      <Switch v-model="modelsOnly" :label="t('data.trace.modelsOnly')" @update:model-value="search" />
      <Switch v-model="pluginsOnly" :label="t('data.trace.pluginsOnly')" @update:model-value="search" />
      <Button variant="tonal" icon="search" @click="search">{{ t('common.search') }}</Button>
    </div>

    <Alert v-if="error" tone="error" class="block-alert">{{ error }}</Alert>
    <Progress v-if="loading" class="block-progress" />

    <Card padding="none">
      <Table
        :columns="columns"
        :rows="rows"
        row-key="_rowId"
        clickable
        :empty-text="t('data.trace.empty')"
        @row-click="openDetail"
      >
        <template #cell-time="{ row }">{{ fmtDateTime(row.time, locale) }}</template>
        <template #cell-id="{ row }"><code>{{ row.trace_id ?? row.id ?? '—' }}</code></template>
        <template #cell-source="{ row }">{{ row.source ?? '—' }}</template>
        <template #cell-session="{ row }"><code>{{ row.session ?? '—' }}</code></template>
        <template #cell-model="{ row }">{{ row.model ?? '—' }}</template>
        <template #cell-status="{ row }">
          <Chip :tone="row.status === 'error' ? 'error' : 'success'">
            {{ row.status === 'error' ? t('data.trace.statusError') : t('data.trace.statusOk') }}
          </Chip>
        </template>
        <template #cell-duration="{ row }">{{ fmtDurationMs(row.duration) }}</template>
        <template #cell-tokens="{ row }">
          {{ row.tokens === undefined ? '—' : fmtNum(row.tokens, locale) }}
        </template>
        <template #cell-summary="{ row }"><span class="summary">{{ row.summary }}</span></template>
      </Table>
      <div v-if="totalPages > 1" class="list-footer">
        <Pagination :model-value="page" :total-pages="totalPages" @update:model-value="changePage" />
      </div>
    </Card>

    <Card padding="lg" class="settings-card">
      <template #header>
        <Icon name="settings" :size="22" />
        <span>{{ t('data.trace.settings.title') }}</span>
        <span v-if="storage" class="section-sub">
          {{ t('data.trace.settings.storage', {
            entries: fmtNum(storage.entries ?? 0, locale),
            bytes: fmtBytes(storage.db_bytes ?? 0),
            dropped: fmtNum(storage.dropped ?? 0, locale),
          }) }}
        </span>
      </template>
      <div class="settings-grid">
        <div class="setting-switch">
          <Switch v-model="settings.enabled" :label="t('data.trace.settings.enabled')" />
          <p class="muted small">{{ t('data.trace.settings.enabledHint') }}</p>
        </div>
        <Select
          :model-value="settings.level"
          :options="[
            { value: 'info', label: t('data.trace.settings.levelInfo') },
            { value: 'error', label: t('data.trace.settings.levelError') },
          ]"
          :label="t('data.trace.settings.level')"
          @update:model-value="settings.level = $event"
        />
        <TextField
          v-model="settings.retention_days"
          type="number"
          :label="t('data.trace.settings.retentionDays')"
        />
        <TextField
          v-model="settings.max_entries"
          type="number"
          :label="t('data.trace.settings.maxEntries')"
        />
      </div>
      <template #footer>
        <Button variant="filled" icon="check" :loading="settingsSaving" @click="saveSettings">
          {{ t('data.trace.settings.save') }}
        </Button>
      </template>
    </Card>

    <Dialog v-model="detailOpen" :title="t('data.trace.detail.title')" :width="760">
      <Progress v-if="detailLoading" />
      <template v-else-if="detail">
        <p class="detail-id"><code>{{ detail.trace_id ?? detail.id }}</code></p>
        <dl class="kv-grid">
          <div v-for="field in detailFields" :key="field.label" class="kv-item">
            <dt>{{ field.label }}</dt>
            <dd>{{ field.value }}</dd>
          </div>
        </dl>
        <h3>{{ t('data.trace.detail.spans') }}</h3>
        <p class="muted small">{{ t('data.trace.detail.spanNote') }}</p>
        <div v-for="(span, index) in detailSpans" :key="index" class="span-row">
          <code>{{ span.name }}</code>
          <Chip :tone="span.status === 'error' ? 'error' : 'success'">
            {{ span.status === 'error' ? t('data.trace.statusError') : t('data.trace.statusOk') }}
          </Chip>
          <span class="muted">{{ fmtDurationMs(span.duration_ms) }}</span>
        </div>
        <h3>{{ t('data.trace.detail.events') }}</h3>
        <div v-for="(event, index) in detailEvents" :key="index" class="span-row">
          <code>{{ event.type }}</code>
          <span class="muted">{{ fmtDateTime(event.at, locale) }}</span>
          <span v-if="event.outcome" class="muted">{{ event.outcome }}</span>
          <span v-if="event.error_code" class="muted">{{ event.error_code }}</span>
        </div>
      </template>
      <template #actions>
        <span class="spacer" />
        <Button variant="tonal" @click="detailOpen = false">{{ t('common.close') }}</Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.page-head {
  display: flex; align-items: baseline; gap: var(--moa-space-3);
  flex-wrap: wrap; margin-bottom: var(--moa-space-4);
}
.page-head h1 {
  margin: 0; font-size: var(--moa-type-title-large);
  line-height: var(--moa-type-title-large-line);
  font-weight: var(--moa-weight-semibold);
}
.muted { color: var(--moa-color-on-surface-variant); }
.muted.small { font-size: var(--moa-type-body-small); }
.spacer { flex: 1; }
.filters {
  display: flex; align-items: center; gap: var(--moa-space-4);
  flex-wrap: wrap; margin-bottom: var(--moa-space-4);
}
.search { min-width: min(260px, 100%); flex: 1 1 220px; }
.block-alert, .block-progress { margin-bottom: var(--moa-space-4); }
.list-footer {
  display: flex; justify-content: center; padding: var(--moa-space-3);
  border-top: 1px solid var(--moa-color-outline-variant);
}
code { font-family: var(--moa-font-family-mono); font-size: var(--moa-type-body-small); overflow-wrap: anywhere; }
.summary { overflow-wrap: anywhere; }
.settings-card { margin-top: var(--moa-space-5); }
.section-sub {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small); font-weight: var(--moa-weight-regular);
}
.settings-grid {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--moa-space-4); align-items: start;
}
.setting-switch p { margin: var(--moa-space-2) 0 0; }
.detail-id { margin: 0 0 var(--moa-space-3); }
.kv-grid {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--moa-space-3) var(--moa-space-5); margin: 0;
}
.kv-item dt {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-medium);
}
.kv-item dd { margin: 0; overflow-wrap: anywhere; }
.span-row {
  display: flex; align-items: center; gap: var(--moa-space-3);
  flex-wrap: wrap; padding: var(--moa-space-2) 0;
  border-bottom: 1px solid var(--moa-color-outline-variant);
}
@media (max-width: 900px) {
  .settings-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .kv-grid { grid-template-columns: 1fr; }
}
@media (max-width: 599px) {
  /* compact 表单单列；筛选搜索整行 */
  .settings-grid { grid-template-columns: 1fr; }
  .search { flex-basis: 100%; }
  .filters { gap: var(--moa-space-3); }
}
</style>
