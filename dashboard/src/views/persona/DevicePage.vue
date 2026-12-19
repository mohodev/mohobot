<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { Alert, Button, Card, Select, Switch, TextField, Tile } from '@/ui';

const { t } = useI18n();
const toast = useToastStore();

interface DeviceState {
  battery?: number;
  charging?: boolean;
  network?: string;
  screen?: string;
  doNotDisturb?: boolean;
  activity?: string;
  lastSeenAt?: string;
  notificationCount?: number;
}

const loading = ref(false);
const submitting = ref(false);
const error = ref('');
const device = ref<DeviceState | null>(null);
// Tri-state draft: '' / undefined means "leave unchanged" for selects
// and battery; switches use a separate "touched" flag via select-like
// tri-state stored as string.
const draft = reactive({
  battery: '',
  network: '',
  activity: '',
  screen: '',
  charging: '',
  doNotDisturb: '',
});

const unchangedOption = computed(() => ({
  value: '',
  label: t('persona.device.unchanged'),
}));
const networkOptions = computed(() => [
  unchangedOption.value,
  ...['wifi', 'cellular', 'weak', 'offline'].map((v) => ({ value: v, label: v })),
]);
const activityOptions = computed(() => [
  unchangedOption.value,
  ...['idle', 'browsing', 'chatting', 'gaming', 'sleeping', 'charging'].map((v) => ({
    value: v,
    label: v,
  })),
]);
const screenOptions = computed(() => [
  unchangedOption.value,
  { value: 'on', label: t('persona.device.screenOn') },
  { value: 'off', label: t('persona.device.screenOff') },
]);
const boolOptions = computed(() => [
  unchangedOption.value,
  { value: 'true', label: t('persona.device.on') },
  { value: 'false', label: t('persona.device.off') },
]);

function errorMessage(e: unknown, fallback: string) {
  const err = e as any;
  return err?.response?.data?.message || err?.message || fallback;
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await mohoV1.deviceRead();
    const data = (res.data ?? {}) as Record<string, unknown>;
    device.value = (data.device ?? null) as DeviceState | null;
  } catch (e) {
    error.value = errorMessage(e, t('persona.device.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function submit() {
  const patch: Record<string, unknown> = {};
  if (draft.battery !== '') patch.battery = Number(draft.battery);
  if (draft.network) patch.network = draft.network;
  if (draft.activity) patch.activity = draft.activity;
  if (draft.screen) patch.screen = draft.screen;
  if (draft.charging) patch.charging = draft.charging === 'true';
  if (draft.doNotDisturb) patch.doNotDisturb = draft.doNotDisturb === 'true';
  if (Object.keys(patch).length === 0) {
    error.value = t('persona.device.noChange');
    return;
  }
  submitting.value = true;
  error.value = '';
  try {
    const res = await mohoV1.deviceWrite({ body: patch });
    const data = (res.data ?? {}) as Record<string, unknown>;
    if (data.device) device.value = data.device as DeviceState;
    toast.success(t('persona.device.applied', { count: Object.keys(patch).length }));
    Object.assign(draft, {
      battery: '',
      network: '',
      activity: '',
      screen: '',
      charging: '',
      doNotDisturb: '',
    });
    await load();
  } catch (e) {
    error.value = errorMessage(e, t('persona.device.applyFailed'));
  } finally {
    submitting.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="device-page">
    <div class="page-toolbar">
      <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
        {{ t('persona.device.refresh') }}
      </Button>
    </div>
    <Alert v-if="error" kind="error" class="page-error">{{ error }}</Alert>

    <Card variant="outlined" padding="lg" class="device-card">
      <template #header><h2 class="card-title">{{ t('persona.device.state') }}</h2></template>
      <template v-if="device">
        <div class="tile-grid">
          <Tile
            icon="battery"
            :label="`${device.battery ?? '—'}%`"
            :sublabel="`${t('persona.device.battery')}${device.charging ? ` · ${t('persona.device.charging')}` : ''}`"
            :active="Boolean(device.charging)"
          />
          <Tile
            icon="wifi"
            :label="device.network || '—'"
            :sublabel="t('persona.device.network')"
            :active="device.network === 'wifi'"
            :unavailable="device.network === 'offline'"
          />
          <Tile
            icon="smartphone"
            :label="device.screen === 'on' ? t('persona.device.screenOn') : t('persona.device.screenOff')"
            :sublabel="t('persona.device.screen')"
            :active="device.screen === 'on'"
          />
          <Tile
            icon="moon"
            :label="device.doNotDisturb ? t('persona.device.on') : t('persona.device.off')"
            :sublabel="t('persona.device.doNotDisturb')"
            :active="Boolean(device.doNotDisturb)"
          />
        </div>
        <dl class="state-list">
          <div><dt>{{ t('persona.device.activity') }}</dt><dd>{{ device.activity || '—' }}</dd></div>
          <div>
            <dt>{{ t('persona.device.notificationCount') }}</dt>
            <dd>{{ device.notificationCount ?? '—' }}</dd>
          </div>
          <div><dt>{{ t('persona.device.lastSeenAt') }}</dt><dd>{{ device.lastSeenAt || '—' }}</dd></div>
        </dl>
        <div class="switch-row">
          <Switch
            :model-value="Boolean(device.charging)"
            :label="t('persona.device.chargingLabel')"
            disabled
          />
          <Switch
            :model-value="Boolean(device.doNotDisturb)"
            :label="t('persona.device.doNotDisturbLabel')"
            disabled
          />
        </div>
      </template>
      <p v-else class="empty-text">{{ t('persona.device.noState') }}</p>
    </Card>

    <Card variant="outlined" padding="lg">
      <template #header><h2 class="card-title">{{ t('persona.device.transition') }}</h2></template>
      <p class="form-hint">{{ t('persona.device.transitionHint') }}</p>
      <div class="form-grid">
        <TextField
          v-model="draft.battery"
          :label="t('persona.device.batteryLabel')"
          type="number"
        />
        <Select v-model="draft.network" :label="t('persona.device.networkLabel')" :options="networkOptions" />
        <Select v-model="draft.activity" :label="t('persona.device.activityLabel')" :options="activityOptions" />
        <Select v-model="draft.screen" :label="t('persona.device.screenLabel')" :options="screenOptions" />
        <Select v-model="draft.charging" :label="t('persona.device.chargingLabel')" :options="boolOptions" />
        <Select
          v-model="draft.doNotDisturb"
          :label="t('persona.device.doNotDisturbLabel')"
          :options="boolOptions"
        />
      </div>
      <div class="form-actions">
        <Button :loading="submitting" @click="submit">{{ t('persona.device.apply') }}</Button>
      </div>
    </Card>
  </div>
</template>

<style scoped>
.page-toolbar {
  display: flex; justify-content: flex-end; margin-bottom: var(--moa-space-4);
}
.page-error { margin-bottom: var(--moa-space-4); }
.device-card { margin-bottom: var(--moa-space-4); }
.card-title {
  margin: 0; font-size: var(--moa-type-title-large);
  color: var(--moa-color-on-surface); font-weight: var(--moa-weight-medium);
}
.tile-grid {
  /* QS 磁贴：compact 2 / medium 3 / expanded 4 列 */
  display: grid; grid-template-columns: repeat(var(--moa-tile-columns), minmax(0, 1fr)); gap: var(--moa-tile-gap);
  margin-bottom: var(--moa-space-4);
}
.state-list { margin: 0; display: flex; flex-direction: column; }
.state-list > div {
  display: grid; grid-template-columns: 160px 1fr; gap: var(--moa-space-3);
  padding: var(--moa-space-2) 0; border-top: 1px solid var(--moa-color-outline-variant);
}
.state-list dt { color: var(--moa-color-on-surface-variant); }
.state-list dd { margin: 0; color: var(--moa-color-on-surface); overflow-wrap: anywhere; }
.switch-row { display: flex; gap: var(--moa-space-6); margin-top: var(--moa-space-3); flex-wrap: wrap; }
.empty-text { color: var(--moa-color-on-surface-variant); margin: 0; }
.form-hint { color: var(--moa-color-on-surface-variant); margin-top: 0; }
.form-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--moa-space-3); }
.form-actions { margin-top: var(--moa-space-4); }
@media (max-width: 839px) {
  .form-grid { grid-template-columns: repeat(var(--moa-form-columns), minmax(0, 1fr)); }
}
@media (max-width: 599px) {
  .state-list > div { grid-template-columns: 96px minmax(0, 1fr); }
  .page-toolbar { flex-wrap: wrap; }
  .page-toolbar > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
  .switch-row { gap: var(--moa-space-3); }
}
</style>
