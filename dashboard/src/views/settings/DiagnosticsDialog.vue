<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { Button, Checkbox, Dialog, Select, TextField } from '@/ui';
import { useI18n } from '@/i18n';
import { logApi } from '@/api/v1';
import { useToastStore } from '@/stores/toast';

// Diagnostics bundle export: time range + redaction choice, downloaded
// as a blob. Filename comes from Content-Disposition when present.
const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();
const { t } = useI18n();
const toast = useToastStore();

const exporting = ref(false);
const hint = ref<'stillExporting' | 'largeExport' | null>(null);
let timers: ReturnType<typeof setTimeout>[] = [];
const redact = ref(true);
const timeRange = ref('86400');
const startTime = ref('');
const endTime = ref('');

const rangeOptions = computed(() => [
  { value: '3600', label: t('settings.diagnostics.lastHour') },
  { value: '43200', label: t('settings.diagnostics.last12Hours') },
  { value: '86400', label: t('settings.diagnostics.lastDay') },
  { value: '259200', label: t('settings.diagnostics.last3Days') },
  { value: 'custom', label: t('settings.diagnostics.customRange') },
]);

const rangeError = computed(() => {
  if (timeRange.value !== 'custom') return '';
  const start = new Date(startTime.value).getTime();
  const end = new Date(endTime.value).getTime();
  return Number.isFinite(start) && Number.isFinite(end) && start < end
    ? ''
    : t('settings.diagnostics.rangeError');
});

function localInputValue(timestamp: number): string {
  const date = new Date(timestamp);
  return new Date(timestamp - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 19);
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    redact.value = true;
    timeRange.value = '86400';
    const now = Math.floor(Date.now() / 1000) * 1000;
    startTime.value = localInputValue(now - 24 * 60 * 60 * 1000);
    endTime.value = localInputValue(now);
  },
);

onBeforeUnmount(() => {
  timers.forEach(clearTimeout);
  timers = [];
});

async function exportBundle() {
  if (rangeError.value || exporting.value) return;
  exporting.value = true;
  hint.value = null;
  timers = [
    setTimeout(() => (hint.value = 'stillExporting'), 5000),
    setTimeout(() => (hint.value = 'largeExport'), 10000),
  ];
  try {
    const custom = timeRange.value === 'custom';
    const end = custom
      ? Math.floor(new Date(endTime.value).getTime() / 1000)
      : Math.floor(Date.now() / 1000);
    const start = custom
      ? Math.floor(new Date(startTime.value).getTime() / 1000)
      : end - Number(timeRange.value);
    const response = await logApi.exportArchive(redact.value, start, end);
    const disposition = String(response.headers['content-disposition'] || '');
    const url = URL.createObjectURL(response.data);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download =
      disposition.match(/filename="?([^";]+)"?/)?.[1] || 'moa-diagnostics.zip';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    emit('update:modelValue', false);
  } catch {
    toast.error(t('settings.diagnostics.failed'));
  } finally {
    timers.forEach(clearTimeout);
    timers = [];
    hint.value = null;
    exporting.value = false;
  }
}
</script>

<template>
  <Dialog
    :model-value="modelValue"
    :title="t('settings.diagnostics.title')"
    :width="500"
    :persistent="exporting"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="set-stack">
      <p class="set-muted" style="margin: 0">{{ t('settings.diagnostics.contents') }}</p>
      <Select
        v-model="timeRange"
        :options="rangeOptions"
        :label="t('settings.diagnostics.timeRange')"
        :disabled="exporting"
      />
      <template v-if="timeRange === 'custom'">
        <TextField
          v-model="startTime"
          type="datetime-local"
          :label="t('settings.diagnostics.startTime')"
          :disabled="exporting"
        />
        <TextField
          v-model="endTime"
          type="datetime-local"
          :label="t('settings.diagnostics.endTime')"
          :error="rangeError"
          :hint="t('settings.diagnostics.rangeHint')"
          :disabled="exporting"
        />
      </template>
      <Checkbox v-model="redact" :label="t('settings.diagnostics.redact')" :disabled="exporting" />
      <div class="set-alert" :class="redact ? 'is-info' : 'is-warning'">
        {{ t(redact ? 'settings.diagnostics.privacy' : 'settings.diagnostics.rawPrivacy') }}
      </div>
      <p v-if="exporting && hint" class="set-muted" role="status">
        {{ t(`settings.diagnostics.${hint}`) }}
      </p>
    </div>
    <template #actions>
      <Button variant="text" :disabled="exporting" @click="emit('update:modelValue', false)">
        {{ t('common.cancel') }}
      </Button>
      <Button
        variant="filled"
        icon="download"
        :loading="exporting"
        :disabled="Boolean(rangeError)"
        @click="exportBundle"
      >
        {{ t('settings.diagnostics.download') }}
      </Button>
    </template>
  </Dialog>
</template>
