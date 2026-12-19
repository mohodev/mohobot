<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from '@/i18n';
import {
  Button,
  Checkbox,
  Chip,
  FormField,
  IconButton,
  Select,
  Slider,
  Switch,
  TextField,
} from '@/ui';
import {
  cloneJson,
  coerceSchemaNumber,
  defaultForSchemaType,
  dictEntries,
  schemaConditionMet,
  schemaFieldKind,
  schemaSelectOptions,
  templateListEntry,
} from '@/utils/p3Pages.mjs';
import { metaText } from '../shared/p3Text';
import SpecialField from './SpecialField.vue';

// schema 驱动字段渲染器：按后端 metadata 的 type/_special/options/
// slider/editor_mode/secret/condition 动态决定控件（分派逻辑在
// p3Pages.schemaFieldKind，node 测试锁定）。object/template_list/dict
// 递归渲染子字段；未知类型退回文本框，字段永不丢失。
const props = withDefaults(
  defineProps<{
    fieldKey: string;
    meta: Record<string, unknown>;
    modelValue?: unknown;
    configRoot?: Record<string, unknown>;
    siblings?: Record<string, unknown>;
    /** 覆盖编辑器等场景已在外层渲染 label 时隐藏内层 label。 */
    hideLabel?: boolean;
  }>(),
  { meta: () => ({}) },
);
const emit = defineEmits<{ 'update:modelValue': [value: unknown] }>();
const { t } = useI18n();

const kind = computed(() => schemaFieldKind(props.meta));
const visible = computed(() => schemaConditionMet(props.meta, props.configRoot));
const label = computed(
  () => metaText(t, props.meta?.description) || props.fieldKey,
);
const hint = computed(() => metaText(t, props.meta?.hint));
const readonly = computed(() => props.meta?.readonly === true);
const isSecret = computed(
  () =>
    props.meta?.secret === true ||
    /(api[_-]?key|token|password|secret)$/i.test(props.fieldKey),
);
const selectOptions = computed(() => {
  const labels = Array.isArray(props.meta?.labels)
    ? (props.meta.labels as unknown[]).map((item) => metaText(t, item))
    : undefined;
  const options = schemaSelectOptions(props.meta, labels);
  const current = props.modelValue;
  if (
    current !== undefined &&
    current !== null &&
    current !== '' &&
    !Array.isArray(current) &&
    !options.some((option) => option.value === String(current))
  ) {
    options.push({ value: String(current), label: String(current) });
  }
  return options;
});
const listValue = computed<string[]>(() =>
  Array.isArray(props.modelValue) ? props.modelValue.map(String) : [],
);
/** options 原始值回映射：Select/Checkbox 只认字符串，保存时还原
 * number/bool 等原始类型，不把后端 schema 的类型改掉。 */
const rawOptionByValue = computed(() => {
  const map = new Map<string, unknown>();
  const options = Array.isArray(props.meta?.options) ? props.meta.options : [];
  for (const option of options) map.set(String(option), option);
  return map;
});
function rawOptionValue(value: string): unknown {
  if (rawOptionByValue.value.has(value)) return rawOptionByValue.value.get(value);
  if (Array.isArray(props.modelValue)) {
    const existing = props.modelValue.find((item) => String(item) === value);
    if (existing !== undefined) return existing;
  }
  if (props.modelValue !== undefined && String(props.modelValue) === value) {
    return props.modelValue;
  }
  return value;
}
const objectValue = computed<Record<string, unknown>>(() =>
  props.modelValue && typeof props.modelValue === 'object' && !Array.isArray(props.modelValue)
    ? (props.modelValue as Record<string, unknown>)
    : {},
);
const objectFields = computed(() => {
  const items = (props.meta?.items ?? {}) as Record<string, Record<string, unknown>>;
  return Object.entries(items)
    .filter(([, meta]) => meta?.invisible !== true)
    .map(([key, meta]) => ({ key, meta }));
});
const templateFields = computed(() => {
  const template = (props.meta?.config_template ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  return Object.entries(template).map(([key, meta]) => ({ key, meta }));
});
const templateEntries = computed<Record<string, unknown>[]>(() =>
  Array.isArray(props.modelValue)
    ? (props.modelValue as Record<string, unknown>[])
    : [],
);
const dictRows = computed(() => dictEntries(props.meta, props.modelValue));

const listDraft = ref('');
const dictDraftKey = ref('');
const numericDraft = ref<string | null>(null);

function update(value: unknown) {
  emit('update:modelValue', value);
}

function updateObjectField(key: string, value: unknown) {
  update({ ...objectValue.value, [key]: value });
}

function toggleListOption(value: string, next: boolean) {
  const selected = new Set(listValue.value);
  if (next) selected.add(value);
  else selected.delete(value);
  update([...selected].map(rawOptionValue));
}

function addListItem() {
  const value = listDraft.value.trim();
  if (!value) return;
  update([...listValue.value, value]);
  listDraft.value = '';
}
function removeListItem(index: number) {
  update(listValue.value.filter((_, i) => i !== index));
}
function editListItem(index: number, value: string) {
  const next = [...listValue.value];
  next[index] = value;
  update(next);
}

function addTemplateEntry() {
  update([...templateEntries.value, templateListEntry(props.meta)]);
}
function removeTemplateEntry(index: number) {
  update(templateEntries.value.filter((_, i) => i !== index));
}
function updateTemplateField(index: number, key: string, value: unknown) {
  const next = templateEntries.value.map((entry, i) =>
    i === index ? { ...entry, [key]: value } : entry,
  );
  update(next);
}

function addDictKey() {
  const key = dictDraftKey.value.trim();
  if (!key || key in objectValue.value) return;
  const template = (props.meta?.template_schema ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  update({
    ...objectValue.value,
    [key]: cloneJson(template[key]?.default ?? defaultForSchemaType(template[key]?.type)),
  });
  dictDraftKey.value = '';
}
function removeDictKey(key: string) {
  const next = { ...objectValue.value };
  delete next[key];
  update(next);
}

function commitNumber(raw: string) {
  update(coerceSchemaNumber(props.meta, raw));
  numericDraft.value = null;
}

const sliderMeta = computed(() => {
  const slider = (props.meta?.slider ?? {}) as Record<string, unknown>;
  return {
    min: typeof slider.min === 'number' ? slider.min : 0,
    max: typeof slider.max === 'number' ? slider.max : 100,
    step: typeof slider.step === 'number' ? slider.step : props.meta?.type === 'float' ? 0.01 : 1,
  };
});
const numericValue = computed(() => {
  const value = Number(props.modelValue);
  return Number.isFinite(value) ? value : 0;
});

function resetToDefault() {
  if ('default' in props.meta) update(cloneJson(props.meta.default));
}
</script>

<template>
  <div v-if="visible" class="schema-field" :class="{ 'is-full': meta?.full_width }">
    <!-- object：递归子字段 -->
    <fieldset v-if="kind === 'object'" class="schema-object">
      <legend v-if="!hideLabel" class="schema-object-legend">{{ label }}</legend>
      <p v-if="hint" class="schema-hint">{{ hint }}</p>
      <SchemaField
        v-for="field in objectFields"
        :key="field.key"
        :field-key="field.key"
        :meta="field.meta"
        :model-value="objectValue[field.key]"
        :config-root="configRoot"
        :siblings="objectValue"
        @update:model-value="updateObjectField(field.key, $event)"
      />
    </fieldset>

    <!-- template_list：条目数组，每条按 config_template 渲染 -->
    <FormField v-else-if="kind === 'templateList'" :label="hideLabel ? undefined : label" :hint="hint">
      <div class="schema-template-list">
        <div v-for="(entry, index) in templateEntries" :key="index" class="schema-template-entry">
          <div class="schema-template-head">
            <span>{{ t('config.schema.templateEntry', { index: index + 1 }) }}</span>
            <IconButton
              icon="trash"
              size="sm"
              :label="t('config.schema.removeItem')"
              :disabled="readonly"
              @click="removeTemplateEntry(index)"
            />
          </div>
          <SchemaField
            v-for="field in templateFields"
            :key="field.key"
            :field-key="field.key"
            :meta="field.meta"
            :model-value="entry[field.key]"
            :config-root="configRoot"
            :siblings="entry"
            @update:model-value="updateTemplateField(index, field.key, $event)"
          />
        </div>
        <Button size="sm" variant="tonal" icon="plus" :disabled="readonly" @click="addTemplateEntry">
          {{ t('config.schema.templateAdd') }}
        </Button>
      </div>
    </FormField>

    <!-- _special 专用选择器 -->
    <FormField v-else-if="kind.startsWith('special:')" :label="hideLabel ? undefined : label" :hint="hint">
      <SpecialField
        :special="kind.slice('special:'.length)"
        :model-value="modelValue"
        :meta="meta"
        :config-root="configRoot"
        :siblings="siblings"
        @update:model-value="update"
      />
    </FormField>

    <!-- bool -->
    <FormField v-else-if="kind === 'bool'" :label="hideLabel ? undefined : label" :hint="hint">
      <Switch
        :model-value="Boolean(modelValue)"
        :disabled="readonly"
        :label="label"
        hide-label
        @update:model-value="update"
      />
    </FormField>

    <!-- slider + 数字 -->
    <FormField v-else-if="kind === 'slider'" :label="hideLabel ? undefined : label" :hint="hint">
      <div class="schema-slider-row">
        <span class="schema-slider-bound">{{ sliderMeta.min }}</span>
        <Slider
          :model-value="numericValue"
          :min="sliderMeta.min"
          :max="sliderMeta.max"
          :step="sliderMeta.step"
          :disabled="readonly"
          :label="label"
          @update:model-value="update(coerceSchemaNumber(meta, $event))"
        />
        <span class="schema-slider-bound">{{ sliderMeta.max }}</span>
        <TextField
          class="schema-number-input"
          type="number"
          inputmode="decimal"
          :model-value="numericDraft ?? String(modelValue ?? '')"
          :disabled="readonly"
          @update:model-value="numericDraft = $event"
          @enter="commitNumber(numericDraft ?? '')"
          @blur="numericDraft !== null && commitNumber(numericDraft)"
        />
      </div>
    </FormField>

    <!-- int / float -->
    <TextField
      v-else-if="kind === 'number'"
      type="number"
      inputmode="decimal"
      :label="hideLabel ? undefined : label"
      :hint="hint"
      :disabled="readonly"
      :model-value="numericDraft ?? String(modelValue ?? '')"
      @update:model-value="numericDraft = $event"
      @enter="commitNumber(numericDraft ?? '')"
      @blur="numericDraft !== null && commitNumber(numericDraft)"
    />

    <!-- options 单选 -->
    <Select
      v-else-if="kind === 'select'"
      :label="hideLabel ? undefined : label"
      :hint="hint"
      :disabled="readonly"
      :options="selectOptions"
      :model-value="String(modelValue ?? '')"
      @update:model-value="update(rawOptionValue($event))"
    />

    <!-- list + options：checkbox 组 -->
    <FormField v-else-if="kind === 'checkboxGroup'" :label="hideLabel ? undefined : label" :hint="hint">
      <div class="schema-checkbox-group">
        <Checkbox
          v-for="option in selectOptions"
          :key="option.value"
          :model-value="listValue.includes(option.value)"
          :label="option.label"
          :disabled="readonly"
          @update:model-value="toggleListOption(option.value, $event)"
        />
      </div>
    </FormField>

    <!-- list + options：多选 chips + checkbox -->
    <FormField v-else-if="kind === 'multiSelect'" :label="hideLabel ? undefined : label" :hint="hint">
      <div class="schema-multi">
        <div v-if="listValue.length" class="p3-chip-row">
          <Chip
            v-for="value in listValue"
            :key="value"
            variant="input"
            closable
            @close="toggleListOption(value, false)"
          >
            {{ selectOptions.find((o) => o.value === value)?.label || value }}
          </Chip>
        </div>
        <div class="schema-checkbox-group">
          <Checkbox
            v-for="option in selectOptions"
            :key="option.value"
            :model-value="listValue.includes(option.value)"
            :label="option.label"
            :disabled="readonly"
            @update:model-value="toggleListOption(option.value, $event)"
          />
        </div>
      </div>
    </FormField>

    <!-- text 多行 -->
    <TextField
      v-else-if="kind === 'textarea'"
      multiline
      :rows="3"
      :label="hideLabel ? undefined : label"
      :hint="hint"
      :disabled="readonly"
      :model-value="String(modelValue ?? '')"
      @update:model-value="update($event)"
    />

    <!-- editor_mode 代码/JSON -->
    <TextField
      v-else-if="kind === 'code'"
      multiline
      :rows="8"
      class="schema-code"
      :label="hideLabel ? undefined : label"
      :hint="hint || t('config.schema.codeHint')"
      :disabled="readonly"
      :model-value="typeof modelValue === 'string' ? modelValue : JSON.stringify(modelValue ?? '', null, 2)"
      @update:model-value="update($event)"
    />

    <!-- file：文件名列表 -->
    <FormField v-else-if="kind === 'file'" :label="hideLabel ? undefined : label" :hint="hint || t('config.schema.fileHint')">
      <div class="schema-list">
        <div v-for="(item, index) in listValue" :key="index" class="schema-list-row">
          <TextField
            :model-value="item"
            :disabled="readonly"
            @update:model-value="editListItem(index, $event)"
          />
          <IconButton
            icon="trash"
            size="sm"
            :label="t('config.schema.removeItem')"
            :disabled="readonly"
            @click="removeListItem(index)"
          />
        </div>
        <p v-if="!listValue.length" class="p3-muted">{{ t('config.schema.listEmpty') }}</p>
        <div class="schema-list-add">
          <TextField
            v-model="listDraft"
            :placeholder="t('config.schema.listPlaceholder')"
            :disabled="readonly"
            @enter="addListItem"
          />
          <Button size="sm" variant="outlined" icon="plus" :disabled="readonly" @click="addListItem">
            {{ t('config.schema.addItem') }}
          </Button>
        </div>
      </div>
    </FormField>

    <!-- list 字符串列表 -->
    <FormField v-else-if="kind === 'list'" :label="hideLabel ? undefined : label" :hint="hint">
      <div class="schema-list">
        <div v-if="listValue.length" class="p3-chip-row">
          <Chip
            v-for="(item, index) in listValue"
            :key="`${item}-${index}`"
            variant="input"
            :closable="!readonly"
            @close="removeListItem(index)"
          >
            {{ isSecret ? '••••••' : item }}
          </Chip>
        </div>
        <p v-else class="p3-muted">{{ t('config.schema.listEmpty') }}</p>
        <div class="schema-list-add">
          <TextField
            v-model="listDraft"
            :type="isSecret ? 'password' : 'text'"
            autocomplete="off"
            :placeholder="t('config.schema.listPlaceholder')"
            :disabled="readonly"
            @enter="addListItem"
          />
          <Button size="sm" variant="outlined" icon="plus" :disabled="readonly" @click="addListItem">
            {{ t('config.schema.addItem') }}
          </Button>
        </div>
      </div>
    </FormField>

    <!-- dict：键值对象，template_schema 定每键类型 -->
    <FormField v-else-if="kind === 'dict'" :label="hideLabel ? undefined : label" :hint="hint">
      <div class="schema-dict">
        <div v-for="row in dictRows" :key="row.key" class="schema-dict-row">
          <SchemaField
            :field-key="row.key"
            :meta="{ ...row.meta, description: row.key }"
            :model-value="row.value"
            :config-root="configRoot"
            :siblings="objectValue"
            @update:model-value="updateObjectField(row.key, $event)"
          />
          <IconButton
            icon="trash"
            size="sm"
            :label="t('config.schema.removeItem')"
            :disabled="readonly"
            @click="removeDictKey(row.key)"
          />
        </div>
        <p v-if="!dictRows.length" class="p3-muted">{{ t('config.schema.dictEmpty') }}</p>
        <div class="schema-list-add">
          <TextField
            v-model="dictDraftKey"
            :placeholder="t('config.schema.dictAddKey')"
            :disabled="readonly"
            @enter="addDictKey"
          />
          <Button size="sm" variant="outlined" icon="plus" :disabled="readonly" @click="addDictKey">
            {{ t('config.schema.dictAdd') }}
          </Button>
        </div>
      </div>
    </FormField>

    <!-- string / 未知类型：文本框（密钥掩码） -->
    <TextField
      v-else
      :type="isSecret ? 'password' : 'text'"
      :revealable="isSecret"
      :autocomplete="isSecret ? 'new-password' : undefined"
      :label="hideLabel ? undefined : label"
      :hint="hint || (isSecret ? t('config.schema.secretHint') : undefined)"
      :disabled="readonly"
      :model-value="String(modelValue ?? '')"
      @update:model-value="update($event)"
    >
      <template v-if="'default' in meta && !readonly" #trailing>
        <IconButton
          icon="refresh"
          size="sm"
          :label="t('config.schema.resetDefault')"
          @click="resetToDefault"
        />
      </template>
    </TextField>
  </div>
</template>

<style scoped src="../shared/page.css"></style>
<style scoped>
.schema-field { min-width: 0; }
.schema-field.is-full { grid-column: 1 / -1; }
.schema-hint {
  margin: 0 0 var(--moa-space-3);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.schema-object {
  margin: 0;
  padding: var(--moa-space-4);
  border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-card);
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-4);
  min-width: 0;
}
.schema-object-legend {
  padding: 0 var(--moa-space-2);
  font-weight: var(--moa-weight-medium);
  font-size: var(--moa-type-title-small);
}
.schema-template-list,
.schema-list,
.schema-dict,
.schema-multi {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-3);
}
.schema-template-entry {
  padding: var(--moa-space-4);
  border-radius: var(--moa-radius-card);
  background: var(--moa-color-surface-container-high);
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-4);
}
.schema-template-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-weight: var(--moa-weight-medium);
}
.schema-checkbox-group {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2) var(--moa-space-4);
}
.schema-slider-row { display: flex; align-items: center; gap: var(--moa-space-3); }
.schema-slider-bound {
  min-width: 28px;
  text-align: center;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.schema-number-input { width: min(110px, 40vw); flex: none; }
.schema-list-row,
.schema-dict-row {
  display: flex;
  align-items: flex-start;
  gap: var(--moa-space-2);
}
.schema-list-row > :first-child,
.schema-dict-row > :first-child { flex: 1; min-width: 0; }
.schema-list-add { display: flex; gap: var(--moa-space-2); align-items: flex-end; }
.schema-list-add > :first-child { flex: 1; min-width: 0; }
.schema-code :deep(textarea) {
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
}
@media (max-width: 599px) {
  /* compact：嵌套卡边距收窄，字典/列表行允许换行 */
  .schema-object, .schema-template-entry { padding: var(--moa-space-3); }
  .schema-dict-row, .schema-list-add { flex-wrap: wrap; }
  .schema-slider-row { flex-wrap: wrap; }
}
</style>
