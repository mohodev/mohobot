<script setup lang="ts">
import { ref, watch } from 'vue';
import { Button, Dialog, EmptyState, Icon, IconButton, Progress, TextField } from '@/ui';
import { pluginApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { parseMarketResponse } from '../extensionLogic.mjs';
import { envelopeData, envelopeMessage, errorMessage } from '../shared';

// Registry plugin sources: the backend currently reports this surface as
// degraded (no market/index exists for a source to feed), so the list is
// empty and writes are refused with the backend's own explanation. The
// dialog shows that honestly instead of faking stored sources; the
// selected source preference is kept for update checks if a registry
// ever lands.
const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();

const { t } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();

interface SourceRow {
  name: string;
  url: string;
}

const loading = ref(false);
const busy = ref(false);
const sources = ref<SourceRow[]>([]);
const backendMessage = ref('');
const selected = ref('');
const formName = ref('');
const formUrl = ref('');
const formError = ref('');

function normalizeSources(data: any): SourceRow[] {
  const rows = Array.isArray(data) ? data : Array.isArray(data?.sources) ? data.sources : [];
  return rows
    .map((row: any) => ({
      name: String(row?.name || row?.url || row?.registry_url || ''),
      url: String(row?.url || row?.registry_url || ''),
    }))
    .filter((row: SourceRow) => row.url);
}

async function load() {
  loading.value = true;
  try {
    const res = await pluginApi.sources();
    sources.value = normalizeSources(envelopeData(res));
    backendMessage.value = envelopeMessage(res);
    try {
      selected.value = localStorage.getItem('selectedPluginSource') || '';
    } catch {
      selected.value = '';
    }
  } catch (err) {
    backendMessage.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      formName.value = '';
      formUrl.value = '';
      formError.value = '';
      void load();
    }
  },
);

function selectSource(url: string) {
  selected.value = url;
  try {
    if (url) localStorage.setItem('selectedPluginSource', url);
    else localStorage.removeItem('selectedPluginSource');
  } catch {
    // preference only
  }
}

async function addSource() {
  const url = formUrl.value.trim();
  if (!url || busy.value) return;
  formError.value = '';
  if (sources.value.some((source) => source.url === url)) {
    formError.value = t('extension.market.sourceExists');
    return;
  }
  busy.value = true;
  try {
    // Validate/resolve against the registry endpoint first.
    const marketRes = await pluginApi.market({
      custom_registry: url,
      force_refresh: true,
      page: 1,
      page_size: 1,
    });
    const parsed = parseMarketResponse(marketRes.data);
    const metaName = (envelopeData<any>(marketRes) as any)?.$meta?.name;
    const name = formName.value.trim() || metaName || url;
    void parsed;
    const next = [...sources.value, { name, url }];
    await pluginApi.replaceSources(
      next.map((source) => ({ name: source.name, url: source.url })),
    );
    toast.success(t('extension.market.sourceResolved'));
    formName.value = '';
    formUrl.value = '';
    await load();
  } catch (err) {
    formError.value = errorMessage(err);
  } finally {
    busy.value = false;
  }
}

async function removeSource(source: SourceRow) {
  const ok = await confirm.confirm({
    title: t('extension.market.sourceRemoveTitle'),
    message: t('extension.market.sourceRemoveBody', { name: source.name }),
    danger: true,
  });
  if (!ok) return;
  busy.value = true;
  try {
    const next = sources.value.filter((item) => item.url !== source.url);
    await pluginApi.replaceSources(
      next.map((item) => ({ name: item.name, url: item.url })),
    );
    if (selected.value === source.url) selectSource('');
    await load();
  } catch (err) {
    toast.error(t('extension.market.sourceResolveFailed'), errorMessage(err));
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog
    :model-value="modelValue"
    :title="t('extension.market.sourcesTitle')"
    :width="600"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="sources-body">
      <p class="hint">{{ t('extension.market.sourcesHint') }}</p>
      <p v-if="backendMessage" class="backend-note">
        <Icon name="info" :size="18" />
        <span>{{ t('extension.market.backendMessage', { message: backendMessage }) }}</span>
      </p>
      <div v-if="loading" class="state"><Progress variant="circular" /></div>
      <template v-else>
        <EmptyState
          v-if="!sources.length"
          icon="globe"
          :title="t('extension.market.sourceEmpty')"
        />
        <div v-for="source in sources" :key="source.url" class="source-row">
          <button
            class="source-main"
            type="button"
            @click="selectSource(source.url)"
          >
            <span class="source-name">
              {{ source.name }}
              <span v-if="selected === source.url" class="source-selected">
                · {{ t('extension.market.sourceSelected') }}
              </span>
            </span>
            <span class="source-url">{{ source.url }}</span>
          </button>
          <IconButton
            icon="trash"
            :label="t('extension.actions.delete')"
            :disabled="busy"
            @click="removeSource(source)"
          />
        </div>
        <div class="add-form">
          <TextField v-model="formName" :label="t('extension.market.sourceName')" />
          <TextField
            v-model="formUrl"
            :label="t('extension.market.sourceUrl')"
            :error="formError"
            placeholder="https://…"
            icon="link"
            @enter="addSource"
          />
          <Button variant="tonal" icon="plus" :loading="busy" @click="addSource">
            {{ t('extension.market.sourceAdd') }}
          </Button>
        </div>
      </template>
    </div>
    <template #actions>
      <Button variant="text" @click="emit('update:modelValue', false)">
        {{ t('extension.actions.close') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.sources-body {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-4);
}
.hint {
  margin: 0;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.backend-note {
  display: flex;
  gap: var(--moa-space-2);
  margin: 0;
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  font-size: var(--moa-type-body-small);
  overflow-wrap: anywhere;
}
.state {
  display: flex;
  justify-content: center;
  padding: var(--moa-space-6) 0;
}
.source-row {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
}
.source-main {
  flex: 1;
  min-width: 0;
  min-height: var(--moa-touch-target);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: var(--moa-space-3) var(--moa-space-4);
  border: none;
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-low);
  color: var(--moa-color-on-surface);
  cursor: pointer;
  text-align: left;
  font: inherit;
}
.source-selected {
  color: var(--moa-color-primary);
  font-size: var(--moa-type-body-small);
}
.source-url {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
  overflow-wrap: anywhere;
}
.add-form {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-3);
  align-items: flex-start;
}
.add-form > * {
  width: 100%;
}
.add-form > button {
  width: auto;
}
@media (max-width: 599px) {
  .source-row { flex-wrap: wrap; }
}
</style>
