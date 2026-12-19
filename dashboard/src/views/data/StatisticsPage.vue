<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { statsApi, traceApi } from '@/api/v1';
import { Alert, Button, Card, Chip, Icon, Menu, Progress, StatCard, Table, Tabs } from '@/ui';
import type { MenuItem } from '@/ui';
import {
  errorMessage, fmtBytes, fmtDateTime, fmtNum, fmtUptime,
} from '@/utils/format';

// Statistics: overview cards, token windows, platform/model/session
// rankings, storage usage + cleanup. Honest degraded: no per-day
// message series and no TTFT source exist on the backend, and the
// page says so instead of inventing a trend (FRONTEND_INVENTORY §2.6).
const { t, locale } = useI18n();
const confirmStore = useConfirmStore();
const toast = useToastStore();

const loading = ref(false);
const error = ref('');
const rangeDays = ref('1');
const overview = ref<Record<string, any>>({});
const tokenItems = ref<Array<Record<string, any>>>([]);
const tokenTotal = ref(0);
const windowTotals = ref<Array<{ days: number; tokens: number }>>([]);
const traces = ref<Array<Record<string, any>>>([]);
const storage = ref<Record<string, any> | null>(null);
const cleaningTarget = ref('');

const rangeLabel = computed(() => t(`data.statistics.range${rangeDays.value}`));
const rangeItems = computed(() => [
  { value: '1', label: t('data.statistics.range1') },
  { value: '3', label: t('data.statistics.range3') },
  { value: '7', label: t('data.statistics.range7') },
]);

const daily = computed(() => ({
  today: Number(overview.value.daily_usage?.today?.tokens ?? 0),
  yesterday: Number(overview.value.daily_usage?.yesterday?.tokens ?? 0),
}));
const platforms = computed<Array<Record<string, any>>>(() =>
  (Array.isArray(overview.value.platform) ? [...overview.value.platform] : [])
    .sort((a, b) => Number(b.messages ?? 0) - Number(a.messages ?? 0))
    .map((p, i) => ({ ...p, id: String(p.id ?? p.name ?? i) })),
);
const aiLatency = computed(() => {
  const ai = overview.value.metrics?.ai ?? {};
  return {
    count: Number(ai.count ?? 0),
    failures: Number(ai.failures ?? 0),
    averageMs: Number(ai.averageMs ?? 0),
    p50Ms: Number(ai.p50Ms ?? 0),
    p95Ms: Number(ai.p95Ms ?? 0),
  };
});
const successRate = computed(() => {
  const { count, failures } = aiLatency.value;
  if (!count) return null;
  return Math.round(((count - failures) / count) * 1000) / 10;
});
const tokenCalls = computed(() =>
  tokenItems.value.reduce((n, i) => n + Number(i.calls ?? 0), 0),
);
const tpm = computed(() => {
  const output = tokenItems.value.reduce((n, i) => n + Number(i.output_tokens ?? 0), 0);
  if (!output) return null;
  return Math.round((output / (Number(rangeDays.value) * 24 * 60)) * 10) / 10;
});

const overviewCards = computed(() => [
  {
    key: 'platforms', icon: 'bot' as const, tone: 'primary' as const,
    label: t('data.statistics.cards.platforms'),
    value: fmtNum(overview.value.platform_count ?? overview.value.bots ?? 0, locale.value),
    sub: t('data.statistics.cards.platformsNote', {
      online: fmtNum(overview.value.online_bots ?? 0, locale.value),
    }),
  },
  {
    key: 'messages', icon: 'message' as const, tone: 'success' as const,
    label: t('data.statistics.cards.messages'),
    value: fmtNum(overview.value.message_count ?? 0, locale.value),
    sub: t('data.statistics.cards.messagesNote', {
      replied: fmtNum(overview.value.replied_count ?? 0, locale.value),
      sessions: fmtNum(overview.value.total_sessions ?? 0, locale.value),
    }),
  },
  {
    key: 'todayTokens', icon: 'sparkles' as const, tone: 'tertiary' as const,
    label: t('data.statistics.cards.todayTokens'),
    value: fmtNum(daily.value.today, locale.value),
    sub: t('data.statistics.cards.todayTokensNote', {
      yesterday: fmtNum(daily.value.yesterday, locale.value),
    }),
  },
  {
    key: 'cpu', icon: 'cpu' as const, tone: 'primary' as const,
    label: t('data.statistics.cards.cpu'),
    value: overview.value.cpu_percent === undefined ? '—' : `${overview.value.cpu_percent}%`,
    sub: t('data.statistics.cards.cpuNote'),
  },
  {
    key: 'memory', icon: 'layers' as const, tone: 'primary' as const,
    label: t('data.statistics.cards.memory'),
    value: overview.value.memory === undefined
      ? '—'
      : `${fmtNum(overview.value.memory, locale.value)} MB`,
    sub: t('data.statistics.cards.memoryNote', {
      systemMemory: overview.value.system?.memory
        ? `${fmtBytes(overview.value.system.memory.used)} / ${fmtBytes(overview.value.system.memory.total)}`
        : '—',
    }),
  },
  {
    key: 'uptime', icon: 'clock' as const, tone: 'success' as const,
    label: t('data.statistics.cards.uptime'),
    value: fmtUptime(overview.value.uptime_seconds),
    sub: t('data.statistics.cards.uptimeNote', {
      startTime: overview.value.start_time
        ? fmtDateTime(overview.value.start_time, locale.value)
        : '—',
    }),
  },
]);

const tokenWindows = computed(() => {
  const max = Math.max(1, ...windowTotals.value.map((w) => w.tokens));
  return windowTotals.value
    .map((w) => ({
      label: t(`data.statistics.range${w.days}`),
      tokens: w.tokens,
      percent: Math.round((w.tokens / max) * 100),
    }))
    .filter((w) => w.tokens > 0 || windowTotals.value.some((x) => x.tokens > 0));
});

const modelRanking = computed(() => {
  const byModel = new Map<string, Record<string, any>>();
  for (const item of tokenItems.value) {
    const key = `${item.provider ?? '—'} / ${item.model ?? item.bot_id ?? '—'}`;
    const row = byModel.get(key) ?? {
      id: key, model: key, calls: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0,
    };
    row.calls += Number(item.calls ?? 0);
    row.input_tokens += Number(item.input_tokens ?? 0);
    row.output_tokens += Number(item.output_tokens ?? 0);
    row.total_tokens += Number(item.total_tokens ?? 0);
    byModel.set(key, row);
  }
  return [...byModel.values()]
    .filter((r) => r.total_tokens > 0 || r.calls > 0)
    .sort((a, b) => b.total_tokens - a.total_tokens);
});

const sessionRanking = computed(() => {
  const byUmo = new Map<string, Record<string, any>>();
  for (const trace of traces.value) {
    const umo = String(trace.umo ?? trace.session_id ?? trace.unified_msg_origin ?? '');
    if (!umo) continue;
    const row = byUmo.get(umo) ?? { id: umo, umo, calls: 0, total_tokens: 0 };
    row.calls += 1;
    row.total_tokens += Number(trace.total_tokens ?? 0) ||
      (Number(trace.input_tokens ?? 0) + Number(trace.output_tokens ?? 0));
    byUmo.set(umo, row);
  }
  return [...byUmo.values()]
    .sort((a, b) => b.total_tokens - a.total_tokens || b.calls - a.calls)
    .slice(0, 10);
});

const platformColumns = computed(() => [
  { key: 'name', label: t('data.statistics.platformRanking.instance') },
  { key: 'type', label: t('data.statistics.platformRanking.type') },
  { key: 'messages', label: t('data.statistics.platformRanking.messages'), align: 'end' as const },
  { key: 'sessions', label: t('data.statistics.platformRanking.sessions'), align: 'end' as const },
  { key: 'running', label: t('data.statistics.platformRanking.status') },
]);
const modelColumns = computed(() => [
  { key: 'model', label: t('data.statistics.modelRanking.model') },
  { key: 'calls', label: t('data.statistics.modelRanking.calls'), align: 'end' as const },
  { key: 'input_tokens', label: t('data.statistics.modelRanking.input'), align: 'end' as const },
  { key: 'output_tokens', label: t('data.statistics.modelRanking.output'), align: 'end' as const },
  { key: 'total_tokens', label: t('data.statistics.modelRanking.total'), align: 'end' as const },
]);
const sessionColumns = computed(() => [
  { key: 'umo', label: t('data.statistics.sessionRanking.session') },
  { key: 'calls', label: t('data.statistics.sessionRanking.calls'), align: 'end' as const },
  { key: 'total_tokens', label: t('data.statistics.sessionRanking.total'), align: 'end' as const },
]);

const storageTargets = computed(() => [
  { key: 'cache', label: t('data.statistics.storage.cache'), icon: 'database' as const },
  { key: 'logs', label: t('data.statistics.storage.logs'), icon: 'scroll' as const },
  { key: 'traces', label: t('data.statistics.storage.traces'), icon: 'waypoints' as const },
]);
const storageMenuItems = computed<MenuItem[]>(() => [
  ...storageTargets.value.map((target) => ({
    value: target.key,
    label: `${target.label} · ${fmtBytes(storage.value?.[target.key]?.size_bytes ?? 0)}`,
    icon: target.icon,
    disabled: Boolean(cleaningTarget.value),
  })),
  {
    value: 'all',
    label: `${t('data.statistics.storage.cleanAll')} · ${fmtBytes(storage.value?.total_bytes ?? 0)}`,
    icon: 'trash',
    danger: true,
    dividerBefore: true,
    disabled: Boolean(cleaningTarget.value),
  },
]);

async function loadTokens() {
  const days = Number(rangeDays.value);
  const [current, w1, w3, w7] = await Promise.all([
    statsApi.providerTokens(days),
    statsApi.providerTokens(1),
    statsApi.providerTokens(3),
    statsApi.providerTokens(7),
  ]);
  const data = current.data.data as Record<string, any>;
  tokenItems.value = Array.isArray(data.items) ? data.items : [];
  tokenTotal.value = Number(data.total_tokens ?? 0);
  windowTotals.value = [
    { days: 1, tokens: Number((w1.data.data as Record<string, any>).total_tokens ?? 0) },
    { days: 3, tokens: Number((w3.data.data as Record<string, any>).total_tokens ?? 0) },
    { days: 7, tokens: Number((w7.data.data as Record<string, any>).total_tokens ?? 0) },
  ];
}

async function loadStorage() {
  try {
    const res = await statsApi.storage();
    if (res.data.status !== 'ok') throw new Error(res.data.message ?? '');
    storage.value = res.data.data as Record<string, any>;
  } catch (e) {
    toast.error(errorMessage(e, t('data.statistics.storage.statusFailed')));
  }
}

async function loadAll() {
  loading.value = true;
  error.value = '';
  try {
    const [statsRes, traceRes] = await Promise.allSettled([
      statsApi.get(),
      traceApi.history({ limit: 500 }),
    ]);
    if (statsRes.status === 'fulfilled') {
      overview.value = (statsRes.value.data.data ?? {}) as Record<string, any>;
    } else {
      error.value = errorMessage(statsRes.reason, t('data.loadFailed'));
    }
    if (traceRes.status === 'fulfilled') {
      const data = traceRes.value.data.data as Record<string, any>;
      const items = Array.isArray(data) ? data : (data.items ?? data.traces ?? data.history ?? []);
      traces.value = items as Array<Record<string, any>>;
    }
    await Promise.allSettled([loadTokens(), loadStorage()]);
  } catch (e) {
    error.value = errorMessage(e, t('data.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function onRange(value: string) {
  rangeDays.value = value;
  try {
    await loadTokens();
  } catch (e) {
    error.value = errorMessage(e, t('data.loadFailed'));
  }
}

async function cleanupStorage(target: string) {
  const label = target === 'all'
    ? t('data.statistics.storage.cleanAll')
    : storageTargets.value.find((item) => item.key === target)?.label ?? target;
  const confirmed = await confirmStore.confirm({
    title: t('data.statistics.storage.clean'),
    message: ['traces', 'all'].includes(target)
      ? t('data.statistics.storage.confirmTraces', { target: label })
      : t('data.statistics.storage.confirm', { target: label }),
    danger: true,
  });
  if (!confirmed) return;
  cleaningTarget.value = target;
  try {
    const res = await statsApi.cleanupStorage(
      target as 'logs' | 'cache' | 'traces' | 'all',
    );
    if (res.data.status !== 'ok') throw new Error(res.data.message ?? '');
    const data = (res.data.data ?? {}) as Record<string, any>;
    if (data.status) storage.value = data.status;
    else await loadStorage();
    toast.success(t('data.statistics.storage.cleaned', {
      size: fmtBytes(data.removed_bytes ?? 0),
      count: fmtNum(data.processed_files ?? 0, locale.value),
      traces: fmtNum(data.removed_traces ?? 0, locale.value),
    }));
  } catch (e) {
    toast.error(errorMessage(e, t('data.statistics.storage.cleanFailed')));
  } finally {
    cleaningTarget.value = '';
  }
}

onMounted(loadAll);
</script>

<template>
  <div class="stats">
    <header class="page-head">
      <div>
        <h1>{{ t('data.statistics.title') }}</h1>
        <p>{{ t('data.statistics.subtitle') }}</p>
      </div>
      <div class="page-head-actions">
        <Tabs
          :model-value="rangeDays"
          :items="rangeItems"
          variant="segmented"
          @update:model-value="onRange"
        />
        <Button variant="tonal" icon="refresh" :loading="loading" @click="loadAll">
          {{ t('common.refresh') }}
        </Button>
      </div>
    </header>

    <Alert v-if="error" tone="error" closable :close-label="t('common.close')" @close="error = ''">
      {{ error }}
    </Alert>

    <section class="cards-grid">
      <StatCard
        v-for="card in overviewCards"
        :key="card.key"
        :icon="card.icon"
        :tone="card.tone"
        :label="card.label"
        :value="card.value"
        :sub="card.sub"
      />
    </section>

    <div class="columns">
      <div class="column">
        <Card padding="lg">
          <template #header>
            <Icon name="chart" :size="22" />
            <span>{{ t('data.statistics.trend.title') }}</span>
          </template>
          <p class="muted">{{ t('data.statistics.trend.noSeriesNote') }}</p>
          <div v-if="tokenWindows.length" class="window-bars">
            <div v-for="w in tokenWindows" :key="w.label" class="window-row">
              <span class="window-label">{{ w.label }}</span>
              <Progress :value="w.percent" class="window-bar" />
              <span class="window-value">{{ fmtNum(w.tokens, locale) }} Tokens</span>
            </div>
          </div>
          <p v-else class="muted">{{ t('data.statistics.trend.empty') }}</p>
          <p class="muted small">
            {{ t('data.statistics.trend.dailyNote', {
              today: fmtNum(daily.today, locale),
              yesterday: fmtNum(daily.yesterday, locale),
            }) }}
          </p>
        </Card>

        <Card padding="lg">
          <template #header>
            <Icon name="bot" :size="22" />
            <span>{{ t('data.statistics.platformRanking.title') }}</span>
          </template>
          <Table
            v-if="platforms.length"
            :columns="platformColumns"
            :rows="platforms"
            row-key="id"
          >
            <template #cell-name="{ row }">{{ row.name || row.id }}</template>
            <template #cell-type="{ row }">{{ row.type || '—' }}</template>
            <template #cell-messages="{ row }">{{ fmtNum(row.messages, locale) }}</template>
            <template #cell-sessions="{ row }">{{ fmtNum(row.sessions, locale) }}</template>
            <template #cell-running="{ row }">
              <Chip :tone="row.running ? 'success' : 'neutral'">
                {{ row.running
                  ? t('data.statistics.platformRanking.running')
                  : t('data.statistics.platformRanking.stopped') }}
              </Chip>
            </template>
          </Table>
          <p v-else class="muted">{{ t('data.statistics.platformRanking.empty') }}</p>
        </Card>

        <Card padding="lg">
          <template #header>
            <Icon name="hardDrive" :size="22" />
            <span>{{ t('data.statistics.storage.title') }}</span>
            <span class="section-sub">
              {{ t('data.statistics.storage.subtitle', {
                size: fmtBytes(storage?.total_bytes ?? 0),
              }) }}
            </span>
          </template>
          <div class="storage-rows">
            <div v-for="target in storageTargets" :key="target.key" class="storage-row">
              <span class="storage-label">
                <Icon :name="target.icon" :size="18" />{{ target.label }}
              </span>
              <span class="storage-size">
                {{ fmtBytes(storage?.[target.key]?.size_bytes ?? 0) }}
              </span>
            </div>
          </div>
          <template #footer>
            <Menu :items="storageMenuItems" align="start" @select="cleanupStorage">
              <template #activator="{ toggle }">
                <Button
                  variant="tonal"
                  icon="broom"
                  :loading="Boolean(cleaningTarget)"
                  @click="toggle"
                >
                  {{ t('data.statistics.storage.clean') }}
                </Button>
              </template>
            </Menu>
          </template>
        </Card>
      </div>

      <div class="column">
        <Card padding="lg">
          <template #header>
            <Icon name="sparkles" :size="22" />
            <span>{{ t('data.statistics.modelCalls.title') }}</span>
          </template>
          <dl class="kv-list">
            <div class="kv-row">
              <dt>{{ t('data.statistics.modelCalls.total', { range: rangeLabel }) }}</dt>
              <dd>
                {{ fmtNum(tokenTotal, locale) }} Tokens ·
                {{ t('data.statistics.modelCalls.callCount', { count: fmtNum(tokenCalls, locale) }) }}
              </dd>
            </div>
            <div class="kv-row">
              <dt>{{ t('data.statistics.modelCalls.avgTtft') }}</dt>
              <dd class="muted">{{ t('data.statistics.modelCalls.avgTtftNoData') }}</dd>
            </div>
            <div class="kv-row">
              <dt>{{ t('data.statistics.modelCalls.avgDuration') }}</dt>
              <dd>
                <template v-if="aiLatency.count">
                  {{ t('data.statistics.modelCalls.avgDurationValue', {
                    avg: fmtNum(aiLatency.averageMs, locale),
                    p50: fmtNum(aiLatency.p50Ms, locale),
                    p95: fmtNum(aiLatency.p95Ms, locale),
                    count: fmtNum(aiLatency.count, locale),
                  }) }}
                </template>
                <span v-else class="muted">{{ t('data.statistics.modelCalls.noSamples') }}</span>
              </dd>
            </div>
            <div class="kv-row">
              <dt>{{ t('data.statistics.modelCalls.avgTpm') }}</dt>
              <dd>
                <template v-if="tpm !== null">
                  {{ t('data.statistics.modelCalls.avgTpmValue', { tpm, days: rangeDays }) }}
                </template>
                <span v-else class="muted">{{ t('data.statistics.modelCalls.avgTpmNoData') }}</span>
              </dd>
            </div>
            <div class="kv-row">
              <dt>{{ t('data.statistics.modelCalls.successRate') }}</dt>
              <dd>
                <template v-if="successRate !== null">
                  {{ t('data.statistics.modelCalls.successRateValue', {
                    rate: successRate,
                    failures: fmtNum(aiLatency.failures, locale),
                    count: fmtNum(aiLatency.count, locale),
                  }) }}
                </template>
                <span v-else class="muted">{{ t('data.statistics.modelCalls.noSamples') }}</span>
              </dd>
            </div>
          </dl>
        </Card>

        <Card padding="lg">
          <template #header>
            <Icon name="layers" :size="22" />
            <span>{{ t('data.statistics.modelRanking.title') }}（{{ rangeLabel }}）</span>
          </template>
          <Table
            v-if="modelRanking.length"
            :columns="modelColumns"
            :rows="modelRanking"
            row-key="id"
          >
            <template #cell-calls="{ row }">{{ fmtNum(row.calls, locale) }}</template>
            <template #cell-input_tokens="{ row }">{{ fmtNum(row.input_tokens, locale) }}</template>
            <template #cell-output_tokens="{ row }">{{ fmtNum(row.output_tokens, locale) }}</template>
            <template #cell-total_tokens="{ row }">{{ fmtNum(row.total_tokens, locale) }}</template>
          </Table>
          <p v-else class="muted">{{ t('data.statistics.modelRanking.empty') }}</p>
        </Card>

        <Card padding="lg">
          <template #header>
            <Icon name="users" :size="22" />
            <span>{{ t('data.statistics.sessionRanking.title') }}</span>
          </template>
          <p class="muted small">
            {{ t('data.statistics.sessionRanking.note', { count: fmtNum(traces.length, locale) }) }}
          </p>
          <Table
            v-if="sessionRanking.length"
            :columns="sessionColumns"
            :rows="sessionRanking"
            row-key="id"
          >
            <template #cell-calls="{ row }">{{ fmtNum(row.calls, locale) }}</template>
            <template #cell-total_tokens="{ row }">{{ fmtNum(row.total_tokens, locale) }}</template>
          </Table>
          <p v-else class="muted">{{ t('data.statistics.sessionRanking.empty') }}</p>
        </Card>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page-head {
  display: flex; align-items: flex-start; justify-content: space-between;
  gap: var(--moa-space-4); flex-wrap: wrap; margin-bottom: var(--moa-space-5);
}
.page-head h1 {
  margin: 0; font-size: var(--moa-type-title-large);
  line-height: var(--moa-type-title-large-line);
  font-weight: var(--moa-weight-semibold);
}
.page-head p, .muted {
  margin: var(--moa-space-1) 0 0; color: var(--moa-color-on-surface-variant);
}
.muted.small { font-size: var(--moa-type-body-small); }
.page-head-actions { display: flex; align-items: center; gap: var(--moa-space-3); flex-wrap: wrap; }
.cards-grid {
  /* 统计卡：compact 2 / medium 2 / expanded 3（见下方断点） */
  display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--moa-space-4); margin: var(--moa-space-4) 0 var(--moa-space-5);
}
.columns {
  display: grid; grid-template-columns: 1.15fr 1fr;
  gap: var(--moa-space-5); align-items: start;
}
.column { display: flex; flex-direction: column; gap: var(--moa-space-5); min-width: 0; }
.section-sub {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small); font-weight: var(--moa-weight-regular);
}
.window-bars { display: flex; flex-direction: column; gap: var(--moa-space-3); margin-top: var(--moa-space-4); }
.window-row { display: flex; align-items: center; gap: var(--moa-space-3); }
.window-label { width: 72px; flex-shrink: 0; }
.window-bar { flex: 1; }
.window-value { width: 150px; text-align: end; font-variant-numeric: tabular-nums; }
.storage-rows { display: flex; flex-direction: column; gap: var(--moa-space-3); }
.storage-row { display: flex; align-items: center; justify-content: space-between; gap: var(--moa-space-3); }
.storage-label { display: inline-flex; align-items: center; gap: var(--moa-space-2); }
.storage-size { font-variant-numeric: tabular-nums; color: var(--moa-color-on-surface-variant); }
.kv-list { margin: 0; display: flex; flex-direction: column; }
.kv-row {
  display: flex; align-items: baseline; justify-content: space-between;
  gap: var(--moa-space-4); padding: var(--moa-space-3) 0;
  border-bottom: 1px solid var(--moa-color-outline-variant);
}
.kv-row:last-child { border-bottom: 0; }
.kv-row dt { color: var(--moa-color-on-surface-variant); flex-shrink: 0; }
.kv-row dd { margin: 0; text-align: end; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
@media (max-width: 1100px) {
  .cards-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .columns { grid-template-columns: 1fr; }
}
@media (max-width: 599px) {
  .cards-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--moa-tile-gap); }
  .window-value { width: auto; min-width: 0; overflow-wrap: anywhere; }
  .window-label { width: 56px; }
  .page-head-actions { width: 100%; }
  .page-head-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
  .kv-row { flex-wrap: wrap; gap: var(--moa-space-1) var(--moa-space-4); }
}
</style>
