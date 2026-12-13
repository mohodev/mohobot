<template>
  <v-container fluid class="pa-4">
    <div class="d-flex align-center flex-wrap ga-2 mb-4">
      <h1 class="text-h5">模型提供商</h1>
      <v-spacer />
      <v-text-field
        v-model="search"
        label="搜索"
        variant="outlined"
        density="compact"
        hide-details
        style="max-width: 240px"
        prepend-inner-icon="mdi-magnify"
      />
      <v-menu>
        <template #activator="{ props }">
          <v-btn variant="tonal" v-bind="props" append-icon="mdi-chevron-down">新增模型商</v-btn>
        </template>
        <v-list density="compact" max-height="420">
          <v-list-item title="自定义（OpenAI Compatible）" @click="openSourceDialog()" />
          <v-divider />
          <v-list-item
            v-for="preset in vendorPresets"
            :key="preset.id"
            :title="preset.title"
            :subtitle="preset.apiBase"
            @click="openSourceDialog(undefined, preset)"
          />
        </v-list>
      </v-menu>
      <v-btn variant="tonal" @click="openProviderDialog()">新增模型</v-btn>
      <v-btn variant="tonal" :loading="loading" @click="load">刷新</v-btn>
    </div>

    <v-alert v-if="error" type="error" variant="tonal" class="mb-4" closable @click:close="error = ''">
      {{ error }}
    </v-alert>
    <v-alert v-if="notice" type="success" variant="tonal" class="mb-4" closable @click:close="notice = ''">
      {{ notice }}
    </v-alert>
    <v-alert v-if="warning" type="warning" variant="tonal" class="mb-4" closable @click:close="warning = ''">
      {{ warning }}
    </v-alert>
    <v-alert type="info" variant="tonal" class="mb-4">
      模型商与模型经 /api/v1/providers* 真实落盘（data/config.json，热重载生效；
      非默认模型点「设为默认」后才影响运行时，默认行有「默认」徽标与高亮，
      点「清除默认」回退 bot/env 配置；与聊天抽屉的设默认共用同一端点与状态）。
      <strong>API Key 可直接在表单里填</strong>：后端写入
      <code>&lt;DATA_DIR&gt;/.env.local</code>（权限 0600），config.json 只留
      <code>${ENV_NAME}</code> 占位，页面与 API 只显示掩码；也可继续用
      env 占位（如 <code>${AI_API_KEY}</code>）由进程环境注入（进程环境同名变量优先，保存时会明示）。
      支持范围：OpenAI-compatible 端点（OpenAI/DeepSeek/SiliconFlow/Moonshot/智谱/DashScope
      兼容模式/OpenRouter/Groq/Ollama 等，厂商名会自动适配）；Anthropic/Gemini 需用其
      OpenAI 兼容端点；Bedrock/Vertex/Azure 经典部署等原生协议不支持，保存时会明确拒绝并给出替代路径。
      标为 bot-config 的条目是从机器人配置投影的：可编辑物化为可管理条目，但不可在此删除。
    </v-alert>

    <v-tabs v-model="capabilityTab" class="mb-4">
      <v-tab v-for="tab in capabilityTabs" :key="tab.value" :value="tab.value">
        {{ tab.title }}（{{ tabCount(tab.value) }}）
      </v-tab>
    </v-tabs>

    <v-row class="mb-4">
      <v-col v-for="stat in stats" :key="stat.label" cols="6" md="3">
        <v-card>
          <v-card-text>
            <div class="text-caption text-medium-emphasis">{{ stat.label }}</div>
            <div class="text-h5">{{ stat.value }}</div>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>

    <v-card class="mb-4">
      <v-card-title>模型商（Provider Sources）</v-card-title>
      <v-data-table
        :headers="sourceHeaders"
        :items="filteredSources"
        :loading="loading"
        density="compact"
        :items-per-page="20"
      >
        <template #item.key="{ item }">
          <v-chip v-if="item.keyMasked" size="small" color="success" :title="item.keyEnv ? '${' + item.keyEnv + '}' : ''">{{ item.keyMasked }}</v-chip>
          <v-chip v-else-if="item.keyEnv" size="small" color="success">{{ '${' + item.keyEnv + '}' }}</v-chip>
          <v-chip v-else-if="item.keyConfigured" size="small" color="success">已配置</v-chip>
          <v-chip v-else size="small" color="warning">未配置</v-chip>
        </template>
        <template #item.managedBy="{ item }">
          <v-chip v-if="item.managedBy === 'bot-config'" size="small" color="info">bot-config 投影</v-chip>
          <span v-else class="text-medium-emphasis">config</span>
        </template>
        <template #item.enabled="{ item }">
          <v-switch
            :model-value="item.enabled"
            :loading="busyId === `source:${item.id}`"
            color="success"
            density="compact"
            hide-details
            @update:model-value="toggleSource(item, $event)"
          />
        </template>
        <template #no-data>
          <div class="py-6 text-center text-medium-emphasis">
            当前能力 tab 下暂无模型商，点「新增模型商」从厂商预设或自定义添加。
          </div>
        </template>
        <template #item.actions="{ item }">
          <v-btn size="small" variant="text" @click="openSourceDialog(item)">编辑</v-btn>
          <v-btn size="small" variant="text" color="error" @click="deleteSource(item)">删除</v-btn>
        </template>
      </v-data-table>
    </v-card>

    <v-card>
      <v-card-title>模型（Providers）</v-card-title>
      <v-data-table
        :headers="providerHeaders"
        :items="filteredProviders"
        :loading="loading"
        density="compact"
        :row-props="providerRowProps"
        :items-per-page="20"
      >
        <template #item.id="{ item }">
          {{ item.id }}
          <v-chip v-if="item.isDefault" size="small" color="primary" class="ml-1">默认</v-chip>
          <v-chip v-if="item.managedBy === 'bot-config'" size="small" color="info" class="ml-1">
            bot-config 投影
          </v-chip>
        </template>
        <template #item.key="{ item }">
          <v-chip v-if="item.keyMasked" size="small" color="success" :title="item.keyEnv ? '${' + item.keyEnv + '}' : ''">{{ item.keyMasked }}</v-chip>
          <v-chip v-else-if="item.keyEnv" size="small" color="success">{{ '${' + item.keyEnv + '}' }}</v-chip>
          <v-chip v-else-if="item.keyConfigured" size="small" color="success">已配置</v-chip>
          <v-chip v-else size="small" color="warning">未配置</v-chip>
        </template>
        <template #item.enabled="{ item }">
          <v-switch
            :model-value="item.enabled"
            :loading="busyId === `provider:${item.id}`"
            color="success"
            density="compact"
            hide-details
            @update:model-value="toggleProvider(item, $event)"
          />
        </template>
        <template #item.test="{ item }">
          <v-chip
            v-if="testResults[item.id]"
            size="small"
            :color="testResults[item.id].ok ? 'success' : 'error'"
            :title="testResults[item.id].detail"
          >
            {{ testResults[item.id].label }}
          </v-chip>
          <span v-else class="text-medium-emphasis">未测试</span>
        </template>
        <template #item.actions="{ item }">
          <v-btn
            v-if="item.providerType === 'chat_completion' && !item.isDefault"
            size="small"
            variant="text"
            color="primary"
            :disabled="busyId.startsWith('default:')"
            :loading="busyId === `default:${item.id}`"
            @click="setDefaultProvider(item)"
          >
            设为默认
          </v-btn>
          <v-btn
            v-if="item.isDefault"
            size="small"
            variant="text"
            color="warning"
            :disabled="busyId.startsWith('default:')"
            :loading="busyId === `default:${item.id}`"
            @click="clearDefaultProvider(item)"
          >
            清除默认
          </v-btn>
          <v-btn
            size="small"
            variant="text"
            :loading="busyId === `test:${item.id}`"
            @click="testProvider(item)"
          >
            测试
          </v-btn>
          <v-btn size="small" variant="text" @click="openProviderDialog(item)">编辑</v-btn>
          <v-btn size="small" variant="text" color="error" @click="deleteProvider(item)">删除</v-btn>
        </template>
      </v-data-table>
    </v-card>

    <!-- 模型商编辑 -->
    <v-dialog v-model="sourceDialog" max-width="560">
      <v-card>
        <v-card-title>{{ sourceForm.editingId ? '编辑模型商' : '新增模型商' }}</v-card-title>
        <v-card-text>
          <v-alert v-if="dialogError" type="error" variant="tonal" class="mb-4">{{ dialogError }}</v-alert>
          <v-text-field v-model="sourceForm.id" label="模型商 ID" variant="outlined" density="compact" class="mb-3" />
          <v-text-field
            v-model="sourceForm.provider"
            label="运行时 Provider"
            hint="openai-compatible，或兼容厂商名（deepseek/siliconflow/ollama 等会自动适配）"
            persistent-hint
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-select
            v-model="sourceForm.providerType"
            :items="providerTypeItems"
            label="能力类型"
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-text-field
            v-model="sourceForm.apiBase"
            label="API Base URL"
            placeholder="https://api.openai.com/v1"
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-text-field
            v-model="sourceForm.keyPlaintext"
            label="API Key（直接填）"
            type="password"
            autocomplete="off"
            :placeholder="sourceForm.keyMasked ? `已保存 ${sourceForm.keyMasked}，留空保留` : '粘贴 API Key'"
            hint="保存到后端 <DATA_DIR>/.env.local（0600），config 只留占位，页面只显示掩码；留空 = 保留原值"
            persistent-hint
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-text-field
            v-model="sourceForm.keyEnv"
            label="或密钥 env 占位（高级）"
            placeholder="${AI_API_KEY}"
            hint="与明文同时填时，明文写入该占位命名的 env 变量；只填占位则由后端环境注入"
            persistent-hint
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-switch v-model="sourceForm.enabled" label="启用" color="success" density="compact" hide-details />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="sourceDialog = false">取消</v-btn>
          <v-btn color="primary" variant="tonal" :loading="saving" @click="saveSource">保存</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- 模型编辑 -->
    <v-dialog v-model="providerDialog" max-width="560">
      <v-card>
        <v-card-title>{{ providerForm.editingId ? '编辑模型' : '新增模型' }}</v-card-title>
        <v-card-text>
          <v-alert v-if="dialogError" type="error" variant="tonal" class="mb-4">{{ dialogError }}</v-alert>
          <v-text-field
            v-model="providerForm.id"
            label="模型 ID"
            hint="留空时按 模型商/模型名 自动生成"
            persistent-hint
            :disabled="Boolean(providerForm.editingId)"
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-text-field v-model="providerForm.model" label="模型名" variant="outlined" density="compact" class="mb-3" />
          <v-select
            v-model="providerForm.sourceId"
            :items="sourceItems"
            label="所属模型商"
            clearable
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-select
            v-model="providerForm.providerType"
            :items="providerTypeItems"
            label="能力类型"
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-text-field
            v-model="providerForm.modalities"
            label="Modalities（逗号分隔）"
            placeholder="text, image, tool_use"
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-text-field
            v-model.number="providerForm.maxContextTokens"
            label="最大上下文 tokens（0 = 未知）"
            type="number"
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-switch v-model="providerForm.enabled" label="启用" color="success" density="compact" hide-details />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="providerDialog = false">取消</v-btn>
          <v-btn color="primary" variant="tonal" :loading="saving" @click="saveProvider">保存</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { providerApi } from '@/api/v1';
import { askForConfirmation, useConfirmDialog } from '@/utils/confirmDialog';
import {
  buildProviderConfig,
  buildProviderSourceConfig,
  effectiveNote,
  normalizeProvider,
  normalizeProviderSource,
  pageErrorMessage,
  providerClearDefaultPlan,
  providerDefaultOutcome,
  providerDefaultPlan,
  providerTestOutcome,
  REDACTED_KEY,
} from '@/utils/mohoPages.mjs';

interface SourceRow {
  id: string;
  provider: string;
  providerType: string;
  type: string;
  apiBase: string;
  keyEnv: string;
  keyMasked: string;
  keyConfigured: boolean;
  enabled: boolean;
  managedBy: string;
  [key: string]: unknown;
}
interface ProviderRow {
  id: string;
  model: string;
  providerType: string;
  capability: string;
  sourceId: string;
  apiBase: string;
  keyEnv: string;
  keyMasked: string;
  keyConfigured: boolean;
  enabled: boolean;
  isDefault: boolean;
  managedBy: string;
  deletable: boolean;
  modalities: string[];
  maxContextTokens: number;
  [key: string]: unknown;
}

const confirmDialog = useConfirmDialog();
const loading = ref(false);
const saving = ref(false);
const busyId = ref('');
const error = ref('');
const notice = ref('');
const warning = ref('');
const dialogError = ref('');
const search = ref('');
const sources = ref<SourceRow[]>([]);
const providers = ref<ProviderRow[]>([]);
const testResults = reactive<Record<string, { ok: boolean; label: string; detail: string }>>({});

const capabilityTab = ref('chat_completion');
const capabilityTabs = [
  { title: '对话', value: 'chat_completion' },
  { title: '语音转文字', value: 'speech_to_text' },
  { title: '文字转语音', value: 'text_to_speech' },
  { title: '嵌入', value: 'embedding' },
  { title: '重排序', value: 'rerank' },
];
// 厂商预设：只填 id/provider/base_url 模板（能力类型随当前 tab），不含任何 key。
// provider slug 与后端 COMPATIBLE_VENDOR_PROVIDERS 适配名单对齐，其余走
// openai-compatible 通用运行时。
interface VendorPreset { id: string; title: string; provider: string; apiBase: string }
const vendorPresets: VendorPreset[] = [
  { id: 'openai', title: 'OpenAI', provider: 'openai', apiBase: 'https://api.openai.com/v1' },
  { id: 'deepseek', title: 'DeepSeek', provider: 'deepseek', apiBase: 'https://api.deepseek.com/v1' },
  { id: 'moonshot', title: 'Kimi / Moonshot', provider: 'moonshot', apiBase: 'https://api.moonshot.cn/v1' },
  { id: 'zhipu', title: '智谱 Zhipu', provider: 'zhipu', apiBase: 'https://open.bigmodel.cn/api/paas/v4' },
  { id: 'siliconflow', title: 'SiliconFlow', provider: 'siliconflow', apiBase: 'https://api.siliconflow.cn/v1' },
  { id: 'dashscope', title: 'DashScope（通义兼容模式）', provider: 'dashscope', apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { id: 'openrouter', title: 'OpenRouter', provider: 'openrouter', apiBase: 'https://openrouter.ai/api/v1' },
  { id: 'groq', title: 'Groq', provider: 'groq', apiBase: 'https://api.groq.com/openai/v1' },
  { id: 'xai', title: 'xAI', provider: 'xai', apiBase: 'https://api.x.ai/v1' },
  { id: 'minimax', title: 'MiniMax', provider: 'minimax', apiBase: 'https://api.minimax.chat/v1' },
  { id: 'mistral', title: 'Mistral', provider: 'mistral', apiBase: 'https://api.mistral.ai/v1' },
  { id: 'gemini', title: 'Google Gemini（OpenAI 兼容端点）', provider: 'gemini-openai', apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { id: 'anthropic', title: 'Anthropic（OpenAI 兼容端点）', provider: 'anthropic-openai', apiBase: 'https://api.anthropic.com/v1' },
  { id: 'modelscope', title: 'ModelScope', provider: 'openai-compatible', apiBase: 'https://api-inference.modelscope.cn/v1' },
  { id: 'aihubmix', title: 'AIHubMix', provider: 'openai-compatible', apiBase: 'https://aihubmix.com/v1' },
  { id: '302ai', title: '302.AI', provider: 'openai-compatible', apiBase: 'https://api.302.ai/v1' },
  { id: 'nvidia', title: 'NVIDIA', provider: 'openai-compatible', apiBase: 'https://integrate.api.nvidia.com/v1' },
  { id: 'volcengine', title: '火山引擎 Ark', provider: 'volcengine', apiBase: 'https://ark.cn-beijing.volces.com/api/v3' },
  { id: 'ollama', title: 'Ollama（本地）', provider: 'ollama', apiBase: 'http://127.0.0.1:11434/v1' },
  { id: 'lmstudio', title: 'LM Studio（本地）', provider: 'lmstudio', apiBase: 'http://127.0.0.1:1234/v1' },
];
function inCapabilityTab(providerType: string): boolean {
  // decision 无 AstrBot 对应 tab，归入对话 tab 一并管理（能力列仍标 decision）。
  if (capabilityTab.value === 'chat_completion') {
    return providerType === 'chat_completion' || providerType === 'decision';
  }
  return providerType === capabilityTab.value;
}
function tabCount(value: string): number {
  return providers.value.filter((p) =>
    value === 'chat_completion'
      ? p.providerType === 'chat_completion' || p.providerType === 'decision'
      : p.providerType === value).length;
}

const sourceDialog = ref(false);
const providerDialog = ref(false);
const sourceForm = reactive({
  editingId: '',
  id: '',
  provider: 'openai-compatible',
  providerType: 'chat_completion',
  apiBase: '',
  keyEnv: '',
  keyPlaintext: '',
  keyMasked: '',
  enabled: true,
});
const providerForm = reactive({
  editingId: '',
  id: '',
  model: '',
  sourceId: '' as string | null,
  providerType: 'chat_completion',
  modalities: 'text',
  maxContextTokens: 0,
  enabled: true,
});

const providerTypeItems = [
  { title: 'chat_completion（对话）', value: 'chat_completion' },
  { title: 'embedding（向量）', value: 'embedding' },
  { title: 'speech_to_text', value: 'speech_to_text' },
  { title: 'text_to_speech', value: 'text_to_speech' },
  { title: 'rerank', value: 'rerank' },
  { title: 'decision', value: 'decision' },
];

const sourceHeaders = [
  { title: 'ID', key: 'id' },
  { title: 'Provider', key: 'provider' },
  { title: 'API Base', key: 'apiBase' },
  { title: '密钥（掩码）', key: 'key', sortable: false },
  { title: '来源', key: 'managedBy', sortable: false },
  { title: '启用', key: 'enabled', sortable: false },
  { title: '操作', key: 'actions', sortable: false },
];
const providerHeaders = [
  { title: 'ID', key: 'id' },
  { title: '模型', key: 'model' },
  { title: '模型商', key: 'sourceId' },
  { title: '能力', key: 'capability' },
  { title: '密钥（掩码）', key: 'key', sortable: false },
  { title: '启用', key: 'enabled', sortable: false },
  { title: '测试', key: 'test', sortable: false },
  { title: '操作', key: 'actions', sortable: false },
];

const stats = computed(() => [
  { label: '模型', value: providers.value.length },
  { label: '模型商', value: sources.value.length },
  { label: '已启用模型', value: providers.value.filter((p) => p.enabled).length },
  {
    label: '默认模型',
    value: providers.value.find((p) => p.isDefault)?.id || '—',
  },
]);

const sourceItems = computed(() =>
  sources.value
    .filter((s) => s.managedBy !== 'bot-config')
    .map((s) => ({ title: s.id, value: s.id })),
);

function matches(row: Record<string, unknown>): boolean {
  const q = search.value.trim().toLowerCase();
  if (!q) return true;
  return Object.values(row)
    .filter((v) => typeof v === 'string')
    .join(' ')
    .toLowerCase()
    .includes(q);
}
const filteredSources = computed(() =>
  sources.value.filter((s) => inCapabilityTab(s.providerType) && matches(s)));
const filteredProviders = computed(() =>
  providers.value.filter((p) => inCapabilityTab(p.providerType) && matches(p)));

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [providerRes, sourceRes] = await Promise.allSettled([
      providerApi.list(),
      providerApi.sources(),
    ]);
    if (providerRes.status === 'rejected' && sourceRes.status === 'rejected') {
      throw providerRes.reason;
    }
    const sourceRows =
      sourceRes.status === 'fulfilled'
        ? (sourceRes.value.data?.data?.provider_sources ?? [])
        : [];
    sources.value = sourceRows.map((s) => normalizeProviderSource(s)) as SourceRow[];
    const byId = Object.fromEntries(sources.value.map((s) => [s.id, s]));
    const providerRows =
      providerRes.status === 'fulfilled'
        ? (providerRes.value.data?.data?.providers ?? [])
        : [];
    providers.value = providerRows.map((p) => normalizeProvider(p, byId)) as ProviderRow[];
    if (providerRes.status === 'rejected') {
      error.value = pageErrorMessage(providerRes.reason, '读取模型列表失败');
    } else if (sourceRes.status === 'rejected') {
      error.value = pageErrorMessage(sourceRes.reason, '读取模型商列表失败');
    }
  } catch (e) {
    error.value = pageErrorMessage(e, '读取模型提供商失败');
  } finally {
    loading.value = false;
  }
}

function reportWrite(action: string, data: unknown) {
  const note = effectiveNote(data);
  notice.value = note ? `${action}。${note}` : `${action}。`;
}

function openSourceDialog(item?: SourceRow, preset?: VendorPreset) {
  dialogError.value = '';
  Object.assign(sourceForm, {
    editingId: item?.id ?? '',
    id: item?.id ?? preset?.id ?? '',
    provider: item?.provider ?? preset?.provider ?? 'openai-compatible',
    providerType: item?.providerType ?? capabilityTab.value,
    apiBase: item?.apiBase ?? preset?.apiBase ?? '',
    // 已知 env 名回填占位；明文永不回填，留空 = 保留原值。
    keyEnv: item?.keyEnv ? `\${${item.keyEnv}}` : '',
    keyPlaintext: '',
    keyMasked: item?.keyMasked ?? '',
    enabled: item?.enabled ?? true,
  });
  sourceDialog.value = true;
}

async function saveSource() {
  dialogError.value = '';
  let config;
  try {
    config = buildProviderSourceConfig(sourceForm);
  } catch (e) {
    dialogError.value = pageErrorMessage(e, '表单不合法');
    return;
  }
  saving.value = true;
  try {
    const res = sourceForm.editingId
      ? await providerApi.upsertSource(sourceForm.editingId, config)
      : await providerApi.createSource(config);
    sourceDialog.value = false;
    const secret = res.data?.data?.secret as
      | { masked?: string; env_name?: string; overridden_by_process_env?: boolean }
      | undefined;
    reportWrite(
      (sourceForm.editingId ? '模型商已保存' : '模型商已创建') +
        (secret?.masked
          ? `；API Key 已保存到 <DATA_DIR>/.env.local（${secret.env_name}，掩码 ${secret.masked}）` +
            (secret.overridden_by_process_env
              ? '，但进程环境变量同名覆盖它，需移除该变量并重启才生效'
              : '')
          : ''),
      res.data?.data,
    );
    sourceForm.keyPlaintext = '';
    await load();
  } catch (e) {
    dialogError.value = pageErrorMessage(e, '保存模型商失败');
  } finally {
    saving.value = false;
  }
}

async function toggleSource(item: SourceRow, next: boolean | null) {
  if (Boolean(next) === item.enabled) return;
  if (!item.apiBase) {
    notice.value =
      '该模型商是 bot-config 投影且未暴露 API Base：请点“编辑”补齐 API Base 与 API Key，物化后再启停。';
    return;
  }
  busyId.value = `source:${item.id}`;
  error.value = '';
  try {
    const config = buildProviderSourceConfig({
      id: item.id,
      provider: item.provider,
      providerType: item.providerType,
      apiBase: item.apiBase,
      keyEnv: item.keyEnv ? `\${${item.keyEnv}}` : item.keyConfigured ? REDACTED_KEY : '',
      enabled: Boolean(next),
    });
    const res = await providerApi.upsertSource(item.id, config);
    reportWrite(`模型商 ${item.id} 已${next ? '启用' : '停用'}`, res.data?.data);
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, '切换模型商启用状态失败');
  } finally {
    busyId.value = '';
  }
}

async function deleteSource(item: SourceRow) {
  if (item.managedBy === 'bot-config') {
    notice.value =
      '该模型商是从机器人配置投影的，不能在此删除；请改机器人配置（data/config/bots），或先编辑物化为可管理条目。';
    return;
  }
  const confirmed = await askForConfirmation(
    `删除模型商 ${item.id}？其下模型也会一并删除。`,
    confirmDialog,
  );
  if (!confirmed) return;
  busyId.value = `source:${item.id}`;
  error.value = '';
  try {
    const res = await providerApi.deleteSource(item.id);
    reportWrite(`模型商 ${item.id} 已删除`, res.data?.data);
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, '删除模型商失败');
  } finally {
    busyId.value = '';
  }
}

function openProviderDialog(item?: ProviderRow) {
  dialogError.value = '';
  Object.assign(providerForm, {
    editingId: item?.id ?? '',
    id: item?.id ?? '',
    model: item?.model ?? '',
    sourceId: item?.sourceId || null,
    providerType: item?.providerType ?? capabilityTab.value,
    modalities: item?.modalities?.join(', ') ?? 'text',
    maxContextTokens: item?.maxContextTokens ?? 0,
    enabled: item?.enabled ?? true,
  });
  providerDialog.value = true;
}

async function saveProvider() {
  dialogError.value = '';
  let config;
  try {
    config = buildProviderConfig({
      ...providerForm,
      sourceId: providerForm.sourceId ?? '',
    });
  } catch (e) {
    dialogError.value = pageErrorMessage(e, '表单不合法');
    return;
  }
  saving.value = true;
  try {
    const res = providerForm.editingId
      ? await providerApi.update(providerForm.editingId, config)
      : await providerApi.create(config);
    providerDialog.value = false;
    reportWrite(providerForm.editingId ? '模型已保存' : '模型已创建', res.data?.data);
    await load();
  } catch (e) {
    dialogError.value = pageErrorMessage(e, '保存模型失败');
  } finally {
    saving.value = false;
  }
}

async function toggleProvider(item: ProviderRow, next: boolean | null) {
  if (Boolean(next) === item.enabled) return;
  busyId.value = `provider:${item.id}`;
  error.value = '';
  try {
    const res = await providerApi.setEnabled(item.id, { enabled: Boolean(next) });
    reportWrite(`模型 ${item.id} 已${next ? '启用' : '停用'}`, res.data?.data);
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, '切换模型启用状态失败');
  } finally {
    busyId.value = '';
  }
}

function providerRowProps({ item }: { item: ProviderRow }) {
  return item.isDefault ? { class: 'provider-default-row' } : {};
}

async function setDefaultProvider(item: ProviderRow) {
  const plan = providerDefaultPlan(item);
  if (plan.kind !== 'set') {
    notice.value = plan.message ?? '';
    return;
  }
  const confirmed = await askForConfirmation(
    `将 ${item.id}（${item.model}）设为默认模型？所有机器人将切换到该模型（热重载生效；后端会先校验该模型可用，校验失败不落盘、原默认模型继续运行）。`,
    confirmDialog,
  );
  if (!confirmed) return;
  await applyDefaultChange(item, item.id);
}

async function clearDefaultProvider(item: ProviderRow) {
  const plan = providerClearDefaultPlan(item);
  if (plan.kind !== 'clear') {
    notice.value = plan.message ?? '';
    return;
  }
  const confirmed = await askForConfirmation(
    `清除默认模型 ${item.id}？清除后所有机器人回退到各自 bot/env 配置（热重载后生效，运行时回退未经实测确认前不会报成功）。`,
    confirmDialog,
  );
  if (!confirmed) return;
  await applyDefaultChange(item, null);
}

/**
 * 设默认 / 清除默认共用同一端点（PUT /api/v1/providers/default，
 * 清除传 provider_id=null）与同一 effective.applied 诚实口径，
 * 与聊天抽屉面板一致：applied 才报成功，未实测切换只报警告。
 */
async function applyDefaultChange(item: ProviderRow, targetId: string | null) {
  busyId.value = `default:${item.id}`;
  error.value = '';
  notice.value = '';
  warning.value = '';
  try {
    const res = await providerApi.setDefault(targetId);
    const outcome = providerDefaultOutcome(res.data?.data, targetId);
    await load();
    if (outcome.applied) {
      notice.value = targetId
        ? `已将 ${item.id} 设为默认模型。${outcome.note}`
        : `已清除默认模型 ${item.id}。${outcome.note}`;
    } else {
      // 已落盘但运行时未实测切换/回退：不报成功，原文透传后端说明。
      warning.value = targetId
        ? `已将 ${item.id} 设为默认模型（已落盘），但运行时尚未确认切换${outcome.restartRequired ? '，可能需要重启' : ''}。${outcome.note}`
        : `已清除默认模型 ${item.id}（已落盘），但运行时尚未确认回退到 bot/env 配置${outcome.restartRequired ? '，可能需要重启' : ''}。${outcome.note}`;
    }
  } catch (e) {
    await load();
    error.value = pageErrorMessage(
      e,
      targetId
        ? `将 ${item.id} 设为默认失败（未落盘，原默认模型继续运行）`
        : `清除默认模型 ${item.id} 失败（未落盘，原默认模型继续运行）`,
    );
  } finally {
    busyId.value = '';
  }
}

async function deleteProvider(item: ProviderRow) {
  if (!item.deletable) {
    notice.value =
      '该模型是从机器人配置投影的，不能在此删除；请改机器人配置（data/config/bots），或创建可管理模型后选为默认。';
    return;
  }
  const confirmed = await askForConfirmation(`删除模型 ${item.id}？`, confirmDialog);
  if (!confirmed) return;
  busyId.value = `provider:${item.id}`;
  error.value = '';
  try {
    const res = await providerApi.delete(item.id);
    delete testResults[item.id];
    reportWrite(`模型 ${item.id} 已删除`, res.data?.data);
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, '删除模型失败');
  } finally {
    busyId.value = '';
  }
}

async function testProvider(item: ProviderRow) {
  busyId.value = `test:${item.id}`;
  error.value = '';
  try {
    const res = await providerApi.test(item.id);
    const outcome = providerTestOutcome(res.data?.data ?? {});
    testResults[item.id] = outcome;
    if (!outcome.ok && outcome.detail) {
      error.value = `测试 ${item.id} 失败：${outcome.detail}`;
    }
  } catch (e) {
    testResults[item.id] = { ok: false, label: '失败', detail: pageErrorMessage(e, '') };
    error.value = pageErrorMessage(e, '测试模型失败');
  } finally {
    busyId.value = '';
  }
}

onMounted(load);
</script>

<style scoped>
:deep(.provider-default-row > td) {
  background-color: rgba(var(--v-theme-primary), 0.08);
}
</style>
