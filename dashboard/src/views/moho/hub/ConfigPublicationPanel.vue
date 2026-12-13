<template>
  <v-card class="mb-4">
    <v-card-title class="d-flex align-center">
      配置发布（Publication）
      <v-spacer />
      <v-btn variant="tonal" :loading="busy === 'load'" @click="load">刷新状态</v-btn>
    </v-card-title>
    <v-card-text>
      <v-alert v-if="error" type="error" variant="tonal" class="mb-3">{{ error }}</v-alert>
      <v-alert v-if="notice" type="success" variant="tonal" class="mb-3">{{ notice }}</v-alert>
      <p class="text-body-2 text-medium-emphasis mb-3">
        配置发布/确认/回滚与激活回执。此前无 UI 入口；未配置发布适配器时后端返回
        publication=null 或 409，这里如实显示。请求体为 JSON 对象，结构以后端校验为准，写操作需确认。
      </p>
      <pre class="result-box mb-3">{{ JSON.stringify({ publication, receipts }, null, 2) }}</pre>
      <v-textarea v-model="bodyText" label="请求体 JSON 对象" variant="outlined" density="compact" rows="3" />
      <div class="d-flex flex-wrap ga-2">
        <v-btn color="primary" variant="tonal" :loading="busy === 'publish'" @click="act('publish')">发布</v-btn>
        <v-btn variant="tonal" :loading="busy === 'ack'" @click="act('ack')">确认（ack）</v-btn>
        <v-btn color="warning" variant="tonal" :loading="busy === 'rollback'" @click="act('rollback')">回滚</v-btn>
        <v-btn variant="tonal" :loading="busy === 'receipt'" @click="act('receipt')">记录激活回执</v-btn>
      </div>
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
const publication = ref<unknown>(null);
const receipts = ref<unknown>(null);
const bodyText = ref('{}');

async function load() {
  busy.value = 'load'; error.value = '';
  const [pub, rec] = await Promise.allSettled([mohoV1.configPublication(), mohoV1.configActivationReceipts()]);
  if (pub.status === 'fulfilled') publication.value = pub.value.data?.publication ?? null;
  else error.value = pageErrorMessage(pub.reason, '读取发布状态失败');
  receipts.value = rec.status === 'fulfilled'
    ? (rec.value.data?.receipts ?? null)
    : `回执不可用：${pageErrorMessage(rec.reason, '读取失败')}`;
  busy.value = '';
}

async function act(kind: 'publish' | 'ack' | 'rollback' | 'receipt') {
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(bodyText.value || '{}') as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    body = parsed as Record<string, unknown>;
  } catch { error.value = '请求体须是 JSON 对象。'; return; }
  const routes = {
    publish: ['/api/v1/moho/config/publish', '发布配置', mohoV1.configPublish],
    ack: ['/api/v1/moho/config/ack', '确认配置发布', mohoV1.configAck],
    rollback: ['/api/v1/moho/config/rollback', '回滚配置发布', mohoV1.configRollback],
    receipt: ['/api/v1/moho/config/activation-receipt', '记录激活回执', mohoV1.configActivationReceipt],
  } as const;
  const [path, label, fn] = routes[kind];
  busy.value = kind; error.value = '';
  try {
    await confirmed(label, 'POST', path, body, (h) => fn({ body, headers: h }));
    notice.value = `${label}完成。`;
    await load();
  } catch (e) {
    if (!(e instanceof Error && e.message === '操作已取消')) error.value = pageErrorMessage(e, `${label}失败`);
  } finally { busy.value = ''; }
}

onMounted(load);
</script>

<style scoped>
.result-box { max-height: 280px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
</style>
