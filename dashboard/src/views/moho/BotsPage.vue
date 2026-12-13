<template>
  <v-container fluid class="pa-4">
    <div class="d-flex align-center mb-4">
      <h1 class="text-h5">机器人</h1>
      <v-spacer />
      <v-btn variant="tonal" :loading="loading" @click="load">刷新</v-btn>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" class="mb-4">{{ error }}</v-alert>
    <v-alert v-if="notice" type="success" variant="tonal" class="mb-4">{{ notice }}</v-alert>

    <v-card class="mb-4">
      <v-data-table :headers="botHeaders" :items="bots" :loading="loading" density="compact" :items-per-page="20">
        <template #item.running="{ item }">
          <v-chip size="small" :color="item.state === 'crashed' ? 'error' : item.running ? 'success' : 'default'">{{ item.state === 'crashed' ? '启动失败' : item.running ? '运行中' : '已停止' }}</v-chip>
        </template>
        <template #item.last_error="{ item }">
          <span v-if="item.last_error" class="text-error">{{ item.last_error }}</span>
          <span v-else>—</span>
        </template>
        <template #item.gateway="{ item }">
          <span v-if="item.gateway">{{ item.gateway.connected ? `已连接${item.gateway.ping !== undefined && item.gateway.ping >= 0 ? ` (${item.gateway.ping}ms)` : ''}` : gatewayStatusLabel(item.gateway) }}</span>
          <span v-else>—</span>
        </template>
        <template #item.actions="{ item }">
          <v-btn size="small" variant="text" @click="showFeatures(item)">功能开关</v-btn>
          <v-btn size="small" variant="text" @click="showGateway(item)">网关</v-btn>
          <v-btn size="small" variant="text" @click="showPlugins(item)">插件</v-btn>
          <v-btn size="small" variant="text" color="warning" @click="restart(item)">重启</v-btn>
        </template>
      </v-data-table>
    </v-card>

    <v-card v-if="featureBot" class="mb-4">
      <v-card-title>功能开关：{{ featureBot.id }}</v-card-title>
      <v-card-text>
        <p class="text-body-2 text-medium-emphasis mb-3">
          写回 data/config/bots/{{ featureBot.id }}.yaml，靠配置热重载生效（关热重载时需重启）。
          标「bot 级覆盖」的开关未设置时继承全局配置；标「需 YAML 配置」的不能只靠开关开启。
          全局开关（MCP、demo extension 等）见 docs/DEFAULTS.md。
        </p>
        <v-alert v-if="!featureBot.features?.length" type="info" variant="tonal">
          该 bot 没有配置文件，无法在此设置功能开关；先在平台页创建 bot 配置。
        </v-alert>
        <v-list v-else density="compact">
          <v-list-item v-for="feature in featureBot.features" :key="feature.key">
            <v-list-item-title>
              {{ feature.label }}
              <code class="text-caption text-medium-emphasis">{{ feature.key }}</code>
              <v-chip size="x-small" variant="tonal" class="ml-1">默认{{ feature.default ? '开' : '关' }}</v-chip>
              <v-chip v-if="feature.inherited" size="x-small" variant="tonal" class="ml-1">bot 级覆盖</v-chip>
              <v-chip v-if="feature.configOnly" size="x-small" color="warning" variant="tonal" class="ml-1">需 YAML 配置</v-chip>
              <v-chip v-else-if="!feature.explicit" size="x-small" variant="tonal" class="ml-1">未设置</v-chip>
            </v-list-item-title>
            <v-list-item-subtitle>{{ feature.note }}</v-list-item-subtitle>
            <template #append>
              <v-switch
                :model-value="feature.enabled"
                :disabled="feature.configOnly || featureSaving === feature.key"
                :loading="featureSaving === feature.key"
                color="primary"
                density="compact"
                hide-details
                @update:model-value="(value) => toggleFeature(feature, Boolean(value))"
              />
            </template>
          </v-list-item>
        </v-list>
      </v-card-text>
    </v-card>

    <v-card v-if="gateway" class="mb-4">
      <v-card-title>网关：{{ gatewayBotId }}</v-card-title>
      <v-card-text>
        <v-table density="compact">
          <tbody>
            <tr>
              <td>连接状态</td>
              <td>
                <v-chip size="small" :color="gateway.connected ? 'success' : gateway.fallback ? 'warning' : 'error'">
                  {{ gatewayStatusLabel(gateway) }}
                </v-chip>
              </td>
            </tr>
            <tr><td>延迟</td><td>{{ formatLatencyMs(gateway.ping) }}</td></tr>
            <tr><td>账号</td><td>{{ gateway.username || '—' }}</td></tr>
            <tr><td>服务器数</td><td>{{ gateway.guilds ?? '—' }}</td></tr>
            <tr><td>重连次数</td><td>{{ gateway.reconnects }}</td></tr>
          </tbody>
        </v-table>
      </v-card-text>
    </v-card>

    <v-card v-if="plugins.length">
      <v-card-title>插件：{{ pluginsBotId }}</v-card-title>
      <v-data-table :headers="pluginHeaders" :items="plugins" density="compact" :items-per-page="20">
        <template #item.actions="{ item }">
          <v-btn size="small" variant="text" @click="reloadPlugin(item)">重载</v-btn>
        </template>
      </v-data-table>
    </v-card>

    <v-card class="mt-4">
      <v-card-title>Discord 服务器清单 / 规划</v-card-title>
      <v-card-text>
        <div class="d-flex ga-2 mb-4">
          <v-text-field v-model="guildBotId" label="Bot ID" variant="outlined" density="compact" hide-details style="max-width: 220px" />
          <v-text-field v-model="guildId" label="服务器 ID" variant="outlined" density="compact" hide-details style="max-width: 220px" />
          <v-btn variant="tonal" :loading="guildLoading" @click="loadGuild">加载清单</v-btn>
          <v-btn variant="tonal" :loading="guildLoading" @click="loadGuildPlan">生成规划</v-btn>
        </div>

        <template v-if="guildInventory">
          <v-table density="compact" class="mb-4">
            <tbody>
              <tr><td>服务器</td><td>{{ guildInventory.name || '—' }}（{{ guildInventory.guildId }}）</td></tr>
              <tr><td>所有者</td><td>{{ guildInventory.ownerId || '—' }}</td></tr>
              <tr>
                <td>社区模式</td>
                <td>
                  <v-chip size="small" :color="guildInventory.communityEnabled ? 'warning' : 'success'">
                    {{ guildInventory.communityEnabled ? '已启用' : '未启用' }}
                  </v-chip>
                </td>
              </tr>
              <tr v-if="guildInventory.digest"><td>清单摘要</td><td class="text-caption">{{ guildInventory.digest }}</td></tr>
            </tbody>
          </v-table>

          <h3 class="text-subtitle-2 mb-2">频道（{{ guildInventory.channels.length }}）</h3>
          <v-data-table
            :headers="channelHeaders"
            :items="guildInventory.channels"
            density="compact"
            :items-per-page="20"
            item-value="id"
            class="mb-4"
          >
            <template #item.kindLabel="{ item }">
              <v-chip size="small" variant="tonal">{{ item.kindLabel }}</v-chip>
            </template>
            <template #item.topic="{ item }">{{ item.topic || '—' }}</template>
            <template #item.parentId="{ item }">{{ item.parentId || '—' }}</template>
            <template #no-data><p class="text-medium-emphasis py-4">暂无频道。</p></template>
          </v-data-table>

          <h3 class="text-subtitle-2 mb-2">角色（{{ guildInventory.roles.length }}）</h3>
          <v-data-table
            :headers="roleHeaders"
            :items="guildInventory.roles"
            density="compact"
            :items-per-page="20"
            item-value="id"
          >
            <template #item.managed="{ item }">
              <v-chip v-if="item.managed" size="small" variant="tonal">托管</v-chip>
              <span v-else>—</span>
            </template>
            <template #no-data><p class="text-medium-emphasis py-4">暂无角色。</p></template>
          </v-data-table>
        </template>

        <template v-else-if="guildPlan">
          <div class="d-flex flex-wrap ga-2 mb-4">
            <v-chip size="small" color="success">新建 {{ guildPlan.summary.create }}</v-chip>
            <v-chip size="small" variant="tonal">移动 {{ guildPlan.summary.move }}</v-chip>
            <v-chip size="small" variant="tonal">重命名 {{ guildPlan.summary.rename }}</v-chip>
            <v-chip size="small" variant="tonal">设主题 {{ guildPlan.summary.topic }}</v-chip>
            <v-chip size="small" variant="tonal">保留频道 {{ guildPlan.preservedCount }}</v-chip>
          </div>
          <div class="d-flex ga-2 mb-4">
            <v-btn color="warning" variant="tonal" :loading="guildApplying" @click="applyGuildPlan">应用规划（改 Discord 服务器结构）</v-btn>
            <span class="text-caption text-medium-emphasis align-self-center">应用前校验清单摘要，清单变了会拒绝并要求重新规划；需输入「确认」。</span>
          </div>
          <v-table density="compact" class="mb-4">
            <tbody>
              <tr><td>服务器 ID</td><td>{{ guildPlan.guildId }}</td></tr>
              <tr><td>生成时间</td><td>{{ formatEpoch(guildPlan.generatedAt) }}</td></tr>
              <tr v-if="guildPlan.digest"><td>清单摘要</td><td class="text-caption">{{ guildPlan.digest }}</td></tr>
            </tbody>
          </v-table>
          <h3 class="text-subtitle-2 mb-2">规划动作（{{ guildPlan.actions.length }}）</h3>
          <v-data-table
            :headers="actionHeaders"
            :items="guildPlan.actions"
            density="compact"
            :items-per-page="20"
          >
            <template #item.kindLabel="{ item }">
              <v-chip size="small" variant="tonal">{{ item.kindLabel }}</v-chip>
            </template>
            <template #no-data><p class="text-medium-emphasis py-4">无需变更，规划为空。</p></template>
          </v-data-table>
        </template>

        <p v-else class="text-medium-emphasis">输入 Bot ID 与服务器 ID 后加载。</p>
      </v-card-text>
    </v-card>
  </v-container>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { gatewayStatusLabel, pageErrorMessage } from '@/utils/mohoPages.mjs';
import {
  formatEpoch,
  formatLatencyMs,
  normalizeGateway,
  normalizeGuildInventory,
  normalizeGuildPlan,
} from './displayFormat.mjs';

interface BotFeature {
  key: string; path: string[]; label: string; default: boolean; note: string;
  inherited?: boolean; configOnly?: boolean; enabled: boolean; explicit: boolean;
}

interface BotRow {
  id: string; name?: string; adapter?: string; provider?: string; model?: string;
  running?: boolean; state?: string; last_error?: string | null; sessions?: number;
  gateway?: { connected?: boolean; state?: string; configured?: boolean; fallback?: boolean; fallbackReason?: string; ping?: number; reconnects?: number };
  features?: BotFeature[];
  [key: string]: unknown;
}

type Gateway = ReturnType<typeof normalizeGateway>;
type GuildInventory = ReturnType<typeof normalizeGuildInventory>;
type GuildPlan = ReturnType<typeof normalizeGuildPlan>;

const loading = ref(false);
const guildLoading = ref(false);
const error = ref('');
const notice = ref('');
const bots = ref<BotRow[]>([]);
const gateway = ref<Gateway | null>(null);
const gatewayBotId = ref('');
const plugins = ref<Record<string, unknown>[]>([]);
const pluginsBotId = ref('');
const guildBotId = ref('');
const guildId = ref('');
const guildInventory = ref<GuildInventory | null>(null);
const guildPlan = ref<GuildPlan | null>(null);
const featureBot = ref<BotRow | null>(null);
const featureSaving = ref('');
const guildRawPlan = ref<Record<string, unknown> | null>(null);
const guildApplying = ref(false);

const botHeaders = [
  { title: 'ID', key: 'id' },
  { title: '名称', key: 'name' },
  { title: '适配器', key: 'adapter' },
  { title: '供应商', key: 'provider' },
  { title: '模型', key: 'model' },
  { title: '状态', key: 'running' },
  { title: '启动错误', key: 'last_error' },
  { title: '网关', key: 'gateway' },
  { title: '会话数', key: 'sessions' },
  { title: '操作', key: 'actions', sortable: false },
];
const pluginHeaders = [
  { title: 'ID', key: 'id' },
  { title: '状态', key: 'state' },
  { title: '错误', key: 'errors' },
  { title: '操作', key: 'actions', sortable: false },
];
const channelHeaders = [
  { title: '名称', key: 'name' },
  { title: '类型', key: 'kindLabel' },
  { title: '所属分类 ID', key: 'parentId' },
  { title: '位置', key: 'position' },
  { title: '主题', key: 'topic', sortable: false },
  { title: 'ID', key: 'id' },
];
const roleHeaders = [
  { title: '名称', key: 'name' },
  { title: '位置', key: 'position' },
  { title: '托管', key: 'managed' },
  { title: 'ID', key: 'id' },
];
const actionHeaders = [
  { title: '动作', key: 'kindLabel', sortable: false },
  { title: '细节', key: 'detail', sortable: false },
];

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await mohoV1.botsList();
    const d = (res.data ?? {}) as Record<string, unknown>;
    bots.value = Array.isArray(d.bots) ? (d.bots as BotRow[]) : [];
  } catch (e) {
    error.value = pageErrorMessage(e, '读取机器人列表失败');
  } finally {
    loading.value = false;
  }
}

function showFeatures(bot: BotRow) {
  featureBot.value = bot;
}

async function toggleFeature(feature: BotFeature, value: boolean) {
  const bot = featureBot.value;
  if (!bot || feature.configOnly) return;
  // Nested patch from the catalog path, e.g. social.talkGovernor.enabled
  // -> { social: { talkGovernor: { enabled: value } } }; the bots store
  // deep-merges it into the bot YAML and validates against the schema.
  const patch: Record<string, unknown> = {};
  let cur = patch;
  for (const seg of feature.path.slice(0, -1)) {
    cur[seg] = {};
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[feature.path[feature.path.length - 1]] = value;
  featureSaving.value = feature.key;
  error.value = '';
  try {
    await confirmed(
      `${value ? '开启' : '关闭'} ${bot.id} 的「${feature.label}」`,
      'PUT',
      `/api/v1/bots/${encodeURIComponent(bot.id)}`,
      patch,
      (h) => mohoV1.botUpdate({ path: { botId: bot.id }, body: patch, headers: h }),
    );
    notice.value = `「${feature.label}」已${value ? '开启' : '关闭'}，热重载后生效。`;
    await load();
    featureBot.value = bots.value.find((b) => b.id === bot.id) ?? null;
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = pageErrorMessage(e, '保存功能开关失败');
  } finally {
    featureSaving.value = '';
  }
}

async function showGateway(bot: BotRow) {
  error.value = '';
  try {
    const res = await mohoV1.gatewayRead({ path: { botId: bot.id } });
    gateway.value = normalizeGateway(res.data ?? {});
    gatewayBotId.value = bot.id;
  } catch (e) {
    error.value = pageErrorMessage(e, '读取网关失败');
  }
}

async function showPlugins(bot: BotRow) {
  error.value = '';
  try {
    const res = await mohoV1.pluginsList({ path: { botId: bot.id } });
    const d = (res.data ?? {}) as Record<string, unknown>;
    plugins.value = Array.isArray(d.plugins) ? (d.plugins as Record<string, unknown>[]) : [];
    pluginsBotId.value = bot.id;
  } catch (e) {
    error.value = pageErrorMessage(e, '读取插件失败');
  }
}

async function reloadPlugin(plugin: Record<string, unknown>) {
  const botId = pluginsBotId.value;
  const pluginId = String(plugin.id ?? '');
  if (!botId || !pluginId) return;
  try {
    await confirmed(
      `重载插件 ${pluginId}`,
      'POST',
      `/api/v1/plugins/${encodeURIComponent(pluginId)}/reload`,
      {},
      (h) => mohoV1.pluginReload({ path: { pluginId }, headers: h }),
    );
    notice.value = '插件已重载。';
    await showPlugins({ id: botId } as BotRow);
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = pageErrorMessage(e, '重载插件失败');
  }
}

async function restart(bot: BotRow) {
  try {
    await confirmed(
      `重启机器人 ${bot.id}`,
      'POST',
      `/api/v1/bots/${encodeURIComponent(bot.id)}/restart`,
      {},
      (h) => mohoV1.botRestart({ path: { botId: bot.id }, headers: h }),
    );
    notice.value = '机器人重启请求已发送。';
    await load();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = pageErrorMessage(e, '重启失败');
  }
}

async function loadGuild() {
  if (!guildBotId.value.trim() || !guildId.value.trim()) { error.value = '请填写 Bot ID 与服务器 ID。'; return; }
  guildLoading.value = true;
  error.value = '';
  try {
    const res = await mohoV1.guildInventory({ query: { botId: guildBotId.value.trim(), guildId: guildId.value.trim() } });
    guildInventory.value = normalizeGuildInventory(res.data ?? {});
    guildPlan.value = null;
    guildRawPlan.value = null;
  } catch (e) {
    error.value = pageErrorMessage(e, '读取服务器清单失败');
  } finally {
    guildLoading.value = false;
  }
}

async function loadGuildPlan() {
  if (!guildBotId.value.trim() || !guildId.value.trim()) { error.value = '请填写 Bot ID 与服务器 ID。'; return; }
  guildLoading.value = true;
  error.value = '';
  try {
    const res = await mohoV1.guildPlan({ body: { botId: guildBotId.value.trim(), guildId: guildId.value.trim() } });
    guildPlan.value = normalizeGuildPlan(res.data ?? {});
    guildRawPlan.value = ((res.data as Record<string, unknown>)?.plan ?? null) as Record<string, unknown> | null;
    guildInventory.value = null;
  } catch (e) {
    error.value = pageErrorMessage(e, '生成规划失败');
  } finally {
    guildLoading.value = false;
  }
}

async function applyGuildPlan() {
  if (!guildPlan.value || !guildRawPlan.value) { error.value = '请先生成规划。'; return; }
  const body = {
    botId: guildBotId.value.trim(),
    plan: guildRawPlan.value,
    expectedDigest: guildPlan.value.digest,
    idempotencyKey: `webui-${Date.now()}`,
  };
  guildApplying.value = true;
  error.value = '';
  try {
    await confirmed('应用 guild 规划（将修改 Discord 服务器频道结构）', 'POST', '/api/v1/moho/guild/apply', body,
      (h) => mohoV1.guildApply({ body, headers: h }));
    notice.value = 'guild 规划已应用。';
    guildPlan.value = null;
    guildRawPlan.value = null;
    await loadGuild();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = pageErrorMessage(e, '应用规划失败');
  } finally {
    guildApplying.value = false;
  }
}

onMounted(load);
</script>
