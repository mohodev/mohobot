<script setup lang="ts">
import { computed, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { Alert, Button, Card, Select, Switch, TextField } from '@/ui';
import JsonBox from '../components/JsonBox.vue';
import { errorMessage, isCancelled } from '../shared';
import '../page.css';

const { t } = useI18n();
const itemsText = ref('');
const dryRun = ref(true);
const onConflict = ref('skip');
const conflictItems = computed(() => [
  { label: t('moho.characters.skip'), value: 'skip' },
  { label: t('moho.characters.overwrite'), value: 'overwrite' },
]);
const crossIds = ref('');
const crossTopic = ref('');
const crossBotId = ref('');
const busy = ref('');
const error = ref('');
const notice = ref('');
const result = ref('');

function fail(e: unknown, fallback: string) {
  if (!isCancelled(e)) error.value = errorMessage(e, fallback);
}

async function importChars() {
  let items: unknown;
  try {
    items = JSON.parse(itemsText.value);
  } catch {
    error.value = t('moho.characters.invalidJson');
    return;
  }
  if (!Array.isArray(items) || !items.length) {
    error.value = t('moho.characters.needArray');
    return;
  }
  const body = { items, dryRun: dryRun.value, onConflict: onConflict.value };
  busy.value = 'import';
  error.value = '';
  notice.value = '';
  try {
    const res = await confirmed(
      t(dryRun.value ? 'moho.characters.importConfirmDry' : 'moho.characters.importConfirm', {
        count: items.length,
      }),
      'POST',
      '/api/v1/moho/characters/import',
      body,
      (h) => mohoV1.charactersImport({ body, headers: h }),
    );
    result.value = JSON.stringify(res.data?.report ?? res.data, null, 2);
    notice.value = t(dryRun.value ? 'moho.characters.previewDone' : 'moho.characters.importDone');
  } catch (e) {
    fail(e, t('moho.characters.importFailed'));
  } finally {
    busy.value = '';
  }
}

async function crossChat() {
  const characterIds = crossIds.value
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (characterIds.length < 2 || !crossTopic.value.trim()) {
    error.value = t('moho.characters.crossMissing');
    return;
  }
  const body: Record<string, unknown> = {
    characterIds,
    topic: crossTopic.value.trim(),
  };
  if (crossBotId.value.trim()) body.botId = crossBotId.value.trim();
  busy.value = 'cross';
  error.value = '';
  notice.value = '';
  try {
    const res = await mohoV1.charactersCrossChat({ body });
    result.value = JSON.stringify(res.data?.result ?? res.data, null, 2);
    notice.value = t('moho.characters.crossDone');
  } catch (e) {
    fail(e, t('moho.characters.crossFailed'));
  } finally {
    busy.value = '';
  }
}
</script>

<template>
  <Card>
    <template #header>{{ t('moho.characters.title') }}</template>
    <div class="p7-stack">
      <Alert v-if="error" variant="error">{{ error }}</Alert>
      <Alert v-if="notice" variant="success">{{ notice }}</Alert>
      <div>
        <h3 class="p7-section-title">{{ t('moho.characters.importTitle') }}</h3>
        <TextField
          v-model="itemsText"
          :label="t('moho.characters.importLabel')"
          multiline
          :rows="4"
        />
        <div class="p7-row" style="margin-top: var(--moa-space-3)">
          <Switch v-model="dryRun" :label="t('moho.characters.dryRun')" />
          <div class="p7-field-narrow">
            <Select
              v-model="onConflict"
              :options="conflictItems"
              :label="t('moho.characters.onConflict')"
            />
          </div>
          <Button variant="tonal" icon="upload" :loading="busy === 'import'" @click="importChars">
            {{ t('moho.characters.import') }}
          </Button>
        </div>
      </div>
      <hr class="p7-divider" />
      <div>
        <h3 class="p7-section-title">{{ t('moho.characters.crossTitle') }}</h3>
        <div class="p7-grid-3">
          <TextField v-model="crossIds" :label="t('moho.characters.crossIds')" />
          <TextField v-model="crossTopic" :label="t('moho.characters.topic')" />
          <TextField v-model="crossBotId" :label="t('moho.characters.crossBotOptional')" />
        </div>
        <div class="p7-row" style="margin-top: var(--moa-space-3)">
          <Button variant="tonal" icon="message" :loading="busy === 'cross'" @click="crossChat">
            {{ t('moho.characters.crossStart') }}
          </Button>
          <span class="p7-small p7-muted">{{ t('moho.characters.crossNote') }}</span>
        </div>
      </div>
      <JsonBox v-if="result" :value="result" />
    </div>
  </Card>
</template>
