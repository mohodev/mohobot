<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { Alert, Button, Card, Chip, Switch, Table, TextField, type TableColumn } from '@/ui';
import PageHead from './components/PageHead.vue';
import {
  formatEpoch,
  formatLatencyMs,
  normalizeGateway,
  normalizeGuildInventory,
  normalizeGuildPlan,
  type GatewayView,
  type GuildInventory,
  type GuildPlan,
} from './displayFormat.mjs';
import { errorMessage, gatewayStatusKey, isCancelled } from './shared';
import './page.css';

interface BotFeature {
  key: string;
  path: string[];
  label: string;
  default: boolean;
  note: string;
  inherited?: boolean;
  configOnly?: boolean;
  enabled: boolean;
  explicit: boolean;
}
interface BotRow {
  id: string;
  name?: string;
  adapter?: string;
  provider?: string;
  model?: string;
  running?: boolean;
  state?: string;
  last_error?: string | null;
  sessions?: number;
  gateway?: {
    connected?: boolean;
    state?: string;
    configured?: boolean;
    fallback?: boolean;
    fallbackReason?: string;
    ping?: number;
    reconnects?: number;
  };
  features?: BotFeature[];
  [key: string]: unknown;
}

const { t } = useI18n();
const loading = ref(false);
const guildLoading = ref(false);
const error = ref('');
const notice = ref('');
const bots = ref<BotRow[]>([]);
const gateway = ref<GatewayView | null>(null);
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

const botColumns = computed<TableColumn[]>(() => [
  { key: 'id', label: t('moho.bots.colId') },
  { key: 'name', label: t('moho.bots.colName') },
  { key: 'adapter', label: t('moho.bots.colAdapter') },
  { key: 'provider', label: t('moho.bots.colProvider') },
  { key: 'model', label: t('moho.bots.colModel') },
  { key: 'running', label: t('moho.bots.colState') },
  { key: 'last_error', label: t('moho.bots.colLastError') },
  { key: 'gateway', label: t('moho.bots.colGateway') },
  { key: 'sessions', label: t('moho.bots.colSessions') },
  { key: 'actions', label: t('common.actions') },
]);
const pluginColumns = computed<TableColumn[]>(() => [
  { key: 'id', label: t('moho.bots.colId') },
  { key: 'state', label: t('moho.bots.colPluginState') },
  { key: 'errors', label: t('moho.bots.colErrors') },
  { key: 'actions', label: t('common.actions') },
]);
const channelColumns = computed<TableColumn[]>(() => [
  { key: 'name', label: t('moho.bots.colChannelName') },
  { key: 'kind', label: t('moho.bots.colKind') },
  { key: 'parentId', label: t('moho.bots.colParent') },
  { key: 'position', label: t('moho.bots.colPosition') },
  { key: 'topic', label: t('moho.bots.colTopic') },
  { key: 'id', label: t('moho.bots.colId') },
]);
const roleColumns = computed<TableColumn[]>(() => [
  { key: 'name', label: t('moho.bots.colChannelName') },
  { key: 'position', label: t('moho.bots.colPosition') },
  { key: 'managed', label: t('moho.bots.colManaged') },
  { key: 'id', label: t('moho.bots.colId') },
]);
const actionColumns = computed<TableColumn[]>(() => [
  { key: 'kind', label: t('moho.bots.colActionKind') },
  { key: 'detail', label: t('moho.bots.colDetail') },
]);

const gatewayLabel = (gw: BotRow['gateway'] | GatewayView) =>
  t(`moho.bots.gateway.${gatewayStatusKey(gw ?? {})}`);

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await mohoV1.botsList();
    const d = (res.data ?? {}) as Record<string, unknown>;
    bots.value = Array.isArray(d.bots) ? (d.bots as BotRow[]) : [];
  } catch (e) {
    error.value = errorMessage(e, t('moho.bots.loadFailed'));
  } finally {
    loading.value = false;
  }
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
  notice.value = '';
  try {
    await confirmed(
      t('moho.bots.toggleConfirm', {
        action: t(value ? 'moho.bots.turnOn' : 'moho.bots.turnOff'),
        bot: bot.id,
        label: feature.label,
      }),
      'PUT',
      `/api/v1/bots/${encodeURIComponent(bot.id)}`,
      patch,
      (h) => mohoV1.botUpdate({ path: { botId: bot.id }, body: patch, headers: h }),
    );
    notice.value = t('moho.bots.toggleDone', {
      label: feature.label,
      state: t(value ? 'moho.shared.on' : 'moho.shared.off'),
    });
    await load();
    featureBot.value = bots.value.find((b) => b.id === bot.id) ?? null;
  } catch (e) {
    if (!isCancelled(e)) error.value = errorMessage(e, t('moho.bots.toggleFailed'));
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
    error.value = errorMessage(e, t('moho.bots.gatewayFailed'));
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
    error.value = errorMessage(e, t('moho.bots.pluginsFailed'));
  }
}

async function reloadPlugin(plugin: Record<string, unknown>) {
  const botId = pluginsBotId.value;
  const pluginId = String(plugin.id ?? '');
  if (!botId || !pluginId) return;
  error.value = '';
  notice.value = '';
  try {
    await confirmed(
      t('moho.bots.reloadConfirm', { id: pluginId }),
      'POST',
      `/api/v1/plugins/${encodeURIComponent(pluginId)}/reload`,
      {},
      (h) => mohoV1.pluginReload({ path: { pluginId }, headers: h }),
    );
    notice.value = t('moho.bots.reloaded');
    await showPlugins({ id: botId } as BotRow);
  } catch (e) {
    if (!isCancelled(e)) error.value = errorMessage(e, t('moho.bots.reloadFailed'));
  }
}

async function restart(bot: BotRow) {
  error.value = '';
  notice.value = '';
  try {
    await confirmed(
      t('moho.bots.restartConfirm', { id: bot.id }),
      'POST',
      `/api/v1/bots/${encodeURIComponent(bot.id)}/restart`,
      {},
      (h) => mohoV1.botRestart({ path: { botId: bot.id }, headers: h }),
    );
    notice.value = t('moho.bots.restartSent');
    await load();
  } catch (e) {
    if (!isCancelled(e)) error.value = errorMessage(e, t('moho.bots.restartFailed'));
  }
}

async function loadGuild() {
  if (!guildBotId.value.trim() || !guildId.value.trim()) {
    error.value = t('moho.bots.needBotGuild');
    return;
  }
  guildLoading.value = true;
  error.value = '';
  try {
    const res = await mohoV1.guildInventory({
      query: { botId: guildBotId.value.trim(), guildId: guildId.value.trim() },
    });
    guildInventory.value = normalizeGuildInventory(res.data ?? {});
    guildPlan.value = null;
    guildRawPlan.value = null;
  } catch (e) {
    error.value = errorMessage(e, t('moho.bots.inventoryFailed'));
  } finally {
    guildLoading.value = false;
  }
}

async function loadGuildPlan() {
  if (!guildBotId.value.trim() || !guildId.value.trim()) {
    error.value = t('moho.bots.needBotGuild');
    return;
  }
  guildLoading.value = true;
  error.value = '';
  try {
    const res = await mohoV1.guildPlan({
      body: { botId: guildBotId.value.trim(), guildId: guildId.value.trim() },
    });
    guildPlan.value = normalizeGuildPlan(res.data ?? {});
    guildRawPlan.value = ((res.data as Record<string, unknown>)?.plan ?? null) as Record<
      string,
      unknown
    > | null;
    guildInventory.value = null;
  } catch (e) {
    error.value = errorMessage(e, t('moho.bots.planFailed'));
  } finally {
    guildLoading.value = false;
  }
}

async function applyGuildPlan() {
  if (!guildPlan.value || !guildRawPlan.value) {
    error.value = t('moho.bots.needPlan');
    return;
  }
  const body = {
    botId: guildBotId.value.trim(),
    plan: guildRawPlan.value,
    expectedDigest: guildPlan.value.digest,
    idempotencyKey: `webui-${Date.now()}`,
  };
  guildApplying.value = true;
  error.value = '';
  notice.value = '';
  try {
    await confirmed(t('moho.bots.applyConfirm'), 'POST', '/api/v1/moho/guild/apply', body, (h) =>
      mohoV1.guildApply({ body, headers: h }),
    );
    notice.value = t('moho.bots.applied');
    guildPlan.value = null;
    guildRawPlan.value = null;
    await loadGuild();
  } catch (e) {
    if (!isCancelled(e)) error.value = errorMessage(e, t('moho.bots.applyFailed'));
  } finally {
    guildApplying.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="p7-page">
    <PageHead :title="t('moho.bots.title')">
      <template #actions>
        <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
          {{ t('common.refresh') }}
        </Button>
      </template>
    </PageHead>
    <Alert v-if="error" variant="error">{{ error }}</Alert>
    <Alert v-if="notice" variant="success">{{ notice }}</Alert>

    <Card padding="none">
      <Table
        :columns="botColumns"
        :rows="bots as Record<string, unknown>[]"
        :empty-text="t('moho.bots.empty')"
      >
        <template #cell-running="{ row }">
          <Chip :selected="Boolean(row.running) && row.state !== 'crashed'">
            {{
              row.state === 'crashed'
                ? t('moho.bots.crashed')
                : t(row.running ? 'moho.shared.running' : 'moho.shared.stopped')
            }}
          </Chip>
        </template>
        <template #cell-last_error="{ row }">
          <span v-if="row.last_error" class="p7-tone-error">{{ row.last_error }}</span>
          <span v-else>—</span>
        </template>
        <template #cell-gateway="{ row }">
          <span v-if="row.gateway">
            {{
              (row.gateway as BotRow['gateway'])?.connected
                ? `${gatewayLabel(row.gateway as BotRow['gateway'])}${
                    (row.gateway as BotRow['gateway'])?.ping !== undefined &&
                    ((row.gateway as BotRow['gateway'])?.ping ?? -1) >= 0
                      ? ` (${(row.gateway as BotRow['gateway'])?.ping}ms)`
                      : ''
                  }`
                : gatewayLabel(row.gateway as BotRow['gateway'])
            }}
          </span>
          <span v-else>—</span>
        </template>
        <template #cell-actions="{ row }">
          <div class="p7-actions">
            <Button variant="text" size="sm" @click="featureBot = row as BotRow">
              {{ t('moho.bots.features') }}
            </Button>
            <Button variant="text" size="sm" @click="showGateway(row as BotRow)">
              {{ t('moho.bots.gatewayLabel') }}
            </Button>
            <Button variant="text" size="sm" @click="showPlugins(row as BotRow)">
              {{ t('moho.bots.plugins') }}
            </Button>
            <Button variant="text" size="sm" @click="restart(row as BotRow)">
              {{ t('moho.bots.restart') }}
            </Button>
          </div>
        </template>
      </Table>
    </Card>

    <Card v-if="featureBot">
      <template #header>{{ t('moho.bots.featuresTitle', { id: featureBot.id }) }}</template>
      <p class="p7-subtitle">
        {{ t('moho.bots.featuresIntro', { id: featureBot.id }) }}
      </p>
      <Alert v-if="!featureBot.features?.length" variant="info" style="margin-top: var(--moa-space-3)">
        {{ t('moho.bots.noConfigFile') }}
      </Alert>
      <div v-else>
        <div
          v-for="feature in featureBot.features"
          :key="feature.key"
          class="p7-list-row"
        >
          <div class="p7-grow">
            <div class="p7-row">
              <strong>{{ feature.label }}</strong>
              <code class="p7-mono p7-muted">{{ feature.key }}</code>
              <Chip>{{ t(feature.default ? 'moho.bots.defaultOn' : 'moho.bots.defaultOff') }}</Chip>
              <Chip v-if="feature.inherited">{{ t('moho.bots.botOverride') }}</Chip>
              <Chip v-if="feature.configOnly">{{ t('moho.bots.configOnly') }}</Chip>
              <Chip v-else-if="!feature.explicit">{{ t('moho.bots.unset') }}</Chip>
            </div>
            <div class="p7-small p7-muted">{{ feature.note }}</div>
          </div>
          <Switch
            :model-value="feature.enabled"
            :disabled="feature.configOnly || featureSaving === feature.key"
            :label="feature.label"
            @update:model-value="(v: boolean) => toggleFeature(feature, v)"
          />
        </div>
      </div>
    </Card>

    <Card v-if="gateway">
      <template #header>{{ t('moho.bots.gatewayTitle', { id: gatewayBotId }) }}</template>
      <table class="p7-kv">
        <tbody>
          <tr>
            <td>{{ t('moho.bots.connection') }}</td>
            <td><Chip :selected="gateway.connected">{{ gatewayLabel(gateway) }}</Chip></td>
          </tr>
          <tr><td>{{ t('moho.bots.latency') }}</td><td>{{ formatLatencyMs(gateway.ping) }}</td></tr>
          <tr><td>{{ t('moho.bots.account') }}</td><td>{{ gateway.username || '—' }}</td></tr>
          <tr><td>{{ t('moho.bots.guildCount') }}</td><td>{{ gateway.guilds ?? '—' }}</td></tr>
          <tr><td>{{ t('moho.bots.reconnects') }}</td><td>{{ gateway.reconnects }}</td></tr>
        </tbody>
      </table>
    </Card>

    <Card v-if="plugins.length" padding="none">
      <template #header>
        <span style="padding: var(--moa-space-4) var(--moa-space-4) 0">
          {{ t('moho.bots.pluginsTitle', { id: pluginsBotId }) }}
        </span>
      </template>
      <Table :columns="pluginColumns" :rows="plugins">
        <template #cell-actions="{ row }">
          <Button variant="text" size="sm" @click="reloadPlugin(row)">
            {{ t('moho.bots.reload') }}
          </Button>
        </template>
      </Table>
    </Card>

    <Card>
      <template #header>{{ t('moho.bots.guildTitle') }}</template>
      <div class="p7-stack">
        <div class="p7-row p7-row-end">
          <div class="p7-field-narrow">
            <TextField v-model="guildBotId" :label="t('moho.shared.botId')" />
          </div>
          <div class="p7-field-narrow">
            <TextField v-model="guildId" :label="t('moho.shared.guildId')" />
          </div>
          <Button variant="tonal" :loading="guildLoading" @click="loadGuild">
            {{ t('moho.bots.loadInventory') }}
          </Button>
          <Button variant="tonal" :loading="guildLoading" @click="loadGuildPlan">
            {{ t('moho.bots.makePlan') }}
          </Button>
        </div>

        <template v-if="guildInventory">
          <table class="p7-kv">
            <tbody>
              <tr>
                <td>{{ t('moho.bots.guild') }}</td>
                <td>{{ guildInventory.name || '—' }} ({{ guildInventory.guildId }})</td>
              </tr>
              <tr><td>{{ t('moho.bots.owner') }}</td><td>{{ guildInventory.ownerId || '—' }}</td></tr>
              <tr>
                <td>{{ t('moho.bots.community') }}</td>
                <td>
                  <Chip :selected="!guildInventory.communityEnabled">
                    {{ t(guildInventory.communityEnabled ? 'moho.bots.communityOn' : 'moho.bots.communityOff') }}
                  </Chip>
                </td>
              </tr>
              <tr v-if="guildInventory.digest">
                <td>{{ t('moho.bots.digest') }}</td>
                <td class="p7-small p7-mono">{{ guildInventory.digest }}</td>
              </tr>
            </tbody>
          </table>
          <div>
            <h3 class="p7-section-title">
              {{ t('moho.bots.channels', { count: guildInventory.channels.length }) }}
            </h3>
            <Table
              :columns="channelColumns"
              :rows="guildInventory.channels as unknown as Record<string, unknown>[]"
              :empty-text="t('moho.bots.emptyChannels')"
            >
              <template #cell-kind="{ row }">
                <Chip>{{ t(`moho.bots.channelKind.${row.kind}`) }}</Chip>
              </template>
              <template #cell-topic="{ row }">{{ row.topic || '—' }}</template>
              <template #cell-parentId="{ row }">{{ row.parentId || '—' }}</template>
            </Table>
          </div>
          <div>
            <h3 class="p7-section-title">
              {{ t('moho.bots.roles', { count: guildInventory.roles.length }) }}
            </h3>
            <Table
              :columns="roleColumns"
              :rows="guildInventory.roles as unknown as Record<string, unknown>[]"
              :empty-text="t('moho.bots.emptyRoles')"
            >
              <template #cell-managed="{ row }">
                <Chip v-if="row.managed">{{ t('moho.bots.managed') }}</Chip>
                <span v-else>—</span>
              </template>
            </Table>
          </div>
        </template>

        <template v-else-if="guildPlan">
          <div class="p7-chips">
            <Chip selected>{{ t('moho.bots.planCreate', { count: guildPlan.summary.create }) }}</Chip>
            <Chip>{{ t('moho.bots.planMove', { count: guildPlan.summary.move }) }}</Chip>
            <Chip>{{ t('moho.bots.planRename', { count: guildPlan.summary.rename }) }}</Chip>
            <Chip>{{ t('moho.bots.planTopic', { count: guildPlan.summary.topic }) }}</Chip>
            <Chip>{{ t('moho.bots.planPreserved', { count: guildPlan.preservedCount }) }}</Chip>
          </div>
          <div class="p7-row">
            <Button variant="outlined" icon="alert" :loading="guildApplying" @click="applyGuildPlan">
              {{ t('moho.bots.applyPlan') }}
            </Button>
            <span class="p7-small p7-muted">{{ t('moho.bots.applyNote') }}</span>
          </div>
          <table class="p7-kv">
            <tbody>
              <tr><td>{{ t('moho.shared.guildId') }}</td><td>{{ guildPlan.guildId }}</td></tr>
              <tr><td>{{ t('moho.bots.generatedAt') }}</td><td>{{ formatEpoch(guildPlan.generatedAt) }}</td></tr>
              <tr v-if="guildPlan.digest">
                <td>{{ t('moho.bots.digest') }}</td>
                <td class="p7-small p7-mono">{{ guildPlan.digest }}</td>
              </tr>
            </tbody>
          </table>
          <div>
            <h3 class="p7-section-title">
              {{ t('moho.bots.planActions', { count: guildPlan.actions.length }) }}
            </h3>
            <Table
              :columns="actionColumns"
              :rows="guildPlan.actions as unknown as Record<string, unknown>[]"
              row-key="detail"
              :empty-text="t('moho.bots.emptyPlan')"
            >
              <template #cell-kind="{ row }">
                <Chip>{{ t(`moho.bots.guildAction.${row.kind}`) }}</Chip>
              </template>
            </Table>
          </div>
        </template>

        <p v-else class="p7-muted">{{ t('moho.bots.guildHint') }}</p>
      </div>
    </Card>
  </div>
</template>
