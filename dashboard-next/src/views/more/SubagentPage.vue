<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { subagentApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { Alert, Button, Card, Chip, Switch } from '@/ui';
import PageHead from '../moho/components/PageHead.vue';
import { errorMessage } from '../moho/shared';
import AgentConfigManager from './AgentConfigManager.vue';
import '../moho/page.css';

// Subagent config surface. Honest degraded: switches and the agents list
// persist and sync to Agent config records, but moa has no sub-agent
// executor consuming them; save responses carry degraded/applied markers.
const { t } = useI18n();
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const notice = ref('');
const tools = ref<Array<Record<string, any>>>([]);
const form = reactive({
  main_enable: true,
  enable: false,
  remove_main_duplicate_tools: false,
  agents: [] as Array<Record<string, any>>,
});

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [config, available] = await Promise.all([
      subagentApi.getConfig(),
      subagentApi.availableTools(),
    ]);
    const data = config.data.data;
    form.main_enable = data.main_enable !== false;
    form.enable = data.enable === true;
    form.remove_main_duplicate_tools =
      data.remove_main_duplicate_tools === true;
    form.agents = Array.isArray(data.agents) ? data.agents : [];
    tools.value = available.data.data.tools ?? [];
  } catch (e) {
    error.value = errorMessage(e, t('more.subagents.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function save() {
  saving.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await subagentApi.putConfig({
      main_enable: form.main_enable,
      enable: form.enable,
      remove_main_duplicate_tools: form.remove_main_duplicate_tools,
      agents: form.agents,
    });
    const data = res.data.data;
    form.agents = Array.isArray(data.agents) ? data.agents : form.agents;
    notice.value = data.degraded
      ? t('more.subagents.saveDegraded', {
          reason: data.degraded_reason || t('more.subagents.degradedDefault'),
        })
      : t('more.subagents.saved');
  } catch (e) {
    error.value = errorMessage(e, t('more.subagents.saveFailed'));
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="p7-page">
    <PageHead :title="t('more.subagents.title')">
      <template #extra>
        <Chip>{{ t('more.subagents.storedNotRunning') }}</Chip>
      </template>
    </PageHead>
    <Card>
      <div class="p7-stack">
        <p class="p7-subtitle">{{ t('more.subagents.intro') }}</p>
        <Alert v-if="error" variant="error">{{ error }}</Alert>
        <Alert v-if="notice" variant="success">{{ notice }}</Alert>
        <div class="p7-row">
          <Switch v-model="form.main_enable" :label="t('more.subagents.mainEnable')" />
          <Switch v-model="form.enable" :label="t('more.subagents.enable')" />
          <Switch
            v-model="form.remove_main_duplicate_tools"
            :label="t('more.subagents.removeDuplicate')"
          />
        </div>
        <div class="p7-row">
          <Button variant="tonal" :loading="saving" @click="save">
            {{ t('more.subagents.saveConfig') }}
          </Button>
          <Button variant="text" icon="refresh" :loading="loading" @click="load">
            {{ t('common.refresh') }}
          </Button>
          <span class="p7-muted">
            {{
              t('more.subagents.counts', {
                agents: form.agents.length,
                tools: tools.length,
              })
            }}
          </span>
        </div>
        <details v-if="tools.length" class="p7-details">
          <summary>{{ t('more.subagents.availableTools') }}</summary>
          <div class="p7-details-body">
            <div
              v-for="tool in tools"
              :key="String(tool.id)"
              class="p7-list-row"
            >
              <div class="p7-grow">
                <div>{{ String(tool.name || tool.id) }}</div>
                <div class="p7-small p7-muted">{{ String(tool.description || '') }}</div>
              </div>
              <Chip>{{ tool.origin }}</Chip>
              <Chip :selected="Boolean(tool.enabled)">
                {{ tool.enabled ? 'enabled' : 'disabled' }}
              </Chip>
            </div>
          </div>
        </details>
      </div>
    </Card>
    <AgentConfigManager />
  </div>
</template>
