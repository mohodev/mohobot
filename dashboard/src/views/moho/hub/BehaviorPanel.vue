<template>
  <v-card class="mb-4">
    <v-card-title>社交决策干跑（Behavior Dry-Run）</v-card-title>
    <v-card-text>
      <v-alert v-if="error" type="error" variant="tonal" class="mb-3">{{ error }}</v-alert>
      <p class="text-body-2 text-medium-emphasis mb-3">
        用当前世界/设备/好感度状态演算「这条消息回不回」，不发送、不落盘。
        这是规则层社交决策；Message Planner / decision provider / Talk Governor 的开关在上方，
        披露审计在「数据与日志 → 会话」。Planner 与 Governor 的实时内部状态后端未暴露，只能看开关与审计。
      </p>
      <v-row>
        <v-col cols="12" sm="4"><v-text-field v-model="form.botId" label="Bot ID" variant="outlined" density="compact" hide-details /></v-col>
        <v-col cols="12" sm="4"><v-text-field v-model="form.userId" label="用户 ID" variant="outlined" density="compact" hide-details /></v-col>
        <v-col cols="12" sm="4"><v-text-field v-model="form.channelId" label="频道 ID" variant="outlined" density="compact" hide-details /></v-col>
        <v-col cols="12" sm="4"><v-text-field v-model="form.guildId" label="服务器 ID（可选）" variant="outlined" density="compact" hide-details /></v-col>
        <v-col cols="12" sm="4"><v-text-field v-model.number="form.recentReplies" label="近期回复数" type="number" variant="outlined" density="compact" hide-details /></v-col>
        <v-col cols="12" sm="4" class="d-flex ga-4">
          <v-switch v-model="form.dm" label="私信" density="compact" hide-details />
          <v-switch v-model="form.mentionsBot" label="@ 了 bot" density="compact" hide-details />
        </v-col>
        <v-col cols="12"><v-textarea v-model="form.content" label="消息内容" variant="outlined" density="compact" rows="2" hide-details /></v-col>
      </v-row>
      <v-btn class="mt-3" color="primary" variant="tonal" :loading="busy" @click="run">演算</v-btn>
      <pre v-if="result" class="result-box mt-3">{{ result }}</pre>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { mohoV1 } from '@/api/moho-v1';
import { pageErrorMessage } from '@/utils/mohoPages.mjs';

const form = reactive({ botId: '', userId: '', channelId: '', guildId: '', content: '', dm: false, mentionsBot: false, recentReplies: 0 });
const busy = ref(false);
const error = ref('');
const result = ref('');

async function run() {
  if (!form.botId.trim() || !form.userId.trim() || !form.channelId.trim() || !form.content.trim()) {
    error.value = '请填写 Bot ID、用户 ID、频道 ID 与消息内容。';
    return;
  }
  busy.value = true; error.value = '';
  const body: Record<string, unknown> = {
    botId: form.botId.trim(), userId: form.userId.trim(), channelId: form.channelId.trim(),
    content: form.content.trim(), dm: form.dm, mentionsBot: form.mentionsBot,
    recentReplies: Number(form.recentReplies) || 0,
  };
  if (form.guildId.trim()) body.guildId = form.guildId.trim();
  try {
    const res = await mohoV1.behaviorDryRun({ body });
    result.value = JSON.stringify(res.data?.result ?? res.data, null, 2);
  } catch (e) {
    error.value = pageErrorMessage(e, '干跑失败');
  } finally { busy.value = false; }
}
</script>

<style scoped>
.result-box { max-height: 300px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
</style>
