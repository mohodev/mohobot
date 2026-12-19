<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import {
  agentConfigApi,
  conversationApi,
  knowledgeApi,
  personaApi,
  providerApi,
  sessionApi,
} from '@/api/v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { Alert, Button, Checkbox, Chip, Progress, Select, TextField } from '@/ui';
import { getPathValue, pageErrorMessage } from '@/utils/p3Pages.mjs';
import PluginSetField from './PluginSetField.vue';
import T2iTemplateDialog from './T2iTemplateDialog.vue';

// schema _special 专用选择器：provider（对话/STT/TTS/多选/池）、人格、
// 知识库、插件集、agent 配置、UMO、发送者、T2I 模板、本地权限矩阵、
// embedding 维度探测。选项加载失败时保留手填 ID 入口，不锁死表单。
const props = withDefaults(
  defineProps<{
    special: string;
    modelValue?: unknown;
    meta?: Record<string, unknown>;
    configRoot?: Record<string, unknown>;
    siblings?: Record<string, unknown>;
  }>(),
  { meta: () => ({}) },
);
const emit = defineEmits<{ 'update:modelValue': [value: unknown] }>();
const { t } = useI18n();
const toast = useToastStore();

interface Option {
  value: string;
  label: string;
}

const loading = ref(false);
const error = ref('');
const options = ref<Option[]>([]);
const manualId = ref('');
const t2iOpen = ref(false);
const dimLoading = ref(false);

const PROVIDER_TYPE_BY_SPECIAL: Record<string, string> = {
  select_provider: 'chat_completion',
  select_providers: 'chat_completion',
  provider_pool: 'chat_completion',
  select_provider_stt: 'speech_to_text',
  select_provider_tts: 'text_to_speech',
};
const MULTI_SPECIALS = new Set([
  'select_providers',
  'provider_pool',
  'select_knowledgebase',
  'select_agent_configs',
  'persona_pool',
]);

const isMulti = computed(
  () => MULTI_SPECIALS.has(props.special) || props.meta?.type === 'list',
);
const selectedList = computed<string[]>(() =>
  Array.isArray(props.modelValue) ? props.modelValue.map(String) : [],
);
const selectedSingle = computed(() =>
  typeof props.modelValue === 'string' ? props.modelValue : '',
);
const selectOptions = computed(() => [
  { value: '', label: t('config.schema.selectNone') },
  ...options.value,
  ...(selectedSingle.value && !options.value.some((o) => o.value === selectedSingle.value)
    ? [{ value: selectedSingle.value, label: selectedSingle.value }]
    : []),
]);

async function loadOptions() {
  const special = props.special;
  if (
    [
      'select_plugin_set',
      't2i_template',
      'get_embedding_dim',
      'local_permission_matrix',
      'agent_runtime',
    ].includes(special)
  ) {
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    if (PROVIDER_TYPE_BY_SPECIAL[special]) {
      const res = await providerApi.listByProviderType(PROVIDER_TYPE_BY_SPECIAL[special]);
      options.value = (res.data?.data ?? []).map((row: Record<string, unknown>) => ({
        value: String(row.id ?? ''),
        label: row.model ? `${row.id}（${row.model}）` : String(row.id ?? ''),
      })).filter((option: Option) => option.value);
    } else if (special === 'select_persona' || special === 'persona_pool') {
      // 不传 folder_id = 全部人格（含各文件夹），选择器不做文件夹导航。
      const res = await personaApi.list();
      const rows = (res.data?.data ?? []) as Array<Record<string, unknown>>;
      options.value = rows.map((row) => ({
        value: String(row.persona_id ?? ''),
        label: String(row.name ?? row.persona_id ?? ''),
      })).filter((option) => option.value);
    } else if (special === 'select_knowledgebase') {
      const res = await knowledgeApi.list({ page: 1, page_size: 100 });
      const rows = (res.data?.data?.items ?? []) as Array<Record<string, unknown>>;
      options.value = rows.map((row) => ({
        value: String(row.kb_name ?? row.kb_id ?? ''),
        label: String(row.kb_name ?? row.kb_id ?? ''),
      })).filter((option) => option.value);
    } else if (special === 'select_agent_configs') {
      const res = await agentConfigApi.list();
      const rows = (res.data?.data ?? []) as Array<Record<string, unknown>>;
      options.value = rows.map((row) => ({
        value: String(row.config_id ?? ''),
        label: String(row.name ?? row.config_id ?? ''),
      })).filter((option) => option.value);
    } else if (special === 'umo') {
      const res = await sessionApi.activeUmos();
      const rows = (res.data?.data?.umos ?? res.data?.data ?? []) as Array<unknown>;
      options.value = rows.map((row) => {
        const umo =
          typeof row === 'string' ? row : String((row as { umo?: string })?.umo ?? '');
        const name =
          typeof row === 'object' && row
            ? String((row as { display_name?: string }).display_name ?? '')
            : '';
        return { value: umo, label: name ? `${name}（${umo}）` : umo };
      }).filter((option) => option.value);
      if (!options.value.length) {
        const filterRes = await conversationApi.filterOptions();
        options.value = (filterRes.data?.data?.bots ?? []).map((bot) => ({
          value: `${bot.id}:*:*`,
          label: `${bot.id}（${bot.type}）`,
        }));
      }
    } else if (special === 'sender_id') {
      const res = await sessionApi.senders({ limit: 100 });
      options.value = (res.data?.data?.senders ?? []).map((sender) => ({
        value: sender.sender_id,
        label: sender.display_name || sender.sender_name || sender.sender_id,
      })).filter((option) => option.value);
    }
  } catch (e) {
    error.value = t('config.schema.optionsFailed', {
      error: pageErrorMessage(e, ''),
    });
    options.value = [];
  } finally {
    loading.value = false;
  }
}
onMounted(loadOptions);

function toggleMulti(value: string, next: boolean) {
  const selected = new Set(selectedList.value);
  if (next) selected.add(value);
  else selected.delete(value);
  emit('update:modelValue', [...selected]);
}

function addManual() {
  const value = manualId.value.trim();
  if (!value) return;
  if (isMulti.value) {
    if (!selectedList.value.includes(value)) {
      emit('update:modelValue', [...selectedList.value, value]);
    }
  } else {
    emit('update:modelValue', value);
  }
  manualId.value = '';
}

function removeSelected(value: string) {
  emit(
    'update:modelValue',
    selectedList.value.filter((item) => item !== value),
  );
}

// 本地 draft：编辑中途的非法 JSON 保留原文，不被受控回写还原；
// 解析成功才 emit。外部值变化（切换配置档等）时同步 draft。
const permissionDraft = ref(JSON.stringify(props.modelValue ?? {}, null, 2));
let lastEmittedJson = JSON.stringify(props.modelValue ?? {});
watch(
  () => props.modelValue,
  (value) => {
    if (JSON.stringify(value ?? {}) !== lastEmittedJson) {
      permissionDraft.value = JSON.stringify(value ?? {}, null, 2);
      lastEmittedJson = JSON.stringify(value ?? {});
    }
  },
);
function onPermissionInput(text: string) {
  permissionDraft.value = text;
  try {
    const parsed = JSON.parse(text);
    lastEmittedJson = JSON.stringify(parsed);
    emit('update:modelValue', parsed);
    error.value = '';
  } catch {
    // 非法 JSON 不回写；draft 保留原文供继续编辑。
  }
}

/** agent_runtime：只有内置运行时可保存，其余诚实警告（后端 409）。 */
const runtimeOptions = computed(() => {
  const raw = Array.isArray(props.meta?.options) ? props.meta.options.map(String) : [];
  const values = [...new Set(['astrbot', ...raw, selectedSingle.value].filter(Boolean))];
  return values.map((value) => ({ value, label: value }));
});
const unsupportedRuntime = computed(
  () =>
    props.special === 'agent_runtime' &&
    selectedSingle.value &&
    selectedSingle.value !== 'astrbot'
      ? selectedSingle.value
      : null,
);

async function detectEmbeddingDim() {
  const providerId = String(
    props.siblings?.id ??
      props.siblings?.provider_id ??
      getPathValue(props.configRoot, 'provider_settings.default_provider_id') ??
      '',
  );
  if (!providerId) {
    error.value = t('config.schema.embeddingDimNeedProvider');
    return;
  }
  dimLoading.value = true;
  error.value = '';
  try {
    const res = await providerApi.embeddingDimension(
      providerId,
      props.siblings as Record<string, unknown> | undefined,
    );
    const dim = res.data?.data?.embedding_dimensions;
    if (res.data?.status !== 'error' && typeof dim === 'number' && dim > 0) {
      emit('update:modelValue', dim);
      toast.success(t('config.schema.embeddingDimDone', { dim }));
    } else {
      error.value = res.data?.message || t('providers.embeddingDimFailed');
    }
  } catch (e) {
    error.value = pageErrorMessage(e, t('providers.embeddingDimFailed'));
  } finally {
    dimLoading.value = false;
  }
}
</script>

<template>
  <div class="special-field">
    <Alert v-if="error" kind="warning" closable :close-label="t('common.close')" @close="error = ''">
      {{ error }}
    </Alert>

    <PluginSetField
      v-if="special === 'select_plugin_set'"
      :model-value="selectedList"
      :selection-only="Boolean(meta?.selection_only)"
      @update:model-value="emit('update:modelValue', $event)"
    />

    <template v-else-if="special === 't2i_template'">
      <Button variant="tonal" icon="file" @click="t2iOpen = true">
        {{ t('config.schema.t2iOpen') }}
      </Button>
      <T2iTemplateDialog v-model="t2iOpen" />
    </template>

    <div v-else-if="special === 'get_embedding_dim'" class="special-inline">
      <TextField
        :model-value="String(modelValue ?? '')"
        type="number"
        inputmode="numeric"
        @update:model-value="emit('update:modelValue', Number($event) || 0)"
      />
      <Button variant="tonal" :loading="dimLoading" @click="detectEmbeddingDim">
        {{ t('config.schema.embeddingDimDetect') }}
      </Button>
    </div>

    <template v-else-if="special === 'local_permission_matrix'">
      <p class="special-note">{{ t('config.schema.localPermissionHint') }}</p>
      <TextField
        :model-value="permissionDraft"
        multiline
        :rows="6"
        class="special-code"
        @update:model-value="onPermissionInput"
      />
    </template>

    <template v-else-if="special === 'agent_runtime'">
      <Select
        :model-value="selectedSingle || 'astrbot'"
        :options="runtimeOptions"
        @update:model-value="emit('update:modelValue', $event)"
      />
      <Alert v-if="unsupportedRuntime" kind="warning">
        <p class="special-note">
          {{ t('config.ai.unsupportedRunner', { runtime: unsupportedRuntime }) }}
        </p>
        <Button size="sm" variant="tonal" @click="emit('update:modelValue', 'astrbot')">
          {{ t('config.ai.resetRunner') }}
        </Button>
      </Alert>
    </template>

    <template v-else>
      <Progress v-if="loading" />
      <template v-else-if="isMulti">
        <div v-if="selectedList.length" class="p3-chip-row">
          <Chip
            v-for="value in selectedList"
            :key="value"
            variant="input"
            closable
            @close="removeSelected(value)"
          >
            {{ options.find((o) => o.value === value)?.label || value }}
          </Chip>
        </div>
        <div v-if="options.length" class="special-options">
          <Checkbox
            v-for="option in options"
            :key="option.value"
            :model-value="selectedList.includes(option.value)"
            :label="option.label"
            @update:model-value="toggleMulti(option.value, $event)"
          />
        </div>
      </template>
      <Select
        v-else
        :model-value="selectedSingle"
        :options="selectOptions"
        @update:model-value="emit('update:modelValue', $event)"
      />
      <div class="special-inline">
        <TextField
          v-model="manualId"
          :placeholder="t('config.schema.manualId')"
          @enter="addManual"
        />
        <Button size="sm" variant="outlined" icon="plus" @click="addManual">
          {{ t('config.schema.addItem') }}
        </Button>
      </div>
    </template>
  </div>
</template>

<style scoped src="../shared/page.css"></style>
<style scoped>
.special-field { display: flex; flex-direction: column; gap: var(--moa-space-3); min-width: 0; }
.special-inline { display: flex; gap: var(--moa-space-2); align-items: flex-end; }
.special-inline > :first-child { flex: 1; min-width: 0; }
.special-options {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(220px, 100%), 1fr));
  gap: var(--moa-space-2) var(--moa-space-4);
  max-height: 280px;
  overflow-y: auto;
  padding: var(--moa-space-3);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-high);
}
.special-note { margin: 0; color: var(--moa-color-on-surface-variant); }
.special-code :deep(textarea) {
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
}
@media (max-width: 599px) {
  .special-inline { flex-wrap: wrap; }
  .special-options { grid-template-columns: 1fr; }
}
</style>
