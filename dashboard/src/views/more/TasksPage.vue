<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { confirmed } from '@/api/moho';
import { futureScheduleBody, mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import {
  Alert,
  Button,
  Card,
  Chip,
  Dialog,
  Select,
  Switch,
  Table,
  Tabs,
  TextField,
  type TableColumn,
} from '@/ui';
import {
  describeCronExpression,
  validateCronExpression,
} from '@/utils/cronExpression.mjs';
import PageHead from '../moho/components/PageHead.vue';
import { errorMessage, formatTime, isCancelled } from '../moho/shared';
import CronExpressionField from './CronExpressionField.vue';
import '../moho/page.css';

interface TaskRow {
  id: string;
  name?: string;
  kind?: string;
  state?: string;
  createdAt?: number;
  startedAt?: number;
  finishedAt?: number;
  runs?: number;
  errors?: number;
  [key: string]: unknown;
}
interface FutureRow {
  id: string;
  type?: string;
  status?: string;
  owner?: string;
  scheduledAt?: number;
  attempts?: number;
  maxRetries?: number;
  lastError?: string;
  [key: string]: unknown;
}
interface CronJobRow {
  id: string;
  name?: string;
  cron_expression?: string | null;
  timezone?: string;
  session?: string;
  note?: string;
  description?: string;
  enabled?: boolean;
  run_once?: boolean;
  run_at?: string | null;
  next_run_at?: string | null;
  last_run_at?: string | null;
  status?: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

const { t } = useI18n();
const route = useRoute();
const loading = ref(false);
const submitting = ref(false);
const reconciling = ref('');
const error = ref('');
const notice = ref('');
const tab = ref(
  typeof route.query.tab === 'string' &&
    ['tasks', 'cron', 'future'].includes(route.query.tab)
    ? route.query.tab
    : 'tasks',
);
const scheduleDialog = ref(false);
const cronDialog = ref(false);
const formError = ref('');
const cronFormError = ref('');
const tasks = ref<TaskRow[]>([]);
const futureTasks = ref<FutureRow[]>([]);
const cronJobs = ref<CronJobRow[]>([]);
const form = reactive({
  type: 'world.tick',
  botId: '',
  channelId: '',
  dedupeKey: '',
  content: '',
  scheduledAt: '',
  maxRetries: '',
});

const tabItems = computed(() => [
  { value: 'tasks', label: t('more.tasks.tabTasks') },
  { value: 'cron', label: t('more.tasks.tabCron') },
  { value: 'future', label: t('more.tasks.tabFuture') },
]);
const cronPayloadTypes = computed(() => [
  { label: t('more.tasks.payload.prompt'), value: 'cron.prompt' },
  { label: t('more.tasks.payload.world'), value: 'world.tick' },
  { label: t('more.tasks.payload.deliver'), value: 'discord.deliver' },
  { label: t('more.tasks.payload.backup'), value: 'backup.auto' },
]);
const scheduleTypes = [
  { label: 'world.tick', value: 'world.tick' },
  { label: 'discord.deliver', value: 'discord.deliver' },
];

function browserTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
}

const cronForm = reactive({
  id: '',
  name: '',
  payloadType: 'cron.prompt',
  botId: '',
  channelId: '',
  prompt: '',
  content: '',
  dedupeKey: '',
  cronExpression: '0 9 * * *',
  timezone: browserTimezone(),
  runOnce: false,
  runAt: '',
  enabled: true,
  // 编辑时保留后端 payload 里 UI 不直接编辑的字段（备份保留策略等）。
  preservedPayload: {} as Record<string, unknown>,
});

const cronValidation = computed(() =>
  validateCronExpression(cronForm.cronExpression, cronForm.timezone, Date.now(), 5, t),
);
const cronFormValid = computed(
  () => cronForm.runOnce || cronValidation.value.valid,
);

const taskColumns = computed<TableColumn[]>(() => [
  { key: 'name', label: t('more.tasks.colName') },
  { key: 'kind', label: t('more.tasks.colKind') },
  { key: 'state', label: t('more.tasks.colState') },
  { key: 'runs', label: t('more.tasks.colRuns') },
  { key: 'errors', label: t('more.tasks.colErrors') },
  { key: 'createdAt', label: t('more.tasks.colCreatedAt') },
  { key: 'actions', label: t('common.actions') },
]);
const cronColumns = computed<TableColumn[]>(() => [
  { key: 'name', label: t('more.tasks.colName') },
  { key: 'cron_expression', label: t('more.tasks.colExpression') },
  { key: 'timezone', label: t('more.tasks.colTimezone') },
  { key: 'payloadType', label: t('more.tasks.colType') },
  { key: 'enabled', label: t('more.tasks.colEnabled') },
  { key: 'next_run_at', label: t('more.tasks.colNextRun') },
  { key: 'last_run_at', label: t('more.tasks.colLastRun') },
  { key: 'actions', label: t('common.actions') },
]);
const futureColumns = computed<TableColumn[]>(() => [
  { key: 'id', label: t('more.tasks.colId') },
  { key: 'type', label: t('more.tasks.colType') },
  { key: 'status', label: t('more.tasks.colState') },
  { key: 'owner', label: t('more.tasks.colOwner') },
  { key: 'scheduledAt', label: t('more.tasks.colScheduledAt') },
  { key: 'attempts', label: t('more.tasks.colAttempts') },
  { key: 'actions', label: t('common.actions') },
]);

function canRun(task: TaskRow): boolean {
  return (
    task.kind === 'interval' &&
    task.state !== 'paused' &&
    !['cancelled', 'done', 'failed'].includes(task.state ?? '')
  );
}
const canPause = canRun;
function cronPayloadLabel(job: CronJobRow): string {
  const type = typeof job.payload?.type === 'string' ? job.payload.type : '';
  return cronPayloadTypes.value.find((item) => item.value === type)?.label ?? type ?? '—';
}

async function loadAll() {
  loading.value = true;
  error.value = '';
  try {
    const [taskRes, futureRes, cronRes] = await Promise.all([
      mohoV1.tasksRead(),
      mohoV1.futureTasksList(),
      mohoV1.cronJobsList(),
    ]);
    const td = (taskRes.data ?? {}) as Record<string, unknown>;
    const fd = (futureRes.data ?? {}) as Record<string, unknown>;
    const cd = (cronRes.data ?? {}) as Record<string, unknown>;
    const page = td.tasks;
    tasks.value = Array.isArray(page)
      ? (page as TaskRow[])
      : Array.isArray((page as Record<string, unknown>)?.items)
        ? ((page as Record<string, unknown>).items as TaskRow[])
        : [];
    const fpage = fd.tasks ?? fd.futureTasks;
    futureTasks.value = Array.isArray(fpage)
      ? (fpage as FutureRow[])
      : Array.isArray((fpage as Record<string, unknown>)?.items)
        ? ((fpage as Record<string, unknown>).items as FutureRow[])
        : [];
    cronJobs.value = Array.isArray(cd.items) ? (cd.items as CronJobRow[]) : [];
  } catch (e) {
    error.value = errorMessage(e, t('more.tasks.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function control(task: TaskRow, action: 'pause' | 'resume' | 'run') {
  const label = t(
    action === 'pause'
      ? 'more.tasks.actionPause'
      : action === 'resume'
        ? 'more.tasks.actionResume'
        : 'more.tasks.actionRun',
  );
  // v1 cron/jobs：run 走 POST .../run，pause/resume 走 PATCH enabled
  //（后端 interval 分支直达 taskControl.pause/resume）。confirmation
  // nonce 绑定实际 method/path/body，人工输入确认流程不变。
  const jobPath = `/api/v1/cron/jobs/${encodeURIComponent(`interval:${task.id}`)}`;
  const method = action === 'run' ? 'POST' : 'PATCH';
  const path = action === 'run' ? `${jobPath}/run` : jobPath;
  const body = action === 'run' ? {} : { enabled: action === 'resume' };
  const fn =
    action === 'pause'
      ? mohoV1.tasksControlPause
      : action === 'resume'
        ? mohoV1.tasksControlResume
        : mohoV1.tasksControlRun;
  error.value = '';
  notice.value = '';
  try {
    await confirmed(
      t('more.tasks.controlConfirm', { action: label, name: task.name ?? task.id }),
      method,
      path,
      body,
      (h) => fn({ path: { taskId: task.id }, headers: h }),
    );
    notice.value = t('more.tasks.controlDone', { action: label });
    await loadAll();
  } catch (e) {
    if (!isCancelled(e)) {
      error.value = errorMessage(e, t('more.tasks.controlFailed', { action: label }));
    }
  }
}

function openCronCreate() {
  Object.assign(cronForm, {
    id: '',
    name: '',
    payloadType: 'cron.prompt',
    botId: '',
    channelId: '',
    prompt: '',
    content: '',
    dedupeKey: '',
    cronExpression: '0 9 * * *',
    timezone: browserTimezone(),
    runOnce: false,
    runAt: '',
    enabled: true,
    preservedPayload: {},
  });
  cronFormError.value = '';
  cronDialog.value = true;
}

function openCronEdit(job: CronJobRow) {
  const payload = (job.payload ?? {}) as Record<string, unknown>;
  const type = typeof payload.type === 'string' ? payload.type : 'cron.prompt';
  const runAtLocal = job.run_at
    ? new Date(
        Date.parse(job.run_at) - new Date(job.run_at).getTimezoneOffset() * 60_000,
      )
        .toISOString()
        .slice(0, 16)
    : '';
  Object.assign(cronForm, {
    id: job.id,
    name: job.name ?? '',
    payloadType: type,
    botId: typeof payload.botId === 'string' ? payload.botId : '',
    channelId: typeof payload.channelId === 'string' ? payload.channelId : '',
    prompt: typeof payload.prompt === 'string' ? payload.prompt : (job.note ?? ''),
    content: typeof payload.content === 'string' ? payload.content : '',
    dedupeKey: typeof payload.dedupeKey === 'string' ? payload.dedupeKey : '',
    cronExpression: job.cron_expression ?? '0 9 * * *',
    timezone: job.timezone || 'UTC',
    runOnce: job.run_once === true,
    runAt: runAtLocal,
    enabled: job.enabled !== false,
    preservedPayload: { ...payload },
  });
  cronFormError.value = '';
  cronDialog.value = true;
}

/** 与后端 CronJobRequest 字段对齐：cron_expression/timezone/run_once/run_at/payload。 */
function buildCronBody(): Record<string, unknown> | null {
  const type = cronForm.payloadType;
  if (type !== 'backup.auto' && !cronForm.botId.trim()) {
    cronFormError.value = t('more.tasks.needBot');
    return null;
  }
  if (
    (type === 'cron.prompt' || type === 'discord.deliver') &&
    !/^\d{1,32}$/.test(cronForm.channelId.trim())
  ) {
    cronFormError.value = t('more.tasks.needChannel');
    return null;
  }
  if (type === 'cron.prompt' && (!cronForm.prompt.trim() || cronForm.prompt.length > 2000)) {
    cronFormError.value = t('more.tasks.needPrompt');
    return null;
  }
  if (type === 'discord.deliver' && (!cronForm.content.trim() || cronForm.content.length > 2000)) {
    cronFormError.value = t('more.tasks.needContent');
    return null;
  }
  let runAtIso: string | undefined;
  if (cronForm.runOnce) {
    const parsed = cronForm.runAt ? new Date(cronForm.runAt).getTime() : NaN;
    if (!Number.isFinite(parsed)) {
      cronFormError.value = t('more.tasks.runAtRequired');
      return null;
    }
    runAtIso = new Date(parsed).toISOString();
  } else if (!cronValidation.value.valid) {
    cronFormError.value = cronValidation.value.error;
    return null;
  }

  const preserved = cronForm.preservedPayload;
  let payload: Record<string, unknown>;
  if (type === 'backup.auto') {
    payload = { type };
    // 保留既有自动备份任务的保留策略，UI 不编辑也不丢弃。
    if (preserved.type === 'backup.auto') {
      if (preserved.retain_count !== undefined) payload.retain_count = preserved.retain_count;
      if (preserved.retain_max_bytes !== undefined) {
        payload.retain_max_bytes = preserved.retain_max_bytes;
      }
    }
  } else if (type === 'world.tick') {
    payload = { type, botId: cronForm.botId.trim() };
  } else if (type === 'cron.prompt') {
    payload = {
      type,
      botId: cronForm.botId.trim(),
      channelId: cronForm.channelId.trim(),
      prompt: cronForm.prompt,
    };
  } else {
    payload = {
      type,
      botId: cronForm.botId.trim(),
      channelId: cronForm.channelId.trim(),
      content: cronForm.content,
      ...(cronForm.dedupeKey.trim() ? { dedupeKey: cronForm.dedupeKey.trim() } : {}),
    };
  }

  return {
    name: cronForm.name.trim() || type,
    // 单次任务清空表达式（后端 str('') -> null），重复任务发规范化后的表达式。
    cron_expression: cronForm.runOnce
      ? ''
      : cronForm.cronExpression.trim().replace(/\s+/g, ' '),
    timezone: cronForm.timezone.trim() || 'UTC',
    run_once: cronForm.runOnce,
    ...(runAtIso ? { run_at: runAtIso } : {}),
    enabled: cronForm.enabled,
    // session umo + note 与 payload 同步保存。
    session:
      type === 'cron.prompt'
        ? `${cronForm.botId.trim()}:GroupMessage:${cronForm.channelId.trim()}`
        : '',
    note: type === 'cron.prompt' ? cronForm.prompt : '',
    payload,
  };
}

async function submitCron() {
  cronFormError.value = '';
  const body = buildCronBody();
  if (!body) return;
  submitting.value = true;
  try {
    if (cronForm.id) {
      await confirmed(
        t('more.tasks.cronSaveConfirm', { name: cronForm.name || cronForm.id }),
        'PATCH',
        `/api/v1/cron/jobs/${encodeURIComponent(cronForm.id)}`,
        body,
        (h) => mohoV1.cronJobUpdate({ path: { jobId: cronForm.id }, body, headers: h }),
      );
      notice.value = t('more.tasks.cronSaved');
    } else {
      await confirmed(
        t('more.tasks.cronCreateConfirm', { name: cronForm.name || cronForm.payloadType }),
        'POST',
        '/api/v1/cron/jobs',
        body,
        (h) => mohoV1.cronJobCreate({ body, headers: h }),
      );
      notice.value = t('more.tasks.cronCreated');
    }
    cronDialog.value = false;
    tab.value = 'cron';
    await loadAll();
  } catch (e) {
    if (!isCancelled(e)) {
      cronFormError.value = errorMessage(e, t('more.tasks.cronSaveFailed'));
    }
  } finally {
    submitting.value = false;
  }
}

async function cronAction(
  job: CronJobRow,
  action: 'run' | 'enable' | 'disable' | 'delete',
) {
  const label = t(
    action === 'run'
      ? 'more.tasks.actionRunNow'
      : action === 'enable'
        ? 'more.tasks.actionEnable'
        : action === 'disable'
          ? 'more.tasks.actionDisable'
          : 'more.tasks.actionDelete',
  );
  const jobPath = `/api/v1/cron/jobs/${encodeURIComponent(job.id)}`;
  const name = job.name ?? job.id;
  error.value = '';
  notice.value = '';
  try {
    if (action === 'run') {
      await confirmed(
        t('more.tasks.cronActionConfirm', { action: label, name }),
        'POST',
        `${jobPath}/run`,
        {},
        (h) => mohoV1.cronJobRun({ path: { jobId: job.id }, body: {}, headers: h }),
      );
    } else if (action === 'delete') {
      await confirmed(
        t('more.tasks.cronActionConfirm', { action: label, name }),
        'DELETE',
        jobPath,
        {},
        (h) => mohoV1.cronJobDelete({ path: { jobId: job.id }, headers: h }),
      );
    } else {
      const body = { enabled: action === 'enable' };
      await confirmed(
        t('more.tasks.cronActionConfirm', { action: label, name }),
        'PATCH',
        jobPath,
        body,
        (h) => mohoV1.cronJobUpdate({ path: { jobId: job.id }, body, headers: h }),
      );
    }
    notice.value = t('more.tasks.cronActionDone', { action: label });
    await loadAll();
  } catch (e) {
    if (!isCancelled(e)) {
      error.value = errorMessage(e, t('more.tasks.cronActionFailed', { action: label }));
    }
  }
}

async function submitSchedule() {
  formError.value = '';
  if (!form.type) {
    formError.value = t('more.tasks.needType');
    return;
  }
  if (!form.botId.trim()) {
    formError.value = t('more.tasks.needBot');
    return;
  }
  if (form.type === 'discord.deliver') {
    if (!/^\d{1,32}$/.test(form.channelId.trim())) {
      formError.value = t('more.tasks.needChannel');
      return;
    }
    if (!form.content.trim()) {
      formError.value = t('more.tasks.needContent');
      return;
    }
    if (form.content.length > 2000) {
      formError.value = t('more.tasks.contentTooLong');
      return;
    }
  }
  const payload =
    form.type === 'world.tick'
      ? { botId: form.botId.trim() }
      : {
          botId: form.botId.trim(),
          channelId: form.channelId.trim(),
          dedupeKey: form.dedupeKey.trim(),
          content: form.content,
        };
  const request: Record<string, unknown> = { type: form.type, payload };
  if (form.scheduledAt.trim()) {
    request.scheduledAt = new Date(form.scheduledAt).getTime();
  }
  if (form.maxRetries !== '') request.maxRetries = Number(form.maxRetries);
  submitting.value = true;
  try {
    // 旧 future/schedule -> v1 cron/jobs run_once；nonce 绑定变换后的 body
    const body = futureScheduleBody(request) as Record<string, unknown>;
    await confirmed(
      t('more.tasks.scheduleConfirm', { type: form.type }),
      'POST',
      '/api/v1/cron/jobs',
      body,
      (h) => mohoV1.futureTasksSchedule({ body, headers: h }),
    );
    notice.value = t('more.tasks.scheduled');
    scheduleDialog.value = false;
    await loadAll();
  } catch (e) {
    if (!isCancelled(e)) {
      formError.value = errorMessage(e, t('more.tasks.scheduleFailed'));
    }
  } finally {
    submitting.value = false;
  }
}

async function reconcile(task: FutureRow) {
  reconciling.value = task.id;
  error.value = '';
  notice.value = '';
  try {
    await confirmed(
      t('more.tasks.reconcileConfirm', { id: task.id }),
      'POST',
      `/api/v1/moho/tasks/future/${encodeURIComponent(task.id)}/reconcile`,
      {},
      (h) => mohoV1.futureTasksReconcile({ path: { taskId: task.id }, headers: h }),
    );
    notice.value = t('more.tasks.reconciled');
    await loadAll();
  } catch (e) {
    if (!isCancelled(e)) error.value = errorMessage(e, t('more.tasks.reconcileFailed'));
  } finally {
    reconciling.value = '';
  }
}

onMounted(loadAll);
</script>

<template>
  <div class="p7-page">
    <PageHead :title="t('more.tasks.title')">
      <template #actions>
        <Button variant="tonal" icon="refresh" :loading="loading" @click="loadAll">
          {{ t('common.refresh') }}
        </Button>
        <Button v-if="tab === 'cron'" icon="plus" @click="openCronCreate">
          {{ t('more.tasks.newCron') }}
        </Button>
        <Button v-else icon="plus" @click="scheduleDialog = true">
          {{ t('more.tasks.scheduleFuture') }}
        </Button>
      </template>
    </PageHead>
    <Alert v-if="error" variant="error">{{ error }}</Alert>
    <Alert v-if="notice" variant="success">{{ notice }}</Alert>
    <Tabs v-model="tab" :items="tabItems" />

    <Card v-if="tab === 'tasks'" padding="none">
      <Table
        :columns="taskColumns"
        :rows="tasks as unknown as Record<string, unknown>[]"
        :empty-text="t('more.tasks.emptyTasks')"
      >
        <template #cell-state="{ row }">
          <Chip :selected="row.state === 'running'">{{ row.state }}</Chip>
        </template>
        <template #cell-createdAt="{ row }">{{ formatTime(row.createdAt) }}</template>
        <template #cell-actions="{ row }">
          <div class="p7-actions">
            <Button v-if="canRun(row as TaskRow)" variant="text" size="sm" @click="control(row as TaskRow, 'run')">
              {{ t('more.tasks.run') }}
            </Button>
            <Button v-if="canPause(row as TaskRow)" variant="text" size="sm" @click="control(row as TaskRow, 'pause')">
              {{ t('more.tasks.pause') }}
            </Button>
            <Button v-if="row.state === 'paused'" variant="text" size="sm" @click="control(row as TaskRow, 'resume')">
              {{ t('more.tasks.resume') }}
            </Button>
          </div>
        </template>
      </Table>
    </Card>

    <Card v-else-if="tab === 'cron'" padding="none">
      <Table
        :columns="cronColumns"
        :rows="cronJobs as unknown as Record<string, unknown>[]"
        :empty-text="t('more.tasks.emptyCron')"
      >
        <template #cell-cron_expression="{ row }">
          <div v-if="row.run_once">
            {{ t('more.tasks.runOnceAt', { time: formatTime(row.run_at) }) }}
          </div>
          <template v-else>
            <code class="p7-mono">{{ row.cron_expression }}</code>
            <div class="p7-small p7-muted">
              {{ describeCronExpression(String(row.cron_expression ?? ''), t) }}
            </div>
          </template>
        </template>
        <template #cell-payloadType="{ row }">
          {{ cronPayloadLabel(row as CronJobRow) }}
        </template>
        <template #cell-enabled="{ row }">
          <Chip :selected="Boolean(row.enabled)">
            {{ t(row.enabled ? 'common.enabled' : 'common.disabled') }}
          </Chip>
        </template>
        <template #cell-next_run_at="{ row }">{{ formatTime(row.next_run_at) }}</template>
        <template #cell-last_run_at="{ row }">{{ formatTime(row.last_run_at) }}</template>
        <template #cell-actions="{ row }">
          <div class="p7-actions">
            <Button variant="text" size="sm" @click="openCronEdit(row as CronJobRow)">
              {{ t('common.edit') }}
            </Button>
            <Button variant="text" size="sm" @click="cronAction(row as CronJobRow, 'run')">
              {{ t('more.tasks.runNow') }}
            </Button>
            <Button
              variant="text"
              size="sm"
              @click="cronAction(row as CronJobRow, row.enabled ? 'disable' : 'enable')"
            >
              {{ t(row.enabled ? 'more.tasks.disable' : 'more.tasks.enable') }}
            </Button>
            <Button variant="text" size="sm" @click="cronAction(row as CronJobRow, 'delete')">
              {{ t('common.delete') }}
            </Button>
          </div>
        </template>
      </Table>
    </Card>

    <Card v-else padding="none">
      <Table
        :columns="futureColumns"
        :rows="futureTasks as unknown as Record<string, unknown>[]"
        :empty-text="t('more.tasks.emptyFuture')"
      >
        <template #cell-status="{ row }">
          <Chip :selected="row.status === 'completed'">{{ row.status }}</Chip>
        </template>
        <template #cell-scheduledAt="{ row }">{{ formatTime(row.scheduledAt) }}</template>
        <template #cell-actions="{ row }">
          <Button
            variant="text"
            size="sm"
            :loading="reconciling === row.id"
            @click="reconcile(row as FutureRow)"
          >
            {{ t('more.tasks.reconcile') }}
          </Button>
        </template>
      </Table>
    </Card>

    <Dialog
      v-model="cronDialog"
      :title="t(cronForm.id ? 'more.tasks.cronEdit' : 'more.tasks.cronCreate')"
      :width="720"
    >
      <div class="p7-stack">
        <TextField v-model="cronForm.name" :label="t('moho.shared.name')" />
        <Select
          v-model="cronForm.payloadType"
          :options="cronPayloadTypes"
          :label="t('more.tasks.payloadType')"
        />
        <TextField
          v-if="cronForm.payloadType !== 'backup.auto'"
          v-model="cronForm.botId"
          :label="t('more.tasks.botIdTarget')"
        />
        <template v-if="cronForm.payloadType === 'cron.prompt'">
          <TextField v-model="cronForm.channelId" :label="t('more.tasks.channelNumeric')" />
          <TextField v-model="cronForm.prompt" :label="t('more.tasks.promptLabel')" multiline :rows="3" />
        </template>
        <template v-if="cronForm.payloadType === 'discord.deliver'">
          <TextField v-model="cronForm.channelId" :label="t('more.tasks.channelNumeric')" />
          <TextField v-model="cronForm.dedupeKey" :label="t('more.tasks.dedupeOptional')" />
          <TextField v-model="cronForm.content" :label="t('more.tasks.contentLabel')" multiline :rows="3" />
        </template>
        <Switch v-model="cronForm.runOnce" :label="t('more.tasks.runOnce')" />
        <TextField
          v-if="cronForm.runOnce"
          v-model="cronForm.runAt"
          :label="t('more.tasks.runAtLocal')"
          type="datetime-local"
        />
        <CronExpressionField
          v-else
          v-model="cronForm.cronExpression"
          v-model:timezone="cronForm.timezone"
        />
        <Switch v-model="cronForm.enabled" :label="t('more.tasks.enabled')" />
        <Alert v-if="cronFormError" variant="error">{{ cronFormError }}</Alert>
      </div>
      <template #actions>
        <Button variant="text" @click="cronDialog = false">{{ t('common.cancel') }}</Button>
        <Button
          variant="tonal"
          :loading="submitting"
          :disabled="!cronFormValid"
          @click="submitCron"
        >
          {{ t(cronForm.id ? 'more.tasks.save' : 'more.tasks.create') }}
        </Button>
      </template>
    </Dialog>

    <Dialog v-model="scheduleDialog" :title="t('more.tasks.scheduleTitle')" :width="560">
      <div class="p7-stack">
        <Select v-model="form.type" :options="scheduleTypes" :label="t('more.tasks.taskType')" />
        <TextField v-model="form.botId" :label="t('more.tasks.botIdTarget')" />
        <template v-if="form.type === 'discord.deliver'">
          <TextField v-model="form.channelId" :label="t('more.tasks.channelNumeric')" />
          <TextField v-model="form.dedupeKey" :label="t('more.tasks.dedupe')" />
          <TextField v-model="form.content" :label="t('more.tasks.contentLabel')" multiline :rows="3" />
        </template>
        <TextField
          v-model="form.scheduledAt"
          :label="t('more.tasks.scheduledOptional')"
          type="datetime-local"
        />
        <TextField v-model="form.maxRetries" :label="t('more.tasks.maxRetries')" type="number" />
        <Alert v-if="formError" variant="error">{{ formError }}</Alert>
      </div>
      <template #actions>
        <Button variant="text" @click="scheduleDialog = false">{{ t('common.cancel') }}</Button>
        <Button variant="tonal" :loading="submitting" @click="submitSchedule">
          {{ t('more.tasks.submit') }}
        </Button>
      </template>
    </Dialog>
  </div>
</template>
