<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { Button, Card, Chip, Menu, type MenuItem } from '@/ui';
import { useI18n } from '@/i18n';
import { statsApi } from '@/api/v1';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { formatBytes } from './settingsLib.mjs';

type CleanupTarget = 'cache' | 'logs' | 'traces' | 'all';

const { t } = useI18n();
const confirm = useConfirmStore();
const toast = useToastStore();

interface StorageBucket {
  size_bytes?: number;
  file_count?: number;
}
const status = ref<{
  cache?: StorageBucket;
  logs?: StorageBucket;
  traces?: StorageBucket;
  total_bytes?: number;
}>({});
const cleaning = ref<CleanupTarget | ''>('');

const targets = computed<{ key: CleanupTarget; label: string }[]>(() => [
  { key: 'cache', label: t('settings.storage.targetCache') },
  { key: 'logs', label: t('settings.storage.targetLogs') },
  { key: 'traces', label: t('settings.storage.targetTraces') },
]);

const menuItems = computed<MenuItem[]>(() => [
  ...targets.value.map((target) => ({
    value: target.key,
    label: `${target.label} · ${formatBytes(status.value[target.key as 'cache']?.size_bytes)}`,
    disabled: Boolean(cleaning.value),
  })),
  {
    value: 'all',
    label: `${t('settings.storage.cleanAll')} · ${formatBytes(status.value.total_bytes)}`,
    dividerBefore: true,
    danger: true,
    disabled: Boolean(cleaning.value),
  },
]);

async function load() {
  try {
    const res = await statsApi.storage();
    if (res.data.status !== 'ok') {
      toast.error(res.data.message || t('settings.storage.statusFailed'));
      return;
    }
    status.value = res.data.data || {};
  } catch (error: any) {
    toast.error(error?.response?.data?.message || t('settings.storage.statusFailed'));
  }
}
onMounted(load);

async function cleanup(target: CleanupTarget) {
  const label =
    target === 'all'
      ? t('settings.storage.cleanAll')
      : targets.value.find((item) => item.key === target)?.label || target;
  const ok = await confirm.confirm({
    title:
      target === 'traces' || target === 'all'
        ? t('settings.storage.confirmWithTraces', { target: label })
        : t('settings.storage.confirm', { target: label }),
    danger: target === 'traces' || target === 'all',
  });
  if (!ok) return;
  cleaning.value = target;
  try {
    const res = await statsApi.cleanupStorage(target);
    if (res.data.status !== 'ok') {
      toast.error(res.data.message || t('settings.storage.cleanupFailed'));
      return;
    }
    const data = res.data.data || {};
    if (data.status) status.value = data.status;
    else await load();
    if (target === 'traces') {
      toast.success(
        t('settings.storage.cleanupTracesSuccess', {
          count: data.removed_traces || 0,
        }),
      );
    } else if (data.removed_traces) {
      toast.success(
        t('settings.storage.cleanupWithTracesSuccess', {
          size: formatBytes(data.removed_bytes),
          count: data.processed_files || 0,
          traces: data.removed_traces,
        }),
      );
    } else {
      toast.success(
        t('settings.storage.cleanupSuccess', {
          size: formatBytes(data.removed_bytes),
          count: data.processed_files || 0,
        }),
      );
    }
  } catch (error: any) {
    toast.error(error?.response?.data?.message || t('settings.storage.cleanupFailed'));
  } finally {
    cleaning.value = '';
  }
}
</script>

<template>
  <Card variant="filled" padding="lg">
    <div class="set-row" style="border-top: 0; padding-top: 0">
      <div class="set-row-label">
        <div class="set-row-title">{{ t('settings.storage.title') }}</div>
        <div class="set-row-hint">
          {{ t('settings.storage.hint', { size: formatBytes(status.total_bytes) }) }}
        </div>
      </div>
      <div class="set-row-control">
        <Chip variant="assist">{{ formatBytes(status.total_bytes) }}</Chip>
        <Menu :items="menuItems" align="end" @select="cleanup($event as CleanupTarget)">
          <template #activator="{ toggle }">
            <Button variant="tonal" icon="trash" :loading="Boolean(cleaning)" @click="toggle">
              {{ t('settings.storage.clean') }}
            </Button>
          </template>
        </Menu>
      </div>
    </div>
  </Card>
</template>
