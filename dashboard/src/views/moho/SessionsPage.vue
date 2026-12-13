<template>
  <v-container fluid class="pa-0">
    <div class="d-flex align-center mb-4">
      <v-spacer />
      <v-btn variant="tonal" :loading="loading" @click="loadAll">刷新</v-btn>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" class="mb-4">{{ error }}</v-alert>
    <v-alert v-if="notice" type="success" variant="tonal" class="mb-4">{{ notice }}</v-alert>

    <v-tabs v-model="tab" class="mb-4">
      <v-tab value="sessions">会话</v-tab>
      <v-tab value="umo">UMO 会话</v-tab>
      <v-tab value="chatlog">聊天记录</v-tab>
      <v-tab value="discord">Discord 记录</v-tab>
      <v-tab value="audit">管理审计</v-tab>
      <v-tab value="disclosure">披露审计</v-tab>
      <v-tab value="operator">Operator 审计</v-tab>
    </v-tabs>

    <v-window v-model="tab">
      <v-window-item value="sessions">
        <v-card>
          <v-data-table :headers="sessionHeaders" :items="sessions" :loading="loading" density="compact" :items-per-page="20">
            <template #item.updatedAt="{ item }">{{ formatTime(item.updatedAt) }}</template>
            <template #item.actions="{ item }">
              <v-btn v-if="item.deletable !== false" size="small" variant="text" color="error" @click="deleteSession(item)">删除</v-btn>
            </template>
          </v-data-table>
        </v-card>
      </v-window-item>
      <v-window-item value="umo">
        <v-card class="pa-4 mb-4">
          <div class="d-flex flex-wrap ga-3 align-center">
            <v-text-field v-model="umoSearch" label="搜索 UMO" density="compact" variant="outlined" hide-details clearable style="max-width: 260px" @keyup.enter="loadUmo" />
            <v-select v-model="umoScope" :items="umoScopeItems" label="批量范围" density="compact" variant="outlined" hide-details style="max-width: 200px" />
            <v-text-field v-model="umoProviderId" label="provider_id（留空清除）" density="compact" variant="outlined" hide-details style="max-width: 240px" />
            <v-btn variant="tonal" :loading="umoBusy" @click="applyUmoProvider">批量设置 Provider</v-btn>
          </div>
          <div class="d-flex flex-wrap ga-6 mt-2 align-center">
            <v-switch v-model="umoService.session_enabled" label="session_enabled" color="primary" hide-details inset density="compact" />
            <v-switch v-model="umoService.llm_enabled" label="llm_enabled" color="primary" hide-details inset density="compact" />
            <v-switch v-model="umoService.tts_enabled" label="tts_enabled（仅落盘）" color="primary" hide-details inset density="compact" />
            <v-btn variant="tonal" :loading="umoBusy" @click="applyUmoService">批量设置服务开关</v-btn>
            <span class="text-caption text-medium-emphasis">chat provider 与 session/LLM 开关真生效；TTS 仅落盘回读。</span>
          </div>
        </v-card>
        <v-card>
          <v-data-table :headers="umoHeaders" :items="umoSessions" :loading="loading" density="compact" :items-per-page="20">
            <template #item.session_enabled="{ item }">{{ item.session_enabled ? '开' : '关' }}</template>
            <template #item.llm_enabled="{ item }">{{ item.llm_enabled ? '开' : '关' }}</template>
            <template #item.tts_enabled="{ item }">{{ item.tts_enabled ? '开' : '关' }}</template>
          </v-data-table>
        </v-card>
      </v-window-item>
      <v-window-item value="chatlog">
        <v-card><v-data-table :headers="chatHeaders" :items="chatLog" :loading="loading" density="compact" :items-per-page="20" /></v-card>
      </v-window-item>
      <v-window-item value="discord">
        <v-card><v-data-table :headers="discordHeaders" :items="discordLog" :loading="loading" density="compact" :items-per-page="20" /></v-card>
      </v-window-item>
      <v-window-item value="audit">
        <v-card><v-data-table :headers="auditHeaders" :items="audit" :loading="loading" density="compact" :items-per-page="20" /></v-card>
      </v-window-item>
      <v-window-item value="disclosure">
        <v-card><v-data-table :headers="disclosureHeaders" :items="disclosure" :loading="loading" density="compact" :items-per-page="20" /></v-card>
      </v-window-item>
      <v-window-item value="operator">
        <v-card><v-data-table :headers="operatorHeaders" :items="operatorAudit" :loading="loading" density="compact" :items-per-page="20" /></v-card>
      </v-window-item>
    </v-window>
  </v-container>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { confirmed, opsChatLogRead } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { umoSessionApi } from '@/api/v1';

const loading = ref(false);
const error = ref('');
const notice = ref('');
const tab = ref('sessions');
const sessions = ref<Record<string, unknown>[]>([]);
const chatLog = ref<Record<string, unknown>[]>([]);
const discordLog = ref<Record<string, unknown>[]>([]);
const audit = ref<Record<string, unknown>[]>([]);
const disclosure = ref<Record<string, unknown>[]>([]);
const operatorAudit = ref<Record<string, unknown>[]>([]);
const umoSessions = ref<Record<string, unknown>[]>([]);
const umoSearch = ref('');
const umoScope = ref('all');
const umoProviderId = ref('');
const umoBusy = ref(false);
const umoService = ref({ session_enabled: true, llm_enabled: true, tts_enabled: true });
const umoScopeItems = [
  { title: '全部 (all)', value: 'all' },
  { title: '群聊 (group)', value: 'group' },
  { title: '私聊 (private)', value: 'private' },
];
const umoHeaders = [
  { title: 'UMO', key: 'umo' },
  { title: '平台', key: 'platform' },
  { title: '类型', key: 'message_type' },
  { title: 'Provider', key: 'provider_id' },
  { title: '会话', key: 'session_enabled' },
  { title: 'LLM', key: 'llm_enabled' },
  { title: 'TTS', key: 'tts_enabled' },
  { title: '活跃', key: 'active' },
];

const sessionHeaders = [
  { title: 'ID', key: 'id' },
  { title: 'Bot', key: 'botId' },
  { title: '频道', key: 'channelId' },
  { title: '用户', key: 'userId' },
  { title: '消息数', key: 'messageCount' },
  { title: '更新时间', key: 'updatedAt' },
  { title: '操作', key: 'actions', sortable: false },
];
const chatHeaders = [
  { title: '时间', key: 'at' },
  { title: 'Bot', key: 'botId' },
  { title: '频道', key: 'channelId' },
  { title: '角色', key: 'role' },
  { title: '内容', key: 'content' },
];
const discordHeaders = [
  { title: '时间', key: 'at' },
  { title: '频道', key: 'channelId' },
  { title: '作者', key: 'author' },
  { title: '内容', key: 'content' },
];
const auditHeaders = [
  { title: '时间', key: 'at' },
  { title: '操作人', key: 'actor' },
  { title: '操作', key: 'action' },
  { title: '结果', key: 'outcome' },
  { title: '方法', key: 'method' },
  { title: '状态', key: 'status' },
];
const disclosureHeaders = [
  { title: '时间', key: 'at' },
  { title: '类型', key: 'kind' },
  { title: '详情', key: 'detail' },
];
const operatorHeaders = [
  { title: '时间', key: 'at' },
  { title: '操作', key: 'action' },
  { title: '结果', key: 'outcome' },
  { title: '详情', key: 'detail' },
];

function formatTime(v: unknown): string {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return typeof v === 'string' ? v : '—';
  return new Date(n < 1e12 ? n * 1000 : n).toLocaleString();
}
function pageItems(d: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const page = d[key];
  if (Array.isArray(page)) return page;
  const items = (page as Record<string, unknown> | undefined)?.items;
  return Array.isArray(items) ? items as Record<string, unknown>[] : [];
}

async function loadAll() {
  loading.value = true;
  error.value = '';
  try {
    // 各 tab 独立加载：单个来源失败（如 chat-log 缺 channelId 必 400）
    // 不再拖垮整页；首个错误仍展示。会话 tab 已迁 v1 conversations，
    // 其余 tab 为 C 类待补域，暂留旧 /api。
    const results = await Promise.allSettled([
      mohoV1.opsSessionsRead({ query: { limit: 50 } }),
      opsChatLogRead({ query: { limit: 50 } }),
      mohoV1.opsDiscordChatLogRead({ query: { limit: 50 } }),
      mohoV1.auditRead({ query: { limit: 50 } }),
      mohoV1.socialDisclosureAuditRead({ query: { limit: 50 } }),
      mohoV1.opsOperatorAuditRead({ query: { limit: 50 } }),
    ]);
    const dataOf = (i: number): Record<string, unknown> => {
      const r = results[i];
      return r?.status === 'fulfilled' ? ((r.value.data ?? {}) as Record<string, unknown>) : {};
    };
    sessions.value = pageItems(dataOf(0), 'sessions');
    chatLog.value = pageItems(dataOf(1), 'messages');
    discordLog.value = pageItems(dataOf(2), 'messages');
    audit.value = pageItems(dataOf(3), 'audit');
    disclosure.value = pageItems(dataOf(4), 'entries');
    operatorAudit.value = pageItems(dataOf(5), 'entries');
    await loadUmo();
    const failed = results.find((r) => r.status === 'rejected');
    if (failed?.status === 'rejected') {
      error.value = failed.reason instanceof Error ? failed.reason.message : '部分会话数据读取失败';
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : '读取会话数据失败';
  } finally {
    loading.value = false;
  }
}

async function deleteSession(row: Record<string, unknown>) {
  const key = String(row.key ?? row.id ?? '');
  if (!key) return;
  try {
    // v1 conversations 删除需 body.user_id（UMO），nonce 同绑此 body
    const body = { user_id: String(row.user_id ?? '') };
    await confirmed(
      `删除会话 ${key}`,
      'DELETE',
      `/api/v1/conversations/${encodeURIComponent(key)}`,
      body,
      (h) => mohoV1.opsSessionsDelete({ path: { sessionKey: key }, body, headers: h }),
    );
    notice.value = '会话已删除。';
    await loadAll();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = e instanceof Error ? e.message : '删除会话失败';
  }
}

async function loadUmo() {
  try {
    const res = await umoSessionApi.list({
      page: 1, page_size: 100,
      ...(umoSearch.value ? { search: umoSearch.value } : {}),
    });
    umoSessions.value = (res.data.data.sessions ?? []) as Record<string, unknown>[];
  } catch (e) {
    error.value = e instanceof Error ? e.message : '读取 UMO 会话失败';
  }
}

async function applyUmoProvider() {
  umoBusy.value = true;
  error.value = '';
  try {
    const body: Record<string, unknown> = {
      scope: umoScope.value,
      provider_type: 'chat_completion',
      provider_id: umoProviderId.value.trim() || null,
    };
    await confirmed(
      `批量设置 ${umoScope.value} 会话 provider 为 ${umoProviderId.value.trim() || '(清除)'}`,
      'PATCH', '/api/v1/sessions/provider', body,
      (h) => umoSessionApi.patchProvider(body, h),
    );
    notice.value = 'Provider 已批量设置。';
    await loadUmo();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = e instanceof Error ? e.message : '批量设置 provider 失败';
  } finally {
    umoBusy.value = false;
  }
}

async function applyUmoService() {
  umoBusy.value = true;
  error.value = '';
  try {
    const body: Record<string, unknown> = { scope: umoScope.value, ...umoService.value };
    await confirmed(
      `批量设置 ${umoScope.value} 会话服务开关`,
      'PATCH', '/api/v1/sessions/service', body,
      (h) => umoSessionApi.patchService(body, h),
    );
    notice.value = '服务开关已批量设置。';
    await loadUmo();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = e instanceof Error ? e.message : '批量设置服务开关失败';
  } finally {
    umoBusy.value = false;
  }
}

onMounted(loadAll);
</script>
