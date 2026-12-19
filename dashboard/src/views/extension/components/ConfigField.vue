<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  Button,
  Checkbox,
  FormField,
  IconButton,
  Select,
  Slider,
  Switch,
  TextField,
} from '@/ui';
import { pluginApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { envelopeData, errorMessage } from '../shared';

// Recursive renderer for plugin config schema items. The backend derives
// metadata from the plugin manifest (object/bool/int/float/string/list),
// but richer legacy item shapes (options, slider, secret, file,
// template_list, _special selectors) are handled or degraded honestly:
// _special / template_list / dict fall back to JSON editing so no field
// is ever silently dropped.
const props = withDefaults(
  defineProps<{
    item: Record<string, any>;
    modelValue: any;
    label: string;
    path: string;
    pluginId: string;
    depth?: number;
  }>(),
  { depth: 0 },
);
const emit = defineEmits<{ 'update:modelValue': [value: any] }>();

const { t } = useI18n();
const toast = useToastStore();

const type = computed(() => String(props.item?.type || 'string'));
const hint = computed(() => props.item?.hint || props.item?.description || '');
const readonly = computed(() => !!props.item?.readonly);
const options = computed<Array<{ value: any; label: string }>>(() => {
  const raw = props.item?.options;
  if (!Array.isArray(raw)) return [];
  return raw.map((option: any) =>
    option && typeof option === 'object'
      ? { value: option.value, label: String(option.label ?? option.value) }
      : { value: option, label: String(option) },
  );
});

const objectEntries = computed(() => {
  const items = props.item?.items;
  if (!items || typeof items !== 'object') return [];
  return Object.entries(items).map(([key, sub]) => ({
    key,
    item: sub as Record<string, any>,
  }));
});

function objectValue(): Record<string, any> {
  return props.modelValue && typeof props.modelValue === 'object' && !Array.isArray(props.modelValue)
    ? props.modelValue
    : {};
}
function setObjectKey(key: string, value: any) {
  emit('update:modelValue', { ...objectValue(), [key]: value });
}
function subLabel(key: string, sub: Record<string, any>): string {
  return sub?.description && sub.description !== key ? sub.description : key;
}

// --- number -----------------------------------------------------------
const slider = computed(() => {
  const raw = props.item?.slider;
  if (!raw || typeof raw !== 'object') return null;
  const min = Number(raw.min ?? 0);
  const max = Number(raw.max ?? 100);
  const step = Number(raw.step ?? (type.value === 'int' ? 1 : 0.1));
  return { min, max, step: step > 0 ? step : 1 };
});
const numberText = computed(() =>
  props.modelValue === null || props.modelValue === undefined
    ? ''
    : String(props.modelValue),
);
function setNumber(raw: string) {
  if (raw.trim() === '') {
    emit('update:modelValue', props.item?.nullable ? null : 0);
    return;
  }
  const value = type.value === 'int' ? Number.parseInt(raw, 10) : Number(raw);
  if (Number.isFinite(value)) emit('update:modelValue', value);
}

// --- list -------------------------------------------------------------
const listIsScalar = computed(
  () =>
    Array.isArray(props.modelValue) &&
    props.modelValue.every((entry) => ['string', 'number', 'boolean'].includes(typeof entry)),
);
const listText = computed(() =>
  Array.isArray(props.modelValue) ? props.modelValue.map(String).join('\n') : '',
);
function setListText(raw: string) {
  emit(
    'update:modelValue',
    raw.split('\n').map((line) => line.trim()).filter(Boolean),
  );
}
function toggleListOption(value: any, checked: boolean) {
  const current = Array.isArray(props.modelValue) ? [...props.modelValue] : [];
  const next = checked
    ? [...new Set([...current, value])]
    : current.filter((entry) => entry !== value);
  emit('update:modelValue', next);
}

// --- JSON fallback (dict / template_list / _special / unknown) --------
const jsonError = ref('');
const jsonText = ref('');
const jsonDirty = ref(false);
const jsonDisplay = computed(() =>
  jsonDirty.value ? jsonText.value : JSON.stringify(props.modelValue ?? null, null, 2),
);
function setJson(raw: string) {
  jsonText.value = raw;
  jsonDirty.value = true;
  try {
    const parsed = JSON.parse(raw);
    jsonError.value = '';
    emit('update:modelValue', parsed);
  } catch (err) {
    jsonError.value = t('extension.config.jsonInvalid', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// --- file -------------------------------------------------------------
const configKey = computed(() => props.path.split('.').pop() || props.path);
const files = ref<string[]>([]);
const fileBusy = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);

async function refreshFiles() {
  if (type.value !== 'file') return;
  try {
    const res = await pluginApi.listConfigFiles(props.pluginId, configKey.value);
    const data = envelopeData<any>(res);
    const all: string[] = Array.isArray(data?.files) ? data.files : [];
    files.value = all
      .filter((entry) => entry.startsWith(`${configKey.value}/`))
      .map((entry) => entry.slice(configKey.value.length + 1));
    emit('update:modelValue', [...files.value]);
  } catch (err) {
    toast.error(t('extension.config.loadFailed'), errorMessage(err));
  }
}
async function onFilesChosen(event: Event) {
  const input = event.target as HTMLInputElement;
  const chosen = Array.from(input.files || []);
  input.value = '';
  if (!chosen.length) return;
  fileBusy.value = true;
  try {
    const form = new FormData();
    chosen.forEach((file) => form.append('file', file));
    await pluginApi.uploadConfigFiles(props.pluginId, configKey.value, form);
    await refreshFiles();
  } catch (err) {
    toast.error(t('extension.config.saveFailed'), errorMessage(err));
  } finally {
    fileBusy.value = false;
  }
}
async function deleteFile(name: string) {
  fileBusy.value = true;
  try {
    await pluginApi.deleteConfigFile(props.pluginId, {
      config_key: configKey.value,
      filename: name,
      path: `${configKey.value}/${name}`,
    });
    await refreshFiles();
  } catch (err) {
    toast.error(t('extension.config.saveFailed'), errorMessage(err));
  } finally {
    fileBusy.value = false;
  }
}

onMounted(() => {
  void refreshFiles();
});
</script>

<template>
  <div v-if="item?.invisible" class="hidden-field" />
  <div v-else-if="type === 'object' && objectEntries.length" class="object-field">
    <div class="object-title">{{ label }}</div>
    <p v-if="hint && hint !== label" class="field-hint">{{ hint }}</p>
    <div class="object-children" :class="{ nested: depth > 0 }">
      <ConfigField
        v-for="entry in objectEntries"
        :key="entry.key"
        :item="entry.item"
        :label="subLabel(entry.key, entry.item)"
        :path="`${path}.${entry.key}`"
        :plugin-id="pluginId"
        :depth="depth + 1"
        :model-value="objectValue()[entry.key]"
        @update:model-value="setObjectKey(entry.key, $event)"
      />
    </div>
  </div>

  <FormField v-else :label="label" :hint="hint !== label ? hint : undefined">
    <Switch
      v-if="type === 'bool'"
      :model-value="!!modelValue"
      :disabled="readonly"
      @update:model-value="emit('update:modelValue', $event)"
    />

    <div v-else-if="type === 'int' || type === 'float'" class="number-row">
      <Slider
        v-if="slider"
        class="number-slider"
        :model-value="typeof modelValue === 'number' ? modelValue : slider.min"
        :min="slider.min"
        :max="slider.max"
        :step="slider.step"
        :disabled="readonly"
        :label="label"
        @update:model-value="emit('update:modelValue', $event)"
      />
      <TextField
        class="number-input"
        :model-value="numberText"
        type="number"
        :disabled="readonly"
        @update:model-value="setNumber(String($event))"
      />
    </div>

    <Select
      v-else-if="options.length && type !== 'list'"
      :model-value="modelValue"
      :options="options"
      :disabled="readonly"
      @update:model-value="emit('update:modelValue', $event)"
    />

    <div v-else-if="type === 'list' && options.length" class="option-list">
      <Checkbox
        v-for="option in options"
        :key="String(option.value)"
        :model-value="Array.isArray(modelValue) && modelValue.includes(option.value)"
        :label="option.label"
        :disabled="readonly"
        @update:model-value="toggleListOption(option.value, $event)"
      />
    </div>

    <TextField
      v-else-if="type === 'list' && listIsScalar"
      :model-value="listText"
      multiline
      :rows="3"
      :hint="t('extension.config.listHint')"
      :disabled="readonly"
      @update:model-value="setListText(String($event))"
    />

    <div v-else-if="type === 'file'" class="file-field">
      <p v-if="!files.length" class="field-hint">{{ t('extension.config.fileEmpty') }}</p>
      <div v-for="name in files" :key="name" class="file-row">
        <span class="file-name">{{ name }}</span>
        <IconButton
          icon="trash"
          :label="t('extension.config.fileDelete')"
          :disabled="readonly || fileBusy"
          @click="deleteFile(name)"
        />
      </div>
      <input
        ref="fileInput"
        class="hidden-input"
        type="file"
        multiple
        @change="onFilesChosen"
      />
      <Button
        size="sm"
        variant="tonal"
        icon="upload"
        :loading="fileBusy"
        :disabled="readonly"
        @click="fileInput?.click()"
      >
        {{ t('extension.config.fileUpload') }}
      </Button>
    </div>

    <TextField
      v-else-if="type === 'string' || type === 'text'"
      :model-value="modelValue ?? ''"
      :type="item?.secret ? 'password' : 'text'"
      :revealable="!!item?.secret"
      :multiline="type === 'text' || !!item?.editor_mode"
      :rows="type === 'text' || item?.editor_mode ? 6 : undefined"
      :disabled="readonly"
      @update:model-value="emit('update:modelValue', $event)"
    />

    <TextField
      v-else
      class="json-field"
      :model-value="jsonDisplay"
      multiline
      :rows="6"
      :error="jsonError"
      :disabled="readonly"
      @update:model-value="setJson(String($event))"
    />
  </FormField>
</template>

<style scoped>
.hidden-field {
  display: none;
}
.object-title {
  font-size: var(--moa-type-title-small);
  font-weight: var(--moa-weight-semibold);
  margin-bottom: var(--moa-space-2);
}
.field-hint {
  margin: 0 0 var(--moa-space-2);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.object-children {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-4);
}
.object-children.nested {
  border-left: 2px solid var(--moa-color-outline-variant);
  padding-left: var(--moa-space-4);
}
.number-row {
  display: flex;
  align-items: center;
  gap: var(--moa-space-4);
}
.number-slider {
  flex: 1;
}
.number-input {
  width: min(140px, 40vw);
  flex: none;
}
.option-list {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-2);
}
.file-field {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--moa-space-2);
}
.file-row {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  width: 100%;
}
.file-name {
  flex: 1;
  overflow-wrap: anywhere;
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
}
.hidden-input {
  display: none;
}
.json-field :deep(textarea) {
  font-family: var(--moa-font-family-mono);
}
@media (max-width: 599px) {
  .number-row { flex-wrap: wrap; gap: var(--moa-space-2); }
  .object-children.nested { padding-left: var(--moa-space-3); }
  .file-row { flex-wrap: wrap; }
}
</style>
