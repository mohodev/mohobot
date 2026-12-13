<template>
  <v-container fluid class="pa-4">
    <div class="d-flex align-center mb-4 flex-wrap ga-2">
      <v-text-field
        v-model="query" label="搜索 trace" density="compact" variant="outlined"
        hide-details clearable style="max-width: 320px" @keyup.enter="load"
      />
      <v-switch v-model="errorsOnly" label="仅错误" color="primary" hide-details inset density="compact" />
      <v-spacer />
      <v-btn variant="tonal" :loading="loading" @click="load">刷新</v-btn>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" class="mb-4">{{ error }}</v-alert>
    <v-card>
      <v-data-table :headers="headers" :items="rows" :loading="loading" density="compact" :items-per-page="20">
        <template #item.status="{ item }">
          <v-chip size="x-small" variant="tonal" :color="item.status === 'error' ? 'error' : 'success'">
            {{ item.status || 'ok' }}
          </v-chip>
        </template>
      </v-data-table>
    </v-card>
  </v-container>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { traceApi } from '@/api/v1';

const loading = ref(false);
const error = ref('');
const query = ref('');
const errorsOnly = ref(false);
const rows = ref<Array<Record<string, any>>>([]);
const headers = [
  { title: '时间', key: 'created_at' },
  { title: 'Trace ID', key: 'trace_id' },
  { title: '会话 (UMO)', key: 'umo' },
  { title: '模型', key: 'model' },
  { title: '状态', key: 'status' },
  { title: '耗时', key: 'duration_ms' },
  { title: '摘要', key: 'summary' },
];

function normalize(item: Record<string, any>): Record<string, any> {
  return {
    created_at: item.created_at ?? item.timestamp ?? item.time ?? '—',
    trace_id: item.trace_id ?? item.id ?? '—',
    umo: item.umo ?? item.session_id ?? item.unified_msg_origin ?? '—',
    model: item.model ?? item.provider_id ?? '—',
    status: item.status ?? (item.error ? 'error' : 'ok'),
    duration_ms: item.duration_ms ?? item.elapsed_ms ?? '—',
    summary: item.summary ?? item.error ?? item.event ?? '',
  };
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await traceApi.history({
      limit: 100,
      ...(query.value ? { query: query.value } : {}),
      ...(errorsOnly.value ? { errors: true } : {}),
    });
    const data = res.data.data as Record<string, any>;
    const items = Array.isArray(data) ? data : (data.items ?? data.traces ?? data.history ?? []);
    rows.value = (items as Array<Record<string, any>>).map(normalize);
  } catch (e) {
    error.value = e instanceof Error ? e.message : '读取 trace 失败';
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>
