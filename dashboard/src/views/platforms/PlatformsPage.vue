<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { botApi, personaApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Chip,
  Dialog,
  EmptyState,
  Icon,
  Progress,
  PullToRefresh,
  Select,
  Skeleton,
  Switch,
  Table,
  TextField,
  type TableColumn,
} from '@/ui';
import {
  BOT_CLEANUP_TARGETS,
  botTestOutcome,
  botTogglePlan,
  botWriteNoteParts,
  buildBotCreateConfig,
  buildBotUpdateConfig,
  gatewayStatusKey,
  normalizeBot,
  pageErrorMessage,
  type BotRow,
} from '@/utils/p3Pages.mjs';
import { codedErrorText } from '../shared/p3Text';

// 机器人（平台）页：列表 + 详情，CRUD/启停/连通性测试/重启走
// /api/v1/bots*；注册流诚实 degraded（Discord 无扫码注册，按钮真实
// 调用端点并展示后端说明）；删除可勾选清理目标，后端未执行会明示。
// token 只显示掩码，表单明文永不回填。
const { t } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();

const loading = ref(false);
const bots = ref<BotRow[]>([]);
const selectedId = ref<string | null>(null);
const error = ref('');
const notice = ref('');
const testResult = ref<{ ok: boolean; label: string; detail: string } | null>(null);
const busy = reactive({ toggle: false, test: false, restart: false, save: false, remove: false, register: false });

const formOpen = ref(false);
const formMode = ref<'create' | 'edit'>('create');
const formError = ref('');
const form = reactive({ id: '', name: '', provider: '', model: '', personaId: '', enabled: true, discordToken: '' });
// 打开表单时的人格绑定：保存时没改就不发 personaId，改了才发（含空串解绑）。
const formPersonaInitial = ref('');
const personaOptions = ref<Array<{ value: string; label: string }>>([]);
const personasLoading = ref(false);
const personaLoadError = ref('');

const deleteOpen = ref(false);
const deleteTarget = ref<BotRow | null>(null);
const cleanupChecked = reactive<Record<string, boolean>>({});

const registrationOpen = ref(false);
const registrationResult = ref('');

let refreshTimer: number | null = null;

const selected = computed(() => bots.value.find((bot) => bot.id === selectedId.value) ?? null);

const pluginColumns = computed<TableColumn[]>(() => [
  { key: 'id', label: 'ID' },
  { key: 'state', label: t('platforms.pluginState') },
  { key: 'errors', label: t('platforms.pluginErrors') },
]);

function statusLabel(bot: BotRow): string {
  if (bot.state === 'crashed') return t('platforms.crashed');
  if (!bot.running) return t('platforms.stopped');
  return `${t('platforms.running')} · ${t(`platforms.gateway.${gatewayStatusKey(bot.gateway)}`)}`;
}
function statusDotClass(bot: BotRow): string {
  if (bot.state === 'crashed') return 'is-error';
  if (!bot.running) return '';
  return bot.gateway.connected ? 'is-ok' : 'is-warning';
}

function noteText(data: unknown): string {
  const parts = botWriteNoteParts(data);
  const out: string[] = [];
  if (parts.note) out.push(parts.note);
  if (parts.localOverrideNote) out.push(parts.localOverrideNote);
  if (parts.runtimeError) out.push(t('platforms.runtimeError', { error: parts.runtimeError }));
  if (parts.strippedSecretFields.length) {
    out.push(t('platforms.strippedSecretFields', { fields: parts.strippedSecretFields.join(', ') }));
  }
  if (parts.secretEnvHint) out.push(parts.secretEnvHint);
  if (parts.tokenSaved) {
    out.push(
      t('platforms.tokenSavedNote', {
        envName: parts.tokenSaved.envName,
        masked: parts.tokenSaved.masked,
      }),
    );
    if (parts.tokenSaved.overriddenByProcessEnv) out.push(t('platforms.tokenOverriddenNote'));
  }
  if (parts.cleanup && !parts.cleanup.performed) {
    out.push(
      t('platforms.cleanupNotPerformed', {
        targets: parts.cleanup.requested.join(', '),
        note: parts.cleanup.note,
      }),
    );
  }
  return out.join(' ');
}

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    const res = await botApi.list();
    const list = ((res.data?.data?.bots ?? []) as unknown[]).map((bot) => normalizeBot(bot));
    bots.value = list;
    if (selectedId.value && !list.some((bot) => bot.id === selectedId.value)) {
      selectedId.value = null;
    }
    if (!selectedId.value && list.length) selectedId.value = list[0].id;
    if (!silent) error.value = '';
  } catch (e) {
    if (!silent) error.value = pageErrorMessage(e, t('platforms.loadFailed'));
  } finally {
    if (!silent) loading.value = false;
  }
}

async function loadDetail() {
  const botId = selectedId.value;
  if (!botId) return;
  try {
    const res = await botApi.get(botId);
    const detail = res.data?.data?.bot;
    if (!detail) return;
    const normalized = normalizeBot(detail);
    const index = bots.value.findIndex((bot) => bot.id === botId);
    if (index >= 0) bots.value.splice(index, 1, normalized);
  } catch (e) {
    error.value = pageErrorMessage(e, t('platforms.detailFailed'));
  }
}

watch(selectedId, () => {
  testResult.value = null;
  void loadDetail();
});

onMounted(() => {
  void load();
  refreshTimer = window.setInterval(() => void load(true), 5000);
});
onBeforeUnmount(() => {
  if (refreshTimer) window.clearInterval(refreshTimer);
});

// 人格下拉选项：不传 folder_id = 全部人格；显示人格名、值 persona_id。
// 当前绑定的若不在列表里（已删/加载失败）也保留一项，避免打开编辑就被清掉。
const personaSelectOptions = computed(() => [
  { value: '', label: t('platforms.formPersonaNone') },
  ...personaOptions.value,
  ...(form.personaId && !personaOptions.value.some((option) => option.value === form.personaId)
    ? [{ value: form.personaId, label: form.personaId }]
    : []),
]);

async function loadPersonas() {
  personasLoading.value = true;
  personaLoadError.value = '';
  try {
    const res = await personaApi.list();
    const rows = (res.data?.data ?? []) as Array<Record<string, unknown>>;
    personaOptions.value = rows
      .map((row) => ({
        value: String(row.persona_id ?? row.personaId ?? ''),
        label: String(row.name ?? row.persona_id ?? row.personaId ?? ''),
      }))
      .filter((option) => option.value);
  } catch {
    personaOptions.value = [];
    personaLoadError.value = t('platforms.formPersonaLoadFailed');
  } finally {
    personasLoading.value = false;
  }
}

function openCreate() {
  formMode.value = 'create';
  Object.assign(form, { id: '', name: '', provider: '', model: '', personaId: '', enabled: true, discordToken: '' });
  formPersonaInitial.value = '';
  formError.value = '';
  formOpen.value = true;
  void loadPersonas();
}

function openEdit(bot: BotRow) {
  formMode.value = 'edit';
  Object.assign(form, {
    id: bot.id,
    name: bot.name || bot.id,
    provider: bot.provider || '',
    model: bot.model || '',
    personaId: bot.personaId || '',
    enabled: bot.enabled,
    discordToken: '',
  });
  formPersonaInitial.value = form.personaId;
  formError.value = '';
  formOpen.value = true;
  void loadPersonas();
}

async function saveForm() {
  busy.save = true;
  formError.value = '';
  try {
    const isCreate = formMode.value === 'create';
    // 编辑时人格没改就不发 personaId；改了发新值，选「不绑定」发空字符串解绑。
    const config = isCreate
      ? buildBotCreateConfig(form)
      : buildBotUpdateConfig({
          ...form,
          personaId: form.personaId === formPersonaInitial.value ? undefined : form.personaId,
        });
    const res = isCreate ? await botApi.create(config) : await botApi.update(form.id, config);
    const savedId = (res.data?.data?.bot as { id?: string } | undefined)?.id || form.id;
    formOpen.value = false;
    form.discordToken = '';
    notice.value = noteText(res.data?.data);
    toast.success(t(isCreate ? 'platforms.created' : 'platforms.saved', { id: savedId }));
    await load(true);
    if (bots.value.some((bot) => bot.id === savedId)) selectedId.value = savedId;
  } catch (e) {
    formError.value = codedErrorText(t, 'platforms', e, t('platforms.saveFailed'));
  } finally {
    busy.save = false;
  }
}

function openDelete(bot: BotRow) {
  deleteTarget.value = bot;
  for (const target of BOT_CLEANUP_TARGETS) cleanupChecked[target] = false;
  deleteOpen.value = true;
}

async function confirmDelete() {
  const bot = deleteTarget.value;
  if (!bot) return;
  busy.remove = true;
  error.value = '';
  try {
    const cleanup = BOT_CLEANUP_TARGETS.filter((target) => cleanupChecked[target]);
    const res = await botApi.delete(bot.id, cleanup as never[]);
    deleteOpen.value = false;
    notice.value = noteText(res.data?.data);
    toast.success(t('platforms.deleted', { name: bot.name || bot.id }));
    selectedId.value = null;
    await load(true);
  } catch (e) {
    error.value = pageErrorMessage(e, t('platforms.deleteFailed'));
  } finally {
    busy.remove = false;
  }
}

async function toggleEnabled(bot: BotRow, next: boolean) {
  if (botTogglePlan(bot, next).kind === 'noop') return;
  busy.toggle = true;
  error.value = '';
  try {
    const res = await botApi.setEnabled(bot.id, { enabled: next });
    notice.value = noteText(res.data?.data);
    toast.success(t(next ? 'platforms.enabledDone' : 'platforms.disabledDone', { name: bot.name }));
    await load(true);
  } catch (e) {
    error.value = pageErrorMessage(e, t('platforms.toggleFailed'));
    await load(true);
  } finally {
    busy.toggle = false;
  }
}

async function testConnection(bot: BotRow) {
  busy.test = true;
  error.value = '';
  try {
    const res = await botApi.test(bot.id);
    const outcome = botTestOutcome(res.data?.data ?? {});
    testResult.value = {
      ok: outcome.ok,
      label: t(`platforms.gateway.${outcome.statusKey}`),
      detail: outcome.detail,
    };
  } catch (e) {
    error.value = pageErrorMessage(e, t('platforms.testFailed'));
  } finally {
    busy.test = false;
  }
}

async function restart(bot: BotRow) {
  const ok = await confirm.confirm({
    title: t('platforms.restartConfirmTitle', { name: bot.name || bot.id }),
    message: t('platforms.restartConfirmBody'),
    confirmText: t('platforms.restart'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  busy.restart = true;
  error.value = '';
  try {
    await botApi.restart(bot.id);
    toast.success(t('platforms.restartSent'));
    await load(true);
  } catch (e) {
    error.value = pageErrorMessage(e, t('platforms.restartFailed'));
  } finally {
    busy.restart = false;
  }
}

async function tryRegistration() {
  busy.register = true;
  registrationResult.value = '';
  try {
    const res = await botApi.registration('discord', { action: 'start' });
    registrationResult.value =
      pageErrorMessage({ response: res }, '') || JSON.stringify(res.data?.data ?? res.data, null, 2);
  } catch (e) {
    const data = (e as { response?: { data?: { message?: string; data?: unknown } } })?.response?.data;
    const guidance = data?.data as { steps?: string[] } | undefined;
    registrationResult.value = [
      pageErrorMessage(e, ''),
      ...(Array.isArray(guidance?.steps) ? guidance.steps.map((step, i) => `${i + 1}. ${step}`) : []),
    ]
      .filter(Boolean)
      .join('\n');
  } finally {
    busy.register = false;
  }
}
</script>

<template>
  <PullToRefresh :refreshing="loading" @refresh="load()">
  <div class="p3-page">
    <header class="p3-head">
      <div class="p3-head-text">
        <h1 class="p3-title">{{ t('platforms.title') }}</h1>
        <p class="p3-subtitle">{{ t('platforms.subtitle') }}</p>
      </div>
      <div class="p3-head-actions">
        <Button variant="tonal" icon="plus" @click="openCreate">{{ t('platforms.add') }}</Button>
        <Button variant="outlined" icon="refresh" :loading="loading" @click="load()">{{ t('common.refresh') }}</Button>
      </div>
    </header>

    <Progress v-if="loading && bots.length" />
    <Alert v-if="error" kind="error" closable :close-label="t('common.close')" @close="error = ''">{{ error }}</Alert>
    <Alert v-if="notice" kind="info" closable :close-label="t('common.close')" @close="notice = ''">{{ notice }}</Alert>

    <div class="platforms-layout">
      <Card variant="filled" padding="md" class="platforms-list-card">
        <div v-if="bots.length" class="platforms-list" role="listbox" :aria-label="t('platforms.title')">
          <button
            v-for="bot in bots"
            :key="bot.id"
            type="button"
            class="platforms-item"
            :class="{ 'is-active': selectedId === bot.id }"
            role="option"
            :aria-selected="selectedId === bot.id"
            @click="selectedId = bot.id"
          >
            <span class="platforms-item-icon"><Icon name="bot" :size="22" /></span>
            <span class="platforms-item-copy">
              <span class="platforms-item-title">{{ bot.name || bot.id }}</span>
              <span class="platforms-item-sub">
                <span class="p3-status-dot" :class="statusDotClass(bot)" />
                {{ statusLabel(bot) }}
                <template v-if="bot.adapter">· {{ bot.adapter }}</template>
              </span>
            </span>
            <Chip v-if="!bot.enabled" variant="suggestion">{{ t('common.disabled') }}</Chip>
          </button>
        </div>
        <Skeleton v-else-if="loading" variant="list" :rows="4" />
        <EmptyState
          v-else-if="!loading"
          icon="bot"
          :title="t('platforms.emptyTitle')"
          :description="t('platforms.emptyBody')"
        >
          <Button icon="plus" @click="openCreate">{{ t('platforms.add') }}</Button>
        </EmptyState>
      </Card>

      <div class="platforms-main">
        <template v-if="selected">
          <Card variant="filled" padding="lg">
            <div class="platforms-detail-head">
              <span class="platforms-detail-icon"><Icon name="bot" :size="26" /></span>
              <div class="platforms-detail-copy">
                <h2 class="platforms-detail-title">{{ selected.name || selected.id }}</h2>
                <p class="p3-subtitle">
                  {{ selected.id }} · {{ t('platforms.adapter') }} {{ selected.adapter }}
                </p>
              </div>
              <Chip :selected="selected.running && selected.state !== 'crashed'" variant="filter">
                {{ selected.state === 'crashed' ? t('platforms.crashed') : selected.running ? t('platforms.running') : t('platforms.stopped') }}
              </Chip>
            </div>
            <div class="platforms-actions">
              <Switch
                :model-value="selected.enabled"
                :disabled="busy.toggle"
                :label="selected.enabled ? t('common.enabled') : t('common.disabled')"
                @update:model-value="toggleEnabled(selected, $event)"
              />
              <span class="platforms-actions-spacer" />
              <Button size="sm" variant="tonal" icon="wifi" :loading="busy.test" @click="testConnection(selected)">
                {{ t('platforms.testConnection') }}
              </Button>
              <Button size="sm" variant="outlined" icon="refresh" :loading="busy.restart" @click="restart(selected)">
                {{ t('platforms.restart') }}
              </Button>
              <Button size="sm" variant="text" icon="pencil" @click="openEdit(selected)">{{ t('common.edit') }}</Button>
              <Button size="sm" variant="text" icon="trash" @click="openDelete(selected)">{{ t('common.delete') }}</Button>
            </div>
          </Card>

          <Alert v-if="selected.state === 'crashed'" kind="error">
            {{ t('platforms.crashedDetail', { error: selected.lastError || '—' }) }}
          </Alert>
          <Alert
            v-if="testResult"
            :kind="testResult.ok ? 'success' : 'warning'"
            closable
            :close-label="t('common.close')"
            @close="testResult = null"
          >
            {{ t('platforms.testResult', { label: testResult.label }) }}
            <template v-if="testResult.detail">（{{ testResult.detail }}）</template>
          </Alert>

          <Card variant="outlined" padding="lg">
            <h3 class="p3-section-title"><Icon name="wifi" :size="18" />{{ t('platforms.gatewayTitle') }}</h3>
            <dl class="p3-kv">
              <dt>{{ t('platforms.connectionState') }}</dt>
              <dd>{{ t(`platforms.gateway.${gatewayStatusKey(selected.gateway)}`) }}</dd>
              <dt>{{ t('platforms.latency') }}</dt>
              <dd>{{ selected.gateway.ping !== undefined && selected.gateway.ping >= 0 ? `${selected.gateway.ping} ms` : '—' }}</dd>
              <template v-if="selected.gateway.username">
                <dt>{{ t('platforms.username') }}</dt>
                <dd>{{ selected.gateway.username }}</dd>
              </template>
              <template v-if="selected.gateway.guilds !== undefined">
                <dt>{{ t('platforms.guilds') }}</dt>
                <dd>{{ selected.gateway.guilds }}</dd>
              </template>
              <dt>{{ t('platforms.reconnects') }}</dt>
              <dd>{{ selected.gateway.reconnects ?? '—' }}</dd>
              <template v-if="selected.restarts !== undefined">
                <dt>{{ t('platforms.restarts') }}</dt>
                <dd>{{ selected.restarts }}</dd>
              </template>
              <dt>{{ t('platforms.providerModel') }}</dt>
              <dd>{{ selected.provider || '—' }} / {{ selected.model || '—' }}</dd>
              <dt>{{ t('platforms.sessions') }}</dt>
              <dd>{{ selected.sessions }}</dd>
              <template v-if="selected.configFile">
                <dt>{{ t('platforms.configFile') }}</dt>
                <dd class="p3-mono">{{ selected.configFile }}</dd>
              </template>
              <dt>{{ t('platforms.token') }}</dt>
              <dd>
                <template v-if="selected.discordToken.configured">
                  <span class="p3-mono">{{ selected.discordToken.masked }}</span>
                  <span class="p3-muted">
                    （{{ selected.discordToken.envName }} ·
                    {{ selected.discordToken.source === 'process-env' ? t('platforms.tokenSourceProcessEnv') : t('platforms.tokenSourceEnvFile') }}）
                  </span>
                </template>
                <span v-else class="p3-muted">{{ t('platforms.tokenNotConfigured') }}</span>
              </dd>
            </dl>
          </Card>

          <Card v-if="selected.plugins.length" variant="outlined" padding="lg">
            <h3 class="p3-section-title"><Icon name="puzzle" :size="18" />{{ t('platforms.plugins') }}</h3>
            <Table :columns="pluginColumns" :rows="selected.plugins" row-key="id" />
          </Card>

          <Card v-if="selected.modelHealth !== undefined" variant="outlined" padding="lg">
            <h3 class="p3-section-title"><Icon name="activity" :size="18" />{{ t('platforms.modelHealth') }}</h3>
            <pre class="platforms-json">{{ JSON.stringify(selected.modelHealth, null, 2) }}</pre>
          </Card>
        </template>

        <Card v-else-if="!loading" variant="filled" padding="lg">
          <EmptyState icon="bot" :title="t('platforms.title')" :description="t('platforms.selectHint')" />
        </Card>

        <Card variant="outlined" padding="lg">
          <h3 class="p3-section-title"><Icon name="key" :size="18" />{{ t('platforms.registrationTitle') }}</h3>
          <p class="platforms-note">{{ t('platforms.registrationDegraded') }}</p>
          <Button size="sm" variant="tonal" :loading="busy.register" @click="registrationOpen = true">
            {{ t('platforms.registrationTry') }}
          </Button>
        </Card>

        <Alert kind="info">
          {{ t('platforms.howItWorks') }}
          <RouterLink to="/bots">{{ t('nav.mohoBots') }}</RouterLink>
        </Alert>
      </div>
    </div>

    <!-- 新增 / 编辑 -->
    <Dialog
      v-model="formOpen"
      :title="formMode === 'create' ? t('platforms.formCreateTitle') : t('platforms.formEditTitle', { id: form.id })"
      :width="560"
    >
      <div class="p3-form">
        <Alert v-if="formError" kind="error" closable :close-label="t('common.close')" @close="formError = ''">{{ formError }}</Alert>
        <TextField
          v-if="formMode === 'create'"
          v-model="form.id"
          :label="t('platforms.formId')"
          :hint="t('platforms.formIdHint')"
          required
        />
        <TextField v-model="form.name" :label="t('platforms.formName')" />
        <div class="p3-form-row">
          <TextField
            v-model="form.provider"
            :label="t('platforms.formProvider')"
            :hint="formMode === 'edit' ? t('platforms.formLeaveEmptyKeep') : t('platforms.formLeaveEmptyDefault')"
          />
          <TextField
            v-model="form.model"
            :label="t('platforms.formModel')"
            :hint="formMode === 'edit' ? t('platforms.formLeaveEmptyKeep') : t('platforms.formLeaveEmptyDefault')"
          />
        </div>
        <Select
          v-model="form.personaId"
          :options="personaSelectOptions"
          :label="t('platforms.formPersona')"
          :hint="t('platforms.formPersonaHint')"
          :disabled="personasLoading"
        />
        <Alert v-if="personaLoadError" kind="warning">{{ personaLoadError }}</Alert>
        <TextField
          v-model="form.discordToken"
          type="password"
          autocomplete="off"
          :label="t('platforms.formToken')"
          :placeholder="
            formMode === 'edit' && selected?.discordToken.configured
              ? t('platforms.formTokenSavedPlaceholder', { masked: selected.discordToken.masked })
              : t('platforms.formTokenPlaceholder')
          "
          :hint="t('platforms.formTokenHint')"
        />
        <Switch v-model="form.enabled" :label="form.enabled ? t('common.enabled') : t('common.disabled')" />
        <Alert kind="info">{{ t('platforms.formDiscordOnly') }}</Alert>
      </div>
      <template #actions>
        <Button variant="text" :disabled="busy.save" @click="formOpen = false">{{ t('common.cancel') }}</Button>
        <Button :loading="busy.save" @click="saveForm">{{ t('common.save') }}</Button>
      </template>
    </Dialog>

    <!-- 删除 + 清理目标 -->
    <Dialog
      v-model="deleteOpen"
      :title="deleteTarget ? t('platforms.deleteConfirmTitle', { name: deleteTarget.name || deleteTarget.id }) : ''"
      :width="560"
    >
      <div class="p3-form">
        <p class="platforms-note">
          {{
            t('platforms.deleteConfirmBody', {
              file: deleteTarget?.configFile ? `（${deleteTarget.configFile}）` : '',
            })
          }}
        </p>
        <div>
          <h4 class="platforms-cleanup-title">{{ t('platforms.cleanupTitle') }}</h4>
          <p class="platforms-note">{{ t('platforms.cleanupHint') }}</p>
          <div class="platforms-cleanup-grid">
            <Checkbox
              v-for="target in BOT_CLEANUP_TARGETS"
              :key="target"
              v-model="cleanupChecked[target]"
              :label="t(`platforms.cleanup.${target.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase())}`)"
            />
          </div>
        </div>
      </div>
      <template #actions>
        <Button variant="text" :disabled="busy.remove" @click="deleteOpen = false">{{ t('common.cancel') }}</Button>
        <Button variant="danger" :loading="busy.remove" @click="confirmDelete">{{ t('common.delete') }}</Button>
      </template>
    </Dialog>

    <!-- 注册流（诚实 degraded） -->
    <Dialog v-model="registrationOpen" :title="t('platforms.registrationTitle')" :width="560">
      <div class="p3-form">
        <Alert kind="warning">{{ t('platforms.registrationDegraded') }}</Alert>
        <Button variant="tonal" :loading="busy.register" @click="tryRegistration">
          {{ t('platforms.registrationTry') }}
        </Button>
        <div v-if="registrationResult">
          <h4 class="platforms-cleanup-title">{{ t('platforms.registrationResult') }}</h4>
          <pre class="platforms-json">{{ registrationResult }}</pre>
        </div>
      </div>
      <template #actions>
        <Button variant="text" @click="registrationOpen = false">{{ t('common.close') }}</Button>
        <Button icon="plus" @click="registrationOpen = false; openCreate()">{{ t('platforms.add') }}</Button>
      </template>
    </Dialog>
  </div>
  </PullToRefresh>
</template>

<style scoped src="../shared/page.css"></style>
<style scoped>
.platforms-layout {
  display: grid;
  grid-template-columns: minmax(260px, 320px) minmax(0, 1fr);
  gap: var(--moa-space-4);
  align-items: start;
}
@media (max-width: 900px) {
  .platforms-layout { grid-template-columns: 1fr; }
}
.platforms-list-card { position: sticky; top: var(--moa-space-4); }
@media (max-width: 900px) {
  .platforms-list-card { position: static; }
}
.platforms-list { display: flex; flex-direction: column; gap: var(--moa-space-1); }
.platforms-item {
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
  width: 100%;
  min-height: 56px;
  padding: var(--moa-space-2) var(--moa-space-3);
  border: 0;
  border-radius: var(--moa-radius-card);
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: start;
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.platforms-item:hover { background: var(--moa-color-surface-container-high); }
.platforms-item.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.platforms-item-icon {
  flex: none;
  width: 40px;
  height: 40px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--moa-color-surface-container-highest);
  color: var(--moa-color-on-surface-variant);
}
.platforms-item.is-active .platforms-item-icon {
  background: var(--moa-color-primary);
  color: var(--moa-color-on-primary);
}
.platforms-item-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.platforms-item-title {
  font-weight: var(--moa-weight-medium);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.platforms-item-sub {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  font-size: var(--moa-type-body-small);
  color: var(--moa-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.platforms-main { display: flex; flex-direction: column; gap: var(--moa-space-4); min-width: 0; }
.platforms-detail-head { display: flex; align-items: center; gap: var(--moa-space-3); flex-wrap: wrap; }
.platforms-detail-icon {
  flex: none;
  width: 48px;
  height: 48px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
}
.platforms-detail-copy { flex: 1; min-width: min(160px, 100%); }
.platforms-detail-title {
  margin: 0;
  font-size: var(--moa-type-title-large);
  line-height: var(--moa-type-title-large-line);
  font-weight: var(--moa-weight-semibold);
}
.platforms-actions {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  flex-wrap: wrap;
  margin-top: var(--moa-space-4);
}
.platforms-actions-spacer { flex: 1; }
.platforms-note { margin: 0 0 var(--moa-space-3); color: var(--moa-color-on-surface-variant); }
.platforms-cleanup-title { margin: 0 0 var(--moa-space-2); font-size: var(--moa-type-title-small); }
.platforms-cleanup-grid {
  display: grid;
  grid-template-columns: repeat(var(--moa-form-columns), minmax(0, 1fr));
  gap: var(--moa-space-2) var(--moa-space-4);
  margin-top: var(--moa-space-3);
}
.platforms-json {
  margin: 0;
  padding: var(--moa-space-3);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-high);
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 320px;
  overflow-y: auto;
}
@media (max-width: 599px) {
  .platforms-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
  .platforms-actions-spacer { display: none; }
}
</style>
