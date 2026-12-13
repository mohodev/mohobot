<template>
  <v-container fluid class="pa-4">
    <div class="d-flex align-center flex-wrap ga-2 mb-4">
      <h1 class="text-h5">自定义规则</h1>
      <v-chip size="small" variant="tonal">{{ total }} 条会话</v-chip>
      <v-spacer />
      <v-text-field
        v-model="search"
        label="搜索会话"
        variant="outlined"
        density="compact"
        hide-details
        clearable
        style="max-width: 260px"
        prepend-inner-icon="mdi-magnify"
        @keyup.enter="load"
      />
      <v-btn variant="tonal" color="primary" @click="addDialog = true">添加规则</v-btn>
      <v-btn variant="tonal" :loading="loading" @click="load">刷新</v-btn>
    </div>

    <v-alert v-if="error" type="error" variant="tonal" class="mb-4" closable @click:close="error = ''">
      {{ error }}
    </v-alert>
    <v-alert v-if="notice" type="success" variant="tonal" class="mb-4" closable @click:close="notice = ''">
      {{ notice }}
    </v-alert>

    <!-- 规则表：UMO 会话 + 其自定义规则概览（AstrBot 自定义规则同位面） -->
    <v-card class="mb-4">
      <v-data-table
        :headers="ruleHeaders"
        :items="sessions"
        :loading="loading"
        density="compact"
        :items-per-page="20"
      >
        <template #item.umo="{ item }">
          <div>{{ item.display_name || item.umo }}</div>
          <div class="text-caption text-medium-emphasis">{{ item.umo }}</div>
        </template>
        <template #item.overview="{ item }">
          <div class="d-flex flex-wrap ga-1 py-1">
            <v-chip size="x-small" variant="tonal" :color="item.has_rule ? 'primary' : 'default'">
              {{ item.has_rule ? '已有规则' : '默认规则' }}
            </v-chip>
            <v-chip size="x-small" variant="tonal">
              聊天模型 {{ item.provider_id || '跟随默认' }}
            </v-chip>
            <v-chip v-if="item.providers?.text_to_speech" size="x-small" variant="tonal">
              TTS 模型 {{ item.providers.text_to_speech }}
            </v-chip>
            <v-chip size="x-small" variant="tonal" :color="item.llm_enabled ? 'success' : 'error'">
              LLM {{ item.llm_enabled ? '开' : '关' }}
            </v-chip>
            <v-chip size="x-small" variant="tonal" :color="item.tts_enabled ? 'success' : 'default'">
              TTS {{ item.tts_enabled ? '开' : '关' }}
            </v-chip>
            <v-chip v-if="!item.session_enabled" size="x-small" variant="tonal" color="error">
              会话已停用
            </v-chip>
            <v-chip v-if="item.profile_id" size="x-small" variant="tonal">
              配置 {{ item.profile_id }}
            </v-chip>
          </div>
        </template>
        <template #item.actions="{ item }">
          <v-btn size="small" variant="text" @click="openEdit(item)">编辑规则</v-btn>
          <v-btn
            v-if="item.has_rule"
            size="small"
            variant="text"
            color="error"
            :loading="busyId === item.umo"
            @click="deleteRule(item)"
          >
            删除规则
          </v-btn>
        </template>
        <template #no-data>
          <div class="py-6 text-center text-medium-emphasis">
            暂无会话。机器人收到消息后会话会出现在这里，也可点「添加规则」为指定 UMO 预先建规则。
          </div>
        </template>
      </v-data-table>
    </v-card>

    <!-- 批量操作 -->
    <v-card class="pa-4 mb-4">
      <h2 class="text-subtitle-1 mb-1">批量操作</h2>
      <p class="text-body-2 text-medium-emphasis mb-3">
        快速批量修改会话配置。聊天模型与 LLM/会话开关真生效；TTS 开关与 TTS 模型仅落盘回读
        （能力端点按请求显式传 provider_id，暂不读 per-session 值）。
      </p>
      <div class="d-flex flex-wrap ga-3 align-center">
        <v-select
          v-model="batchScope"
          :items="scopeItems"
          label="应用范围"
          density="compact"
          variant="outlined"
          hide-details
          style="max-width: 200px"
        />
        <v-select
          v-if="batchScope === 'custom_group'"
          v-model="batchGroupId"
          :items="groupItems"
          label="分组"
          density="compact"
          variant="outlined"
          hide-details
          style="max-width: 200px"
        />
        <v-select
          v-model="batchLlm"
          :items="triStateItems"
          label="LLM 状态"
          density="compact"
          variant="outlined"
          hide-details
          style="max-width: 160px"
        />
        <v-select
          v-model="batchTts"
          :items="triStateItems"
          label="TTS 状态"
          density="compact"
          variant="outlined"
          hide-details
          style="max-width: 160px"
        />
        <v-select
          v-model="batchProviderId"
          :items="chatProviderItems"
          label="聊天模型（不改/清除/指定）"
          density="compact"
          variant="outlined"
          hide-details
          style="max-width: 280px"
        />
        <v-btn variant="tonal" color="primary" :loading="batchBusy" @click="applyBatch">
          应用更改
        </v-btn>
      </div>
    </v-card>

    <!-- 分组管理 -->
    <v-card class="pa-4">
      <div class="d-flex align-center flex-wrap ga-2 mb-3">
        <h2 class="text-subtitle-1">分组管理</h2>
        <v-spacer />
        <v-btn variant="tonal" @click="openGroupDialog()">新建分组</v-btn>
      </div>
      <v-data-table
        :headers="groupHeaders"
        :items="groups"
        :loading="loading"
        density="compact"
        :items-per-page="20"
      >
        <template #item.umos="{ item }">
          <span :title="(item.umos || []).join('\n')">{{ (item.umos || []).length }} 个会话</span>
        </template>
        <template #item.actions="{ item }">
          <v-btn size="small" variant="text" @click="openGroupDialog(item)">编辑</v-btn>
          <v-btn
            size="small"
            variant="text"
            color="error"
            :loading="busyId === `group:${item.id}`"
            @click="deleteGroup(item)"
          >
            删除
          </v-btn>
        </template>
        <template #no-data>
          <div class="py-6 text-center text-medium-emphasis">
            暂无分组。新建分组后可在批量操作里按分组应用。
          </div>
        </template>
      </v-data-table>
    </v-card>

    <!-- 添加规则：选择会话 -->
    <v-dialog v-model="addDialog" max-width="560">
      <v-card>
        <v-card-title>添加规则</v-card-title>
        <v-card-text>
          <v-combobox
            v-model="addUmo"
            :items="knownUmos"
            label="选择会话（UMO，可手填）"
            hint="形如 platform:GroupMessage:target / platform:FriendMessage:target"
            persistent-hint
            variant="outlined"
            density="compact"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="addDialog = false">取消</v-btn>
          <v-btn color="primary" variant="tonal" :disabled="!addUmo" @click="confirmAdd">下一步</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- 编辑单条规则 -->
    <v-dialog v-model="editDialog" max-width="560">
      <v-card>
        <v-card-title>编辑规则</v-card-title>
        <v-card-text>
          <v-alert v-if="dialogError" type="error" variant="tonal" class="mb-4">{{ dialogError }}</v-alert>
          <div class="text-body-2 text-medium-emphasis mb-3">{{ editForm.umo }}</div>
          <v-select
            v-model="editForm.providerId"
            :items="chatProviderItems"
            label="聊天模型（不改/清除/指定）"
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <div class="d-flex flex-wrap ga-6">
            <v-switch v-model="editForm.sessionEnabled" label="会话启用" color="primary" hide-details inset density="compact" />
            <v-switch v-model="editForm.llmEnabled" label="LLM 启用" color="primary" hide-details inset density="compact" />
            <v-switch v-model="editForm.ttsEnabled" label="TTS 启用（仅落盘）" color="primary" hide-details inset density="compact" />
          </div>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="editDialog = false">取消</v-btn>
          <v-btn color="primary" variant="tonal" :loading="saving" @click="saveEdit">保存</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- 新建/编辑分组 -->
    <v-dialog v-model="groupDialog" max-width="560">
      <v-card>
        <v-card-title>{{ groupForm.id ? '编辑分组' : '新建分组' }}</v-card-title>
        <v-card-text>
          <v-alert v-if="dialogError" type="error" variant="tonal" class="mb-4">{{ dialogError }}</v-alert>
          <v-text-field
            v-model="groupForm.name"
            label="分组名称"
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-combobox
            v-model="groupForm.umos"
            :items="knownUmos"
            label="成员会话（UMO，可多选/手填）"
            multiple
            chips
            closable-chips
            variant="outlined"
            density="compact"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="groupDialog = false">取消</v-btn>
          <v-btn color="primary" variant="tonal" :loading="saving" @click="saveGroup">保存</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { providerApi, sessionApi, umoSessionApi } from '@/api/v1';

interface SessionRow {
  umo: string;
  display_name?: string;
  platform?: string;
  message_type?: string;
  profile_id?: string | null;
  provider_id?: string | null;
  providers?: Record<string, string | null>;
  session_enabled: boolean;
  llm_enabled: boolean;
  tts_enabled: boolean;
  has_rule?: boolean;
  active?: boolean;
  [key: string]: unknown;
}
interface GroupRow {
  id: string;
  name: string;
  umos: string[];
  profile_id?: string | null;
  [key: string]: unknown;
}

const KEEP = '__keep__';
const CLEAR = '__clear__';

const loading = ref(false);
const saving = ref(false);
const batchBusy = ref(false);
const busyId = ref('');
const error = ref('');
const notice = ref('');
const dialogError = ref('');
const search = ref('');
const sessions = ref<SessionRow[]>([]);
const total = ref(0);
const groups = ref<GroupRow[]>([]);
const chatProviders = ref<string[]>([]);

const batchScope = ref('all');
const batchGroupId = ref('');
const batchLlm = ref(KEEP);
const batchTts = ref(KEEP);
const batchProviderId = ref(KEEP);

const addDialog = ref(false);
const addUmo = ref('');
const editDialog = ref(false);
const editForm = reactive({
  umo: '',
  providerId: KEEP,
  sessionEnabled: true,
  llmEnabled: true,
  ttsEnabled: true,
});
const groupDialog = ref(false);
const groupForm = reactive({ id: '', name: '', umos: [] as string[] });

const ruleHeaders = [
  { title: '消息会话来源', key: 'umo' },
  { title: '平台', key: 'platform' },
  { title: '类型', key: 'message_type' },
  { title: '规则概览', key: 'overview', sortable: false },
  { title: '操作', key: 'actions', sortable: false },
];
const groupHeaders = [
  { title: '分组名称', key: 'name' },
  { title: '成员', key: 'umos', sortable: false },
  { title: '默认配置', key: 'profile_id' },
  { title: '操作', key: 'actions', sortable: false },
];
const scopeItems = [
  { title: '全部会话', value: 'all' },
  { title: '群聊', value: 'group' },
  { title: '私聊', value: 'private' },
  { title: '自定义分组', value: 'custom_group' },
];
const triStateItems = [
  { title: '不改', value: KEEP },
  { title: '启用', value: 'on' },
  { title: '停用', value: 'off' },
];
const groupItems = computed(() => groups.value.map((g) => ({ title: g.name, value: g.id })));
const knownUmos = computed(() => sessions.value.map((s) => s.umo));
const chatProviderItems = computed(() => [
  { title: '不改', value: KEEP },
  { title: '清除（跟随默认）', value: CLEAR },
  ...chatProviders.value.map((id) => ({ title: id, value: id })),
]);

function errText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [sessionRes, groupRes, providerRes] = await Promise.allSettled([
      umoSessionApi.list({
        page: 1,
        page_size: 500,
        ...(search.value.trim() ? { search: search.value.trim() } : {}),
      }),
      sessionApi.listGroups(),
      providerApi.list({ capability: 'chat', enabled: true }),
    ]);
    if (sessionRes.status === 'fulfilled') {
      sessions.value = (sessionRes.value.data.data.sessions ?? []) as SessionRow[];
      total.value = Number(sessionRes.value.data.data.total ?? sessions.value.length);
    } else {
      error.value = errText(sessionRes.reason, '读取会话规则失败');
    }
    if (groupRes.status === 'fulfilled') {
      const data = groupRes.value.data.data as Record<string, unknown>;
      groups.value = (Array.isArray(data.groups) ? data.groups : []) as GroupRow[];
    }
    if (providerRes.status === 'fulfilled') {
      const rows = providerRes.value.data.data.providers ?? [];
      chatProviders.value = rows
        .map((p) => String((p as Record<string, unknown>).id ?? ''))
        .filter(Boolean);
    }
  } finally {
    loading.value = false;
  }
}

function batchTarget(): Record<string, unknown> {
  return batchScope.value === 'custom_group'
    ? { scope: 'custom_group', group_id: batchGroupId.value }
    : { scope: batchScope.value };
}

async function applyBatch() {
  if (batchScope.value === 'custom_group' && !batchGroupId.value) {
    error.value = '请先选择分组';
    return;
  }
  const service: Record<string, unknown> = {};
  if (batchLlm.value !== KEEP) service.llm_enabled = batchLlm.value === 'on';
  if (batchTts.value !== KEEP) service.tts_enabled = batchTts.value === 'on';
  const changeProvider = batchProviderId.value !== KEEP;
  if (!changeProvider && Object.keys(service).length === 0) {
    error.value = '没有要应用的更改：LLM/TTS 状态与聊天模型都选了「不改」';
    return;
  }
  batchBusy.value = true;
  error.value = '';
  try {
    const target = batchTarget();
    const done: string[] = [];
    if (Object.keys(service).length > 0) {
      const body = { ...target, ...service };
      const res = await confirmed(
        '批量修改会话 LLM/TTS 状态',
        'PATCH', '/api/v1/sessions/service', body,
        (h) => umoSessionApi.patchService(body, h),
      );
      done.push(`服务开关已更新 ${String(res.data.data.updated ?? '?')} 条`);
    }
    if (changeProvider) {
      const body = {
        ...target,
        provider_type: 'chat_completion',
        provider_id: batchProviderId.value === CLEAR ? null : batchProviderId.value,
      };
      const res = await confirmed(
        '批量修改会话聊天模型',
        'PATCH', '/api/v1/sessions/provider', body,
        (h) => umoSessionApi.patchProvider(body, h),
      );
      done.push(`聊天模型已更新 ${String(res.data.data.updated ?? '?')} 条`);
    }
    notice.value = done.join('；');
    await load();
  } catch (e) {
    if (errText(e, '') !== '操作已取消') error.value = errText(e, '批量操作失败');
  } finally {
    batchBusy.value = false;
  }
}

function confirmAdd() {
  const umo = String(addUmo.value || '').trim();
  if (!umo) return;
  addDialog.value = false;
  openEdit({
    umo,
    session_enabled: true,
    llm_enabled: true,
    tts_enabled: true,
  });
}

function openEdit(item: SessionRow) {
  dialogError.value = '';
  Object.assign(editForm, {
    umo: item.umo,
    providerId: item.provider_id || KEEP,
    sessionEnabled: item.session_enabled !== false,
    llmEnabled: item.llm_enabled !== false,
    ttsEnabled: item.tts_enabled !== false,
  });
  editDialog.value = true;
}

async function saveEdit() {
  saving.value = true;
  dialogError.value = '';
  try {
    const serviceBody = {
      umo: editForm.umo,
      session_enabled: editForm.sessionEnabled,
      llm_enabled: editForm.llmEnabled,
      tts_enabled: editForm.ttsEnabled,
    };
    await confirmed(
      `保存会话 ${editForm.umo} 的规则`,
      'PATCH', '/api/v1/sessions/service', serviceBody,
      (h) => umoSessionApi.patchService(serviceBody, h),
    );
    if (editForm.providerId !== KEEP) {
      const providerBody = {
        umo: editForm.umo,
        provider_type: 'chat_completion',
        provider_id: editForm.providerId === CLEAR ? null : editForm.providerId,
      };
      await umoSessionApi.patchProvider(providerBody);
    }
    editDialog.value = false;
    notice.value = '规则已保存。';
    await load();
  } catch (e) {
    if (errText(e, '') !== '操作已取消') dialogError.value = errText(e, '保存规则失败');
  } finally {
    saving.value = false;
  }
}

async function deleteRule(item: SessionRow) {
  busyId.value = item.umo;
  error.value = '';
  try {
    // deleteRules 按 rule_key 删；逐个清掉本页管理的三类规则键。
    for (const ruleKey of ['session_provider', 'session_service', 'config_overrides']) {
      await sessionApi.deleteRules({ umo: item.umo, rule_key: ruleKey });
    }
    notice.value = `已删除 ${item.umo} 的自定义规则（回到默认）。`;
    await load();
  } catch (e) {
    error.value = errText(e, '删除规则失败');
  } finally {
    busyId.value = '';
  }
}

function openGroupDialog(item?: GroupRow) {
  dialogError.value = '';
  Object.assign(groupForm, {
    id: item?.id ?? '',
    name: item?.name ?? '',
    umos: [...(item?.umos ?? [])],
  });
  groupDialog.value = true;
}

async function saveGroup() {
  if (!groupForm.name.trim()) {
    dialogError.value = '分组名称不能为空';
    return;
  }
  saving.value = true;
  dialogError.value = '';
  try {
    const payload = { name: groupForm.name.trim(), umos: groupForm.umos.map(String) };
    if (groupForm.id) await sessionApi.updateGroup(groupForm.id, payload);
    else await sessionApi.createGroup(payload);
    groupDialog.value = false;
    notice.value = '分组已保存。';
    await load();
  } catch (e) {
    dialogError.value = errText(e, '保存分组失败');
  } finally {
    saving.value = false;
  }
}

async function deleteGroup(item: GroupRow) {
  busyId.value = `group:${item.id}`;
  error.value = '';
  try {
    await sessionApi.deleteGroup(item.id);
    notice.value = `分组「${item.name}」已删除。`;
    await load();
  } catch (e) {
    error.value = errText(e, '删除分组失败');
  } finally {
    busyId.value = '';
  }
}

onMounted(load);
</script>
