<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  agentConfigApi,
  type AgentConfig,
  type AgentConfigInput,
  type AgentRuntimeInfo,
} from '@/api/v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import {
  Alert,
  Button,
  Card,
  Chip,
  Dialog,
  EmptyState,
  IconButton,
  Menu,
  Progress,
  Select,
  Switch,
  TextField,
} from '@/ui';
import { errorMessage } from '../moho/shared';
import NativeAgentConfigForm from './NativeAgentConfigForm.vue';
import '../moho/page.css';

// Agent config records CRUD. Runtimes come from /agent-runtimes; a config
// whose runtime is not registered is shown honestly as unusable, and with
// no executor nothing here actually runs.
const emit = defineEmits<{ changed: [] }>();
const { t } = useI18n();
const toast = useToastStore();
const agents = ref<AgentConfig[]>([]);
const runtimes = ref<AgentRuntimeInfo[]>([]);
const loading = ref(false);
const saving = ref(false);
const busyId = ref('');
const loadError = ref('');
const saveError = ref('');
const dialog = ref(false);
const editingId = ref('');
const pendingDelete = ref<AgentConfig | null>(null);
const rawConfig = ref('{}');
const nameError = ref('');
const jsonError = ref('');
const draft = ref<AgentConfigInput>({
  name: '',
  description: '',
  enabled: true,
  runtime: 'astrbot',
  config: {},
});

const runtimeOptions = computed(() =>
  [...new Set([...runtimes.value.map((item) => item.runtime), draft.value.runtime])].map(
    (runtime) => ({ label: runtime, value: runtime }),
  ),
);
const runtimeAvailable = (runtime: string) =>
  runtimes.value.some((item) => item.runtime === runtime);
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const summary = (agent: AgentConfig) =>
  agent.runtime === 'astrbot'
    ? [
        agent.config.persona?.persona_id || t('more.subagents.followPersona'),
        agent.config.model?.provider_id || t('more.subagents.followProvider'),
      ].join(' · ')
    : t('more.subagents.externalRuntime');

function failText(error: unknown): string {
  const payload = (error as { response?: { data?: any } })?.response?.data;
  const references = payload?.data?.references;
  return `${payload?.message || errorMessage(error, t('more.subagents.loadAgentsFailed'))}${
    references?.length
      ? `: ${references.map((item: any) => item.name || item.id).join(', ')}`
      : ''
  }`;
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    const [configs, registered] = await Promise.all([
      agentConfigApi.list(),
      agentConfigApi.runtimes(),
    ]);
    agents.value = configs.data.data;
    runtimes.value = registered.data.data;
  } catch (error) {
    loadError.value = failText(error);
  } finally {
    loading.value = false;
  }
}

function openEditor(agent?: AgentConfig) {
  editingId.value = agent?.config_id || '';
  const runtime = agent?.runtime || runtimes.value[0]?.runtime || 'astrbot';
  draft.value = agent
    ? clone({
        name: agent.name,
        description: agent.description,
        enabled: agent.enabled,
        runtime,
        config: agent.config,
      })
    : {
        name: '',
        description: '',
        enabled: true,
        runtime,
        config: clone(
          runtimes.value.find((item) => item.runtime === runtime)?.config || {},
        ),
      };
  rawConfig.value = JSON.stringify(draft.value.config, null, 2);
  saveError.value = '';
  nameError.value = '';
  jsonError.value = '';
  dialog.value = true;
}

function changeRuntime(runtime: string) {
  if (runtime === draft.value.runtime) return;
  draft.value.runtime = runtime;
  draft.value.config = clone(
    runtimes.value.find((item) => item.runtime === runtime)?.config || {},
  );
  rawConfig.value = JSON.stringify(draft.value.config, null, 2);
}

function validate(): boolean {
  nameError.value = draft.value.name.trim() ? '' : t('more.subagents.nameRequired');
  jsonError.value = '';
  if (draft.value.runtime !== 'astrbot') {
    try {
      const parsed = JSON.parse(rawConfig.value) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        jsonError.value = t('more.subagents.jsonObject');
      }
    } catch {
      jsonError.value = t('more.subagents.jsonObject');
    }
  }
  return !nameError.value && !jsonError.value;
}

async function save() {
  if (!validate()) return;
  saving.value = true;
  saveError.value = '';
  try {
    if (draft.value.runtime === 'astrbot') {
      draft.value.config = {
        persona: { persona_id: draft.value.config.persona?.persona_id || '' },
        model: { provider_id: draft.value.config.model?.provider_id || '' },
      };
    } else {
      draft.value.config = JSON.parse(rawConfig.value) as Record<string, any>;
    }
    const response = editingId.value
      ? await agentConfigApi.update(editingId.value, draft.value)
      : await agentConfigApi.create(draft.value);
    const item = response.data.data;
    agents.value = editingId.value
      ? agents.value.map((agent) => (agent.config_id === item.config_id ? item : agent))
      : [...agents.value, item];
    dialog.value = false;
    emit('changed');
  } catch (error) {
    saveError.value = failText(error);
  } finally {
    saving.value = false;
  }
}

async function setEnabled(agent: AgentConfig, enabled: boolean) {
  busyId.value = agent.config_id;
  try {
    const { config_id, ...body } = agent;
    const response = await agentConfigApi.update(config_id, { ...body, enabled });
    agents.value = agents.value.map((item) =>
      item.config_id === config_id ? response.data.data : item,
    );
    emit('changed');
  } catch (error) {
    toast.error(failText(error));
  } finally {
    busyId.value = '';
  }
}

async function remove() {
  if (!pendingDelete.value) return;
  saving.value = true;
  try {
    const id = pendingDelete.value.config_id;
    await agentConfigApi.delete(id);
    agents.value = agents.value.filter((item) => item.config_id !== id);
    emit('changed');
  } catch (error) {
    toast.error(failText(error));
  } finally {
    saving.value = false;
    pendingDelete.value = null;
  }
}

onMounted(load);
</script>

<template>
  <Card>
    <template #header>
      <div>
        <div>{{ t('more.subagents.managerTitle') }}</div>
        <div class="p7-small p7-muted">{{ t('more.subagents.managerSubtitle') }}</div>
      </div>
      <span class="p7-spacer" />
      <Button variant="text" icon="refresh" :loading="loading" @click="load">
        {{ t('common.refresh') }}
      </Button>
      <Button variant="tonal" icon="plus" :disabled="!runtimes.length" @click="openEditor()">
        {{ t('more.subagents.create') }}
      </Button>
    </template>
    <Progress v-if="loading" />
    <Alert v-if="loadError" variant="error">{{ loadError }}</Alert>
    <EmptyState
      v-if="!loading && !agents.length"
      icon="bot"
      :title="t('more.subagents.empty')"
    />
    <div v-else class="p7-grid-2">
      <Card
        v-for="agent in agents"
        :key="agent.config_id"
        variant="outlined"
        @click="openEditor(agent)"
      >
        <div class="p7-row">
          <strong class="p7-grow">{{ agent.name }}</strong>
          <Chip :selected="runtimeAvailable(agent.runtime)">{{ agent.runtime }}</Chip>
          <Menu
            :items="[
              { value: 'edit', label: t('common.edit'), icon: 'pencil' },
              { value: 'remove', label: t('common.delete'), icon: 'trash', danger: true },
            ]"
            align="end"
            @select="(v: string) => (v === 'edit' ? openEditor(agent) : (pendingDelete = agent))"
          >
            <template #activator="{ toggle }">
              <IconButton
                icon="moreVertical"
                :label="t('more.subagents.moreActions')"
                @click.stop="toggle"
              />
            </template>
          </Menu>
        </div>
        <p class="p7-muted" style="margin: var(--moa-space-2) 0">
          {{ agent.description || t('more.subagents.noDescription') }}
        </p>
        <div class="p7-small p7-muted">{{ summary(agent) }}</div>
        <div v-if="!runtimeAvailable(agent.runtime)" class="p7-small p7-tone-warning">
          {{ t('more.subagents.runtimeUnavailable') }}
        </div>
        <div class="p7-row" style="margin-top: var(--moa-space-3)" @click.stop>
          <Switch
            :model-value="agent.enabled"
            :disabled="Boolean(busyId) || !runtimeAvailable(agent.runtime)"
            :label="t('more.subagents.switchLabel')"
            @update:model-value="(v: boolean) => setEnabled(agent, v)"
          />
        </div>
      </Card>
    </div>

    <Dialog
      v-model="dialog"
      :title="t(editingId ? 'common.edit' : 'more.subagents.create')"
      :width="640"
      :persistent="saving"
    >
      <div class="p7-stack">
        <TextField
          v-model="draft.name"
          :label="t('more.subagents.name')"
          :error="nameError"
        />
        <TextField
          v-model="draft.description"
          :label="t('more.subagents.description')"
          :hint="t('more.subagents.descriptionHint')"
          multiline
          :rows="2"
        />
        <Select
          :model-value="draft.runtime"
          :options="runtimeOptions"
          :label="t('more.subagents.runtime')"
          @update:model-value="changeRuntime"
        />
        <Alert v-if="!runtimeAvailable(draft.runtime)" variant="warning">
          {{ t('more.subagents.runtimeUnavailable') }}
        </Alert>
        <NativeAgentConfigForm
          v-if="draft.runtime === 'astrbot'"
          v-model="draft.config"
        />
        <TextField
          v-else
          v-model="rawConfig"
          :label="t('more.subagents.runtimeConfig')"
          :error="jsonError"
          multiline
          :rows="12"
        />
        <Alert v-if="saveError" variant="error">{{ saveError }}</Alert>
      </div>
      <template #actions>
        <Button variant="text" :disabled="saving" @click="dialog = false">
          {{ t('common.cancel') }}
        </Button>
        <Button
          variant="tonal"
          :loading="saving"
          :disabled="!runtimeAvailable(draft.runtime)"
          @click="save"
        >
          {{ t('common.save') }}
        </Button>
      </template>
    </Dialog>

    <Dialog
      :model-value="Boolean(pendingDelete)"
      :title="t('common.delete')"
      :width="480"
      :persistent="saving"
      @update:model-value="(v: boolean) => { if (!v) pendingDelete = null; }"
    >
      {{ t('more.subagents.deleteConfirm', { name: pendingDelete?.name || '' }) }}
      <template #actions>
        <Button variant="text" :disabled="saving" @click="pendingDelete = null">
          {{ t('common.cancel') }}
        </Button>
        <Button variant="danger" :loading="saving" @click="remove">
          {{ t('common.delete') }}
        </Button>
      </template>
    </Dialog>
  </Card>
</template>
