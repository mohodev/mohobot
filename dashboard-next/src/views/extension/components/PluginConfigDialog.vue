<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Button, Dialog, EmptyState, Progress, Select, Tabs, TextField } from '@/ui';
import { pluginApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import {
  envelopeData,
  envelopeMessage,
  errorMessage,
  pluginDisplayName,
  type PluginRow,
} from '../shared';
import ConfigField from './ConfigField.vue';

const props = defineProps<{ modelValue: boolean; plugin: PluginRow | null }>();
const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  saved: [plugin: PluginRow];
}>();

const { t, locale } = useI18n();
const toast = useToastStore();

const loading = ref(false);
const saving = ref(false);
const error = ref('');
const mode = ref<'form' | 'raw'>('form');
const schemaItems = ref<Record<string, Record<string, any>>>({});
const config = ref<Record<string, any>>({});
const rawText = ref('');
const rawError = ref('');
const logLevel = ref<string>('__follow__');

const title = computed(() =>
  props.plugin
    ? `${t('extension.config.title')} · ${pluginDisplayName(props.plugin, locale.value)}`
    : t('extension.config.title'),
);
const entries = computed(() => Object.entries(schemaItems.value));
const logLevelOptions = computed(() => [
  { value: '__follow__', label: t('extension.config.followGlobal') },
  ...['DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'].map((level) => ({
    value: level,
    label: level,
  })),
]);

function extractItems(metadata: any, pluginId: string): Record<string, any> {
  if (!metadata || typeof metadata !== 'object') return {};
  const root = metadata[pluginId] || metadata;
  if (root?.items && typeof root.items === 'object') return root.items;
  // Flat metadata: every value that looks like a schema item.
  const flat: Record<string, any> = {};
  for (const [key, value] of Object.entries(root)) {
    if (value && typeof value === 'object' && 'type' in (value as any)) {
      flat[key] = value;
    }
  }
  return flat;
}

async function load() {
  const plugin = props.plugin;
  if (!plugin) return;
  loading.value = true;
  error.value = '';
  // Clear the previous plugin's schema immediately so fields never bleed
  // across plugins while the request is in flight.
  schemaItems.value = {};
  config.value = {};
  rawText.value = '';
  rawError.value = '';
  mode.value = 'form';
  logLevel.value = plugin.log_level || '__follow__';
  try {
    const res = await pluginApi.config(plugin.name);
    if (props.plugin?.name !== plugin.name) return; // switched mid-flight
    const data = envelopeData<any>(res) || {};
    schemaItems.value = extractItems(data.metadata, plugin.name);
    config.value =
      data.config && typeof data.config === 'object' ? { ...data.config } : {};
    if (data.log_level !== undefined) {
      logLevel.value = data.log_level || '__follow__';
    }
    rawText.value = JSON.stringify(config.value, null, 2);
  } catch (err) {
    if (props.plugin?.name === plugin.name) error.value = errorMessage(err);
  } finally {
    if (props.plugin?.name === plugin.name) loading.value = false;
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) void load();
  },
);
watch(locale, () => {
  if (props.modelValue) void load();
});

function switchMode(next: string) {
  if (next === 'raw') {
    rawText.value = JSON.stringify(config.value, null, 2);
    rawError.value = '';
    mode.value = 'raw';
    return;
  }
  try {
    config.value = JSON.parse(rawText.value || '{}');
    rawError.value = '';
    mode.value = 'form';
  } catch (err) {
    rawError.value = t('extension.config.jsonInvalid', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function save() {
  const plugin = props.plugin;
  if (!plugin || saving.value) return;
  let payload = config.value;
  if (mode.value === 'raw') {
    try {
      payload = JSON.parse(rawText.value || '{}');
      rawError.value = '';
    } catch (err) {
      rawError.value = t('extension.config.jsonInvalid', {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
  }
  saving.value = true;
  try {
    const res = await pluginApi.updateConfig(plugin.name, payload);
    toast.success(
      t('extension.config.saveDone'),
      envelopeMessage(res) || undefined,
    );
    emit('saved', plugin);
    emit('update:modelValue', false);
  } catch (err) {
    toast.error(t('extension.config.saveFailed'), errorMessage(err));
  } finally {
    saving.value = false;
  }
}

async function changeLogLevel(value: string) {
  const plugin = props.plugin;
  if (!plugin) return;
  const previous = logLevel.value;
  logLevel.value = value;
  try {
    const res = await pluginApi.updateLogLevel(
      plugin.name,
      value === '__follow__' ? null : (value as 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL'),
    );
    const data = envelopeData<any>(res);
    if (data && 'log_level' in data) {
      logLevel.value = data.log_level || '__follow__';
      plugin.log_level = data.log_level ?? null;
    }
    toast.success(t('extension.config.logLevelDone'), envelopeMessage(res) || undefined);
  } catch (err) {
    logLevel.value = previous;
    toast.error(t('extension.config.saveFailed'), errorMessage(err));
  }
}
</script>

<template>
  <Dialog
    :model-value="modelValue"
    :title="title"
    :width="720"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-if="loading" class="state"><Progress variant="circular" /></div>
    <EmptyState
      v-else-if="error"
      icon="alert"
      :title="t('extension.config.loadFailed')"
      :description="error"
    />
    <div v-else class="config-body">
      <Select
        :model-value="logLevel"
        :label="t('extension.config.logLevel')"
        :hint="t('extension.config.logLevelHint')"
        :options="logLevelOptions"
        @update:model-value="changeLogLevel(String($event))"
      />
      <Tabs
        :model-value="mode"
        variant="segmented"
        :items="[
          { value: 'form', label: t('extension.config.formMode') },
          { value: 'raw', label: t('extension.config.rawJson') },
        ]"
        @update:model-value="switchMode"
      />
      <template v-if="mode === 'form'">
        <EmptyState
          v-if="!entries.length"
          icon="sliders"
          :title="t('extension.config.noConfig')"
        />
        <ConfigField
          v-for="[key, item] in entries"
          :key="key"
          :item="item"
          :label="item.description && item.description !== key ? item.description : key"
          :path="key"
          :plugin-id="plugin?.name || ''"
          :model-value="config[key]"
          @update:model-value="config = { ...config, [key]: $event }"
        />
      </template>
      <TextField
        v-else
        class="raw-field"
        :model-value="rawText"
        multiline
        :rows="16"
        :error="rawError"
        @update:model-value="rawText = String($event)"
      />
    </div>
    <template #actions>
      <Button variant="text" @click="emit('update:modelValue', false)">
        {{ t('extension.actions.cancel') }}
      </Button>
      <Button :loading="saving" :disabled="loading || !!error" @click="save">
        {{ t('extension.actions.save') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.state {
  display: flex;
  justify-content: center;
  padding: var(--moa-space-7) 0;
}
.config-body {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-5);
  max-height: min(68vh, 760px);
  overflow-y: auto;
  padding-right: var(--moa-space-2);
}
.raw-field :deep(textarea) {
  font-family: var(--moa-font-family-mono);
}
</style>
