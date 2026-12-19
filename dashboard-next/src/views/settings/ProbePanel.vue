<script setup lang="ts">
import { ref } from 'vue';
import { Button, Card, Chip, TextField } from '@/ui';
import { useI18n } from '@/i18n';
import { statsApi } from '@/api/v1';
import { useToastStore } from '@/stores/toast';

// GitHub-proxy / PyPI-mirror probes. Measurement only: the backend
// answers cached/applied/persisted=false and nothing here writes the
// tested URL into any config field.
const { t } = useI18n();
const toast = useToastStore();

const ghproxyUrl = ref('');
const pypiUrl = ref('');
const busy = ref('');
const results = ref<Record<string, any>>({});

async function probe(kind: 'ghproxy' | 'pypi', mode: 'test' | 'speed') {
  const url = (kind === 'ghproxy' ? ghproxyUrl.value : pypiUrl.value).trim();
  if (!url) {
    toast.warning(t('settings.probe.urlRequired'));
    return;
  }
  const key = `${kind}-${mode}`;
  busy.value = key;
  try {
    const res =
      kind === 'ghproxy'
        ? await statsApi.probeGhproxy(mode, url)
        : await statsApi.probePypiIndex(mode, url);
    if (res.data.status !== 'ok') {
      toast.error(res.data.message || t('settings.probe.requestFailed'));
      return;
    }
    results.value = { ...results.value, [kind]: { mode, ...res.data.data } };
  } catch (error: any) {
    toast.error(error?.response?.data?.message || t('settings.probe.requestFailed'));
  } finally {
    busy.value = '';
  }
}

function resultLine(kind: string): string {
  const result = results.value[kind];
  if (!result) return '';
  const parts: string[] = [
    result.ok ? t('settings.probe.ok') : t('settings.probe.failed'),
  ];
  if (Number.isFinite(result.latency_ms)) {
    parts.push(t('settings.probe.latency', { ms: Math.round(result.latency_ms) }));
  }
  if (Number.isFinite(result.speed_mbps) && result.speed_mbps > 0) {
    parts.push(
      t('settings.probe.throughput', { mbps: result.speed_mbps.toFixed(2) }),
    );
  }
  if (!result.ok && result.error) parts.push(String(result.error));
  return parts.join(' · ');
}
</script>

<template>
  <Card variant="filled" padding="lg">
    <h3 class="set-card-title">{{ t('settings.probe.title') }}</h3>
    <p class="set-card-hint">{{ t('settings.probe.hint') }}</p>
    <div class="set-stack">
      <div class="set-row">
        <div class="set-row-label">
          <TextField
            v-model="ghproxyUrl"
            icon="globe"
            :label="t('settings.probe.ghproxyUrl')"
            placeholder="https://gh-proxy.example.com"
          />
          <div v-if="results.ghproxy" class="set-row-hint">
            <Chip variant="assist" :selected="results.ghproxy.ok">{{ resultLine('ghproxy') }}</Chip>
          </div>
        </div>
        <div class="set-row-control">
          <Button
            variant="tonal"
            :loading="busy === 'ghproxy-test'"
            :disabled="Boolean(busy)"
            @click="probe('ghproxy', 'test')"
          >
            {{ busy === 'ghproxy-test' ? t('settings.probe.testing') : t('settings.probe.test') }}
          </Button>
          <Button
            variant="tonal"
            icon="gauge"
            :loading="busy === 'ghproxy-speed'"
            :disabled="Boolean(busy)"
            @click="probe('ghproxy', 'speed')"
          >
            {{ busy === 'ghproxy-speed' ? t('settings.probe.measuring') : t('settings.probe.speed') }}
          </Button>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-label">
          <TextField
            v-model="pypiUrl"
            icon="database"
            :label="t('settings.probe.pypiUrl')"
            placeholder="https://pypi.example.com/simple"
          />
          <div v-if="results.pypi" class="set-row-hint">
            <Chip variant="assist" :selected="results.pypi.ok">{{ resultLine('pypi') }}</Chip>
          </div>
        </div>
        <div class="set-row-control">
          <Button
            variant="tonal"
            :loading="busy === 'pypi-test'"
            :disabled="Boolean(busy)"
            @click="probe('pypi', 'test')"
          >
            {{ busy === 'pypi-test' ? t('settings.probe.testing') : t('settings.probe.test') }}
          </Button>
          <Button
            variant="tonal"
            icon="gauge"
            :loading="busy === 'pypi-speed'"
            :disabled="Boolean(busy)"
            @click="probe('pypi', 'speed')"
          >
            {{ busy === 'pypi-speed' ? t('settings.probe.measuring') : t('settings.probe.speed') }}
          </Button>
        </div>
      </div>
      <p v-if="results.ghproxy || results.pypi" class="set-muted">
        {{ t('settings.probe.notApplied') }}
      </p>
    </div>
  </Card>
</template>
