<template>
  <v-container fluid class="pa-4">
    <div class="d-flex align-center flex-wrap ga-2 mb-4">
      <div>
        <h1 class="text-h5">{{ tm('header.title') }}</h1>
        <p class="text-body-2 text-medium-emphasis">{{ tm('header.subtitle') }}</p>
      </div>
      <v-spacer />
      <v-btn-toggle v-model="rangeDays" mandatory density="compact" variant="outlined" @update:model-value="loadTokens">
        <v-btn :value="1">{{ tm('ranges.oneDay') }}</v-btn>
        <v-btn :value="3">{{ tm('ranges.threeDays') }}</v-btn>
        <v-btn :value="7">{{ tm('ranges.oneWeek') }}</v-btn>
      </v-btn-toggle>
      <v-btn variant="tonal" :loading="loading" @click="loadAll">刷新</v-btn>
    </div>

    <v-alert v-if="error" type="error" variant="tonal" class="mb-4" closable @click:close="error = ''">
      {{ error }}
    </v-alert>

    <!-- 概览卡：平台实例数/消息总数/今日模型调用/CPU/进程内存/运行时间 -->
    <v-row class="mb-2">
      <v-col v-for="card in overviewCards" :key="card.key" cols="6" md="4" lg="2">
        <v-card>
          <v-card-text>
            <div class="text-caption text-medium-emphasis">{{ card.label }}</div>
            <div class="text-h6">{{ card.value }}</div>
            <div class="text-caption text-medium-emphasis">{{ card.note }}</div>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>

    <v-row>
      <v-col cols="12" lg="7">
        <v-card class="pa-4 mb-4">
          <h2 class="text-subtitle-1 mb-1">{{ tm('messageTrend.title') }}</h2>
          <p class="text-body-2 text-medium-emphasis mb-3">
            后端暂无按日消息时间序列（只有累计消息数与今日/昨日 Token），不编造趋势；
            下方为真实可得的 Token 窗口对比。
          </p>
          <div v-if="tokenWindows.length" class="d-flex flex-column ga-2">
            <div v-for="w in tokenWindows" :key="w.label" class="d-flex align-center ga-3">
              <span class="text-body-2" style="width: 120px">{{ w.label }}</span>
              <v-progress-linear
                :model-value="w.percent"
                color="primary"
                height="14"
                rounded
                class="flex-grow-1"
              />
              <span class="text-body-2" style="width: 140px">{{ fmt(w.tokens) }} Tokens</span>
            </div>
          </div>
          <p v-else class="text-medium-emphasis">{{ tm('empty.modelCalls', { range: rangeLabel }) }}</p>
          <div class="text-caption text-medium-emphasis mt-3">
            今日 {{ fmt(daily.today) }} / 昨日 {{ fmt(daily.yesterday) }} Tokens（stats daily_usage）
          </div>
        </v-card>

        <v-card class="pa-4 mb-4">
          <h2 class="text-subtitle-1 mb-3">{{ tm('platformRanking.title') }}</h2>
          <v-data-table
            v-if="platforms.length"
            :headers="platformHeaders"
            :items="platforms"
            density="compact"
            :items-per-page="10"
            hide-default-footer
          >
            <template #item.running="{ item }">
              <v-chip size="x-small" variant="tonal" :color="item.running ? 'success' : 'default'">
                {{ item.running ? '运行中' : '已停止' }}
              </v-chip>
            </template>
          </v-data-table>
          <p v-else class="text-medium-emphasis">{{ tm('empty.platformStats') }}</p>
        </v-card>
      </v-col>

      <v-col cols="12" lg="5">
        <v-card class="pa-4 mb-4">
          <h2 class="text-subtitle-1 mb-3">{{ tm('modelCalls.title') }}</h2>
          <v-list density="compact" class="pa-0">
            <v-list-item :title="tm('modelTotal.title', { range: rangeLabel })">
              <template #append>
                <span>{{ fmt(tokenTotal) }} Tokens · {{ tm('modelTotal.callCount', { count: fmt(tokenCalls) }) }}</span>
              </template>
            </v-list-item>
            <v-list-item :title="tm('modelTotal.avgTtft')">
              <template #append>
                <span class="text-medium-emphasis">暂无首字延迟数据源</span>
              </template>
            </v-list-item>
            <v-list-item :title="tm('modelTotal.avgDuration')">
              <template #append>
                <span>{{ aiLatency.count ? `${fmt(aiLatency.averageMs)} ms（p50 ${fmt(aiLatency.p50Ms)} / p95 ${fmt(aiLatency.p95Ms)}，样本 ${fmt(aiLatency.count)}）` : '暂无样本' }}</span>
              </template>
            </v-list-item>
            <v-list-item :title="tm('modelTotal.avgTpm')">
              <template #append>
                <span>{{ tpm === null ? '暂无输出 Token 数据' : `${fmt(tpm)}（按 ${rangeDays} 天窗口摊算）` }}</span>
              </template>
            </v-list-item>
            <v-list-item :title="tm('modelTotal.successRate')">
              <template #append>
                <span>{{ successRate === null ? '暂无样本' : `${successRate}%（失败 ${fmt(aiLatency.failures)} / 样本 ${fmt(aiLatency.count)}）` }}</span>
              </template>
            </v-list-item>
          </v-list>
        </v-card>

        <v-card class="pa-4 mb-4">
          <h2 class="text-subtitle-1 mb-3">{{ tm('modelRanking.title') }}（{{ rangeLabel }}）</h2>
          <v-data-table
            v-if="modelRanking.length"
            :headers="modelHeaders"
            :items="modelRanking"
            density="compact"
            :items-per-page="10"
            hide-default-footer
          />
          <p v-else class="text-medium-emphasis">{{ tm('empty.modelCalls', { range: rangeLabel }) }}</p>
        </v-card>

        <v-card class="pa-4">
          <h2 class="text-subtitle-1 mb-1">{{ tm('sessionRanking.title', { range: '' }) }}</h2>
          <p class="text-caption text-medium-emphasis mb-3">
            基于最近 {{ traceSample }} 条 trace 按会话聚合（trace 无 Token 的条目只计调用次数）。
          </p>
          <v-data-table
            v-if="sessionRanking.length"
            :headers="sessionHeaders"
            :items="sessionRanking"
            density="compact"
            :items-per-page="10"
            hide-default-footer
          />
          <p v-else class="text-medium-emphasis">{{ tm('empty.sessionCalls', { range: rangeLabel }) }}</p>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { statsApi, traceApi } from '@/api/v1';
import { useModuleI18n } from '@/i18n/composables';

const { tm } = useModuleI18n('features/stats');

const loading = ref(false);
const error = ref('');
const rangeDays = ref(1);
const overview = ref<Record<string, any>>({});
const tokenItems = ref<Array<Record<string, any>>>([]);
const tokenTotal = ref(0);
const windowTotals = ref<Array<{ days: number; tokens: number }>>([]);
const traces = ref<Array<Record<string, any>>>([]);

const rangeLabel = computed(() =>
  rangeDays.value === 1 ? tm('rangeLabels.oneDay')
    : rangeDays.value === 3 ? tm('rangeLabels.threeDays')
      : tm('rangeLabels.oneWeek'));

function fmt(v: unknown): string {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString() : '—';
}
function fmtUptime(sec: unknown): string {
  const s = Number(sec);
  if (!Number.isFinite(s) || s < 0) return '—';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m ${Math.floor(s % 60)}s`;
}

const daily = computed(() => ({
  today: Number(overview.value.daily_usage?.today?.tokens ?? 0),
  yesterday: Number(overview.value.daily_usage?.yesterday?.tokens ?? 0),
}));
const platforms = computed<Array<Record<string, any>>>(() =>
  (Array.isArray(overview.value.platform) ? [...overview.value.platform] : [])
    .sort((a, b) => Number(b.messages ?? 0) - Number(a.messages ?? 0)));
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
  tokenItems.value.reduce((n, i) => n + Number(i.calls ?? 0), 0));
const tpm = computed(() => {
  const output = tokenItems.value.reduce((n, i) => n + Number(i.output_tokens ?? 0), 0);
  if (!output) return null;
  return Math.round((output / (rangeDays.value * 24 * 60)) * 10) / 10;
});

const overviewCards = computed(() => [
  {
    key: 'platformCount',
    label: tm('overviewCards.platformCount.label'),
    value: fmt(overview.value.platform_count ?? overview.value.bots ?? 0),
    note: `${fmt(overview.value.online_bots ?? 0)} 在线 · ${tm('overviewCards.platformCount.note')}`,
  },
  {
    key: 'messageCount',
    label: tm('overviewCards.messageCount.label'),
    value: fmt(overview.value.message_count ?? 0),
    note: `已回复 ${fmt(overview.value.replied_count ?? 0)} · 会话 ${fmt(overview.value.total_sessions ?? 0)}`,
  },
  {
    key: 'todayModelCalls',
    label: tm('overviewCards.todayModelCalls.label'),
    value: fmt(daily.value.today),
    note: `${tm('overviewCards.todayModelCalls.note')} · 昨日 ${fmt(daily.value.yesterday)}`,
  },
  {
    key: 'cpu',
    label: tm('overviewCards.cpu.label'),
    value: overview.value.cpu_percent === undefined ? '—' : `${overview.value.cpu_percent}%`,
    note: tm('overviewCards.cpu.note'),
  },
  {
    key: 'memory',
    label: tm('overviewCards.memory.label'),
    value: overview.value.memory === undefined ? '—' : `${fmt(overview.value.memory)} MB`,
    note: tm('overviewCards.memory.note', {
      systemMemory: overview.value.system?.memory
        ? `${fmt(Math.round(overview.value.system.memory.used / 1048576))} / ${fmt(Math.round(overview.value.system.memory.total / 1048576))} MB`
        : '—',
    }),
  },
  {
    key: 'uptime',
    label: tm('overviewCards.uptime.label'),
    value: fmtUptime(overview.value.uptime_seconds),
    note: tm('overviewCards.uptime.note', {
      startTime: overview.value.start_time
        ? new Date(Number(overview.value.start_time) * 1000).toLocaleString()
        : '—',
    }),
  },
]);

const tokenWindows = computed(() => {
  const max = Math.max(1, ...windowTotals.value.map((w) => w.tokens));
  return windowTotals.value.map((w) => ({
    label: w.days === 1 ? tm('rangeLabels.oneDay') : w.days === 3 ? tm('rangeLabels.threeDays') : tm('rangeLabels.oneWeek'),
    tokens: w.tokens,
    percent: Math.round((w.tokens / max) * 100),
  })).filter((w) => w.tokens > 0 || windowTotals.value.some((x) => x.tokens > 0));
});

const modelRanking = computed(() => {
  const byModel = new Map<string, Record<string, any>>();
  for (const item of tokenItems.value) {
    const key = `${item.provider ?? '—'} / ${item.model ?? item.bot_id ?? '—'}`;
    const row = byModel.get(key) ?? {
      model: key, calls: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0,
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

const traceSample = computed(() => traces.value.length);
const sessionRanking = computed(() => {
  const byUmo = new Map<string, Record<string, any>>();
  for (const trace of traces.value) {
    const umo = String(trace.umo ?? trace.session_id ?? trace.unified_msg_origin ?? '');
    if (!umo) continue;
    const row = byUmo.get(umo) ?? { umo, calls: 0, total_tokens: 0 };
    row.calls += 1;
    row.total_tokens += Number(trace.total_tokens ?? 0)
      || (Number(trace.input_tokens ?? 0) + Number(trace.output_tokens ?? 0));
    byUmo.set(umo, row);
  }
  return [...byUmo.values()]
    .sort((a, b) => b.total_tokens - a.total_tokens || b.calls - a.calls)
    .slice(0, 10);
});

const platformHeaders = [
  { title: '平台实例', key: 'name' },
  { title: '类型', key: 'type' },
  { title: '消息数', key: 'messages' },
  { title: '会话数', key: 'sessions' },
  { title: '状态', key: 'running', sortable: false },
];
const modelHeaders = [
  { title: '模型', key: 'model' },
  { title: '调用', key: 'calls' },
  { title: '输入', key: 'input_tokens' },
  { title: '输出', key: 'output_tokens' },
  { title: '总 Tokens', key: 'total_tokens' },
];
const sessionHeaders = [
  { title: '会话 (UMO)', key: 'umo' },
  { title: '调用', key: 'calls' },
  { title: '总 Tokens', key: 'total_tokens' },
];

async function loadTokens() {
  try {
    const [current, w1, w3, w7] = await Promise.all([
      statsApi.providerTokens(rangeDays.value),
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
  } catch (e) {
    error.value = e instanceof Error ? e.message : tm('errors.rangeFailed');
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
      error.value = statsRes.reason instanceof Error
        ? statsRes.reason.message : tm('errors.loadFailed');
    }
    if (traceRes.status === 'fulfilled') {
      const data = traceRes.value.data.data as Record<string, any>;
      const items = Array.isArray(data) ? data : (data.items ?? data.traces ?? data.history ?? []);
      traces.value = items as Array<Record<string, any>>;
    }
    await loadTokens();
  } finally {
    loading.value = false;
  }
}

onMounted(loadAll);
</script>
