<template>
  <v-card class="mb-4">
    <v-card-title class="d-flex align-center">
      Operator / ACP / MCP / 扩展
      <v-spacer />
      <v-btn variant="tonal" :loading="busy === 'load'" @click="load">刷新</v-btn>
    </v-card-title>
    <v-card-text>
      <v-alert v-if="error" type="error" variant="tonal" class="mb-3">{{ error }}</v-alert>
      <v-alert v-if="notice" type="success" variant="tonal" class="mb-3">{{ notice }}</v-alert>
      <p class="text-body-2 text-medium-emphasis mb-3">
        Operator 工具与 ACP 共用同一注册表；ACP 是编辑器拉起的 stdio 子进程（<code>npm run acp</code>，
        <code>ACP_OPERATOR_TOOLS=0</code> 可关工具），WebUI 无法代启，这里只展示工具清单与审计入口
        （审计在「数据与日志 → 会话」）。MCP 服务器配置在「插件 → MCP」，这里是 Moho 策略/审计/直调。
      </p>

      <v-expansion-panels variant="accordion" class="mb-3">
        <v-expansion-panel :title="`Operator 工具（${operatorTools.length}）`">
          <v-expansion-panel-text>
            <v-data-table :headers="toolHeaders" :items="operatorTools" density="compact" :items-per-page="15">
              <template #item.risk="{ item }"><v-chip size="small" variant="tonal">{{ item.risk }}</v-chip></template>
              <template #no-data><p class="text-medium-emphasis py-4">未加载（点刷新；需 audit 权限）。</p></template>
            </v-data-table>
          </v-expansion-panel-text>
        </v-expansion-panel>
        <v-expansion-panel :title="`Admin 动作清单（${actions.length}）`">
          <v-expansion-panel-text>
            <v-data-table :headers="actionHeaders" :items="actions" density="compact" :items-per-page="15">
              <template #item.confirmation="{ item }">{{ item.confirmation ? '需确认' : '—' }}</template>
              <template #no-data><p class="text-medium-emphasis py-4">未加载。</p></template>
            </v-data-table>
          </v-expansion-panel-text>
        </v-expansion-panel>
        <v-expansion-panel :title="`MCP 默认策略（${mcpRules.length} 条）/ 审计（${mcpAuditRows.length}）`">
          <v-expansion-panel-text>
            <pre class="result-box">{{ JSON.stringify({ rules: mcpRules, audit: mcpAuditRows }, null, 2) }}</pre>
          </v-expansion-panel-text>
        </v-expansion-panel>
        <v-expansion-panel title="扩展注册表 / Debug 聊天能力">
          <v-expansion-panel-text>
            <pre class="result-box">{{ JSON.stringify({ extensions, debugCapabilities }, null, 2) }}</pre>
          </v-expansion-panel-text>
        </v-expansion-panel>
      </v-expansion-panels>

      <div class="text-subtitle-2 mb-2">MCP 工具直调（受工具级策略校验，需确认）</div>
      <v-row>
        <v-col cols="12" sm="4"><v-text-field v-model="mcpServer" label="服务器" variant="outlined" density="compact" hide-details /></v-col>
        <v-col cols="12" sm="4"><v-text-field v-model="mcpTool" label="工具名" variant="outlined" density="compact" hide-details /></v-col>
        <v-col cols="12" sm="4"><v-text-field v-model="mcpArgs" label="参数 JSON 对象（可选）" variant="outlined" density="compact" hide-details /></v-col>
      </v-row>
      <v-btn class="mt-3" color="primary" variant="tonal" :loading="busy === 'mcp'" @click="callMcp">调用</v-btn>
      <pre v-if="result" class="result-box mt-3">{{ result }}</pre>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { pageErrorMessage } from '@/utils/mohoPages.mjs';

const busy = ref('');
const error = ref('');
const notice = ref('');
const result = ref('');
const operatorTools = ref<Record<string, unknown>[]>([]);
const actions = ref<Record<string, unknown>[]>([]);
const mcpRules = ref<unknown[]>([]);
const mcpAuditRows = ref<unknown[]>([]);
const extensions = ref<unknown>(null);
const debugCapabilities = ref<unknown>(null);
const mcpServer = ref('');
const mcpTool = ref('');
const mcpArgs = ref('');
const toolHeaders = [
  { title: '工具', key: 'name' }, { title: '风险', key: 'risk' },
  { title: '用法', key: 'usage', sortable: false }, { title: '说明', key: 'description', sortable: false },
];
const actionHeaders = [
  { title: '动作', key: 'id' }, { title: '标题', key: 'title' },
  { title: '风险', key: 'risk' }, { title: '确认', key: 'confirmation' },
  { title: '说明', key: 'description', sortable: false },
];

async function load() {
  busy.value = 'load'; error.value = '';
  const [tools, acts, policy, audit, ext, debug] = await Promise.allSettled([
    mohoV1.operatorTools(), mohoV1.adminActions(), mohoV1.mcpPolicy(),
    mohoV1.mcpAudit(), mohoV1.extensionsList(), mohoV1.debugChatCapabilities(),
  ]);
  const failures: string[] = [];
  const pick = (r: PromiseSettledResult<{ data?: Record<string, unknown> }>, label: string) => {
    if (r.status === 'fulfilled') return r.value.data ?? {};
    failures.push(`${label}：${pageErrorMessage(r.reason, '读取失败')}`);
    return {};
  };
  operatorTools.value = (pick(tools, 'operator 工具').tools as Record<string, unknown>[]) ?? [];
  actions.value = (pick(acts, 'admin 动作').actions as Record<string, unknown>[]) ?? [];
  mcpRules.value = (pick(policy, 'MCP 策略').rules as unknown[]) ?? [];
  mcpAuditRows.value = (pick(audit, 'MCP 审计').entries as unknown[]) ?? [];
  extensions.value = pick(ext, '扩展').extensions ?? null;
  debugCapabilities.value = pick(debug, 'debug 能力').capabilities ?? null;
  if (failures.length) error.value = failures.join('；');
  busy.value = '';
}

async function callMcp() {
  if (!mcpServer.value.trim() || !mcpTool.value.trim()) { error.value = '请填写 MCP 服务器与工具名。'; return; }
  let args: Record<string, unknown> | undefined;
  if (mcpArgs.value.trim()) {
    try {
      const parsed = JSON.parse(mcpArgs.value) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
      args = parsed as Record<string, unknown>;
    } catch { error.value = '参数须是 JSON 对象。'; return; }
  }
  const body: Record<string, unknown> = { server: mcpServer.value.trim(), tool: mcpTool.value.trim() };
  if (args) body.arguments = args;
  busy.value = 'mcp'; error.value = '';
  try {
    const res = await confirmed(`调用 MCP 工具 ${body.server}/${body.tool}`, 'POST', '/api/v1/moho/mcp/call', body,
      (h) => mohoV1.mcpCall({ body, headers: h }));
    result.value = JSON.stringify(res.data?.result ?? res.data, null, 2);
    notice.value = 'MCP 调用完成。';
  } catch (e) {
    if (!(e instanceof Error && e.message === '操作已取消')) error.value = pageErrorMessage(e, 'MCP 调用失败');
  } finally { busy.value = ''; }
}

onMounted(load);
</script>

<style scoped>
.result-box { max-height: 320px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
</style>
