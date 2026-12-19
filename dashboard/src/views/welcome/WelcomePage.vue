<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from '@/i18n';
import { useAuthStore } from '@/stores/auth';
import { providerApi, statsApi } from '@/api/v1';
import { mohoV1 } from '@/api/moho-v1';
import { Alert, Button, Card, Chip, Dialog, Icon, Progress, PullToRefresh, Skeleton, StatCard, Table, Tile } from '@/ui';
import type { IconName } from '@/ui';
import { errorMessage, fmtBytes, fmtDateTime, fmtNum, fmtUptime } from '@/utils/format';
import { botIssues, gatewayState, type BotSnapshotLike } from './botHealth.mjs';

// Welcome: greeting, quick-start guide, runtime metrics, health,
// system resources, bot list, first-run notice, resource links.
// Data: mohoV1.runtimeStatus + metricsRead, statsApi.get (system
// resources), providerApi.list (guide state), statsApi.firstNotice.
const { t, locale } = useI18n();
const auth = useAuthStore();
const router = useRouter();

const bots = ref<BotSnapshotLike[]>([]);
const metrics = ref<Record<string, unknown>>({});
const systemStats = ref<Record<string, unknown> | null>(null);
const systemFailed = ref(false);
const loading = ref(false);
const loadFailed = ref(false);
const healthLoaded = ref(false);
const chatProviderReady = ref(false);
const firstNoticeOpen = ref(false);
const firstNoticeContent = ref('');
const healthOpen = ref(false);
let timer: ReturnType<typeof setInterval> | undefined;

const issues = computed(() => botIssues(bots.value));
const online = computed(
  () => bots.value.filter((b) => b.running || b.gateway?.connected).length,
);
const sessions = computed(() =>
  bots.value.reduce((sum, b) => sum + Number(b.sessions ?? 0), 0),
);
const aiMetrics = computed(() => {
  const ai = (metrics.value.ai ?? {}) as Record<string, unknown>;
  return {
    count: typeof ai.count === 'number' ? ai.count : undefined,
    failures: typeof ai.failures === 'number' ? ai.failures : undefined,
  };
});

const guideSteps = computed<
  Array<{ key: string; icon: IconName; title: string; desc: string; to: string; done: boolean; note?: string }>
>(() => [
  {
    key: 'model', icon: 'sparkles',
    title: t('welcome.guide.modelTitle'), desc: t('welcome.guide.modelDesc'),
    to: '/providers', done: chatProviderReady.value,
  },
  {
    key: 'bot', icon: 'bot',
    title: t('welcome.guide.botTitle'), desc: t('welcome.guide.botDesc'),
    to: '/platforms', done: bots.value.some((b) => b.running || b.gateway?.connected),
  },
  {
    // 权限在配置文件 AI 能力区设置，没有可自动判定的完成状态，不假装完成。
    key: 'permission', icon: 'shield',
    title: t('welcome.guide.permissionTitle'), desc: t('welcome.guide.permissionDesc'),
    to: '/config', done: false, note: t('welcome.guide.permissionNote'),
  },
]);
const guideDone = computed(() => guideSteps.value.filter((s) => s.done).length);

const metricCards = computed(() => [
  {
    key: 'bots', icon: 'bot' as IconName, tone: 'primary' as const,
    label: t('welcome.metrics.bots'),
    value: `${online.value}/${bots.value.length}`,
    sub: t('welcome.metrics.botsSub'),
  },
  {
    key: 'sessions', icon: 'users' as IconName, tone: 'success' as const,
    label: t('welcome.metrics.sessions'),
    value: fmtNum(sessions.value, locale.value),
    sub: t('welcome.metrics.sessionsSub'),
  },
  {
    key: 'calls', icon: 'activity' as IconName, tone: 'tertiary' as const,
    label: t('welcome.metrics.modelCalls'),
    value: aiMetrics.value.count === undefined ? '—' : fmtNum(aiMetrics.value.count, locale.value),
    sub: aiMetrics.value.count === undefined ? t('welcome.metrics.noData') : t('welcome.metrics.modelCallsSub'),
  },
  {
    key: 'failures', icon: 'alert' as IconName, tone: 'warning' as const,
    label: t('welcome.metrics.modelFailures'),
    value: aiMetrics.value.failures === undefined ? '—' : fmtNum(aiMetrics.value.failures, locale.value),
    sub: aiMetrics.value.failures === undefined ? t('welcome.metrics.noData') : t('welcome.metrics.modelFailuresSub'),
  },
]);

const healthTone = computed(() =>
  loadFailed.value && !healthLoaded.value
    ? 'warning'
    : issues.value.length
      ? 'error'
      : healthLoaded.value
        ? 'success'
        : 'neutral',
);
const healthLabel = computed(() => {
  if (loadFailed.value && !healthLoaded.value) return t('welcome.health.unavailable');
  if (!healthLoaded.value) return t('welcome.health.checking');
  return issues.value.length
    ? t('welcome.health.issues', { count: issues.value.length })
    : t('welcome.health.healthy');
});

const botColumns = computed(() => [
  { key: 'name', label: t('welcome.bots.name') },
  { key: 'adapter', label: t('welcome.bots.adapter') },
  { key: 'status', label: t('welcome.bots.status') },
  { key: 'gateway', label: t('welcome.bots.gateway') },
  { key: 'sessions', label: t('welcome.bots.sessions'), align: 'end' as const },
]);
const botRows = computed(() =>
  bots.value.map((bot) => ({ ...bot, id: String(bot.id ?? bot.name ?? '') })),
);

function gatewayLabel(bot: BotSnapshotLike): string {
  switch (gatewayState(bot)) {
    case 'connected': {
      const ping = bot.gateway?.ping;
      return t('welcome.bots.connected') +
        (typeof ping === 'number' && ping >= 0 ? ` (${ping}ms)` : '');
    }
    case 'console': return t('welcome.bots.consoleMode');
    case 'console-fallback': return t('welcome.bots.consoleFallback');
    case 'unconfigured': return t('welcome.bots.unconfigured');
    default: return t('welcome.bots.disconnected');
  }
}

const system = computed(() => {
  const stats = systemStats.value ?? {};
  const sys = (stats.system ?? {}) as Record<string, any>;
  const mem = (sys.memory ?? {}) as Record<string, unknown>;
  const disk = (sys.disk ?? null) as Record<string, unknown> | null;
  const load = Array.isArray(sys.load_average) ? sys.load_average : [];
  return {
    cpuPercent: typeof stats.cpu_percent === 'number' ? stats.cpu_percent : undefined,
    processMemoryMb: typeof stats.memory === 'number' ? stats.memory : undefined,
    systemMemoryPercent: typeof mem.percent === 'number' ? mem.percent : undefined,
    systemMemoryText:
      mem.used !== undefined && mem.total !== undefined
        ? `${fmtBytes(mem.used)} / ${fmtBytes(mem.total)}`
        : '—',
    diskPercent: disk && typeof disk.percent === 'number' ? disk.percent : undefined,
    diskText: disk ? `${fmtBytes(disk.used)} / ${fmtBytes(disk.total)}` : '—',
    loadText: load.length
      ? load.map((v: unknown) => Number(v).toFixed(2)).join(' / ')
      : '—',
    cpuCount: typeof sys.cpu_count === 'number' ? sys.cpu_count : undefined,
    uptime: stats.uptime_seconds,
    startTime: stats.start_time,
  };
});

// moa resources: only the project's own repository (no upstream links).
const resources = computed<Array<{ key: string; icon: IconName; href: string; title: string; desc: string }>>(() => [
  {
    key: 'repo', icon: 'code',
    href: 'https://github.com/mohodev/mohobot',
    title: t('welcome.resources.repoTitle'), desc: t('welcome.resources.repoDesc'),
  },
  {
    key: 'docs', icon: 'book',
    href: 'https://github.com/mohodev/mohobot/tree/master/docs',
    title: t('welcome.resources.docsTitle'), desc: t('welcome.resources.docsDesc'),
  },
  {
    key: 'issues', icon: 'bug',
    href: 'https://github.com/mohodev/mohobot/issues',
    title: t('welcome.resources.issuesTitle'), desc: t('welcome.resources.issuesDesc'),
  },
]);

const SPRING_FESTIVAL: Record<number, string> = {
  2025: '01-29', 2026: '02-17', 2027: '02-06',
  2028: '01-26', 2029: '02-13', 2030: '02-03',
};
function nearSpringFestival(now = new Date()): boolean {
  const dateStr = SPRING_FESTIVAL[now.getFullYear()];
  if (!dateStr) return false;
  const [month, day] = dateStr.split('-').map(Number);
  const festival = new Date(now.getFullYear(), month - 1, day).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Math.abs(today - festival) <= 5 * 86400000;
}
const greeting = computed(() => {
  if (nearSpringFestival()) return t('welcome.greetingNewYear');
  const hour = new Date().getHours();
  if (hour < 5) return t('welcome.greetingNight');
  if (hour < 12) return t('welcome.greetingMorning');
  if (hour < 18) return t('welcome.greetingAfternoon');
  return t('welcome.greetingEvening');
});

async function loadOverview() {
  if (loading.value) return;
  loading.value = true;
  try {
    const [status, metricsRes] = await Promise.all([
      mohoV1.runtimeStatus(),
      mohoV1.metricsRead(),
    ]);
    const sd = (status.data ?? {}) as Record<string, unknown>;
    const md = (metricsRes.data ?? {}) as Record<string, unknown>;
    bots.value = Array.isArray(sd.bots) ? (sd.bots as BotSnapshotLike[]) : [];
    metrics.value = (md.metrics as Record<string, unknown>) ?? {};
    healthLoaded.value = true;
    loadFailed.value = false;
  } catch (error) {
    loadFailed.value = true;
    console.error('Failed to load overview:', errorMessage(error, ''));
  } finally {
    loading.value = false;
  }
}

async function loadSystem() {
  try {
    const res = await statsApi.get();
    systemStats.value = (res.data.data ?? {}) as Record<string, unknown>;
    systemFailed.value = false;
  } catch {
    systemFailed.value = true;
  }
}

async function loadGuideState() {
  try {
    const res = await providerApi.list({ capability: 'chat', enabled: true });
    chatProviderReady.value = (res.data.data.providers ?? []).length > 0;
  } catch {
    chatProviderReady.value = false;
  }
  try {
    const res = await statsApi.firstNotice(locale.value);
    const data = res.data.data as { exists?: boolean; content?: string; read?: boolean | null };
    if (data.exists && data.content && data.read !== true) {
      firstNoticeContent.value = data.content;
      firstNoticeOpen.value = true;
    }
  } catch {
    // 无首次提示文件/接口不可用时静默，不挡欢迎页。
  }
}

function refreshAll() {
  void loadOverview();
  void loadSystem();
}

onMounted(() => {
  refreshAll();
  void loadGuideState();
  timer = setInterval(() => {
    if (!document.hidden) refreshAll();
  }, 30000);
});
onUnmounted(() => clearInterval(timer));
</script>

<template>
  <PullToRefresh :refreshing="loading" @refresh="refreshAll">
  <div class="welcome">
    <header class="welcome-head">
      <div class="welcome-head-text">
        <h1>{{ greeting }}<template v-if="auth.username">，{{ auth.username }}</template></h1>
        <p>{{ t('welcome.subtitle') }}</p>
      </div>
      <button type="button" class="health-pill" :class="`tone-${healthTone}`" @click="healthOpen = true">
        <span class="health-dot" aria-hidden="true" />
        <span aria-live="polite">{{ healthLabel }}</span>
      </button>
    </header>

    <Alert v-if="loadFailed" tone="warning" class="welcome-alert">
      {{ t('welcome.loadFailed') }}
      <template #actions>
        <Button variant="text" size="sm" :loading="loading" @click="refreshAll">
          {{ t('common.refresh') }}
        </Button>
      </template>
    </Alert>

    <Card padding="lg" class="welcome-section">
      <template #header>
        <Icon name="rocket" :size="22" />
        <span>{{ t('welcome.guide.title') }}</span>
        <span class="section-sub">
          {{ t('welcome.guide.subtitle') }} ·
          {{ t('welcome.guide.progress', { done: guideDone }) }}
        </span>
      </template>
      <div class="guide-grid">
        <article v-for="step in guideSteps" :key="step.key" class="guide-card">
          <div class="guide-card-head">
            <Icon :name="step.icon" :size="20" />
            <h3>{{ step.title }}</h3>
            <Chip :tone="step.done ? 'success' : 'warning'">
              {{ step.done ? t('welcome.guide.completed') : t('welcome.guide.pending') }}
            </Chip>
          </div>
          <p>{{ step.desc }}</p>
          <p v-if="step.note" class="guide-note">{{ step.note }}</p>
          <Button variant="tonal" size="sm" @click="router.push(step.to)">
            {{ t('welcome.guide.configure') }}
          </Button>
        </article>
      </div>
    </Card>

    <h2 class="section-title">{{ t('welcome.metrics.title') }}</h2>
    <section class="metrics-grid" :aria-busy="loading">
      <StatCard
        v-for="card in metricCards"
        :key="card.key"
        :icon="card.icon"
        :tone="card.tone"
        :label="card.label"
        :value="card.value"
        :sub="card.sub"
      />
    </section>

    <div class="panels">
      <Card padding="lg">
        <template #header>
          <Icon name="bot" :size="22" />
          <span>{{ t('welcome.bots.title') }}</span>
          <span class="section-sub">{{ t('welcome.bots.subtitle') }}</span>
        </template>
        <Table
          v-if="botRows.length"
          :columns="botColumns"
          :rows="botRows"
          row-key="id"
        >
          <template #cell-name="{ row }">{{ row.name || row.id }}</template>
          <template #cell-adapter="{ row }">{{ row.adapter || '—' }}</template>
          <template #cell-status="{ row }">
            <Chip :tone="row.running ? 'success' : 'neutral'">
              {{ row.running ? t('welcome.bots.running') : t('welcome.bots.stopped') }}
            </Chip>
          </template>
          <template #cell-gateway="{ row }">{{ gatewayLabel(row as BotSnapshotLike) }}</template>
          <template #cell-sessions="{ row }">{{ row.sessions ?? '—' }}</template>
        </Table>
        <Skeleton v-else-if="loading" variant="list" :rows="3" />
        <p v-else class="muted">{{ t('welcome.bots.empty') }}</p>
        <template #footer>
          <Button variant="tonal" @click="router.push('/platforms')">
            {{ t('welcome.bots.manage') }}
          </Button>
        </template>
      </Card>

      <Card padding="lg">
        <template #header>
          <Icon name="gauge" :size="22" />
          <span>{{ t('welcome.system.title') }}</span>
          <span class="section-sub">{{ t('welcome.system.subtitle') }}</span>
        </template>
        <Alert v-if="systemFailed" tone="warning">{{ t('welcome.system.unavailable') }}</Alert>
        <dl v-else class="resource-list">
          <div class="resource-row">
            <dt><Icon name="cpu" :size="18" />{{ t('welcome.system.cpu') }}</dt>
            <dd>
              <span class="resource-value">
                {{ system.cpuPercent === undefined ? '—' : `${system.cpuPercent}%` }}
                <small v-if="system.cpuCount">
                  · {{ t('welcome.system.cpuCount', { count: system.cpuCount }) }}
                </small>
              </span>
              <Progress v-if="system.cpuPercent !== undefined" :value="system.cpuPercent" />
            </dd>
          </div>
          <div class="resource-row">
            <dt><Icon name="layers" :size="18" />{{ t('welcome.system.processMemory') }}</dt>
            <dd>
              <span class="resource-value">
                {{ system.processMemoryMb === undefined ? '—' : `${fmtNum(system.processMemoryMb, locale)} MB` }}
              </span>
            </dd>
          </div>
          <div class="resource-row">
            <dt><Icon name="database" :size="18" />{{ t('welcome.system.systemMemory') }}</dt>
            <dd>
              <span class="resource-value">{{ system.systemMemoryText }}</span>
              <Progress v-if="system.systemMemoryPercent !== undefined" :value="system.systemMemoryPercent" />
            </dd>
          </div>
          <div class="resource-row">
            <dt><Icon name="hardDrive" :size="18" />{{ t('welcome.system.disk') }}</dt>
            <dd>
              <span class="resource-value">{{ system.diskText }}</span>
              <Progress v-if="system.diskPercent !== undefined" :value="system.diskPercent" />
            </dd>
          </div>
          <div class="resource-row">
            <dt><Icon name="activity" :size="18" />{{ t('welcome.system.loadAverage') }}</dt>
            <dd><span class="resource-value">{{ system.loadText }}</span></dd>
          </div>
          <div class="resource-row">
            <dt><Icon name="clock" :size="18" />{{ t('welcome.system.uptime') }}</dt>
            <dd>
              <span class="resource-value">{{ fmtUptime(system.uptime) }}</span>
              <small v-if="system.startTime" class="muted">
                {{ t('welcome.system.startTime', { time: fmtDateTime(system.startTime, locale) }) }}
              </small>
            </dd>
          </div>
        </dl>
      </Card>
    </div>

    <Card padding="lg" class="welcome-section">
      <template #header>
        <Icon name="book" :size="22" />
        <span>{{ t('welcome.resources.title') }}</span>
        <span class="section-sub">{{ t('welcome.resources.subtitle') }}</span>
      </template>
      <div class="tile-grid">
        <a
          v-for="resource in resources"
          :key="resource.key"
          class="resource-link"
          :href="resource.href"
          target="_blank"
          rel="noopener noreferrer"
        >
          <Tile :icon="resource.icon" :label="resource.title" :sublabel="resource.desc">
            <template #trailing><Icon name="external" :size="16" /></template>
          </Tile>
        </a>
      </div>
    </Card>

    <Dialog v-model="healthOpen" :title="t('welcome.health.title')" :width="640">
      <Alert v-if="loadFailed" tone="warning">{{ t('welcome.health.loadFailed') }}</Alert>
      <template v-else>
        <p class="muted">{{ t('welcome.health.description') }}</p>
        <Alert v-if="healthLoaded && !issues.length" tone="success">
          {{ t('welcome.health.noIssues') }}
        </Alert>
        <article v-for="bot in issues" :key="String(bot.id)" class="issue-card">
          <div class="issue-head">
            <Icon name="alert" :size="20" />
            <strong>{{ bot.name || bot.adapter || 'Bot' }} · {{ bot.id }}</strong>
            <Chip tone="error">
              {{ bot.running ? t('welcome.health.gatewayDown') : t('welcome.health.stopped') }}
            </Chip>
          </div>
          <p>{{ bot.running ? t('welcome.health.gatewayDownDetail') : t('welcome.health.stoppedDetail') }}</p>
        </article>
      </template>
      <template #actions>
        <Button variant="text" @click="router.push('/platforms')">
          {{ t('welcome.health.manageBots') }}
        </Button>
        <span class="spacer" />
        <Button variant="text" :loading="loading" @click="loadOverview">
          {{ t('common.refresh') }}
        </Button>
        <Button variant="tonal" @click="healthOpen = false">{{ t('common.close') }}</Button>
      </template>
    </Dialog>

    <Dialog
      v-model="firstNoticeOpen"
      :title="t('welcome.firstNotice.title')"
      :width="640"
      persistent
      hide-close
    >
      <div class="first-notice-body">{{ firstNoticeContent }}</div>
      <template #actions>
        <span class="spacer" />
        <Button variant="filled" @click="firstNoticeOpen = false">
          {{ t('welcome.firstNotice.close') }}
        </Button>
      </template>
    </Dialog>
  </div>
  </PullToRefresh>
</template>

<style scoped>
.welcome { max-width: var(--moa-content-max-width); margin: 0 auto; min-width: 0; }
.welcome > * { min-width: 0; }
@media (min-width: 600px) and (max-width: 839px) {
  .welcome { max-width: var(--moa-content-max-width-medium); }
}
.welcome-head {
  display: flex; align-items: flex-start; justify-content: space-between;
  gap: var(--moa-space-4); flex-wrap: wrap; margin-bottom: var(--moa-space-5);
}
.welcome-head-text h1 {
  margin: 0; font-size: var(--moa-page-title-size);
  line-height: var(--moa-page-title-line);
  font-weight: var(--moa-weight-semibold); overflow-wrap: anywhere;
}
.welcome-head-text p, .muted {
  margin: var(--moa-space-1) 0 0; color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
}
.health-pill {
  display: inline-flex; align-items: center; gap: var(--moa-space-2);
  min-height: var(--moa-touch-target); padding: 0 var(--moa-space-4);
  border: 0; border-radius: var(--moa-radius-full); cursor: pointer;
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface);
  font-size: var(--moa-type-label-large); font-weight: var(--moa-weight-medium);
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.health-pill.tone-success {
  background: var(--moa-color-success-container);
  color: var(--moa-color-on-success-container);
}
.health-pill.tone-warning {
  background: var(--moa-color-warning-container);
  color: var(--moa-color-on-warning-container);
}
.health-pill.tone-error {
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
}
.health-dot {
  width: 8px; height: 8px; border-radius: var(--moa-radius-full);
  background: currentColor; flex-shrink: 0;
}
.welcome-alert { margin-bottom: var(--moa-space-4); }
.welcome-section { margin-bottom: var(--moa-space-5); }
.section-sub {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small); font-weight: var(--moa-weight-regular);
}
.section-title {
  margin: 0 0 var(--moa-space-3);
  font-size: var(--moa-type-title-medium);
  line-height: var(--moa-type-title-medium-line);
  font-weight: var(--moa-weight-semibold);
}
.guide-grid {
  /* 内容卡按容器宽度排列（非视口档位）：expanded 双栏下内容区
     可能只有 ~600px，硬三列会把标题挤成三行、chip 顶出卡片；
     minmax(260px) 保证每卡可读，窄了自动降列。 */
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr));
  gap: var(--moa-tile-gap);
}
.guide-card {
  padding: var(--moa-space-4);
  border-radius: var(--moa-radius-card);
  background: var(--moa-color-surface-container-high);
}
.guide-card-head { display: flex; align-items: center; gap: var(--moa-space-2); }
.guide-card-head h3 {
  flex: 1; min-width: 0; margin: 0; font-size: var(--moa-type-title-small);
  font-weight: var(--moa-weight-semibold);
}
.guide-card p {
  margin: var(--moa-space-2) 0 var(--moa-space-3);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium); line-height: var(--moa-type-body-medium-line);
}
.guide-card .guide-note { font-size: var(--moa-type-body-small); }
.metrics-grid {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--moa-space-4); margin-bottom: var(--moa-space-5);
}
.panels {
  display: grid; grid-template-columns: 1.08fr 1fr;
  gap: var(--moa-space-5); margin-bottom: var(--moa-space-5);
  align-items: start;
}
.resource-list { margin: 0; display: flex; flex-direction: column; gap: var(--moa-space-4); }
.resource-row {
  display: grid; grid-template-columns: minmax(140px, 1fr) 1.4fr;
  gap: var(--moa-space-4); align-items: center;
}
.resource-row dt {
  display: flex; align-items: center; gap: var(--moa-space-2);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-large); font-weight: var(--moa-weight-medium);
}
.resource-row dd { margin: 0; display: flex; flex-direction: column; gap: var(--moa-space-1); }
.resource-value { font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.resource-value small { color: var(--moa-color-on-surface-variant); }
.tile-grid {
  /* QS 磁贴：compact 2 / medium 3 / expanded 4 列 */
  display: grid; grid-template-columns: repeat(var(--moa-tile-columns), minmax(0, 1fr));
  gap: var(--moa-tile-gap);
}
.resource-link { text-decoration: none; color: inherit; min-width: 0; }
.issue-card {
  margin-top: var(--moa-space-3); padding: var(--moa-space-4);
  border: 1px solid var(--moa-color-error-container);
  border-radius: var(--moa-radius-card);
}
.issue-head { display: flex; align-items: center; gap: var(--moa-space-2); flex-wrap: wrap; }
.issue-card p { margin: var(--moa-space-2) 0 0; overflow-wrap: anywhere; }
.first-notice-body {
  white-space: pre-wrap; overflow-wrap: anywhere;
  max-height: 50dvh; overflow-y: auto;
  line-height: var(--moa-type-body-large-line);
}
.spacer { flex: 1; }
@media (max-width: 1100px) {
  .metrics-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .panels { grid-template-columns: 1fr; }
}
@media (max-width: 599px) {
  /* compact：指标磁贴保持 2 列（QS 密度），资源行单列堆叠 */
  .metrics-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--moa-tile-gap); }
  .resource-row { grid-template-columns: 1fr; gap: var(--moa-space-1); }
  .welcome-head { margin-bottom: var(--moa-space-4); }
  .health-pill { flex: 1 1 100%; justify-content: center; }
}
</style>
