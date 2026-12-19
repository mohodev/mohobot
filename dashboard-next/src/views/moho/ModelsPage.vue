<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { Alert, Button, Card, Chip, Table, type TableColumn } from '@/ui';
import PageHead from './components/PageHead.vue';
import {
  availabilityTone,
  circuitTone,
  formatEpoch,
  formatLatencyMs,
  normalizeBotUsage,
  normalizeHealthByBot,
  normalizeModelCatalog,
  normalizeModelDashboard,
  normalizeProviderHealth,
  type BotUsage,
  type HealthGroup,
  type ModelCatalog,
  type ModelDashboard,
  type ModelProfileRow,
  type ProviderHealth,
} from './displayFormat.mjs';
import { errorMessage } from './shared';
import './page.css';

const { t } = useI18n();
const loading = ref(false);
const error = ref('');
const dashboard = ref<ModelDashboard | null>(null);
const healthGroups = ref<HealthGroup[]>([]);
const catalog = ref<ModelCatalog | null>(null);
const detailKind = ref<'provider' | 'usage' | ''>('');
const providerDetail = ref<ProviderHealth | null>(null);
const usageDetail = ref<BotUsage | null>(null);
const expandedProvider = ref('');

const providerColumns = computed<TableColumn[]>(() => [
  { key: 'provider', label: t('moho.models.colProvider') },
  { key: 'available', label: t('moho.models.colAvailableModels') },
  { key: 'avgLatencyMs', label: t('moho.models.colAvgLatency') },
  { key: 'actions', label: t('common.actions') },
]);
const botColumns = computed<TableColumn[]>(() => [
  { key: 'botName', label: t('moho.models.colBot') },
  { key: 'running', label: t('moho.models.colState') },
  { key: 'provider', label: t('moho.models.colProvider') },
  { key: 'model', label: t('moho.models.colModel') },
  { key: 'sessions', label: t('moho.models.colSessions') },
  { key: 'usage', label: t('moho.models.colUsage') },
  { key: 'actions', label: t('common.actions') },
]);
const profileColumns = computed<TableColumn[]>(() => [
  { key: 'modelId', label: t('moho.models.colModel') },
  { key: 'availability', label: t('moho.models.colAvailability') },
  { key: 'circuit', label: t('moho.models.colCircuit') },
  { key: 'latencyMs', label: t('moho.models.colLatency') },
  { key: 'consecutiveFailures', label: t('moho.models.colFailures') },
  { key: 'checkedAt', label: t('moho.models.colCheckedAt') },
]);
const eventColumns = computed<TableColumn[]>(() => [
  { key: 'at', label: t('moho.models.colTime') },
  { key: 'kind', label: t('moho.models.colKind') },
  { key: 'laneModel', label: t('moho.models.colLaneModel') },
  { key: 'detail', label: t('moho.models.colDetail') },
]);
const usageColumns = computed<TableColumn[]>(() => [
  { key: 'module', label: t('moho.models.colModule') },
  { key: 'name', label: t('moho.models.colName') },
  { key: 'calls', label: t('moho.models.colCalls') },
  { key: 'input', label: t('moho.models.colInput') },
  { key: 'output', label: t('moho.models.colOutput') },
]);
const catalogColumns = computed<TableColumn[]>(() => [
  { key: 'id', label: t('moho.models.colId') },
  { key: 'publisher', label: t('moho.models.colPublisher') },
  { key: 'capabilities', label: t('moho.models.colCapabilities') },
  { key: 'flags', label: t('moho.models.colFlags') },
  { key: 'description', label: t('moho.models.colDescription') },
  { key: 'actions', label: t('common.actions') },
]);

const totalStats = computed(() => {
  const totals = dashboard.value?.totals;
  if (!totals) return [];
  return [
    { label: t('moho.models.statBots'), value: totals.bots },
    { label: t('moho.models.statRunning'), value: totals.running },
    { label: t('moho.models.statModels'), value: totals.models },
    { label: t('moho.models.statAvailable'), value: totals.availableModels },
  ];
});

function eventKindLabel(kind: unknown): string {
  const code = typeof kind === 'string' && kind ? kind : 'event';
  const label = t(`moho.models.eventKind.${code}`);
  return label === `moho.models.eventKind.${code}` ? code : label;
}
function usageText(usage: unknown): string {
  const u = (usage ?? {}) as { calls?: number; input?: number; output?: number };
  return t('moho.models.usageValue', {
    calls: String(u.calls ?? 0),
    input: String(u.input ?? 0),
    output: String(u.output ?? 0),
  });
}
const availabilityLabel = (state: string) =>
  t(`moho.models.availability.${state in { available: 1, stale: 1, unknown: 1, unavailable: 1, open: 1 } ? state : 'unknown'}`);
const circuitLabel = (circuit: string) =>
  circuit ? t(`moho.models.circuit.${circuit}`) : '—';
const profileRows = (rows: ModelProfileRow[]) =>
  rows as unknown as Record<string, unknown>[];

async function loadAll() {
  loading.value = true;
  error.value = '';
  const [catalogRes, dashboardRes, healthRes] = await Promise.allSettled([
    mohoV1.modelsRead(),
    mohoV1.modelsDashboard(),
    mohoV1.modelsHealth(),
  ]);
  const failures: string[] = [];
  if (catalogRes.status === 'fulfilled') {
    catalog.value = normalizeModelCatalog(catalogRes.value.data ?? {});
  } else {
    failures.push(`${t('moho.models.loadCatalogFailed')}：${errorMessage(catalogRes.reason, t('moho.shared.readFailed'))}`);
  }
  if (dashboardRes.status === 'fulfilled') {
    dashboard.value = normalizeModelDashboard(dashboardRes.value.data ?? {});
  } else {
    failures.push(`${t('moho.models.loadDashboardFailed')}：${errorMessage(dashboardRes.reason, t('moho.shared.readFailed'))}`);
  }
  if (healthRes.status === 'fulfilled') {
    healthGroups.value = normalizeHealthByBot(healthRes.value.data ?? {});
  } else {
    failures.push(`${t('moho.models.loadHealthFailed')}：${errorMessage(healthRes.reason, t('moho.shared.readFailed'))}`);
  }
  error.value = failures.join('；');
  loading.value = false;
}

async function showProviderHealth(providerId: string) {
  if (!providerId) {
    error.value = t('moho.models.noProvider');
    return;
  }
  error.value = '';
  try {
    const res = await mohoV1.modelsProviderHealth({ path: { providerId } });
    providerDetail.value = normalizeProviderHealth(res.data ?? {});
    detailKind.value = 'provider';
  } catch (e) {
    error.value = errorMessage(e, t('moho.models.providerHealthFailed'));
  }
}

async function showUsage(botId: string) {
  if (!botId) {
    error.value = t('moho.models.noBot');
    return;
  }
  error.value = '';
  try {
    const res = await mohoV1.modelsUsage({ path: { botId } });
    usageDetail.value = normalizeBotUsage(res.data ?? {});
    detailKind.value = 'usage';
  } catch (e) {
    error.value = errorMessage(e, t('moho.models.usageFailed'));
  }
}

onMounted(loadAll);
</script>

<template>
  <div class="p7-page">
    <PageHead :title="t('moho.models.title')">
      <template #actions>
        <Button variant="tonal" icon="refresh" :loading="loading" @click="loadAll">
          {{ t('common.refresh') }}
        </Button>
      </template>
    </PageHead>
    <Alert v-if="error" variant="error">{{ error }}</Alert>

    <template v-if="dashboard">
      <div class="p7-grid-4">
        <div v-for="stat in totalStats" :key="stat.label" class="p7-stat">
          <div class="p7-stat-value">{{ stat.value }}</div>
          <div class="p7-stat-label">{{ stat.label }}</div>
        </div>
      </div>
      <p class="p7-small p7-muted">
        {{ t('moho.models.generatedAt', { time: formatEpoch(dashboard.generatedAt) }) }}
      </p>
    </template>

    <div class="p7-stack">
      <div class="p7-stack">
        <Card>
          <template #header>{{ t('moho.models.providers') }}</template>
          <Table
            :columns="providerColumns"
            :rows="(dashboard?.providers ?? []) as unknown as Record<string, unknown>[]"
            row-key="provider"
            :empty-text="t('moho.models.emptyProviders')"
          >
            <template #cell-available="{ row }">
              {{ row.availableCount }} / {{ row.modelCount }}
            </template>
            <template #cell-avgLatencyMs="{ row }">
              {{ formatLatencyMs(row.avgLatencyMs) }}
            </template>
            <template #cell-actions="{ row }">
              <div class="p7-actions">
                <Button
                  variant="text"
                  size="sm"
                  @click="expandedProvider = expandedProvider === row.provider ? '' : String(row.provider)"
                >
                  {{ t('moho.models.colModel') }}
                </Button>
                <Button variant="text" size="sm" @click="showProviderHealth(String(row.provider))">
                  {{ t('moho.models.providerHealth') }}
                </Button>
              </div>
            </template>
          </Table>
          <template v-for="provider in dashboard?.providers ?? []" :key="provider.provider">
            <div v-if="expandedProvider === provider.provider" style="margin-top: var(--moa-space-3)">
              <Table
                v-if="provider.models.length"
                :columns="profileColumns"
                :rows="profileRows(provider.models)"
                row-key="modelId"
              >
                <template #cell-availability="{ row }">
                  <Chip :selected="availabilityTone(String(row.availability)) === 'success'">
                    {{ availabilityLabel(String(row.availability)) }}
                  </Chip>
                </template>
                <template #cell-circuit="{ row }">
                  <Chip :selected="circuitTone(String(row.circuit)) === 'success'">
                    {{ circuitLabel(String(row.circuit)) }}
                  </Chip>
                </template>
                <template #cell-latencyMs="{ row }">{{ formatLatencyMs(row.latencyMs) }}</template>
                <template #cell-checkedAt="{ row }">{{ formatEpoch(row.checkedAt) }}</template>
              </Table>
              <p v-else class="p7-muted">{{ t('moho.models.emptyProviderModels') }}</p>
            </div>
          </template>
        </Card>

        <Card>
          <template #header>{{ t('moho.models.botState') }}</template>
          <Table
            :columns="botColumns"
            :rows="(dashboard?.bots ?? []) as unknown as Record<string, unknown>[]"
            row-key="botId"
            :empty-text="t('moho.models.emptyBots')"
          >
            <template #cell-running="{ row }">
              <Chip :selected="Boolean(row.running)">
                {{ t(row.running ? 'moho.shared.running' : 'moho.shared.stopped') }}
              </Chip>
            </template>
            <template #cell-usage="{ row }">
              <span v-if="row.usage">{{ usageText(row.usage) }}</span>
              <span v-else>—</span>
            </template>
            <template #cell-actions="{ row }">
              <Button variant="text" size="sm" @click="showUsage(String(row.botId))">
                {{ t('moho.models.usage') }}
              </Button>
            </template>
          </Table>
        </Card>

        <Card v-if="dashboard?.events.length">
          <template #header>{{ t('moho.models.events') }}</template>
          <Table
            :columns="eventColumns"
            :rows="dashboard.events as unknown as Record<string, unknown>[]"
            row-key="at"
          >
            <template #cell-at="{ row }">{{ formatEpoch(row.at) }}</template>
            <template #cell-kind="{ row }">
              <Chip>{{ eventKindLabel(row.kind) }}</Chip>
            </template>
            <template #cell-laneModel="{ row }">
              {{ [row.lane, row.model].filter(Boolean).join(' · ') || '—' }}
            </template>
            <template #cell-detail="{ row }">{{ row.detail || '—' }}</template>
          </Table>
        </Card>
      </div>

      <div class="p7-stack">
        <Card>
          <template #header>{{ t('moho.models.health') }}</template>
          <template v-if="healthGroups.length">
            <div
              v-for="group in healthGroups"
              :key="group.botId || 'global'"
              style="margin-bottom: var(--moa-space-4)"
            >
              <div class="p7-row">
                <strong>{{ group.botId || t('moho.models.allBots') }}</strong>
                <span class="p7-spacer" />
                <span v-if="group.configured" class="p7-small p7-muted">
                  {{ t('moho.models.healthGeneratedAt', { time: formatEpoch(group.generatedAt) }) }}
                </span>
              </div>
              <Alert v-if="!group.configured" variant="info" style="margin-top: var(--moa-space-2)">
                {{ t('moho.models.notConfigured') }}
              </Alert>
              <Table
                v-else-if="group.profiles.length"
                :columns="profileColumns"
                :rows="profileRows(group.profiles)"
                row-key="modelId"
              >
                <template #cell-availability="{ row }">
                  <Chip :selected="availabilityTone(String(row.availability)) === 'success'">
                    {{ availabilityLabel(String(row.availability)) }}
                  </Chip>
                </template>
                <template #cell-circuit="{ row }">
                  <Chip :selected="circuitTone(String(row.circuit)) === 'success'">
                    {{ circuitLabel(String(row.circuit)) }}
                  </Chip>
                </template>
                <template #cell-latencyMs="{ row }">{{ formatLatencyMs(row.latencyMs) }}</template>
                <template #cell-checkedAt="{ row }">{{ formatEpoch(row.checkedAt) }}</template>
              </Table>
              <p v-else class="p7-muted">{{ t('moho.models.emptyProfiles') }}</p>
            </div>
          </template>
          <p v-else class="p7-muted">{{ t('moho.models.emptyHealth') }}</p>
        </Card>

        <Card v-if="detailKind === 'provider' && providerDetail">
          <template #header>
            {{ t('moho.models.providerHealthTitle', { provider: providerDetail.provider }) }}
          </template>
          <table class="p7-kv">
            <tbody>
              <tr>
                <td>{{ t('moho.models.availableModels') }}</td>
                <td>{{ providerDetail.availableCount }} / {{ providerDetail.totalCount }}</td>
              </tr>
              <tr>
                <td>{{ t('moho.models.avgLatency') }}</td>
                <td>{{ formatLatencyMs(providerDetail.avgLatencyMs) }}</td>
              </tr>
              <tr>
                <td>{{ t('moho.models.botsUsing') }}</td>
                <td>
                  {{
                    providerDetail.bots.length
                      ? providerDetail.bots.map((bot) => `${bot.botName} (${bot.model})`).join(', ')
                      : '—'
                  }}
                </td>
              </tr>
            </tbody>
          </table>
          <Table
            v-if="providerDetail.models.length"
            :columns="profileColumns"
            :rows="profileRows(providerDetail.models)"
            row-key="modelId"
          >
            <template #cell-availability="{ row }">
              <Chip :selected="availabilityTone(String(row.availability)) === 'success'">
                {{ availabilityLabel(String(row.availability)) }}
              </Chip>
            </template>
            <template #cell-circuit="{ row }">
              <Chip :selected="circuitTone(String(row.circuit)) === 'success'">
                {{ circuitLabel(String(row.circuit)) }}
              </Chip>
            </template>
            <template #cell-latencyMs="{ row }">{{ formatLatencyMs(row.latencyMs) }}</template>
            <template #cell-checkedAt="{ row }">{{ formatEpoch(row.checkedAt) }}</template>
          </Table>
          <p v-else class="p7-muted">{{ t('moho.models.emptyModelHealth') }}</p>
        </Card>

        <Card v-if="detailKind === 'usage' && usageDetail">
          <template #header>
            {{ t('moho.models.usageTitle', { name: usageDetail.botName }) }}
          </template>
          <table class="p7-kv">
            <tbody>
              <tr>
                <td>{{ t('moho.models.state') }}</td>
                <td>
                  <Chip :selected="usageDetail.running">
                    {{ t(usageDetail.running ? 'moho.shared.running' : 'moho.shared.stopped') }}
                  </Chip>
                </td>
              </tr>
              <tr>
                <td>{{ t('moho.models.providerModel') }}</td>
                <td>{{ usageDetail.provider }} / {{ usageDetail.model }}</td>
              </tr>
              <tr>
                <td>{{ t('moho.models.total') }}</td>
                <td>
                  {{
                    t('moho.models.usageValue', {
                      calls: usageDetail.totals.calls,
                      input: usageDetail.totals.input,
                      output: usageDetail.totals.output,
                    })
                  }}
                </td>
              </tr>
            </tbody>
          </table>
          <Table
            v-if="usageDetail.rows.length"
            :columns="usageColumns"
            :rows="usageDetail.rows as unknown as Record<string, unknown>[]"
            row-key="name"
          />
          <p v-else class="p7-muted">{{ t('moho.models.emptyUsage') }}</p>
        </Card>
      </div>
    </div>

    <Card>
      <template #header>{{ t('moho.models.catalog') }}</template>
      <p v-if="catalog" class="p7-subtitle" style="margin-bottom: var(--moa-space-3)">
        {{
          t('moho.models.catalogSummary', {
            total: catalog.totalModels,
            free: catalog.freeEndpointCount,
          })
        }}
        <span v-if="catalog.fetchedAt">
          · {{ t('moho.models.catalogUpdated', { time: formatEpoch(catalog.fetchedAt) }) }}
        </span>
        <span v-if="catalog.source">
          · {{ t('moho.models.catalogSource', { source: catalog.source }) }}
        </span>
      </p>
      <Table
        :columns="catalogColumns"
        :rows="(catalog?.models ?? []) as unknown as Record<string, unknown>[]"
        :empty-text="t('moho.models.emptyCatalog')"
      >
        <template #cell-capabilities="{ row }">
          <span class="p7-chips">
            <Chip v-for="cap in row.capabilities as string[]" :key="cap">{{ cap }}</Chip>
            <span v-if="!(row.capabilities as string[]).length">—</span>
          </span>
        </template>
        <template #cell-flags="{ row }">
          <span class="p7-chips">
            <Chip v-if="row.freeEndpoint" selected>{{ t('moho.models.freeEndpoint') }}</Chip>
            <Chip v-if="row.downloadable">{{ t('moho.models.downloadable') }}</Chip>
            <span v-if="!row.freeEndpoint && !row.downloadable">—</span>
          </span>
        </template>
        <template #cell-actions="{ row }">
          <a
            v-if="row.sourceUrl"
            :href="String(row.sourceUrl)"
            target="_blank"
            rel="noopener noreferrer"
          >
            {{ t('moho.models.source') }}
          </a>
        </template>
      </Table>
    </Card>
  </div>
</template>
