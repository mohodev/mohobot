<template>
  <div>
    <v-container fluid class="pa-4 pa-md-6 pb-0">
      <v-card variant="outlined" class="pa-4">
        <div class="d-flex align-center flex-wrap ga-2">
          <h2 class="text-h6">子代理配置（AstrBot subagents/config）</h2>
          <v-spacer />
          <v-chip size="small" variant="tonal" color="warning">已存未运行：MohoBot 无子 Agent 执行器</v-chip>
        </div>
        <p class="text-body-2 text-medium-emphasis mt-2">
          开关与 agents 列表会落盘并同步到下方 Agent 配置记录，但当前没有执行器消费它们；
          保存响应带 degraded/applied 标记，不会假装生效。可用工具来自真实工具目录。
        </p>
        <v-alert v-if="error" type="error" variant="tonal" class="mt-3">{{ error }}</v-alert>
        <v-alert v-if="notice" type="success" variant="tonal" class="mt-3">{{ notice }}</v-alert>
        <div class="d-flex flex-wrap ga-6 mt-2">
          <v-switch v-model="form.main_enable" label="主 Agent 启用 (main_enable)" color="primary" hide-details inset />
          <v-switch v-model="form.enable" label="子代理启用 (enable)" color="primary" hide-details inset />
          <v-switch
            v-model="form.remove_main_duplicate_tools"
            label="移除主 Agent 重复工具 (remove_main_duplicate_tools)"
            color="primary" hide-details inset
          />
        </div>
        <div class="d-flex align-center flex-wrap ga-2 mt-3">
          <v-btn variant="tonal" color="primary" :loading="saving" @click="save">保存配置</v-btn>
          <v-btn variant="text" :loading="loading" @click="load">刷新</v-btn>
          <span class="text-body-2 text-medium-emphasis">
            agents {{ form.agents.length }} 个 · 可用工具 {{ tools.length }} 个
          </span>
        </div>
        <v-expansion-panels v-if="tools.length" variant="accordion" class="mt-3">
          <v-expansion-panel title="可用工具（available-tools）">
            <v-expansion-panel-text>
              <v-list density="compact">
                <v-list-item v-for="tool in tools" :key="String(tool.id)" :title="String(tool.name || tool.id)" :subtitle="String(tool.description || '')">
                  <template #append>
                    <v-chip size="x-small" variant="tonal">{{ tool.origin }}</v-chip>
                    <v-chip size="x-small" variant="tonal" :color="tool.enabled ? 'success' : 'default'" class="ml-1">
                      {{ tool.enabled ? 'enabled' : 'disabled' }}
                    </v-chip>
                  </template>
                </v-list-item>
              </v-list>
            </v-expansion-panel-text>
          </v-expansion-panel>
        </v-expansion-panels>
      </v-card>
    </v-container>
    <AgentConfigManager />
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { subagentApi } from '@/api/v1';
import AgentConfigManager from '@/components/subagent/AgentConfigManager.vue';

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
    form.remove_main_duplicate_tools = data.remove_main_duplicate_tools === true;
    form.agents = Array.isArray(data.agents) ? data.agents : [];
    tools.value = available.data.data.tools ?? [];
  } catch (e) {
    error.value = e instanceof Error ? e.message : '读取子代理配置失败';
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
      ? `已保存（degraded：${data.degraded_reason || '无执行器消费'}）`
      : '已保存。';
  } catch (e) {
    error.value = e instanceof Error ? e.message : '保存子代理配置失败';
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>
