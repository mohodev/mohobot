<template>
  <v-card class="mb-4">
    <v-card-title>记忆治理（表达记忆 / 语义记忆）</v-card-title>
    <v-card-text>
      <v-alert v-if="error" type="error" variant="tonal" class="mb-3">{{ error }}</v-alert>
      <v-alert v-if="notice" type="success" variant="tonal" class="mb-3">{{ notice }}</v-alert>
      <p class="text-body-2 text-medium-emphasis mb-3">
        长期/情景记忆列表与删除在「人格设定 → 记忆」，黑话审核在「人格设定 → 黑话」。
        这里补此前无入口的表达记忆（expression）审核与语义记忆（semantic）治理：
        导出为脱敏 JSONL，批量删除进回收站可恢复。所有写操作需输入「确认」。
      </p>
      <div class="d-flex flex-wrap ga-2 mb-3">
        <v-text-field v-model="botId" label="Bot ID（必填）" variant="outlined" density="compact" hide-details style="max-width: 200px" />
        <v-text-field v-model="userId" label="用户 ID（可选过滤）" variant="outlined" density="compact" hide-details style="max-width: 200px" />
        <v-select v-model="status" :items="statusItems" label="表达状态" variant="outlined" density="compact" hide-details style="max-width: 160px" />
        <v-btn variant="tonal" :loading="busy === 'list'" @click="loadExpressions">表达记忆列表</v-btn>
        <v-btn variant="tonal" :loading="busy === 'recycle'" @click="loadRecycle">回收站</v-btn>
        <v-btn variant="tonal" :loading="busy === 'export'" @click="exportBoth">导出脱敏 JSONL</v-btn>
      </div>

      <v-data-table v-if="rows.length" :headers="headers" :items="rows" density="compact" :items-per-page="15" class="mb-3">
        <template #item.status="{ item }"><v-chip size="small" variant="tonal">{{ item.status || '—' }}</v-chip></template>
        <template #item.text="{ item }"><span class="text-body-2">{{ item.text || item.normalized || '—' }}</span></template>
        <template #item.actions="{ item }">
          <v-btn v-if="mode === 'list'" size="small" variant="text" @click="decide(item, true)">批准</v-btn>
          <v-btn v-if="mode === 'list'" size="small" variant="text" color="error" @click="decide(item, false)">拒绝</v-btn>
          <v-btn v-if="mode === 'recycle'" size="small" variant="text" @click="restore(item)">恢复</v-btn>
        </template>
        <template #no-data><p class="text-medium-emphasis py-4">暂无记录。</p></template>
      </v-data-table>
      <p v-else class="text-medium-emphasis mb-3">填写 Bot ID 后加载列表或回收站。</p>

      <v-divider class="my-3" />
      <div class="text-subtitle-2 mb-2">批量删除（进回收站）</div>
      <div class="d-flex flex-wrap ga-2 mb-3">
        <v-text-field v-model="channelId" label="频道 ID（可选）" variant="outlined" density="compact" hide-details style="max-width: 200px" />
        <v-btn color="error" variant="tonal" :loading="busy === 'bulk-expr'" @click="bulkDelete('expressions')">批量删表达记忆</v-btn>
        <v-btn color="error" variant="tonal" :loading="busy === 'bulk-sem'" @click="bulkDelete('semantic')">批量删语义记忆</v-btn>
      </div>
      <p class="text-caption text-medium-emphasis mb-3">
        表达记忆按 Bot +（用户/频道）过滤；语义记忆至少要给用户或频道其一。删除前会二次确认。
      </p>

      <div class="text-subtitle-2 mb-2">语义记忆导入预检（只校验不落盘）</div>
      <v-textarea v-model="importText" label="粘贴 JSONL" variant="outlined" density="compact" rows="4" />
      <v-btn variant="tonal" :loading="busy === 'import'" :disabled="!importText.trim()" @click="importDryRun">预检</v-btn>
      <pre v-if="result" class="result-box mt-3">{{ result }}</pre>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { pageErrorMessage } from '@/utils/mohoPages.mjs';

interface Row { id?: string; userId?: string; status?: string; text?: string; normalized?: string; kind?: string; [k: string]: unknown }

const botId = ref('');
const userId = ref('');
const channelId = ref('');
const status = ref('');
const statusItems = [
  { title: '全部', value: '' }, { title: '待审 pending', value: 'pending' },
  { title: '已批准 approved', value: 'approved' }, { title: '已拒绝 rejected', value: 'rejected' },
  { title: '已被取代 superseded', value: 'superseded' },
];
const rows = ref<Row[]>([]);
const mode = ref<'list' | 'recycle'>('list');
const busy = ref('');
const error = ref('');
const notice = ref('');
const importText = ref('');
const result = ref('');
const headers = [
  { title: '类型', key: 'kind' }, { title: '用户', key: 'userId' },
  { title: '状态', key: 'status' }, { title: '内容', key: 'text', sortable: false },
  { title: 'ID', key: 'id' }, { title: '操作', key: 'actions', sortable: false },
];

function needBot(): boolean {
  if (botId.value.trim()) return true;
  error.value = '请填写 Bot ID。';
  return false;
}
function fail(e: unknown, fallback: string) {
  if (e instanceof Error && e.message === '操作已取消') return;
  error.value = pageErrorMessage(e, fallback);
}
function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

async function loadExpressions() {
  if (!needBot()) return;
  busy.value = 'list'; error.value = '';
  try {
    const query: Record<string, string> = { botId: botId.value.trim() };
    if (userId.value.trim()) query.userId = userId.value.trim();
    if (status.value) query.status = status.value;
    const res = await mohoV1.expressionsList({ query });
    const d = (res.data ?? {}) as Record<string, unknown>;
    rows.value = (Array.isArray(d.records) ? d.records : []).map((r) => ({ kind: 'expression', ...(r as Row) }));
    mode.value = 'list';
    notice.value = `表达记忆 ${rows.value.length} 条。`;
  } catch (e) { fail(e, '读取表达记忆失败'); } finally { busy.value = ''; }
}

async function loadRecycle() {
  if (!needBot()) return;
  busy.value = 'recycle'; error.value = '';
  try {
    const [expr, sem] = await Promise.all([
      mohoV1.expressionsRecycleBin({ query: { botId: botId.value.trim() } }),
      mohoV1.semanticRecycleBin({ query: { botId: botId.value.trim() } }),
    ]);
    const pick = (res: { data?: Record<string, unknown> }, kind: string) =>
      (Array.isArray(res.data?.records) ? res.data.records : []).map((r) => ({ kind, ...(r as Row) }));
    rows.value = [...pick(expr, 'expression'), ...pick(sem, 'semantic')];
    mode.value = 'recycle';
    notice.value = `回收站 ${rows.value.length} 条（表达 + 语义）。`;
  } catch (e) { fail(e, '读取回收站失败'); } finally { busy.value = ''; }
}

async function decide(row: Row, approve: boolean) {
  const body = { botId: botId.value.trim(), userId: String(row.userId ?? userId.value.trim()), id: String(row.id ?? '') };
  if (!body.userId || !body.id) { error.value = '该记录缺少 userId/id，无法审核。'; return; }
  const path = approve ? '/api/v1/moho/memory/expressions/approve' : '/api/v1/moho/memory/expressions/reject';
  try {
    await confirmed(`${approve ? '批准' : '拒绝'}表达记忆 ${body.id}`, 'POST', path, body,
      (h) => (approve ? mohoV1.expressionsApprove({ body, headers: h }) : mohoV1.expressionsReject({ body, headers: h })));
    notice.value = approve ? '已批准。' : '已拒绝。';
    await loadExpressions();
  } catch (e) { fail(e, '审核失败'); }
}

async function restore(row: Row) {
  const body = { botId: botId.value.trim(), userId: String(row.userId ?? ''), id: String(row.id ?? '') };
  if (!body.userId || !body.id) { error.value = '该记录缺少 userId/id，无法恢复。'; return; }
  const semantic = row.kind === 'semantic';
  const path = semantic ? '/api/v1/moho/memory/semantic/restore' : '/api/v1/moho/memory/expressions/restore';
  try {
    await confirmed(`恢复${semantic ? '语义' : '表达'}记忆 ${body.id}`, 'POST', path, body,
      (h) => (semantic ? mohoV1.semanticRestore({ body, headers: h }) : mohoV1.expressionsRestore({ body, headers: h })));
    notice.value = '已恢复。';
    await loadRecycle();
  } catch (e) { fail(e, '恢复失败（可能已过期）'); }
}

async function exportBoth() {
  if (!needBot()) return;
  busy.value = 'export'; error.value = '';
  try {
    const [expr, sem] = await Promise.all([
      mohoV1.expressionsExport({ query: { botId: botId.value.trim(), ...(status.value ? { status: status.value } : {}) } }),
      mohoV1.semanticExport({ query: { botId: botId.value.trim() } }),
    ]);
    download(`expressions-${botId.value.trim()}.jsonl`, String(expr.data?.data ?? ''));
    download(`semantic-${botId.value.trim()}.jsonl`, String(sem.data?.data ?? ''));
    notice.value = '已导出脱敏 JSONL（表达 + 语义各一份）。';
  } catch (e) { fail(e, '导出失败'); } finally { busy.value = ''; }
}

async function bulkDelete(kind: 'expressions' | 'semantic') {
  if (!needBot()) return;
  const body: Record<string, unknown> = { botId: botId.value.trim() };
  if (userId.value.trim()) body.userId = userId.value.trim();
  if (channelId.value.trim()) body.channelId = channelId.value.trim();
  if (kind === 'semantic' && !body.userId && !body.channelId) {
    error.value = '语义记忆批量删除至少填写用户 ID 或频道 ID。';
    return;
  }
  const path = `/api/v1/moho/memory/${kind}/bulk-delete`;
  busy.value = kind === 'expressions' ? 'bulk-expr' : 'bulk-sem';
  try {
    const res = await confirmed(`批量删除${kind === 'expressions' ? '表达' : '语义'}记忆（进回收站）`, 'POST', path, body,
      (h) => (kind === 'expressions' ? mohoV1.expressionsBulkDelete({ body, headers: h }) : mohoV1.semanticBulkDelete({ body, headers: h })));
    notice.value = `已删除 ${String(res.data?.deleted ?? '?')} 条（回收站可恢复）。`;
  } catch (e) { fail(e, '批量删除失败'); } finally { busy.value = ''; }
}

async function importDryRun() {
  busy.value = 'import'; error.value = '';
  try {
    const res = await mohoV1.semanticImportDryRun({ body: { data: importText.value } });
    result.value = JSON.stringify(res.data?.result ?? res.data, null, 2);
    notice.value = '预检完成（未落盘；后端无正式导入端点）。';
  } catch (e) { fail(e, '预检失败'); } finally { busy.value = ''; }
}
</script>

<style scoped>
.result-box { max-height: 260px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
</style>
