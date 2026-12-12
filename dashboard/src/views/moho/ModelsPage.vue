<template>
  <v-container fluid class="pa-4">
    <div class="d-flex align-center mb-4">
      <h1 class="text-h5">模型</h1>
      <v-spacer />
      <v-btn variant="tonal" :loading="loading" @click="loadAll">刷新</v-btn>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" class="mb-4">{{ error }}</v-alert>

    <!-- 总览统计 -->
    <v-row v-if="dashboard" class="mb-2">
      <v-col v-for="stat in totalStats" :key="stat.label" cols="6" md="3">
        <v-card class="text-center py-3">
          <div class="text-h5">{{ stat.value }}</div>
          <div class="text-body-2 text-medium-emphasis">{{ stat.label }}</div>
        </v-card>
      </v-col>
      <v-col cols="12" class="py-0">
        <p class="text-caption text-medium-emphasis">总览生成于 {{ formatEpoch(dashboard.generatedAt) }}</p>
      </v-col>
    </v-row>

    <v-row>
      <v-col cols="12" md="6">
        <v-card class="mb-4">
          <v-card-title>供应商</v-card-title>
          <v-data-table
            :headers="providerHeaders"
            :items="dashboard?.providers ?? []"
            :loading="loading"
            density="compact"
            :items-per-page="20"
            item-value="provider"
            show-expand
          >
            <template #item.available="{ item }">{{ item.availableCount }} / {{ item.modelCount }}</template>
            <template #item.avgLatencyMs="{ item }">{{ formatLatencyMs(item.avgLatencyMs) }}</template>
            <template #item.actions="{ item }">
              <v-btn size="small" variant="text" @click="showProviderHealth(item.provider)">供应商健康</v-btn>
            </template>
            <template #expanded-row="{ columns, item }">
              <tr>
                <td :colspan="columns.length" class="pa-2">
                  <v-table v-if="item.models.length" density="compact">
                    <thead>
                      <tr><th>模型</th><th>可用性</th><th>延迟</th><th>连续失败</th></tr>
                    </thead>
                    <tbody>
                      <tr v-for="model in item.models" :key="model.modelId">
                        <td>{{ model.modelId }}</td>
                        <td>
                          <v-chip size="small" :color="availabilityMeta(model.availability).color">
                            {{ availabilityMeta(model.availability).label }}
                          </v-chip>
                        </td>
                        <td>{{ formatLatencyMs(model.latencyMs) }}</td>
                        <td>{{ model.consecutiveFailures }}</td>
                      </tr>
                    </tbody>
                  </v-table>
                  <p v-else class="text-medium-emphasis ma-2">该供应商暂无模型健康数据。</p>
                </td>
              </tr>
            </template>
            <template #no-data><p class="text-medium-emphasis py-4">暂无供应商数据。</p></template>
          </v-data-table>
        </v-card>

        <v-card class="mb-4">
          <v-card-title>Bot 模型状态</v-card-title>
          <v-data-table
            :headers="botHeaders"
            :items="dashboard?.bots ?? []"
            :loading="loading"
            density="compact"
            :items-per-page="20"
            item-value="botId"
          >
            <template #item.running="{ item }">
              <v-chip size="small" :color="item.running ? 'success' : 'default'">
                {{ item.running ? '运行中' : '已停止' }}
              </v-chip>
            </template>
            <template #item.usage="{ item }">
              <span v-if="item.usage">{{ item.usage.calls }} 次 · 入 {{ item.usage.input }} / 出 {{ item.usage.output }}</span>
              <span v-else>—</span>
            </template>
            <template #item.actions="{ item }">
              <v-btn size="small" variant="text" @click="showUsage(item.botId)">用量</v-btn>
            </template>
            <template #no-data><p class="text-medium-emphasis py-4">暂无 Bot 数据。</p></template>
          </v-data-table>
        </v-card>

        <v-card v-if="dashboard?.events.length" class="mb-4">
          <v-card-title>近期模型事件</v-card-title>
          <v-table density="compact">
            <thead>
              <tr><th>时间</th><th>类型</th><th>通道 / 模型</th><th>详情</th></tr>
            </thead>
            <tbody>
              <tr v-for="(event, index) in dashboard.events" :key="index">
                <td>{{ formatEpoch(event.at) }}</td>
                <td><v-chip size="small" variant="tonal">{{ event.kindLabel }}</v-chip></td>
                <td>{{ [event.lane, event.model].filter(Boolean).join(' · ') || '—' }}</td>
                <td>{{ event.detail || '—' }}</td>
              </tr>
            </tbody>
          </v-table>
        </v-card>
      </v-col>

      <v-col cols="12" md="6">
        <v-card class="mb-4">
          <v-card-title>模型健康</v-card-title>
          <v-card-text>
            <template v-if="healthGroups.length">
              <div v-for="group in healthGroups" :key="group.botId || 'global'" class="mb-4">
                <div class="d-flex align-center mb-2">
                  <span class="text-subtitle-2">{{ group.botId || '全部 Bot' }}</span>
                  <v-spacer />
                  <span v-if="group.configured" class="text-caption text-medium-emphasis">
                    生成于 {{ formatEpoch(group.generatedAt) }}
                  </span>
                </div>
                <v-alert v-if="!group.configured" type="info" variant="tonal" density="compact">
                  未配置模型健康监测。
                </v-alert>
                <v-table v-else-if="group.profiles.length" density="compact">
                  <thead>
                    <tr><th>模型</th><th>可用性</th><th>熔断器</th><th>延迟</th><th>连续失败</th><th>检查时间</th></tr>
                  </thead>
                  <tbody>
                    <tr v-for="profile in group.profiles" :key="profile.profileId || profile.modelId">
                      <td>{{ profile.modelId }}</td>
                      <td>
                        <v-chip size="small" :color="availabilityMeta(profile.availability).color">
                          {{ availabilityMeta(profile.availability).label }}
                        </v-chip>
                      </td>
                      <td>
                        <v-chip size="small" variant="tonal" :color="circuitMeta(profile.circuit).color">
                          {{ circuitMeta(profile.circuit).label }}
                        </v-chip>
                      </td>
                      <td>{{ formatLatencyMs(profile.latencyMs) }}</td>
                      <td>{{ profile.consecutiveFailures }}</td>
                      <td>{{ formatEpoch(profile.checkedAt) }}</td>
                    </tr>
                  </tbody>
                </v-table>
                <p v-else class="text-medium-emphasis">暂无健康档案。</p>
              </div>
            </template>
            <p v-else class="text-medium-emphasis">暂无健康数据。</p>
          </v-card-text>
        </v-card>

        <v-card v-if="detailKind === 'provider' && providerDetail" class="mb-4">
          <v-card-title>供应商健康：{{ providerDetail.provider }}</v-card-title>
          <v-card-text>
            <v-table density="compact" class="mb-2">
              <tbody>
                <tr><td>可用模型</td><td>{{ providerDetail.availableCount }} / {{ providerDetail.totalCount }}</td></tr>
                <tr><td>平均延迟</td><td>{{ formatLatencyMs(providerDetail.avgLatencyMs) }}</td></tr>
                <tr>
                  <td>使用中的 Bot</td>
                  <td>
                    <span v-if="providerDetail.bots.length">
                      {{ providerDetail.bots.map((bot) => `${bot.botName}（${bot.model}）`).join('、') }}
                    </span>
                    <span v-else>—</span>
                  </td>
                </tr>
              </tbody>
            </v-table>
            <v-table v-if="providerDetail.models.length" density="compact">
              <thead>
                <tr><th>模型</th><th>可用性</th><th>熔断器</th><th>延迟</th><th>连续失败</th><th>检查时间</th></tr>
              </thead>
              <tbody>
                <tr v-for="model in providerDetail.models" :key="model.modelId">
                  <td>{{ model.modelId }}</td>
                  <td>
                    <v-chip size="small" :color="availabilityMeta(model.availability).color">
                      {{ availabilityMeta(model.availability).label }}
                    </v-chip>
                  </td>
                  <td>
                    <v-chip size="small" variant="tonal" :color="circuitMeta(model.circuit).color">
                      {{ circuitMeta(model.circuit).label }}
                    </v-chip>
                  </td>
                  <td>{{ formatLatencyMs(model.latencyMs) }}</td>
                  <td>{{ model.consecutiveFailures }}</td>
                  <td>{{ formatEpoch(model.checkedAt) }}</td>
                </tr>
              </tbody>
            </v-table>
            <p v-else class="text-medium-emphasis">暂无模型健康数据。</p>
          </v-card-text>
        </v-card>

        <v-card v-if="detailKind === 'usage' && usageDetail" class="mb-4">
          <v-card-title>用量：{{ usageDetail.botName }}</v-card-title>
          <v-card-text>
            <v-table density="compact" class="mb-2">
              <tbody>
                <tr>
                  <td>状态</td>
                  <td>
                    <v-chip size="small" :color="usageDetail.running ? 'success' : 'default'">
                      {{ usageDetail.running ? '运行中' : '已停止' }}
                    </v-chip>
                  </td>
                </tr>
                <tr><td>供应商 / 模型</td><td>{{ usageDetail.provider }} / {{ usageDetail.model }}</td></tr>
                <tr>
                  <td>总计</td>
                  <td>{{ usageDetail.totals.calls }} 次 · 入 {{ usageDetail.totals.input }} / 出 {{ usageDetail.totals.output }}</td>
                </tr>
              </tbody>
            </v-table>
            <v-table v-if="usageDetail.rows.length" density="compact">
              <thead>
                <tr><th>模块</th><th>名称</th><th>调用</th><th>输入</th><th>输出</th></tr>
              </thead>
              <tbody>
                <tr v-for="(row, index) in usageDetail.rows" :key="index">
                  <td>{{ row.module }}</td>
                  <td>{{ row.name }}</td>
                  <td>{{ row.calls }}</td>
                  <td>{{ row.input }}</td>
                  <td>{{ row.output }}</td>
                </tr>
              </tbody>
            </v-table>
            <p v-else class="text-medium-emphasis">暂无用量记录。</p>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>

    <v-card>
      <v-card-title>模型目录</v-card-title>
      <v-card-subtitle v-if="catalog">
        共 {{ catalog.totalModels }} 个模型 · 免费端点 {{ catalog.freeEndpointCount }} 个
        <span v-if="catalog.fetchedAt">· 更新于 {{ formatEpoch(catalog.fetchedAt) }}</span>
        <span v-if="catalog.source">· 来源 {{ catalog.source }}</span>
      </v-card-subtitle>
      <v-data-table
        :headers="catalogHeaders"
        :items="catalog?.models ?? []"
        :loading="loading"
        density="compact"
        :items-per-page="20"
        item-value="id"
      >
        <template #item.capabilities="{ item }">
          <v-chip v-for="capability in item.capabilities" :key="capability" size="small" variant="tonal" class="mr-1">
            {{ capability }}
          </v-chip>
          <span v-if="!item.capabilities.length">—</span>
        </template>
        <template #item.flags="{ item }">
          <v-chip v-if="item.freeEndpoint" size="small" color="success" class="mr-1">免费端点</v-chip>
          <v-chip v-if="item.downloadable" size="small" variant="tonal">可下载</v-chip>
          <span v-if="!item.freeEndpoint && !item.downloadable">—</span>
        </template>
        <template #item.actions="{ item }">
          <v-btn
            v-if="item.sourceUrl"
            size="small"
            variant="text"
            :href="item.sourceUrl"
            target="_blank"
            rel="noopener noreferrer"
          >
            来源
          </v-btn>
        </template>
        <template #no-data><p class="text-medium-emphasis py-4">暂无目录数据。</p></template>
      </v-data-table>
    </v-card>
  </v-container>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { mohoApi } from '@/api/moho';
import { pageErrorMessage } from '@/utils/mohoPages.mjs';
import {
  availabilityMeta,
  circuitMeta,
  formatEpoch,
  formatLatencyMs,
  normalizeBotUsage,
  normalizeHealthByBot,
  normalizeModelCatalog,
  normalizeModelDashboard,
  normalizeProviderHealth,
} from './displayFormat.mjs';

type Dashboard = ReturnType<typeof normalizeModelDashboard>;
type HealthGroup = ReturnType<typeof normalizeHealthByBot>[number];
type Catalog = ReturnType<typeof normalizeModelCatalog>;
type ProviderDetail = ReturnType<typeof normalizeProviderHealth>;
type UsageDetail = ReturnType<typeof normalizeBotUsage>;

const loading = ref(false);
const error = ref('');
const dashboard = ref<Dashboard | null>(null);
const healthGroups = ref<HealthGroup[]>([]);
const catalog = ref<Catalog | null>(null);
const detailKind = ref<'provider' | 'usage' | ''>('');
const providerDetail = ref<ProviderDetail | null>(null);
const usageDetail = ref<UsageDetail | null>(null);

const providerHeaders = [
  { title: '供应商', key: 'provider' },
  { title: '可用模型', key: 'available' },
  { title: '平均延迟', key: 'avgLatencyMs' },
  { title: '操作', key: 'actions', sortable: false },
];
const botHeaders = [
  { title: 'Bot', key: 'botName' },
  { title: '状态', key: 'running' },
  { title: '供应商', key: 'provider' },
  { title: '模型', key: 'model' },
  { title: '会话数', key: 'sessions' },
  { title: '用量', key: 'usage', sortable: false },
  { title: '操作', key: 'actions', sortable: false },
];
const catalogHeaders = [
  { title: 'ID', key: 'id' },
  { title: '发布方', key: 'publisher' },
  { title: '能力', key: 'capabilities', sortable: false },
  { title: '标记', key: 'flags', sortable: false },
  { title: '描述', key: 'description', sortable: false },
  { title: '操作', key: 'actions', sortable: false },
];

const totalStats = computed(() => {
  const totals = dashboard.value?.totals;
  if (!totals) return [];
  return [
    { label: 'Bot 总数', value: totals.bots },
    { label: '运行中', value: totals.running },
    { label: '模型数', value: totals.models },
    { label: '可用模型', value: totals.availableModels },
  ];
});

async function loadAll() {
  loading.value = true;
  error.value = '';
  const [catalogRes, dashboardRes, healthRes] = await Promise.allSettled([
    mohoApi.modelsRead(),
    mohoApi.modelsDashboard(),
    mohoApi.modelsHealth(),
  ]);
  const failures: string[] = [];
  if (catalogRes.status === 'fulfilled') {
    catalog.value = normalizeModelCatalog(catalogRes.value.data ?? {});
  } else {
    failures.push(`模型目录：${pageErrorMessage(catalogRes.reason, '读取失败')}`);
  }
  if (dashboardRes.status === 'fulfilled') {
    dashboard.value = normalizeModelDashboard(dashboardRes.value.data ?? {});
  } else {
    failures.push(`模型总览：${pageErrorMessage(dashboardRes.reason, '读取失败')}`);
  }
  if (healthRes.status === 'fulfilled') {
    healthGroups.value = normalizeHealthByBot(healthRes.value.data ?? {});
  } else {
    failures.push(`模型健康：${pageErrorMessage(healthRes.reason, '读取失败')}`);
  }
  error.value = failures.join('；');
  loading.value = false;
}

async function showProviderHealth(providerId: string) {
  if (!providerId) { error.value = '该行没有供应商信息。'; return; }
  error.value = '';
  try {
    const res = await mohoApi.modelsProviderHealth({ path: { providerId } });
    providerDetail.value = normalizeProviderHealth(res.data ?? {});
    detailKind.value = 'provider';
  } catch (e) {
    error.value = pageErrorMessage(e, '读取供应商健康失败');
  }
}

async function showUsage(botId: string) {
  if (!botId) { error.value = '无法确定用量查询的 Bot。'; return; }
  error.value = '';
  try {
    const res = await mohoApi.modelsUsage({ path: { botId } });
    usageDetail.value = normalizeBotUsage(res.data ?? {});
    detailKind.value = 'usage';
  } catch (e) {
    error.value = pageErrorMessage(e, '读取用量失败');
  }
}

onMounted(loadAll);
</script>
