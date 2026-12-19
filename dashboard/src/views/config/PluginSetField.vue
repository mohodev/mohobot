<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { pluginApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { Alert, Checkbox, Chip, Progress, SearchInput, Switch } from '@/ui';
import { pageErrorMessage } from '@/utils/p3Pages.mjs';

// 插件集选择：值是插件名数组，['*'] = 全部。selectionOnly 时无「全部」
// 开关（disabled_plugins 语义）。只列已启用插件（activated）。
const props = withDefaults(
  defineProps<{
    modelValue?: string[];
    selectionOnly?: boolean;
    searchKeyword?: string;
  }>(),
  { modelValue: () => [] },
);
const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>();
const { t } = useI18n();

interface PluginRow {
  name: string;
  displayName: string;
  reserved: boolean;
}

const loading = ref(false);
const error = ref('');
const plugins = ref<PluginRow[]>([]);
const localSearch = ref('');

const isAll = computed(
  () => props.modelValue.length === 1 && props.modelValue[0] === '*',
);
const visiblePlugins = computed(() => {
  const q = (props.searchKeyword || localSearch.value).trim().toLowerCase();
  return plugins.value.filter(
    (plugin) =>
      !q ||
      plugin.name.toLowerCase().includes(q) ||
      plugin.displayName.toLowerCase().includes(q),
  );
});

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await pluginApi.list();
    const rows = (res.data?.data ?? []) as Array<Record<string, unknown>>;
    plugins.value = rows
      .filter((plugin) => plugin.activated)
      .map((plugin) => ({
        name: String(plugin.name ?? ''),
        displayName: String(plugin.display_name ?? plugin.name ?? ''),
        reserved: Boolean(plugin.reserved),
      }))
      .filter((plugin) => plugin.name)
      .sort((a, b) => {
        if (a.reserved !== b.reserved) return a.reserved ? -1 : 1;
        return a.displayName.localeCompare(b.displayName);
      });
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.schema.optionsFailed', { error: '' }));
    plugins.value = [];
  } finally {
    loading.value = false;
  }
}
onMounted(load);

function isChecked(name: string): boolean {
  return isAll.value || props.modelValue.includes(name);
}

function togglePlugin(name: string, next: boolean) {
  const selected = new Set(
    isAll.value ? plugins.value.map((plugin) => plugin.name) : props.modelValue,
  );
  if (next) selected.add(name);
  else selected.delete(name);
  const ordered = plugins.value
    .map((plugin) => plugin.name)
    .filter((pluginName) => selected.has(pluginName));
  // 手选全集归一为 ['*']（与后端/旧选择器语义一致）；selectionOnly 不归一。
  if (!props.selectionOnly && ordered.length === plugins.value.length && ordered.length > 0) {
    emit('update:modelValue', ['*']);
  } else {
    emit('update:modelValue', ordered);
  }
}

function toggleAll(next: boolean) {
  emit('update:modelValue', next ? ['*'] : []);
}
</script>

<template>
  <div class="plugin-set">
    <div class="plugin-set-head">
      <Switch
        v-if="!selectionOnly"
        :model-value="isAll"
        :label="t('config.schema.allPlugins')"
        @update:model-value="toggleAll"
      />
      <Chip variant="assist">
        {{ isAll ? t('config.schema.allPlugins') : t('config.schema.selectedCount', { count: modelValue.length }) }}
      </Chip>
      <SearchInput
        v-if="!searchKeyword"
        v-model="localSearch"
        class="plugin-set-search"
        :placeholder="t('config.schema.pluginSearch')"
      />
    </div>
    <Progress v-if="loading" />
    <Alert v-else-if="error" kind="error">{{ error }}</Alert>
    <p v-else-if="!visiblePlugins.length" class="p3-muted">{{ t('config.schema.noPlugins') }}</p>
    <div v-else class="plugin-set-list">
      <Checkbox
        v-for="plugin in visiblePlugins"
        :key="plugin.name"
        :model-value="isChecked(plugin.name)"
        :label="plugin.displayName === plugin.name ? plugin.name : `${plugin.displayName} (${plugin.name})`"
        @update:model-value="togglePlugin(plugin.name, $event)"
      />
    </div>
  </div>
</template>

<style scoped src="../shared/page.css"></style>
<style scoped>
.plugin-set { display: flex; flex-direction: column; gap: var(--moa-space-3); }
.plugin-set-head { display: flex; align-items: center; gap: var(--moa-space-3); flex-wrap: wrap; }
.plugin-set-search { margin-inline-start: auto; width: 220px; max-width: 100%; }
.plugin-set-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(240px, 100%), 1fr));
  gap: var(--moa-space-2) var(--moa-space-4);
  max-height: 360px;
  overflow-y: auto;
  padding: var(--moa-space-3);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-high);
}
@media (max-width: 599px) {
  .plugin-set-search { margin-inline-start: 0; width: 100%; }
  .plugin-set-list { grid-template-columns: 1fr; }
}
</style>
