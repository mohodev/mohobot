<template>
  <v-container fluid class="pa-0">
    <div class="d-flex align-center mb-4">
      <v-spacer />
      <v-text-field v-model="botId" label="Bot ID" variant="outlined" density="compact" hide-details class="mr-2" style="max-width: 180px" />
      <v-text-field v-model="userId" label="用户 ID" variant="outlined" density="compact" hide-details class="mr-2" style="max-width: 180px" />
      <v-select
        v-model="scope"
        :items="scopeItems"
        item-title="title"
        item-value="value"
        label="范围"
        variant="outlined"
        density="compact"
        hide-details
        class="mr-2"
        style="max-width: 140px"
      />
      <v-btn variant="tonal" :loading="loading" @click="load">刷新</v-btn>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" class="mb-4">{{ error }}</v-alert>
    <v-alert v-if="notice" type="success" variant="tonal" class="mb-4">{{ notice }}</v-alert>

    <v-card>
      <v-data-table :headers="headers" :items="rows" :loading="loading" density="compact" :items-per-page="20" item-value="key">
        <template #item.scope="{ item }">
          <v-chip size="small" variant="tonal">{{ memoryScopeLabel(item.scope) }}</v-chip>
        </template>
        <template #item.hasEmbedding="{ item }">
          <v-chip v-if="item.hasEmbedding" size="small" color="success">已向量化</v-chip>
          <span v-else>—</span>
        </template>
        <template #item.createdAt="{ item }">{{ formatEpoch(item.createdAt) }}</template>
        <template #item.actions="{ item }">
          <v-btn size="small" variant="text" @click="showDetail(item)">详情</v-btn>
          <v-btn size="small" variant="text" color="error" @click="remove(item)">删除</v-btn>
        </template>
        <template #no-data><p class="text-medium-emphasis py-4">暂无记忆。</p></template>
      </v-data-table>
    </v-card>

    <v-dialog v-model="detailDialog" max-width="720">
      <v-card v-if="detail">
        <v-card-title class="text-h6">记忆详情</v-card-title>
        <v-card-text>
          <v-table density="compact" class="mb-4">
            <tbody>
              <tr><td>ID</td><td>{{ detail.id || '—' }}</td></tr>
              <tr><td>Bot</td><td>{{ detail.botId || '—' }}</td></tr>
              <tr><td>用户</td><td>{{ detail.userId || '—' }}</td></tr>
              <tr><td>频道</td><td>{{ detail.channelId || '—' }}</td></tr>
              <tr>
                <td>范围</td>
                <td><v-chip size="small" variant="tonal">{{ detail.scopeLabel }}</v-chip></td>
              </tr>
              <tr><td>创建时间</td><td>{{ formatEpoch(detail.createdAt) }}</td></tr>
              <tr><td>文本长度</td><td>{{ detail.textLength ?? '—' }} 字节</td></tr>
              <tr>
                <td>向量</td>
                <td>
                  <v-chip v-if="detail.hasEmbedding" size="small" color="success">
                    已向量化{{ detail.embeddingModel ? `（${detail.embeddingModel}）` : '' }}
                  </v-chip>
                  <span v-else>无</span>
                </td>
              </tr>
              <tr v-if="detail.textHash"><td>文本哈希</td><td class="text-caption">{{ detail.textHash }}</td></tr>
            </tbody>
          </v-table>

          <template v-if="detail.text">
            <h3 class="text-subtitle-2 mb-2">记忆文本</h3>
            <div class="text-body-2 mb-4" style="white-space: pre-wrap">{{ detail.text }}</div>
          </template>

          <template v-if="detail.user">
            <h3 class="text-subtitle-2 mb-2">
              用户消息
              <v-chip size="small" variant="tonal" class="ml-1">{{ detail.user.name || detail.user.role || 'user' }}</v-chip>
            </h3>
            <div class="text-body-2 mb-4" style="white-space: pre-wrap">{{ detail.user.content }}</div>
          </template>

          <template v-if="detail.assistant">
            <h3 class="text-subtitle-2 mb-2">
              助手回复
              <v-chip size="small" variant="tonal" class="ml-1">{{ detail.assistant.name || detail.assistant.role || 'assistant' }}</v-chip>
            </h3>
            <div class="text-body-2" style="white-space: pre-wrap">{{ detail.assistant.content }}</div>
          </template>

          <p v-if="!detail.text && !detail.user && !detail.assistant" class="text-medium-emphasis">
            该条目只有元数据，无文本内容。
          </p>
        </v-card-text>
        <v-card-actions><v-spacer /><v-btn variant="text" @click="detailDialog = false">关闭</v-btn></v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { pageErrorMessage } from '@/utils/mohoPages.mjs';
import { formatEpoch, memoryScopeLabel, normalizeMemoryDetail } from './displayFormat.mjs';

interface MemoryRow {
  id?: string; key?: string; botId?: string; userId?: string; channelId?: string;
  scope?: string; createdAt?: number; textLength?: number; textHash?: string;
  hasEmbedding?: boolean; embeddingModel?: string;
  [key: string]: unknown;
}

type MemoryDetail = ReturnType<typeof normalizeMemoryDetail>;

const loading = ref(false);
const error = ref('');
const notice = ref('');
const detailDialog = ref(false);
const detail = ref<MemoryDetail | null>(null);
const botId = ref('');
const userId = ref('');
const scope = ref('');
const rows = ref<MemoryRow[]>([]);

// 后端 scope 只接受 private / relationship / shared（见 api-routes/memory.ts）。
const scopeItems = [
  { title: '全部', value: '' },
  { title: '私有', value: 'private' },
  { title: '关系', value: 'relationship' },
  { title: '共享', value: 'shared' },
];

const headers = [
  { title: 'ID', key: 'id' },
  { title: 'Bot', key: 'botId' },
  { title: '用户', key: 'userId' },
  { title: '频道', key: 'channelId' },
  { title: '范围', key: 'scope' },
  { title: '文本长度', key: 'textLength' },
  { title: '向量', key: 'hasEmbedding' },
  { title: '创建时间', key: 'createdAt' },
  { title: '操作', key: 'actions', sortable: false },
];

function rowKey(row: MemoryRow): string {
  return String(row.key ?? row.id ?? '');
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const query: Record<string, unknown> = { limit: 50 };
    if (botId.value.trim()) query.botId = botId.value.trim();
    if (userId.value.trim()) query.userId = userId.value.trim();
    if (scope.value) query.scope = scope.value;
    const res = await mohoV1.memoryList({ query: query as never });
    const d = (res.data ?? {}) as Record<string, unknown>;
    rows.value = Array.isArray(d.memories) ? (d.memories as MemoryRow[]) : [];
  } catch (e) {
    error.value = pageErrorMessage(e, '读取记忆失败');
  } finally {
    loading.value = false;
  }
}

async function showDetail(row: MemoryRow) {
  const key = rowKey(row);
  if (!key) { detail.value = normalizeMemoryDetail(row); detailDialog.value = true; return; }
  error.value = '';
  try {
    const res = await mohoV1.memoryGet({ path: { memoryKey: key } });
    detail.value = normalizeMemoryDetail(res.data ?? {});
  } catch (e) {
    error.value = pageErrorMessage(e, '读取记忆详情失败');
    return;
  }
  detailDialog.value = true;
}

async function remove(row: MemoryRow) {
  const key = rowKey(row);
  if (!key) return;
  try {
    await confirmed(
      `删除记忆 ${key}`,
      'DELETE',
      `/api/v1/moho/memory/${encodeURIComponent(key)}`,
      {},
      (h) => mohoV1.memoryDelete({ path: { memoryKey: key }, headers: h }),
    );
    notice.value = '记忆已删除。';
    await load();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = pageErrorMessage(e, '删除记忆失败');
  }
}

onMounted(load);
</script>
