<template>
  <v-container fluid class="pa-4">
    <div class="d-flex align-center mb-4">
      <h1 class="text-h5">任务</h1>
      <v-spacer />
      <v-btn variant="tonal" :loading="loading" @click="loadAll">刷新</v-btn>
      <v-btn v-if="tab === 'cron'" class="ml-2" color="primary" @click="openCronCreate">新建 Cron 任务</v-btn>
      <v-btn v-else class="ml-2" color="primary" @click="scheduleDialog = true">调度未来任务</v-btn>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" class="mb-4">{{ error }}</v-alert>
    <v-alert v-if="notice" type="success" variant="tonal" class="mb-4">{{ notice }}</v-alert>

    <v-tabs v-model="tab" class="mb-4">
      <v-tab value="tasks">任务</v-tab>
      <v-tab value="cron">Cron 定时</v-tab>
      <v-tab value="future">未来任务</v-tab>
    </v-tabs>

    <v-window v-model="tab">
      <v-window-item value="tasks">
        <v-card>
          <v-data-table :headers="taskHeaders" :items="tasks" :loading="loading" density="compact" :items-per-page="20">
            <template #item.state="{ item }">
              <v-chip size="small" :color="item.state === 'failed' ? 'error' : item.state === 'paused' ? 'warning' : item.state === 'running' ? 'success' : 'default'">{{ item.state }}</v-chip>
            </template>
            <template #item.createdAt="{ item }">{{ formatTime(item.createdAt) }}</template>
            <template #item.actions="{ item }">
              <v-btn v-if="canRun(item)" size="small" variant="text" @click="control(item, 'run')">运行</v-btn>
              <v-btn v-if="canPause(item)" size="small" variant="text" @click="control(item, 'pause')">暂停</v-btn>
              <v-btn v-if="item.state === 'paused'" size="small" variant="text" @click="control(item, 'resume')">恢复</v-btn>
            </template>
          </v-data-table>
        </v-card>
      </v-window-item>
      <v-window-item value="cron">
        <v-card>
          <v-data-table :headers="cronHeaders" :items="cronJobs" :loading="loading" density="compact" :items-per-page="20">
            <template #item.cron_expression="{ item }">
              <div v-if="item.run_once" class="text-body-2">单次 · {{ formatTime(item.run_at) }}</div>
              <template v-else>
                <code>{{ item.cron_expression }}</code>
                <div class="text-caption text-medium-emphasis">{{ describeCronExpression(item.cron_expression ?? '') }}</div>
              </template>
            </template>
            <template #item.payloadType="{ item }">{{ cronPayloadLabel(item) }}</template>
            <template #item.enabled="{ item }">
              <v-chip size="small" :color="item.enabled ? 'success' : 'warning'">{{ item.enabled ? '启用' : '停用' }}</v-chip>
            </template>
            <template #item.next_run_at="{ item }">{{ formatTime(item.next_run_at) }}</template>
            <template #item.last_run_at="{ item }">{{ formatTime(item.last_run_at) }}</template>
            <template #item.actions="{ item }">
              <v-btn size="small" variant="text" @click="openCronEdit(item)">编辑</v-btn>
              <v-btn size="small" variant="text" @click="cronAction(item, 'run')">立即运行</v-btn>
              <v-btn size="small" variant="text" @click="cronAction(item, item.enabled ? 'disable' : 'enable')">
                {{ item.enabled ? '停用' : '启用' }}
              </v-btn>
              <v-btn size="small" variant="text" color="error" @click="cronAction(item, 'delete')">删除</v-btn>
            </template>
          </v-data-table>
        </v-card>
      </v-window-item>
      <v-window-item value="future">
        <v-card>
          <v-data-table :headers="futureHeaders" :items="futureTasks" :loading="loading" density="compact" :items-per-page="20">
            <template #item.status="{ item }">
              <v-chip size="small" :color="item.status === 'failed' ? 'error' : item.status === 'completed' ? 'success' : 'warning'">{{ item.status }}</v-chip>
            </template>
            <template #item.scheduledAt="{ item }">{{ formatTime(item.scheduledAt) }}</template>
            <template #item.actions="{ item }">
              <v-btn size="small" variant="text" :loading="reconciling === item.id" @click="reconcile(item)">对账</v-btn>
            </template>
          </v-data-table>
        </v-card>
      </v-window-item>
    </v-window>

    <v-dialog v-model="cronDialog" max-width="720">
      <v-card>
        <v-card-title class="text-h6">{{ cronForm.id ? '编辑 Cron 任务' : '新建 Cron 任务' }}</v-card-title>
        <v-card-text>
          <v-text-field v-model="cronForm.name" label="名称" variant="outlined" density="compact" />
          <v-select
            v-model="cronForm.payloadType"
            :items="cronPayloadTypes"
            item-title="title"
            item-value="value"
            label="任务类型"
            variant="outlined"
            density="compact"
          />
          <v-text-field
            v-if="cronForm.payloadType !== 'backup.auto'"
            v-model="cronForm.botId"
            label="目标 Bot ID"
            variant="outlined"
            density="compact"
          />
          <template v-if="cronForm.payloadType === 'cron.prompt'">
            <v-text-field v-model="cronForm.channelId" label="频道 ID（数字）" variant="outlined" density="compact" />
            <v-textarea v-model="cronForm.prompt" label="定时提示（最多 2000 字，到点作为消息触发 Bot）" variant="outlined" density="compact" />
          </template>
          <template v-if="cronForm.payloadType === 'discord.deliver'">
            <v-text-field v-model="cronForm.channelId" label="频道 ID（数字）" variant="outlined" density="compact" />
            <v-text-field v-model="cronForm.dedupeKey" label="去重键（可选）" variant="outlined" density="compact" />
            <v-textarea v-model="cronForm.content" label="投递内容（最多 2000 字）" variant="outlined" density="compact" />
          </template>
          <v-switch v-model="cronForm.runOnce" label="单次运行（不按 cron 表达式重复）" color="primary" density="compact" />
          <v-text-field
            v-if="cronForm.runOnce"
            v-model="cronForm.runAt"
            label="运行时间（本地时间）"
            type="datetime-local"
            variant="outlined"
            density="compact"
          />
          <CronExpressionField
            v-else
            v-model="cronForm.cronExpression"
            v-model:timezone="cronForm.timezone"
          />
          <v-switch v-model="cronForm.enabled" label="启用" color="primary" density="compact" />
          <v-alert v-if="cronFormError" type="error" variant="tonal" density="compact">{{ cronFormError }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="cronDialog = false">取消</v-btn>
          <v-btn color="primary" variant="tonal" :loading="submitting" :disabled="!cronFormValid" @click="submitCron">
            {{ cronForm.id ? '保存' : '创建' }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="scheduleDialog" max-width="560">
      <v-card>
        <v-card-title class="text-h6">调度未来任务</v-card-title>
        <v-card-text>
          <v-select v-model="form.type" :items="['world.tick', 'discord.deliver']" label="任务类型" variant="outlined" density="compact" />
          <v-text-field v-model="form.botId" label="目标 Bot ID" variant="outlined" density="compact" />
          <template v-if="form.type === 'discord.deliver'">
            <v-text-field v-model="form.channelId" label="频道 ID（数字）" variant="outlined" density="compact" />
            <v-text-field v-model="form.dedupeKey" label="去重键" variant="outlined" density="compact" />
            <v-textarea v-model="form.content" label="投递内容（最多 2000 字）" variant="outlined" density="compact" />
          </template>
          <v-text-field v-model="form.scheduledAt" label="计划时间（可选，本地时间）" type="datetime-local" variant="outlined" density="compact" />
          <v-text-field v-model.number="form.maxRetries" label="最大重试（0–20，可选）" type="number" variant="outlined" density="compact" />
          <v-alert v-if="formError" type="error" variant="tonal" density="compact">{{ formError }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="scheduleDialog = false">取消</v-btn>
          <v-btn color="primary" variant="tonal" :loading="submitting" @click="submitSchedule">提交</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { confirmed } from '@/api/moho';
import { futureScheduleBody, mohoV1 } from '@/api/moho-v1';
import CronExpressionField from '@/components/moho/CronExpressionField.vue';
import {
  describeCronExpression,
  validateCronExpression,
} from '@/utils/cronExpression.mjs';

interface TaskRow {
  id: string; name?: string; kind?: string; state?: string; createdAt?: number;
  startedAt?: number; finishedAt?: number; runs?: number; errors?: number;
  [key: string]: unknown;
}
interface FutureRow {
  id: string; type?: string; status?: string; owner?: string; scheduledAt?: number;
  attempts?: number; maxRetries?: number; lastError?: string;
  [key: string]: unknown;
}
interface CronJobRow {
  id: string; name?: string; cron_expression?: string | null; timezone?: string;
  session?: string; note?: string; description?: string; enabled?: boolean;
  run_once?: boolean; run_at?: string | null; next_run_at?: string | null;
  last_run_at?: string | null; status?: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

const route = useRoute();
const loading = ref(false);
const submitting = ref(false);
const reconciling = ref('');
const error = ref('');
const notice = ref('');
const tab = ref(
  typeof route.query.tab === 'string' && ['tasks', 'cron', 'future'].includes(route.query.tab)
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
  type: 'world.tick', botId: '', channelId: '', dedupeKey: '', content: '',
  scheduledAt: '', maxRetries: undefined as number | undefined,
});

const cronPayloadTypes = [
  { title: '定时提示（cron.prompt）', value: 'cron.prompt' },
  { title: '世界推进（world.tick）', value: 'world.tick' },
  { title: '投递消息（discord.deliver）', value: 'discord.deliver' },
  { title: '自动备份（backup.auto）', value: 'backup.auto' },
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
  validateCronExpression(cronForm.cronExpression, cronForm.timezone),
);
const cronFormValid = computed(() => cronForm.runOnce || cronValidation.value.valid);

const taskHeaders = [
  { title: '名称', key: 'name' },
  { title: '类型', key: 'kind' },
  { title: '状态', key: 'state' },
  { title: '运行次数', key: 'runs' },
  { title: '错误', key: 'errors' },
  { title: '创建时间', key: 'createdAt' },
  { title: '操作', key: 'actions', sortable: false },
];
const cronHeaders = [
  { title: '名称', key: 'name' },
  { title: '表达式', key: 'cron_expression' },
  { title: '时区', key: 'timezone' },
  { title: '类型', key: 'payloadType', sortable: false },
  { title: '状态', key: 'enabled' },
  { title: '下次运行', key: 'next_run_at' },
  { title: '上次运行', key: 'last_run_at' },
  { title: '操作', key: 'actions', sortable: false },
];
const futureHeaders = [
  { title: 'ID', key: 'id' },
  { title: '类型', key: 'type' },
  { title: '状态', key: 'status' },
  { title: '归属', key: 'owner' },
  { title: '计划时间', key: 'scheduledAt' },
  { title: '尝试', key: 'attempts' },
  { title: '操作', key: 'actions', sortable: false },
];

function formatTime(v: unknown): string {
  if (typeof v === 'string') {
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : '—';
  }
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return '—';
  return new Date(n < 1e12 ? n * 1000 : n).toLocaleString();
}
function canRun(t: TaskRow): boolean {
  return t.kind === 'interval' && t.state !== 'paused' && !['cancelled', 'done', 'failed'].includes(t.state ?? '');
}
function canPause(t: TaskRow): boolean {
  return t.kind === 'interval' && t.state !== 'paused' && !['cancelled', 'done', 'failed'].includes(t.state ?? '');
}
function cronPayloadLabel(job: CronJobRow): string {
  const type = typeof job.payload?.type === 'string' ? job.payload.type : '';
  return cronPayloadTypes.find((item) => item.value === type)?.title ?? type ?? '—';
}

async function loadAll() {
  loading.value = true;
  error.value = '';
  try {
    const [t, f, c] = await Promise.all([
      mohoV1.tasksRead(),
      mohoV1.futureTasksList(),
      mohoV1.cronJobsList(),
    ]);
    const td = (t.data ?? {}) as Record<string, unknown>;
    const fd = (f.data ?? {}) as Record<string, unknown>;
    const cd = (c.data ?? {}) as Record<string, unknown>;
    const page = td.tasks;
    tasks.value = Array.isArray(page) ? page : Array.isArray((page as Record<string, unknown>)?.items) ? (page as Record<string, unknown>).items as TaskRow[] : [];
    const fpage = fd.tasks ?? fd.futureTasks;
    futureTasks.value = Array.isArray(fpage) ? fpage : Array.isArray((fpage as Record<string, unknown>)?.items) ? (fpage as Record<string, unknown>).items as FutureRow[] : [];
    cronJobs.value = Array.isArray(cd.items) ? cd.items as CronJobRow[] : [];
  } catch (e) {
    error.value = e instanceof Error ? e.message : '读取任务失败';
  } finally {
    loading.value = false;
  }
}

async function control(task: TaskRow, action: 'pause' | 'resume' | 'run') {
  const label = action === 'pause' ? '暂停' : action === 'resume' ? '恢复' : '运行';
  // v1 cron/jobs：run 走 POST .../run，pause/resume 走 PATCH enabled
  //（后端 interval 分支直达 taskControl.pause/resume）。confirmation
  // nonce 绑定实际 method/path/body，人工输入「确认」流程不变。
  const jobPath = `/api/v1/cron/jobs/${encodeURIComponent(`interval:${task.id}`)}`;
  const method = action === 'run' ? 'POST' : 'PATCH';
  const path = action === 'run' ? `${jobPath}/run` : jobPath;
  const body = action === 'run' ? {} : { enabled: action === 'resume' };
  const fn = action === 'pause' ? mohoV1.tasksControlPause : action === 'resume' ? mohoV1.tasksControlResume : mohoV1.tasksControlRun;
  try {
    await confirmed(
      `${label}任务 ${task.name ?? task.id}`,
      method,
      path,
      body,
      (h) => fn({ path: { taskId: task.id }, headers: h }),
    );
    notice.value = `已${label}任务。`;
    await loadAll();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = e instanceof Error ? e.message : `${label}任务失败`;
  }
}

function openCronCreate() {
  Object.assign(cronForm, {
    id: '', name: '', payloadType: 'cron.prompt', botId: '', channelId: '',
    prompt: '', content: '', dedupeKey: '', cronExpression: '0 9 * * *',
    timezone: browserTimezone(), runOnce: false, runAt: '', enabled: true,
    preservedPayload: {},
  });
  cronFormError.value = '';
  cronDialog.value = true;
}

function openCronEdit(job: CronJobRow) {
  const payload = (job.payload ?? {}) as Record<string, unknown>;
  const type = typeof payload.type === 'string' ? payload.type : 'cron.prompt';
  const runAtLocal = job.run_at
    ? new Date(Date.parse(job.run_at) - new Date(job.run_at).getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 16)
    : '';
  Object.assign(cronForm, {
    id: job.id,
    name: job.name ?? '',
    payloadType: type,
    botId: typeof payload.botId === 'string' ? payload.botId : '',
    channelId: typeof payload.channelId === 'string' ? payload.channelId : '',
    prompt: typeof payload.prompt === 'string' ? payload.prompt : job.note ?? '',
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
    cronFormError.value = '必填：目标 Bot 实例 ID。';
    return null;
  }
  if ((type === 'cron.prompt' || type === 'discord.deliver')
    && !/^\d{1,32}$/.test(cronForm.channelId.trim())) {
    cronFormError.value = '频道 ID 必须是 1~32 位数字。';
    return null;
  }
  if (type === 'cron.prompt' && (!cronForm.prompt.trim() || cronForm.prompt.length > 2000)) {
    cronFormError.value = '定时提示不能为空且最多 2000 个字符。';
    return null;
  }
  if (type === 'discord.deliver' && (!cronForm.content.trim() || cronForm.content.length > 2000)) {
    cronFormError.value = '投递内容不能为空且最多 2000 个字符。';
    return null;
  }
  let runAtIso: string | undefined;
  if (cronForm.runOnce) {
    const parsed = cronForm.runAt ? new Date(cronForm.runAt).getTime() : NaN;
    if (!Number.isFinite(parsed)) {
      cronFormError.value = '请选择单次运行时间。';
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
      if (preserved.retain_max_bytes !== undefined) payload.retain_max_bytes = preserved.retain_max_bytes;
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
    cron_expression: cronForm.runOnce ? '' : cronForm.cronExpression.trim().replace(/\s+/g, ' '),
    timezone: cronForm.timezone.trim() || 'UTC',
    run_once: cronForm.runOnce,
    ...(runAtIso ? { run_at: runAtIso } : {}),
    enabled: cronForm.enabled,
    // AstrBot 形状：session umo + note 与 payload 同步保存。
    session: type === 'cron.prompt'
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
        `保存 Cron 任务 ${cronForm.name || cronForm.id}`,
        'PATCH',
        `/api/v1/cron/jobs/${encodeURIComponent(cronForm.id)}`,
        body,
        (h) => mohoV1.cronJobUpdate({ path: { jobId: cronForm.id }, body, headers: h }),
      );
      notice.value = 'Cron 任务已保存，下次运行已按新表达式排定。';
    } else {
      await confirmed(
        `创建 Cron 任务 ${cronForm.name || cronForm.payloadType}`,
        'POST',
        '/api/v1/cron/jobs',
        body,
        (h) => mohoV1.cronJobCreate({ body, headers: h }),
      );
      notice.value = 'Cron 任务已创建。';
    }
    cronDialog.value = false;
    tab.value = 'cron';
    await loadAll();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    cronFormError.value = e instanceof Error ? e.message : '保存 Cron 任务失败。';
  } finally {
    submitting.value = false;
  }
}

async function cronAction(job: CronJobRow, action: 'run' | 'enable' | 'disable' | 'delete') {
  const label = action === 'run' ? '立即运行' : action === 'enable' ? '启用' : action === 'disable' ? '停用' : '删除';
  const jobPath = `/api/v1/cron/jobs/${encodeURIComponent(job.id)}`;
  try {
    if (action === 'run') {
      await confirmed(`${label} Cron 任务 ${job.name ?? job.id}`, 'POST', `${jobPath}/run`, {},
        (h) => mohoV1.cronJobRun({ path: { jobId: job.id }, body: {}, headers: h }));
    } else if (action === 'delete') {
      await confirmed(`${label} Cron 任务 ${job.name ?? job.id}`, 'DELETE', jobPath, {},
        (h) => mohoV1.cronJobDelete({ path: { jobId: job.id }, headers: h }));
    } else {
      const body = { enabled: action === 'enable' };
      await confirmed(`${label} Cron 任务 ${job.name ?? job.id}`, 'PATCH', jobPath, body,
        (h) => mohoV1.cronJobUpdate({ path: { jobId: job.id }, body, headers: h }));
    }
    notice.value = `已${label} Cron 任务。`;
    await loadAll();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = e instanceof Error ? e.message : `${label} Cron 任务失败`;
  }
}

async function submitSchedule() {
  formError.value = '';
  if (!form.type) { formError.value = '请选择任务类型。'; return; }
  if (!form.botId.trim()) { formError.value = '必填：目标 Bot 实例 ID。'; return; }
  if (form.type === 'discord.deliver') {
    if (!/^\d{1,32}$/.test(form.channelId.trim())) { formError.value = '频道 ID 必须是 1~32 位数字。'; return; }
    if (!form.content.trim()) { formError.value = '投递内容不能为空。'; return; }
    if (form.content.length > 2000) { formError.value = '投递内容最多 2000 个字符。'; return; }
  }
  const payload = form.type === 'world.tick'
    ? { botId: form.botId.trim() }
    : { botId: form.botId.trim(), channelId: form.channelId.trim(), dedupeKey: form.dedupeKey.trim(), content: form.content };
  const request: Record<string, unknown> = { type: form.type, payload };
  if (form.scheduledAt.trim()) request.scheduledAt = new Date(form.scheduledAt).getTime();
  if (form.maxRetries !== undefined) request.maxRetries = form.maxRetries;
  submitting.value = true;
  try {
    // 旧 future/schedule -> v1 cron/jobs run_once；nonce 绑定变换后的 body
    const body = futureScheduleBody(request);
    await confirmed(
      `调度未来任务 ${form.type}`,
      'POST',
      '/api/v1/cron/jobs',
      body,
      (h) => mohoV1.futureTasksSchedule({ body, headers: h }),
    );
    notice.value = '未来任务已调度。';
    scheduleDialog.value = false;
    await loadAll();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    formError.value = e instanceof Error ? e.message : '调度未来任务失败。';
  } finally {
    submitting.value = false;
  }
}

async function reconcile(task: FutureRow) {
  reconciling.value = task.id;
  error.value = '';
  try {
    await confirmed(
      `对账未来任务 ${task.id}`,
      'POST',
      `/api/v1/moho/tasks/future/${encodeURIComponent(task.id)}/reconcile`,
      {},
      (h) => mohoV1.futureTasksReconcile({ path: { taskId: task.id }, headers: h }),
    );
    notice.value = '对账完成。';
    await loadAll();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = e instanceof Error ? e.message : '对账失败。';
  } finally {
    reconciling.value = '';
  }
}

onMounted(loadAll);
</script>
