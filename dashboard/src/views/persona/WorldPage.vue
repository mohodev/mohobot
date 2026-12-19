<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { Alert, Button, Card, Chip, Select, Table, TextField, type TableColumn } from '@/ui';
import { formatSigned, normalizeDayPlan, type DayPlan } from './personaLogic.mjs';

const { t } = useI18n();
const toast = useToastStore();

interface WorldState {
  clock?: string;
  weather?: string;
  location?: string;
  activity?: string;
  mood?: Record<string, number>;
  appliedPhases?: string[];
}
interface ScheduledEvent {
  id: string;
  kind?: string;
  title?: string;
  location?: string;
  startsAt?: string;
  endsAt?: string;
  trust?: 'candidate' | 'confirmed' | 'rejected';
  [key: string]: unknown;
}

const loading = ref(false);
const busy = ref('');
const error = ref('');
const world = ref<WorldState | null>(null);
const plan = ref<DayPlan | null>(null);
const schedule = ref<ScheduledEvent[]>([]);
const eventType = ref('note');
const eventText = ref('');
const traceText = ref('');
const schedForm = reactive({
  kind: 'rest',
  title: '',
  location: '',
  startsAt: '',
  endsAt: '',
});

const kindOptions = ['trip', 'concert', 'rehearsal', 'rest', 'news'].map((kind) => ({
  value: kind,
  label: kind,
}));
const eventTypeOptions = ['note', 'event', 'system'].map((kind) => ({
  value: kind,
  label: kind,
}));
const planColumns = computed<TableColumn[]>(() => [
  { key: 'at', label: t('persona.world.planTime') },
  { key: 'activity', label: t('persona.world.planActivity') },
  { key: 'location', label: t('persona.world.planLocation') },
  { key: 'reason', label: t('persona.world.planReason') },
  { key: 'energyCost', label: t('persona.world.planEnergy') },
]);
const scheduleColumns = computed<TableColumn[]>(() => [
  { key: 'startsAt', label: t('persona.world.scheduleStart') },
  { key: 'kind', label: t('persona.world.scheduleKind') },
  { key: 'title', label: t('persona.world.scheduleTitle') },
  { key: 'location', label: t('persona.world.scheduleLocation') },
  { key: 'trust', label: t('persona.world.trust') },
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);
const moodText = computed(() => {
  const mood = world.value?.mood;
  if (!mood) return '—';
  return Object.entries(mood).map(([k, v]) => `${k} ${v}`).join('、');
});
const planSourceLabel = computed(() => {
  if (!plan.value?.source) return '';
  if (plan.value.source === 'model') return t('persona.world.sourceModel');
  if (plan.value.source === 'rules') return t('persona.world.sourceRules');
  return plan.value.source;
});

function trustLabel(trust?: string) {
  if (trust === 'confirmed') return t('persona.world.trustConfirmed');
  if (trust === 'rejected') return t('persona.world.trustRejected');
  return t('persona.world.trustCandidate');
}
function errorMessage(e: unknown, fallback: string) {
  const err = e as any;
  return err?.response?.data?.message || err?.message || fallback;
}

async function load() {
  loading.value = true;
  error.value = '';
  const [w, p, s] = await Promise.allSettled([
    mohoV1.worldRead(),
    mohoV1.worldReadDayPlan(),
    mohoV1.worldScheduleRead(),
  ]);
  const failures: string[] = [];
  if (w.status === 'fulfilled') {
    const data = (w.value.data ?? {}) as Record<string, unknown>;
    world.value = (data.world ?? null) as WorldState | null;
  } else {
    failures.push(
      `${t('persona.world.loadFailed', { part: t('persona.world.partWorld') })}: ${errorMessage(w.reason, '')}`,
    );
  }
  if (p.status === 'fulfilled') {
    plan.value = normalizeDayPlan(p.value.data ?? {});
  } else {
    failures.push(
      `${t('persona.world.loadFailed', { part: t('persona.world.partPlan') })}: ${errorMessage(p.reason, '')}`,
    );
  }
  if (s.status === 'fulfilled') {
    const data = (s.value.data ?? {}) as Record<string, unknown>;
    schedule.value = Array.isArray(data.schedule)
      ? (data.schedule as ScheduledEvent[])
      : [];
  } else {
    failures.push(
      `${t('persona.world.loadFailed', { part: t('persona.world.partSchedule') })}: ${errorMessage(s.reason, '')}`,
    );
  }
  error.value = failures.join('；');
  loading.value = false;
}

async function tick() {
  busy.value = 'tick';
  error.value = '';
  try {
    await mohoV1.worldWriteTick({ body: {} });
    toast.success(t('persona.world.tickDone'));
    await load();
  } catch (e) {
    error.value = errorMessage(e, t('persona.world.tickFailed'));
  } finally {
    busy.value = '';
  }
}

async function submitEvent() {
  busy.value = 'event';
  error.value = '';
  try {
    await mohoV1.worldWriteEvents({
      body: { type: eventType.value, text: eventText.value.trim() },
    });
    toast.success(t('persona.world.eventDone'));
    eventText.value = '';
    await load();
  } catch (e) {
    error.value = errorMessage(e, t('persona.world.eventFailed'));
  } finally {
    busy.value = '';
  }
}

async function setTrust(event: ScheduledEvent, trust: 'confirmed' | 'rejected') {
  busy.value = `trust:${event.id}`;
  error.value = '';
  const label = trustLabel(trust);
  try {
    await confirmed(
      t('persona.world.trustConfirmPrompt', { label }),
      'POST',
      `/api/v1/moho/world/schedule/${encodeURIComponent(event.id)}/trust`,
      { trust },
      (headers) =>
        mohoV1.worldScheduleConfirm({
          path: { scheduleId: event.id },
          body: { trust },
          headers,
        }),
    );
    toast.success(t('persona.world.trustDone', { label }));
    await load();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = errorMessage(e, t('persona.world.trustFailed'));
  } finally {
    busy.value = '';
  }
}

async function submitSchedule(dry: boolean) {
  const body = {
    ...schedForm,
    title: schedForm.title.trim(),
    location: schedForm.location.trim(),
  };
  if (!body.title || !body.location || !body.startsAt || !body.endsAt) {
    error.value = t('persona.world.scheduleRequired');
    return;
  }
  busy.value = dry ? 'dry' : 'schedule';
  error.value = '';
  try {
    const res = dry
      ? await mohoV1.worldScheduleDryRun({ body })
      : await mohoV1.worldScheduleCreate({ body });
    if (dry) {
      traceText.value = JSON.stringify(
        (res.data as Record<string, unknown>)?.world ?? res.data,
        null,
        2,
      );
      toast.success(t('persona.world.dryRunDone'));
    } else {
      toast.success(t('persona.world.scheduleDone'));
      await load();
    }
  } catch (e) {
    error.value = errorMessage(
      e,
      dry ? t('persona.world.dryRunFailed') : t('persona.world.scheduleFailed'),
    );
  } finally {
    busy.value = '';
  }
}

async function loadTrace() {
  busy.value = 'trace';
  error.value = '';
  try {
    const res = await mohoV1.worldTrace({ query: { limit: 20 } });
    traceText.value = JSON.stringify(
      (res.data as Record<string, unknown>)?.traces ?? [],
      null,
      2,
    );
  } catch (e) {
    error.value = errorMessage(e, t('persona.world.traceFailed'));
  } finally {
    busy.value = '';
  }
}

onMounted(load);
</script>

<template>
  <div class="world-page">
    <div class="page-toolbar">
      <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
        {{ t('persona.world.refresh') }}
      </Button>
      <Button icon="clock" :loading="busy === 'tick'" @click="tick">
        {{ t('persona.world.tick') }}
      </Button>
    </div>
    <Alert v-if="error" kind="error" class="page-error">{{ error }}</Alert>

    <div class="world-grid">
      <div class="world-col">
        <Card variant="outlined" padding="lg">
          <template #header><h2 class="card-title">{{ t('persona.world.state') }}</h2></template>
          <dl v-if="world" class="state-list">
            <div><dt>{{ t('persona.world.clock') }}</dt><dd>{{ world.clock || '—' }}</dd></div>
            <div><dt>{{ t('persona.world.weather') }}</dt><dd>{{ world.weather || '—' }}</dd></div>
            <div><dt>{{ t('persona.world.location') }}</dt><dd>{{ world.location || '—' }}</dd></div>
            <div><dt>{{ t('persona.world.activity') }}</dt><dd>{{ world.activity || '—' }}</dd></div>
            <div><dt>{{ t('persona.world.mood') }}</dt><dd>{{ moodText }}</dd></div>
            <div>
              <dt>{{ t('persona.world.appliedPhases') }}</dt>
              <dd>{{ (world.appliedPhases || []).join('、') || '—' }}</dd>
            </div>
          </dl>
          <p v-else class="empty-text">{{ t('persona.world.noState') }}</p>
        </Card>

        <Card variant="outlined" padding="lg">
          <template #header>
            <div class="plan-head">
              <h2 class="card-title">{{ t('persona.world.dayPlan') }}</h2>
              <Chip v-if="planSourceLabel">{{ planSourceLabel }}</Chip>
              <span v-if="plan?.date" class="plan-date">{{ plan.date }}</span>
            </div>
          </template>
          <Table
            v-if="plan?.items.length"
            :columns="planColumns"
            :rows="plan.items"
            row-key="at"
          >
            <template #cell-location="{ row }">{{ row.location || '—' }}</template>
            <template #cell-reason="{ row }">{{ row.reason || '—' }}</template>
            <template #cell-energyCost="{ row }">{{ formatSigned(row.energyCost) }}</template>
          </Table>
          <p v-else class="empty-text">{{ t('persona.world.noPlan') }}</p>
        </Card>
      </div>

      <div class="world-col">
        <Card variant="outlined" padding="lg">
          <template #header><h2 class="card-title">{{ t('persona.world.writeEvent') }}</h2></template>
          <div class="form-stack">
            <Select
              v-model="eventType"
              :label="t('persona.world.eventType')"
              :options="eventTypeOptions"
            />
            <TextField v-model="eventText" :label="t('persona.world.eventText')" />
            <Button
              :loading="busy === 'event'"
              :disabled="!eventText.trim()"
              @click="submitEvent"
            >
              {{ t('persona.world.eventSubmit') }}
            </Button>
          </div>
        </Card>

        <Card variant="outlined" padding="lg">
          <template #header>
            <h2 class="card-title">{{ t('persona.world.scheduleCreate') }}</h2>
          </template>
          <div class="form-grid">
            <Select
              v-model="schedForm.kind"
              :label="t('persona.world.scheduleKind')"
              :options="kindOptions"
            />
            <TextField v-model="schedForm.title" :label="t('persona.world.scheduleTitle')" />
            <TextField v-model="schedForm.location" :label="t('persona.world.scheduleLocation')" />
            <TextField v-model="schedForm.startsAt" :label="t('persona.world.scheduleStartsAt')" />
            <TextField v-model="schedForm.endsAt" :label="t('persona.world.scheduleEndsAt')" />
          </div>
          <div class="form-actions">
            <Button
              variant="tonal"
              :loading="busy === 'schedule'"
              @click="submitSchedule(false)"
            >
              {{ t('persona.world.scheduleSubmit') }}
            </Button>
            <Button variant="tonal" :loading="busy === 'dry'" @click="submitSchedule(true)">
              {{ t('persona.world.scheduleDryRun') }}
            </Button>
            <Button variant="tonal" :loading="busy === 'trace'" @click="loadTrace">
              {{ t('persona.world.scheduleTrace') }}
            </Button>
          </div>
          <p class="form-hint">{{ t('persona.world.scheduleHint') }}</p>
          <pre v-if="traceText" class="result-box">{{ traceText }}</pre>
        </Card>

        <Card variant="outlined" padding="lg">
          <template #header><h2 class="card-title">{{ t('persona.world.schedule') }}</h2></template>
          <Table
            :columns="scheduleColumns"
            :rows="schedule"
            row-key="id"
            :empty-text="t('persona.world.emptySchedule')"
          >
            <template #cell-trust="{ row }">
              <Chip variant="filter" :selected="row.trust === 'confirmed'">
                {{ trustLabel(row.trust) }}
              </Chip>
            </template>
            <template #cell-actions="{ row }">
              <span class="row-actions">
                <Button
                  variant="text"
                  size="sm"
                  :disabled="row.trust === 'confirmed'"
                  :loading="busy === `trust:${row.id}`"
                  @click="setTrust(row, 'confirmed')"
                >
                  {{ t('persona.world.confirmTrust') }}
                </Button>
                <Button
                  variant="text"
                  size="sm"
                  :disabled="row.trust === 'rejected'"
                  @click="setTrust(row, 'rejected')"
                >
                  {{ t('persona.world.rejectTrust') }}
                </Button>
              </span>
            </template>
          </Table>
        </Card>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page-toolbar {
  display: flex; justify-content: flex-end; gap: var(--moa-space-2); flex-wrap: wrap;
  margin-bottom: var(--moa-space-4);
}
.page-error { margin-bottom: var(--moa-space-4); }
.world-grid { display: grid; grid-template-columns: 1fr 1fr; gap: var(--moa-space-4); align-items: start; }
.world-col { display: flex; flex-direction: column; gap: var(--moa-space-4); min-width: 0; }
.card-title {
  margin: 0; font-size: var(--moa-type-title-large);
  color: var(--moa-color-on-surface); font-weight: var(--moa-weight-medium);
}
.state-list { margin: 0; display: flex; flex-direction: column; }
.state-list > div {
  display: grid; grid-template-columns: 120px 1fr; gap: var(--moa-space-3);
  padding: var(--moa-space-2) 0; border-top: 1px solid var(--moa-color-outline-variant);
}
.state-list > div:first-child { border-top: 0; padding-top: 0; }
.state-list dt { color: var(--moa-color-on-surface-variant); }
.state-list dd { margin: 0; color: var(--moa-color-on-surface); overflow-wrap: anywhere; }
.empty-text { color: var(--moa-color-on-surface-variant); margin: 0; }
.plan-head { display: flex; align-items: center; gap: var(--moa-space-2); flex-wrap: wrap; }
.plan-date { color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small); }
.form-stack { display: flex; flex-direction: column; gap: var(--moa-space-3); align-items: flex-start; }
.form-stack > * { width: 100%; }
.form-stack > button { width: auto; }
.form-grid { display: grid; grid-template-columns: repeat(var(--moa-form-columns), minmax(0, 1fr)); gap: var(--moa-space-3); }
.form-grid > * { min-width: 0; }
.form-actions { display: flex; gap: var(--moa-space-2); flex-wrap: wrap; margin-top: var(--moa-space-3); }
.form-hint {
  color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small);
}
.result-box {
  max-height: 280px; overflow: auto; margin: var(--moa-space-3) 0 0;
  padding: var(--moa-space-3); border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-low);
  color: var(--moa-color-on-surface);
  white-space: pre-wrap; overflow-wrap: anywhere; font-size: var(--moa-type-body-small);
}
.row-actions { display: inline-flex; gap: var(--moa-space-1); }
@media (max-width: 900px) {
  .world-grid { grid-template-columns: 1fr; }
}
@media (max-width: 599px) {
  .state-list > div { grid-template-columns: 96px minmax(0, 1fr); }
  .page-toolbar > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
  .form-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
</style>
