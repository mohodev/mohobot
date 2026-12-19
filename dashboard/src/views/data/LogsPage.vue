<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { logApi } from '@/api/v1';
import { logsLive, mohoV1, type MohoLogEntry } from '@/api/moho-v1';
import { Alert, Button, Card, Chip, EmptyState, Progress, Select, Switch, TextField } from '@/ui';
import { errorMessage, fmtTime } from '@/utils/format';

// Logs: history + live SSE follow (seq cursor), level/component
// filters, NDJSON export. Live disconnect degrades to history polling
// with the same cursor (no loss, no duplicates). Export prefers the
// server archive endpoint (redacted) and falls back to exporting the
// rows currently on screen if that endpoint is unavailable.
const { t, locale } = useI18n();
const toast = useToastStore();

const LOG_LIMIT = 200;
const loading = ref(false);
const exporting = ref(false);
const error = ref('');
const level = ref('');
const component = ref('');
const autoRefresh = ref(true);
const logs = ref<MohoLogEntry[]>([]);
const lastSeq = ref<number | undefined>(undefined);
const listEl = ref<HTMLElement | null>(null);
let timer: ReturnType<typeof setInterval> | undefined;
let closeLive: (() => void) | undefined;
let fallbackNotified = false;

const levelOptions = [
  { value: '', label: '' }, // label filled from i18n below via computed
  { value: 'trace', label: 'trace' },
  { value: 'debug', label: 'debug' },
  { value: 'info', label: 'info' },
  { value: 'warn', label: 'warn' },
  { value: 'error', label: 'error' },
  { value: 'fatal', label: 'fatal' },
];
function levelItems() {
  return levelOptions.map((item) =>
    item.value === '' ? { ...item, label: t('data.logs.levelAll') } : item,
  );
}

function levelTone(l?: string): 'error' | 'warning' | 'primary' | 'neutral' {
  if (l === 'error' || l === 'fatal') return 'error';
  if (l === 'warn') return 'warning';
  if (l === 'debug' || l === 'trace') return 'neutral';
  return 'primary';
}
function logKey(log: MohoLogEntry): string {
  return String(log.id ?? log.seq ?? `${log.ts}-${log.msg ?? ''}`);
}
function filterQuery(): Record<string, unknown> {
  const query: Record<string, unknown> = { limit: LOG_LIMIT };
  if (level.value) query.level = level.value;
  if (component.value.trim()) query.component = component.value.trim();
  return query;
}
function scrollToBottom() {
  void nextTick(() => {
    if (listEl.value) listEl.value.scrollTop = listEl.value.scrollHeight;
  });
}
function append(items: MohoLogEntry[]) {
  const fresh = items.filter(
    (item) => item.seq === undefined || lastSeq.value === undefined || item.seq > lastSeq.value,
  );
  if (!fresh.length) return;
  logs.value = [...logs.value, ...fresh].slice(-LOG_LIMIT);
  const last = fresh[fresh.length - 1];
  if (last?.seq !== undefined) lastSeq.value = last.seq;
  if (autoRefresh.value) scrollToBottom();
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await mohoV1.logsHistory({ query: filterQuery() });
    const d = res.data as Record<string, unknown>;
    const items = Array.isArray(d.logs) ? (d.logs as MohoLogEntry[]) : [];
    logs.value = items;
    const last = items[items.length - 1];
    lastSeq.value = last?.seq ??
      (typeof d.latestSeq === 'number' ? d.latestSeq : undefined);
    scrollToBottom();
  } catch (e) {
    error.value = errorMessage(e, t('data.logs.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function poll() {
  if (!autoRefresh.value || document.hidden) return;
  try {
    const query = filterQuery();
    if (lastSeq.value !== undefined) query.after = lastSeq.value;
    const res = await mohoV1.logsHistory({ query });
    const d = res.data as Record<string, unknown>;
    append(Array.isArray(d.logs) ? (d.logs as MohoLogEntry[]) : []);
  } catch (e) {
    console.error('Failed to poll logs:', e);
  }
}

function stopLive() {
  closeLive?.();
  closeLive = undefined;
  if (timer) clearInterval(timer);
  timer = undefined;
}

function startLive() {
  stopLive();
  if (!autoRefresh.value) return;
  closeLive = logsLive(
    {
      level: level.value || undefined,
      component: component.value.trim() || undefined,
      after: lastSeq.value,
    },
    (entry) => append([entry]),
    (e) => {
      console.error('logs/live unavailable, falling back to polling:', e);
      closeLive = undefined;
      if (!fallbackNotified) {
        fallbackNotified = true;
        toast.warning(t('data.logs.liveFallback'));
      }
      if (!timer && autoRefresh.value) {
        timer = setInterval(() => { void poll(); }, 5000);
      }
    },
  );
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function exportLogs() {
  exporting.value = true;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  try {
    // Server archive: redacted NDJSON over the retained window.
    const res = await logApi.exportArchive(true);
    downloadBlob(res.data, `moa-logs-${stamp}.ndjson`);
  } catch {
    // Fallback: export exactly what is on screen (current filters).
    const lines = logs.value.map((l) => JSON.stringify(l)).join('\n');
    downloadBlob(
      new Blob([lines], { type: 'application/x-ndjson' }),
      `moa-logs-${stamp}.ndjson`,
    );
  } finally {
    exporting.value = false;
  }
}

let filterTimer: ReturnType<typeof setTimeout> | undefined;
watch([level, component], () => {
  if (filterTimer) clearTimeout(filterTimer);
  filterTimer = setTimeout(() => {
    stopLive();
    fallbackNotified = false;
    lastSeq.value = undefined;
    void load().then(startLive);
  }, 320);
});
watch(autoRefresh, () => {
  if (autoRefresh.value) startLive();
  else stopLive();
});

onMounted(() => { void load().then(startLive); });
onUnmounted(() => {
  stopLive();
  if (filterTimer) clearTimeout(filterTimer);
});
</script>

<template>
  <div class="logs">
    <header class="page-head">
      <h1>{{ t('data.logs.title') }}</h1>
      <span class="muted">{{ t('data.logs.showing', { count: logs.length }) }}</span>
      <span class="spacer" />
      <div class="filters">
        <Select
          :model-value="level"
          :options="levelItems()"
          :label="t('data.logs.level')"
          class="level-select"
          @update:model-value="level = $event"
        />
        <TextField
          v-model="component"
          :label="t('data.logs.component')"
          :placeholder="t('data.logs.componentPlaceholder')"
          class="component-field"
        />
        <Switch v-model="autoRefresh" :label="t('data.logs.autoRefresh')" />
        <Button variant="tonal" icon="download" :loading="exporting" @click="exportLogs">
          {{ t('data.logs.export') }}
        </Button>
        <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
          {{ t('common.refresh') }}
        </Button>
      </div>
    </header>

    <Alert v-if="error" tone="error" class="block-alert">{{ error }}</Alert>
    <Progress v-if="loading" class="block-progress" />

    <Card padding="none">
      <div ref="listEl" class="log-list" role="log" :aria-label="t('data.logs.title')">
        <div v-for="log in logs" :key="logKey(log)" class="log-line">
          <span class="log-time">{{ fmtTime(log.ts, locale) }}</span>
          <Chip :tone="levelTone(log.level)" class="log-level">{{ log.level ?? 'info' }}</Chip>
          <span v-if="log.component" class="log-component">[{{ log.component }}]</span>
          <span class="log-msg">{{ log.msg ?? log.message ?? '' }}</span>
        </div>
        <EmptyState
          v-if="!logs.length && !loading"
          icon="scroll"
          :title="t('data.logs.empty')"
        />
      </div>
    </Card>
  </div>
</template>

<style scoped>
.page-head {
  display: flex; align-items: flex-end; gap: var(--moa-space-3);
  flex-wrap: wrap; margin-bottom: var(--moa-space-4);
}
.page-head h1 {
  margin: 0; font-size: var(--moa-type-title-large);
  line-height: var(--moa-type-title-large-line);
  font-weight: var(--moa-weight-semibold);
}
.muted { color: var(--moa-color-on-surface-variant); }
.spacer { flex: 1; }
.filters {
  display: flex; align-items: flex-end; gap: var(--moa-space-3); flex-wrap: wrap;
}
.level-select { min-width: min(140px, 100%); }
.component-field { min-width: min(190px, 100%); }
.block-alert, .block-progress { margin-bottom: var(--moa-space-4); }
.log-list {
  max-height: calc(100dvh - 330px); min-height: 300px; overflow-y: auto;
  padding: var(--moa-space-3) var(--moa-space-4);
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
  line-height: var(--moa-type-body-medium-line);
}
.log-line {
  display: flex; align-items: baseline; gap: var(--moa-space-2);
  padding: 2px 0; overflow-wrap: anywhere;
}
.log-time { color: var(--moa-color-on-surface-variant); flex-shrink: 0; }
.log-level { flex-shrink: 0; min-height: 22px; font-size: var(--moa-type-label-small); }
.log-component { color: var(--moa-color-on-surface-variant); flex-shrink: 0; }
.log-msg { white-space: pre-wrap; }
@media (max-width: 599px) {
  /* compact：筛选单列整行，日志时间/级别可换行不挤消息 */
  .filters > * { flex: 1 1 100%; }
  .log-list { padding-inline: var(--moa-space-3); max-height: calc(100dvh - 280px); }
  .log-line { flex-wrap: wrap; }
}
</style>
