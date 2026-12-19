<script setup lang="ts">
import { reactive, ref } from 'vue';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { Alert, Button, Card, Switch, TextField } from '@/ui';
import JsonBox from '../components/JsonBox.vue';
import { errorMessage } from '../shared';
import '../page.css';

const { t } = useI18n();
const form = reactive({
  botId: '',
  userId: '',
  channelId: '',
  guildId: '',
  content: '',
  dm: false,
  mentionsBot: false,
  recentReplies: '0',
});
const busy = ref(false);
const error = ref('');
const result = ref('');

async function run() {
  if (!form.botId.trim() || !form.userId.trim() || !form.channelId.trim() || !form.content.trim()) {
    error.value = t('moho.behavior.missing');
    return;
  }
  busy.value = true;
  error.value = '';
  const body: Record<string, unknown> = {
    botId: form.botId.trim(),
    userId: form.userId.trim(),
    channelId: form.channelId.trim(),
    content: form.content.trim(),
    dm: form.dm,
    mentionsBot: form.mentionsBot,
    recentReplies: Number(form.recentReplies) || 0,
  };
  if (form.guildId.trim()) body.guildId = form.guildId.trim();
  try {
    const res = await mohoV1.behaviorDryRun({ body });
    result.value = JSON.stringify(res.data?.result ?? res.data, null, 2);
  } catch (e) {
    error.value = errorMessage(e, t('moho.behavior.failed'));
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Card>
    <template #header>{{ t('moho.behavior.title') }}</template>
    <div class="p7-stack">
      <Alert v-if="error" variant="error">{{ error }}</Alert>
      <p class="p7-subtitle">{{ t('moho.behavior.intro') }}</p>
      <div class="p7-grid-3">
        <TextField v-model="form.botId" :label="t('moho.shared.botId')" />
        <TextField v-model="form.userId" :label="t('moho.shared.userId')" />
        <TextField v-model="form.channelId" :label="t('moho.shared.channelId')" />
        <TextField v-model="form.guildId" :label="t('moho.behavior.guildOptional')" />
        <TextField v-model="form.recentReplies" :label="t('moho.behavior.recentReplies')" type="number" />
        <div class="p7-row">
          <Switch v-model="form.dm" :label="t('moho.behavior.dm')" />
          <Switch v-model="form.mentionsBot" :label="t('moho.behavior.mentionsBot')" />
        </div>
      </div>
      <TextField v-model="form.content" :label="t('moho.behavior.content')" multiline :rows="2" />
      <div>
        <Button variant="tonal" icon="play" :loading="busy" @click="run">
          {{ t('moho.behavior.run') }}
        </Button>
      </div>
      <JsonBox v-if="result" :value="result" />
    </div>
  </Card>
</template>
