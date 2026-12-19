<script setup lang="ts">
import { computed } from 'vue';
import { Card, Chip, Select, Switch, TextField } from '@/ui';
import { useI18n } from '@/i18n';
import {
  configFieldI18nKey,
  getConfigValue,
  splitStoredOnlyHint,
  type SystemConfigGroup,
} from './settingsLib.mjs';

// Schema-driven system-config form. Field set/grouping comes from
// SYSTEM_CONFIG_GROUPS, types/options/hints from backend metadata;
// labels are ours (settings.configField.*) with the backend
// description as fallback. Stored-only fields are labelled honestly.
export interface ConfigFieldMeta {
  type?: string;
  description?: string;
  hint?: string;
  options?: string[];
}

const props = defineProps<{
  groups: SystemConfigGroup[];
  config: Record<string, unknown>;
  items: Record<string, ConfigFieldMeta>;
  disabled?: boolean;
}>();
const emit = defineEmits<{ update: [key: string, value: unknown] }>();
const { t } = useI18n();

const visibleGroups = computed(() =>
  props.groups
    .map((group) => ({
      ...group,
      fields: group.fields.filter((field) => props.items[field]),
    }))
    .filter((group) => group.fields.length > 0),
);

function label(field: string): string {
  const key = `settings.configField.${configFieldI18nKey(field)}`;
  const translated = t(key);
  return translated === key
    ? props.items[field]?.description || field
    : translated;
}

function hint(field: string): { storedOnly: boolean; rest: string } {
  return splitStoredOnlyHint(props.items[field]?.hint);
}

function value(field: string): unknown {
  return getConfigValue(props.config, field);
}

function textValue(field: string): string {
  const current = value(field);
  return current === null || current === undefined ? '' : String(current);
}

function onText(field: string, next: string | number) {
  const type = props.items[field]?.type;
  if (type === 'int' || type === 'float') {
    const parsed = type === 'int' ? parseInt(String(next), 10) : parseFloat(String(next));
    if (Number.isFinite(parsed)) emit('update', field, parsed);
    return;
  }
  emit('update', field, String(next));
}
</script>

<template>
  <Card v-for="group in visibleGroups" :key="group.key" variant="filled" padding="lg">
    <h3 class="set-card-title">{{ t(`settings.config.group${group.key.charAt(0).toUpperCase()}${group.key.slice(1)}`) }}</h3>
    <div v-for="field in group.fields" :key="field" class="set-row">
      <div class="set-row-label">
        <div class="set-row-title">{{ label(field) }}</div>
        <div v-if="hint(field).storedOnly || hint(field).rest" class="set-row-hint">
          <Chip v-if="hint(field).storedOnly" variant="assist">{{ t('settings.config.storedOnly') }}</Chip>
          <span v-if="hint(field).rest"> {{ hint(field).rest }}</span>
        </div>
      </div>
      <div class="set-row-control">
        <Switch
          v-if="items[field]?.type === 'bool'"
          :model-value="value(field) === true"
          :label="label(field)"
          hide-label
          :disabled="disabled"
          @update:model-value="emit('update', field, $event)"
        />
        <Select
          v-else-if="items[field]?.options?.length"
          :model-value="textValue(field)"
          :options="items[field].options!.map((option) => ({ value: option, label: option }))"
          :disabled="disabled"
          @update:model-value="emit('update', field, $event)"
        />
        <TextField
          v-else
          :model-value="textValue(field)"
          :type="items[field]?.type === 'int' || items[field]?.type === 'float' ? 'number' : 'text'"
          :disabled="disabled"
          @update:model-value="onText(field, $event)"
        />
      </div>
    </div>
  </Card>
</template>
