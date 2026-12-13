<template>
  <v-card class="mb-4">
    <v-card-title>角色导入 / 跨角色聊天</v-card-title>
    <v-card-text>
      <v-alert v-if="error" type="error" variant="tonal" class="mb-3">{{ error }}</v-alert>
      <v-alert v-if="notice" type="success" variant="tonal" class="mb-3">{{ notice }}</v-alert>
      <div class="text-subtitle-2 mb-2">批量导入角色（JSON 数组：name / prompt 必填，id / source 可选）</div>
      <v-textarea v-model="itemsText" label='[{"name":"…","prompt":"…"}]' variant="outlined" density="compact" rows="4" />
      <div class="d-flex flex-wrap align-center ga-4">
        <v-switch v-model="dryRun" label="只预检（dry-run）" density="compact" hide-details />
        <v-select v-model="onConflict" :items="conflictItems" label="冲突时" variant="outlined" density="compact" hide-details style="max-width: 180px" />
        <v-btn color="primary" variant="tonal" :loading="busy === 'import'" @click="importChars">导入</v-btn>
      </div>
      <v-divider class="my-4" />
      <div class="text-subtitle-2 mb-2">跨角色聊天（至少两个角色 ID，逗号分隔）</div>
      <v-row>
        <v-col cols="12" sm="5"><v-text-field v-model="crossIds" label="角色 ID（逗号分隔）" variant="outlined" density="compact" hide-details /></v-col>
        <v-col cols="12" sm="4"><v-text-field v-model="crossTopic" label="话题" variant="outlined" density="compact" hide-details /></v-col>
        <v-col cols="12" sm="3"><v-text-field v-model="crossBotId" label="Bot ID（可选）" variant="outlined" density="compact" hide-details /></v-col>
      </v-row>
      <v-btn class="mt-3" variant="tonal" :loading="busy === 'cross'" @click="crossChat">开始跨聊</v-btn>
      <p class="text-caption text-medium-emphasis mt-2">跨聊会真实调用模型生成对话；后端未注入 cross-chat 时返回 409 并如实报错。</p>
      <pre v-if="result" class="result-box mt-3">{{ result }}</pre>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { pageErrorMessage } from '@/utils/mohoPages.mjs';

const itemsText = ref('');
const dryRun = ref(true);
const onConflict = ref('skip');
const conflictItems = [{ title: '跳过 skip', value: 'skip' }, { title: '覆盖 overwrite', value: 'overwrite' }];
const crossIds = ref('');
const crossTopic = ref('');
const crossBotId = ref('');
const busy = ref('');
const error = ref('');
const notice = ref('');
const result = ref('');

function fail(e: unknown, fallback: string) {
  if (e instanceof Error && e.message === '操作已取消') return;
  error.value = pageErrorMessage(e, fallback);
}

async function importChars() {
  let items: unknown;
  try { items = JSON.parse(itemsText.value); } catch { error.value = '导入内容不是合法 JSON。'; return; }
  if (!Array.isArray(items) || !items.length) { error.value = '导入内容须是非空 JSON 数组。'; return; }
  const body = { items, dryRun: dryRun.value, onConflict: onConflict.value };
  busy.value = 'import'; error.value = '';
  try {
    const res = await confirmed(`导入 ${items.length} 个角色${dryRun.value ? '（预检）' : ''}`,
      'POST', '/api/v1/moho/characters/import', body,
      (h) => mohoV1.charactersImport({ body, headers: h }));
    result.value = JSON.stringify(res.data?.report ?? res.data, null, 2);
    notice.value = dryRun.value ? '预检完成，未写入。' : '导入完成，见报告。';
  } catch (e) { fail(e, '导入失败'); } finally { busy.value = ''; }
}

async function crossChat() {
  const characterIds = crossIds.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
  if (characterIds.length < 2 || !crossTopic.value.trim()) {
    error.value = '请填写至少两个角色 ID 与话题。';
    return;
  }
  const body: Record<string, unknown> = { characterIds, topic: crossTopic.value.trim() };
  if (crossBotId.value.trim()) body.botId = crossBotId.value.trim();
  busy.value = 'cross'; error.value = '';
  try {
    const res = await mohoV1.charactersCrossChat({ body });
    result.value = JSON.stringify(res.data?.result ?? res.data, null, 2);
    notice.value = '跨聊完成。';
  } catch (e) { fail(e, '跨聊失败'); } finally { busy.value = ''; }
}
</script>

<style scoped>
.result-box { max-height: 320px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
</style>
