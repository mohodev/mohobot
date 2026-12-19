<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { providerApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import {
  Alert,
  Button,
  Card,
  Chip,
  Dialog,
  Menu,
  Progress,
  PullToRefresh,
  Skeleton,
  SearchInput,
  Select,
  Switch,
  Table,
  Tabs,
  TextField,
  type MenuItem,
  type TableColumn,
} from '@/ui';
import {
  CAPABILITY_TABS,
  PROVIDER_TYPES,
  REDACTED_KEY,
  VENDOR_PRESETS,
  buildFetchedModelConfig,
  buildProviderConfig,
  buildProviderSourceConfig,
  effectiveNoteParts,
  inCapabilityTab,
  normalizeProvider,
  normalizeProviderSource,
  pageErrorMessage,
  providerClearDefaultPlan,
  providerDefaultOutcome,
  providerDefaultPlan,
  providerTestOutcome,
  type ProviderRow,
  type SourceRow,
  type VendorPreset,
} from '@/utils/p3Pages.mjs';
import { codedErrorText } from '../shared/p3Text';

// 模型提供商页：五能力页签（对话/STT/TTS/嵌入/重排序，decision 归对话
// 页签）、模型商/模型 CRUD、20 厂商预设、远端模型拉取、设/清默认
// （effective.applied 诚实口径）、连通性测试、embedding 维度探测。
// API Key 只显示掩码，表单明文永不回填。
const { t } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();

const loading = ref(false);
const saving = ref(false);
const busyId = ref('');
const error = ref('');
const notice = ref('');
const warning = ref('');
const dialogError = ref('');
const search = ref('');
const sources = ref<SourceRow[]>([]);
const providers = ref<ProviderRow[]>([]);
const testResults = reactive<Record<string, { ok: boolean; detail: string }>>({});
const embeddingDims = reactive<Record<string, number>>({});

const capabilityTab = ref('chat_completion');
const capabilityTabs = computed(() =>
  CAPABILITY_TABS.map((value) => ({
    value,
    label: t(`providers.capability.${value}`),
    badge: providers.value.filter((p) => inCapabilityTab(p.providerType, value)).length,
  })),
);

const presetMenuItems = computed<MenuItem[]>(() => [
  { value: '__custom__', label: t('providers.addSourceCustom'), icon: 'plus' },
  ...VENDOR_PRESETS.map((preset, index) => ({
    value: preset.id,
    label: `${preset.title} · ${preset.apiBase}`,
    dividerBefore: index === 0,
  })),
]);

const sourceDialog = ref(false);
const providerDialog = ref(false);
const fetchDialog = ref(false);
const fetchSource = ref<SourceRow | null>(null);
const fetchLoading = ref(false);
const fetchedModels = ref<Array<{ name: string; metadata: unknown }>>([]);

const sourceForm = reactive({
  editingId: '',
  id: '',
  provider: 'openai-compatible',
  providerType: 'chat_completion',
  apiBase: '',
  keyEnv: '',
  keyPlaintext: '',
  keyMasked: '',
  enabled: true,
});
const providerForm = reactive({
  editingId: '',
  id: '',
  model: '',
  sourceId: '',
  providerType: 'chat_completion',
  modalities: 'text',
  maxContextTokens: '0',
  embeddingDimensions: '0',
  enabled: true,
});

const providerTypeOptions = computed(() =>
  PROVIDER_TYPES.map((value) => ({
    value,
    label: `${value}（${t(`providers.capability.${value}`)}）`,
  })),
);

const sourceColumns = computed<TableColumn[]>(() => [
  { key: 'id', label: t('providers.colId') },
  { key: 'provider', label: t('providers.colProvider') },
  { key: 'apiBase', label: t('providers.colApiBase') },
  { key: 'key', label: t('providers.colKey') },
  { key: 'managedBy', label: t('providers.colOrigin') },
  { key: 'enabled', label: t('common.enabled') },
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);
const providerColumns = computed<TableColumn[]>(() => [
  { key: 'id', label: t('providers.colId') },
  { key: 'model', label: t('providers.colModel') },
  { key: 'sourceId', label: t('providers.colSource') },
  { key: 'capability', label: t('providers.colCapability') },
  { key: 'key', label: t('providers.colKey') },
  { key: 'enabled', label: t('common.enabled') },
  { key: 'test', label: t('providers.colTest') },
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);

const stats = computed(() => [
  { label: t('providers.statModels'), value: String(providers.value.length), active: false },
  { label: t('providers.statSources'), value: String(sources.value.length), active: false },
  {
    label: t('providers.statEnabled'),
    value: String(providers.value.filter((p) => p.enabled).length),
    active: false,
  },
  {
    label: t('providers.statDefault'),
    value: providers.value.find((p) => p.isDefault)?.id || '—',
    active: providers.value.some((p) => p.isDefault),
  },
]);

const sourceOptions = computed(() => [
  { value: '', label: t('providers.modelSourceNone') },
  ...sources.value
    .filter((s) => s.managedBy !== 'bot-config')
    .map((s) => ({ value: s.id, label: s.id })),
]);

function matches(row: Record<string, unknown>): boolean {
  const q = search.value.trim().toLowerCase();
  if (!q) return true;
  return Object.values(row)
    .filter((v) => typeof v === 'string')
    .join(' ')
    .toLowerCase()
    .includes(q);
}
const filteredSources = computed(() =>
  sources.value.filter(
    (s) => inCapabilityTab(s.providerType, capabilityTab.value) && matches(s as never),
  ),
);
const filteredProviders = computed(() =>
  providers.value.filter(
    (p) => inCapabilityTab(p.providerType, capabilityTab.value) && matches(p as never),
  ),
);
const existingModelNames = computed(
  () =>
    new Set(
      providers.value
        .filter((p) => p.sourceId === fetchSource.value?.id)
        .map((p) => p.model),
    ),
);

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [providerRes, sourceRes] = await Promise.allSettled([
      providerApi.list(),
      providerApi.sources(),
    ]);
    if (providerRes.status === 'rejected' && sourceRes.status === 'rejected') {
      throw providerRes.reason;
    }
    const sourceRows =
      sourceRes.status === 'fulfilled'
        ? (sourceRes.value.data?.data?.provider_sources ?? [])
        : [];
    sources.value = sourceRows.map((s) => normalizeProviderSource(s));
    const byId = Object.fromEntries(sources.value.map((s) => [s.id, s]));
    const providerRows =
      providerRes.status === 'fulfilled'
        ? (providerRes.value.data?.data?.providers ?? [])
        : [];
    providers.value = providerRows.map((p) => normalizeProvider(p, byId));
    for (const provider of providers.value) {
      if (provider.embeddingDimensions) {
        embeddingDims[provider.id] = provider.embeddingDimensions;
      }
    }
    if (providerRes.status === 'rejected') {
      error.value = pageErrorMessage(providerRes.reason, t('providers.loadModelsFailed'));
    } else if (sourceRes.status === 'rejected') {
      error.value = pageErrorMessage(sourceRes.reason, t('providers.loadSourcesFailed'));
    }
  } catch (e) {
    error.value = pageErrorMessage(e, t('providers.loadFailed'));
  } finally {
    loading.value = false;
  }
}

function writeNote(action: string, data: unknown): string {
  const parts = effectiveNoteParts(data);
  const out = [action];
  if (parts.secret?.masked) {
    out.push(
      t('providers.secretSavedNote', {
        envName: parts.secret.envName,
        masked: parts.secret.masked,
      }),
    );
    if (parts.secret.overriddenByProcessEnv) out.push(t('providers.secretOverriddenNote'));
  }
  if (parts.note) out.push(parts.note);
  else if (parts.applies === 'hot-reload') out.push(t('providers.effectiveHotReload'));
  else if (parts.applies === 'on-selection') out.push(t('providers.effectiveOnSelection'));
  if (parts.materializedFrom) {
    out.push(t('providers.materializedNote', { from: parts.materializedFrom }));
  }
  return out.join(' ');
}
function reportWrite(action: string, data: unknown) {
  notice.value = writeNote(action, data);
}

function onPresetSelect(value: string) {
  if (value === '__custom__') {
    openSourceDialog();
    return;
  }
  const preset = VENDOR_PRESETS.find((item) => item.id === value);
  openSourceDialog(undefined, preset);
}

function openSourceDialog(item?: SourceRow, preset?: VendorPreset) {
  dialogError.value = '';
  Object.assign(sourceForm, {
    editingId: item?.id ?? '',
    id: item?.id ?? preset?.id ?? '',
    provider: item?.provider ?? preset?.provider ?? 'openai-compatible',
    providerType: item?.providerType ?? capabilityTab.value,
    apiBase: item?.apiBase ?? preset?.apiBase ?? '',
    keyEnv: item?.keyEnv ? `\${${item.keyEnv}}` : '',
    keyPlaintext: '',
    keyMasked: item?.keyMasked ?? '',
    enabled: item?.enabled ?? true,
  });
  sourceDialog.value = true;
}

async function saveSource() {
  dialogError.value = '';
  let config: Record<string, unknown>;
  try {
    config = buildProviderSourceConfig(sourceForm);
  } catch (e) {
    dialogError.value = codedErrorText(t, 'providers', e, t('providers.formInvalid'));
    return;
  }
  saving.value = true;
  try {
    const res = sourceForm.editingId
      ? await providerApi.upsertSource(sourceForm.editingId, config)
      : await providerApi.createSource(config);
    sourceDialog.value = false;
    reportWrite(
      t(sourceForm.editingId ? 'providers.sourceSaved' : 'providers.sourceCreated'),
      res.data?.data,
    );
    sourceForm.keyPlaintext = '';
    await load();
  } catch (e) {
    dialogError.value = pageErrorMessage(e, t('providers.saveSourceFailed'));
  } finally {
    saving.value = false;
  }
}

async function toggleSource(item: SourceRow, next: boolean) {
  if (next === item.enabled) return;
  if (!item.apiBase) {
    notice.value = t('providers.sourceNoApiBaseToggle');
    return;
  }
  busyId.value = `source:${item.id}`;
  error.value = '';
  try {
    const config = buildProviderSourceConfig({
      id: item.id,
      provider: item.provider,
      providerType: item.providerType,
      apiBase: item.apiBase,
      keyEnv: item.keyEnv ? `\${${item.keyEnv}}` : item.keyConfigured ? REDACTED_KEY : '',
      enabled: next,
    });
    const res = await providerApi.upsertSource(item.id, config);
    reportWrite(
      t(next ? 'providers.sourceEnabledDone' : 'providers.sourceDisabledDone', { id: item.id }),
      res.data?.data,
    );
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('providers.toggleSourceFailed'));
  } finally {
    busyId.value = '';
  }
}

async function deleteSource(item: SourceRow) {
  if (item.managedBy === 'bot-config') {
    notice.value = t('providers.sourceBotConfigDelete');
    return;
  }
  const ok = await confirm.confirm({
    title: t('providers.sourceDeleteConfirmTitle', { id: item.id }),
    message: t('providers.sourceDeleteConfirmBody'),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  busyId.value = `source:${item.id}`;
  error.value = '';
  try {
    const res = await providerApi.deleteSource(item.id);
    reportWrite(t('providers.sourceDeleted', { id: item.id }), res.data?.data);
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('providers.deleteSourceFailed'));
  } finally {
    busyId.value = '';
  }
}

async function openFetchModels(item: SourceRow) {
  fetchSource.value = item;
  fetchedModels.value = [];
  fetchDialog.value = true;
  fetchLoading.value = true;
  error.value = '';
  try {
    const res = await providerApi.sourceModels(item.id);
    if (res.data?.status === 'error') {
      throw new Error(res.data?.message || t('providers.fetchModelsFailed'));
    }
    const metadata = (res.data?.data?.model_metadata || {}) as Record<string, unknown>;
    fetchedModels.value = (res.data?.data?.models || []).map((name) => ({
      name,
      metadata: metadata[name] ?? null,
    }));
  } catch (e) {
    error.value = pageErrorMessage(e, t('providers.fetchModelsFailed'));
    fetchDialog.value = false;
  } finally {
    fetchLoading.value = false;
  }
}

async function addFetchedModel(entry: { name: string; metadata: unknown }) {
  const source = fetchSource.value;
  if (!source) return;
  busyId.value = `fetch:${entry.name}`;
  error.value = '';
  try {
    const config = buildFetchedModelConfig(source.id, entry.name, entry.metadata);
    // 能力类型随当前页签（拉取发生在该页签的模型商行上）。
    config.provider_type = capabilityTab.value;
    const res = await providerApi.createInSource(source.id, config);
    if (res.data?.status === 'error') {
      throw new Error(res.data?.message || t('providers.modelAddFailed'));
    }
    toast.success(t('providers.modelAddDone', { model: entry.name }));
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('providers.modelAddFailed'));
  } finally {
    busyId.value = '';
  }
}

function openProviderDialog(item?: ProviderRow) {
  dialogError.value = '';
  Object.assign(providerForm, {
    editingId: item?.id ?? '',
    id: item?.id ?? '',
    model: item?.model ?? '',
    sourceId: item?.sourceId || '',
    providerType: item?.providerType ?? capabilityTab.value,
    modalities: item?.modalities?.join(', ') ?? 'text',
    maxContextTokens: String(item?.maxContextTokens ?? 0),
    embeddingDimensions: String(
      item ? (embeddingDims[item.id] ?? item.embeddingDimensions ?? 0) : 0,
    ),
    enabled: item?.enabled ?? true,
  });
  providerDialog.value = true;
}

async function saveProvider() {
  dialogError.value = '';
  let config: Record<string, unknown>;
  try {
    config = buildProviderConfig(providerForm);
  } catch (e) {
    dialogError.value = codedErrorText(t, 'providers', e, t('providers.formInvalid'));
    return;
  }
  saving.value = true;
  try {
    const res = providerForm.editingId
      ? await providerApi.update(providerForm.editingId, config)
      : await providerApi.create(config);
    providerDialog.value = false;
    reportWrite(
      t(providerForm.editingId ? 'providers.modelSaved' : 'providers.modelCreated'),
      res.data?.data,
    );
    await load();
  } catch (e) {
    dialogError.value = pageErrorMessage(e, t('providers.saveModelFailed'));
  } finally {
    saving.value = false;
  }
}

async function toggleProvider(item: ProviderRow, next: boolean) {
  if (next === item.enabled) return;
  busyId.value = `provider:${item.id}`;
  error.value = '';
  try {
    const res = await providerApi.setEnabled(item.id, { enabled: next });
    reportWrite(
      t(next ? 'providers.modelEnabledDone' : 'providers.modelDisabledDone', { id: item.id }),
      res.data?.data,
    );
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('providers.toggleModelFailed'));
  } finally {
    busyId.value = '';
  }
}

async function setDefaultProvider(item: ProviderRow) {
  const plan = providerDefaultPlan(item);
  if (plan.kind !== 'set') {
    notice.value = codedErrorText(
      t,
      'providers',
      { code: plan.code, params: plan.params, message: plan.code },
      '',
    );
    return;
  }
  const ok = await confirm.confirm({
    title: t('providers.setDefaultConfirmTitle', { id: item.id }),
    message: t('providers.setDefaultConfirmBody', { model: item.model }),
    confirmText: t('providers.setDefault'),
    cancelText: t('common.cancel'),
  });
  if (!ok) return;
  await applyDefaultChange(item, item.id);
}

async function clearDefaultProvider(item: ProviderRow) {
  const plan = providerClearDefaultPlan(item);
  if (plan.kind !== 'clear') {
    notice.value = codedErrorText(
      t,
      'providers',
      { code: plan.code, params: plan.params, message: plan.code },
      '',
    );
    return;
  }
  const ok = await confirm.confirm({
    title: t('providers.clearDefaultConfirmTitle', { id: item.id }),
    message: t('providers.clearDefaultConfirmBody'),
    confirmText: t('providers.clearDefault'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  await applyDefaultChange(item, null);
}

async function applyDefaultChange(item: ProviderRow, targetId: string | null) {
  busyId.value = `default:${item.id}`;
  error.value = '';
  notice.value = '';
  warning.value = '';
  try {
    const res = await providerApi.setDefault(targetId);
    const outcome = providerDefaultOutcome(res.data?.data, targetId);
    await load();
    const restart = outcome.restartRequired ? t('providers.defaultMaybeRestart') : '';
    if (outcome.applied) {
      notice.value =
        t(targetId ? 'providers.defaultApplied' : 'providers.defaultClearedApplied', {
          id: item.id,
        }) + (outcome.detail ? ` ${outcome.detail}` : '');
    } else {
      warning.value =
        t(
          targetId
            ? 'providers.defaultSavedNotApplied'
            : 'providers.defaultClearedNotApplied',
          { id: item.id, restart },
        ) + (outcome.detail ? ` ${outcome.detail}` : '');
    }
  } catch (e) {
    await load();
    error.value = pageErrorMessage(
      e,
      t(targetId ? 'providers.defaultSetFailed' : 'providers.defaultClearFailed', {
        id: item.id,
      }),
    );
  } finally {
    busyId.value = '';
  }
}

async function deleteProvider(item: ProviderRow) {
  if (!item.deletable) {
    notice.value = t('providers.modelBotConfigDelete');
    return;
  }
  const ok = await confirm.confirm({
    title: t('providers.modelDeleteConfirmTitle', { id: item.id }),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  busyId.value = `provider:${item.id}`;
  error.value = '';
  try {
    const res = await providerApi.delete(item.id);
    delete testResults[item.id];
    reportWrite(t('providers.modelDeleted', { id: item.id }), res.data?.data);
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('providers.deleteModelFailed'));
  } finally {
    busyId.value = '';
  }
}

async function testProvider(item: ProviderRow) {
  busyId.value = `test:${item.id}`;
  error.value = '';
  try {
    const res = await providerApi.test(item.id);
    const outcome = providerTestOutcome(res.data?.data ?? {});
    testResults[item.id] = outcome;
    if (!outcome.ok && outcome.detail) {
      error.value = t('providers.testFailedDetail', { id: item.id, detail: outcome.detail });
    }
  } catch (e) {
    testResults[item.id] = { ok: false, detail: pageErrorMessage(e, '') };
    error.value = pageErrorMessage(e, t('providers.testFailedDetail', { id: item.id, detail: '' }));
  } finally {
    busyId.value = '';
  }
}

async function detectEmbeddingDim(item: ProviderRow) {
  busyId.value = `dim:${item.id}`;
  error.value = '';
  try {
    const res = await providerApi.embeddingDimension(item.id);
    const dim = res.data?.data?.embedding_dimensions;
    if (res.data?.status !== 'error' && typeof dim === 'number' && dim > 0) {
      embeddingDims[item.id] = dim;
      toast.success(t('providers.embeddingDimDone', { id: item.id, dim }));
    } else {
      error.value = res.data?.message || t('providers.embeddingDimFailed');
    }
  } catch (e) {
    error.value = pageErrorMessage(e, t('providers.embeddingDimFailed'));
  } finally {
    busyId.value = '';
  }
}

onMounted(load);
</script>

<template>
  <PullToRefresh :refreshing="loading" @refresh="load">
  <div class="p3-page">
    <header class="p3-head">
      <div class="p3-head-text">
        <h1 class="p3-title">{{ t('providers.title') }}</h1>
        <p class="p3-subtitle">{{ t('providers.subtitle') }}</p>
      </div>
      <div class="p3-head-actions">
        <SearchInput v-model="search" class="p3-search" :placeholder="t('providers.searchPlaceholder')" />
        <Menu :items="presetMenuItems" align="end" :min-width="340" @select="onPresetSelect">
          <template #activator="{ toggle }">
            <Button variant="tonal" icon="plus" @click="toggle">{{ t('providers.addSource') }}</Button>
          </template>
        </Menu>
        <Button variant="tonal" icon="plus" @click="openProviderDialog()">{{ t('providers.addModel') }}</Button>
        <Button variant="outlined" icon="refresh" :loading="loading" @click="load">{{ t('common.refresh') }}</Button>
      </div>
    </header>

    <Alert v-if="error" kind="error" closable :close-label="t('common.close')" @close="error = ''">{{ error }}</Alert>
    <Alert v-if="notice" kind="success" closable :close-label="t('common.close')" @close="notice = ''">{{ notice }}</Alert>
    <Alert v-if="warning" kind="warning" closable :close-label="t('common.close')" @close="warning = ''">{{ warning }}</Alert>
    <Alert kind="info">{{ t('providers.howItWorks') }}</Alert>

    <Tabs v-model="capabilityTab" :items="capabilityTabs" />

    <div class="p3-stat-grid">
      <div v-for="stat in stats" :key="stat.label" class="p3-stat" :class="{ 'is-active': stat.active }">
        <span class="p3-stat-label">{{ stat.label }}</span>
        <span class="p3-stat-value" :title="stat.value">{{ stat.value }}</span>
      </div>
    </div>

    <Card variant="filled" padding="lg">
      <h2 class="p3-section-title">{{ t('providers.sourcesTitle') }}</h2>
      <Progress v-if="loading && filteredSources.length" />
      <Skeleton v-if="loading && !filteredSources.length" variant="list" :rows="4" />
      <Table v-else
        :columns="sourceColumns"
        :rows="filteredSources as never[]"
        row-key="id"
        :empty-text="t('providers.sourcesEmpty')"
      >
        <template #cell-key="{ row }">
          <Chip v-if="(row as SourceRow).keyMasked" variant="filter" selected>
            <span class="p3-mono">{{ (row as SourceRow).keyMasked }}</span>
          </Chip>
          <Chip v-else-if="(row as SourceRow).keyEnv" variant="filter" selected>
            <span class="p3-mono">${{ '{' }}{{ (row as SourceRow).keyEnv }}{{ '}' }}</span>
          </Chip>
          <Chip v-else-if="(row as SourceRow).keyConfigured" variant="filter" selected>
            {{ t('providers.keyConfigured') }}
          </Chip>
          <Chip v-else variant="suggestion">{{ t('providers.keyNotConfigured') }}</Chip>
        </template>
        <template #cell-managedBy="{ row }">
          <Chip v-if="(row as SourceRow).managedBy === 'bot-config'" variant="assist">
            {{ t('providers.botConfigBadge') }}
          </Chip>
          <span v-else class="p3-muted">config</span>
        </template>
        <template #cell-enabled="{ row }">
          <Switch
            :model-value="(row as SourceRow).enabled"
            :disabled="busyId === `source:${(row as SourceRow).id}`"
            :label="(row as SourceRow).id" hide-label
            @update:model-value="toggleSource(row as SourceRow, $event)"
          />
        </template>
        <template #cell-actions="{ row }">
          <div class="p3-row-actions">
            <Button size="sm" variant="text" icon="download" @click="openFetchModels(row as SourceRow)">
              {{ t('providers.fetchModels') }}
            </Button>
            <Button size="sm" variant="text" @click="openSourceDialog(row as SourceRow)">{{ t('common.edit') }}</Button>
            <Button size="sm" variant="text" @click="deleteSource(row as SourceRow)">{{ t('common.delete') }}</Button>
          </div>
        </template>
      </Table>
    </Card>

    <Card variant="filled" padding="lg">
      <h2 class="p3-section-title">{{ t('providers.modelsTitle') }}</h2>
      <Table
        :columns="providerColumns"
        :rows="filteredProviders as never[]"
        row-key="id"
        :empty-text="t('providers.modelsEmpty')"
      >
        <template #cell-id="{ row }">
          <span class="p3-chip-row">
            <span>{{ (row as ProviderRow).id }}</span>
            <Chip v-if="(row as ProviderRow).isDefault" variant="filter" selected icon="star">
              {{ t('providers.defaultBadge') }}
            </Chip>
            <Chip v-if="(row as ProviderRow).managedBy === 'bot-config'" variant="assist">
              {{ t('providers.botConfigBadge') }}
            </Chip>
          </span>
        </template>
        <template #cell-capability="{ row }">
          {{ t(`providers.capability.${(row as ProviderRow).providerType}`) }}
          <span v-if="embeddingDims[(row as ProviderRow).id]" class="p3-muted">
            · {{ embeddingDims[(row as ProviderRow).id] }}d
          </span>
        </template>
        <template #cell-key="{ row }">
          <Chip v-if="(row as ProviderRow).keyMasked" variant="filter" selected>
            <span class="p3-mono">{{ (row as ProviderRow).keyMasked }}</span>
          </Chip>
          <Chip v-else-if="(row as ProviderRow).keyEnv" variant="filter" selected>
            <span class="p3-mono">${{ '{' }}{{ (row as ProviderRow).keyEnv }}{{ '}' }}</span>
          </Chip>
          <Chip v-else-if="(row as ProviderRow).keyConfigured" variant="filter" selected>
            {{ t('providers.keyConfigured') }}
          </Chip>
          <Chip v-else variant="suggestion">{{ t('providers.keyNotConfigured') }}</Chip>
        </template>
        <template #cell-enabled="{ row }">
          <Switch
            :model-value="(row as ProviderRow).enabled"
            :disabled="busyId === `provider:${(row as ProviderRow).id}`"
            :label="(row as ProviderRow).id" hide-label
            @update:model-value="toggleProvider(row as ProviderRow, $event)"
          />
        </template>
        <template #cell-test="{ row }">
          <Chip
            v-if="testResults[(row as ProviderRow).id]"
            variant="filter"
            :selected="testResults[(row as ProviderRow).id].ok"
            :title="testResults[(row as ProviderRow).id].detail"
          >
            {{ testResults[(row as ProviderRow).id].ok ? t('providers.testPassed') : t('providers.testFailedLabel') }}
          </Chip>
          <span v-else class="p3-muted">{{ t('providers.testNotRun') }}</span>
        </template>
        <template #cell-actions="{ row }">
          <div class="p3-row-actions">
            <Button
              v-if="(row as ProviderRow).providerType === 'chat_completion' && !(row as ProviderRow).isDefault"
              size="sm"
              variant="text"
              icon="star"
              :disabled="busyId.startsWith('default:')"
              :loading="busyId === `default:${(row as ProviderRow).id}`"
              @click="setDefaultProvider(row as ProviderRow)"
            >
              {{ t('providers.setDefault') }}
            </Button>
            <Button
              v-if="(row as ProviderRow).isDefault"
              size="sm"
              variant="text"
              :disabled="busyId.startsWith('default:')"
              :loading="busyId === `default:${(row as ProviderRow).id}`"
              @click="clearDefaultProvider(row as ProviderRow)"
            >
              {{ t('providers.clearDefault') }}
            </Button>
            <Button
              v-if="(row as ProviderRow).providerType === 'embedding'"
              size="sm"
              variant="text"
              :loading="busyId === `dim:${(row as ProviderRow).id}`"
              @click="detectEmbeddingDim(row as ProviderRow)"
            >
              {{ t('providers.embeddingDim') }}
            </Button>
            <Button
              size="sm"
              variant="text"
              :loading="busyId === `test:${(row as ProviderRow).id}`"
              @click="testProvider(row as ProviderRow)"
            >
              {{ t('providers.test') }}
            </Button>
            <Button size="sm" variant="text" @click="openProviderDialog(row as ProviderRow)">{{ t('common.edit') }}</Button>
            <Button size="sm" variant="text" @click="deleteProvider(row as ProviderRow)">{{ t('common.delete') }}</Button>
          </div>
        </template>
      </Table>
    </Card>

    <!-- 模型商编辑 -->
    <Dialog
      v-model="sourceDialog"
      :title="sourceForm.editingId ? t('providers.sourceFormEdit') : t('providers.sourceFormCreate')"
      :width="560"
    >
      <div class="p3-form">
        <Alert v-if="dialogError" kind="error">{{ dialogError }}</Alert>
        <TextField v-model="sourceForm.id" :label="t('providers.sourceId')" required />
        <TextField
          v-model="sourceForm.provider"
          :label="t('providers.runtimeProvider')"
          :hint="t('providers.runtimeProviderHint')"
        />
        <Select
          v-model="sourceForm.providerType"
          :options="providerTypeOptions"
          :label="t('providers.capabilityType')"
        />
        <TextField
          v-model="sourceForm.apiBase"
          :label="t('providers.apiBase')"
          placeholder="https://api.openai.com/v1"
          required
        />
        <TextField
          v-model="sourceForm.keyPlaintext"
          type="password"
          autocomplete="off"
          :label="t('providers.apiKeyPlain')"
          :placeholder="
            sourceForm.keyMasked
              ? t('providers.apiKeySavedPlaceholder', { masked: sourceForm.keyMasked })
              : t('providers.apiKeyPlaceholder')
          "
          :hint="t('providers.apiKeyHint')"
        />
        <TextField
          v-model="sourceForm.keyEnv"
          :label="t('providers.keyEnv')"
          placeholder="${AI_API_KEY}"
          :hint="t('providers.keyEnvHint')"
        />
        <Switch v-model="sourceForm.enabled" :label="sourceForm.enabled ? t('common.enabled') : t('common.disabled')" />
      </div>
      <template #actions>
        <Button variant="text" :disabled="saving" @click="sourceDialog = false">{{ t('common.cancel') }}</Button>
        <Button :loading="saving" @click="saveSource">{{ t('common.save') }}</Button>
      </template>
    </Dialog>

    <!-- 模型编辑 -->
    <Dialog
      v-model="providerDialog"
      :title="providerForm.editingId ? t('providers.modelFormEdit') : t('providers.modelFormCreate')"
      :width="560"
    >
      <div class="p3-form">
        <Alert v-if="dialogError" kind="error">{{ dialogError }}</Alert>
        <TextField
          v-model="providerForm.id"
          :label="t('providers.modelId')"
          :hint="t('providers.modelIdHint')"
          :disabled="Boolean(providerForm.editingId)"
        />
        <TextField v-model="providerForm.model" :label="t('providers.modelName')" required />
        <Select v-model="providerForm.sourceId" :options="sourceOptions" :label="t('providers.modelSource')" />
        <Select
          v-model="providerForm.providerType"
          :options="providerTypeOptions"
          :label="t('providers.capabilityType')"
        />
        <TextField
          v-model="providerForm.modalities"
          :label="t('providers.modalities')"
          placeholder="text, image, tool_use"
        />
        <div class="p3-form-row">
          <TextField
            v-model="providerForm.maxContextTokens"
            type="number"
            inputmode="numeric"
            :label="t('providers.maxContext')"
          />
          <TextField
            v-if="providerForm.providerType === 'embedding'"
            v-model="providerForm.embeddingDimensions"
            type="number"
            inputmode="numeric"
            :label="t('providers.embeddingDimensions')"
          />
        </div>
        <Switch v-model="providerForm.enabled" :label="providerForm.enabled ? t('common.enabled') : t('common.disabled')" />
      </div>
      <template #actions>
        <Button variant="text" :disabled="saving" @click="providerDialog = false">{{ t('common.cancel') }}</Button>
        <Button :loading="saving" @click="saveProvider">{{ t('common.save') }}</Button>
      </template>
    </Dialog>

    <!-- 远端模型拉取 -->
    <Dialog
      v-model="fetchDialog"
      :title="fetchSource ? t('providers.fetchModelsTitle', { source: fetchSource.id }) : ''"
      :width="640"
    >
      <div class="p3-form">
        <p class="providers-note">{{ t('providers.fetchModelsHint') }}</p>
        <Progress v-if="fetchLoading" />
        <div v-else-if="fetchedModels.length" class="providers-fetch-list p3-dialog-scroll">
          <div v-for="entry in fetchedModels" :key="entry.name" class="providers-fetch-item">
            <span class="providers-fetch-name">{{ entry.name }}</span>
            <Chip v-if="existingModelNames.has(entry.name)" variant="filter" selected>
              {{ t('providers.modelAdded') }}
            </Chip>
            <Button
              v-else
              size="sm"
              variant="tonal"
              icon="plus"
              :loading="busyId === `fetch:${entry.name}`"
              @click="addFetchedModel(entry)"
            >
              {{ t('providers.addThisModel') }}
            </Button>
          </div>
        </div>
        <p v-else class="p3-muted">{{ t('providers.fetchModelsEmpty') }}</p>
      </div>
      <template #actions>
        <Button variant="text" @click="fetchDialog = false">{{ t('common.close') }}</Button>
      </template>
    </Dialog>
  </div>
  </PullToRefresh>
</template>

<style scoped src="../shared/page.css"></style>
<style scoped>
.providers-note { margin: 0; color: var(--moa-color-on-surface-variant); }
.providers-fetch-list { display: flex; flex-direction: column; gap: var(--moa-space-1); }
.providers-fetch-item {
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
  min-height: 48px;
  padding: var(--moa-space-1) var(--moa-space-3);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-high);
}
.providers-fetch-name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 599px) {
  .providers-fetch-item { flex-wrap: wrap; }
}
</style>
