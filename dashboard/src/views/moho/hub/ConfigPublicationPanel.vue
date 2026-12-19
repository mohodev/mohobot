<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1, type MohoV1CallOptions } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { Alert, Button, Card, TextField } from '@/ui';
import JsonBox from '../components/JsonBox.vue';
import { errorMessage, isCancelled, parseJsonObject } from '../shared';
import '../page.css';

const { t } = useI18n();
const busy = ref('');
const error = ref('');
const notice = ref('');
const publication = ref<unknown>(null);
const receipts = ref<unknown>(null);
const bodyText = ref('{}');

async function load() {
  busy.value = 'load';
  error.value = '';
  const [pub, rec] = await Promise.allSettled([
    mohoV1.configPublication(),
    mohoV1.configActivationReceipts(),
  ]);
  if (pub.status === 'fulfilled') publication.value = pub.value.data?.publication ?? null;
  else error.value = errorMessage(pub.reason, t('moho.configPub.loadFailed'));
  receipts.value =
    rec.status === 'fulfilled'
      ? (rec.value.data?.receipts ?? null)
      : t('moho.configPub.receiptsUnavailable', {
          msg: errorMessage(rec.reason, t('moho.shared.readFailed')),
        });
  busy.value = '';
}

type Kind = 'publish' | 'ack' | 'rollback' | 'receipt';
async function act(kind: Kind) {
  const body = parseJsonObject(bodyText.value);
  if (!body) {
    error.value = t('moho.configPub.bodyInvalid');
    return;
  }
  const routes: Record<
    Kind,
    [string, string, (options: MohoV1CallOptions) => Promise<unknown>]
  > = {
    publish: ['/api/v1/moho/config/publish', t('moho.configPub.publishLabel'), mohoV1.configPublish],
    ack: ['/api/v1/moho/config/ack', t('moho.configPub.ackLabel'), mohoV1.configAck],
    rollback: ['/api/v1/moho/config/rollback', t('moho.configPub.rollbackLabel'), mohoV1.configRollback],
    receipt: ['/api/v1/moho/config/activation-receipt', t('moho.configPub.receiptLabel'), mohoV1.configActivationReceipt],
  };
  const [path, label, fn] = routes[kind];
  busy.value = kind;
  error.value = '';
  notice.value = '';
  try {
    await confirmed(label, 'POST', path, body, (h) => fn({ body, headers: h }));
    notice.value = t('moho.configPub.done', { label });
    await load();
  } catch (e) {
    if (!isCancelled(e)) {
      error.value = errorMessage(e, t('moho.configPub.failed', { label }));
    }
  } finally {
    busy.value = '';
  }
}

onMounted(load);
</script>

<template>
  <Card>
    <template #header>
      <span>{{ t('moho.configPub.title') }}</span>
      <span class="p7-spacer" />
      <Button variant="tonal" icon="refresh" :loading="busy === 'load'" @click="load">
        {{ t('moho.configPub.refreshStatus') }}
      </Button>
    </template>
    <div class="p7-stack">
      <Alert v-if="error" variant="error">{{ error }}</Alert>
      <Alert v-if="notice" variant="success">{{ notice }}</Alert>
      <p class="p7-subtitle">{{ t('moho.configPub.intro') }}</p>
      <JsonBox :value="{ publication, receipts }" />
      <TextField v-model="bodyText" :label="t('moho.configPub.bodyLabel')" multiline :rows="3" />
      <div class="p7-row">
        <Button variant="tonal" icon="send" :loading="busy === 'publish'" @click="act('publish')">
          {{ t('moho.configPub.publish') }}
        </Button>
        <Button variant="tonal" icon="check" :loading="busy === 'ack'" @click="act('ack')">
          {{ t('moho.configPub.ack') }}
        </Button>
        <Button variant="outlined" icon="refresh" :loading="busy === 'rollback'" @click="act('rollback')">
          {{ t('moho.configPub.rollback') }}
        </Button>
        <Button variant="tonal" icon="file" :loading="busy === 'receipt'" @click="act('receipt')">
          {{ t('moho.configPub.receipt') }}
        </Button>
      </div>
    </div>
  </Card>
</template>
