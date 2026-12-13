<template>
  <v-container fluid class="pa-0">
    <div class="d-flex align-center mb-4">
      <v-spacer />
      <v-btn variant="tonal" :loading="loading" @click="load">刷新</v-btn>
      <v-btn class="ml-2" color="primary" variant="tonal" :loading="busy === 'tick'" @click="tick">推进时间</v-btn>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" class="mb-4">{{ error }}</v-alert>
    <v-alert v-if="notice" type="success" variant="tonal" class="mb-4">{{ notice }}</v-alert>

    <v-row>
      <v-col cols="12" md="6">
        <v-card class="mb-4">
          <v-card-title>当前状态</v-card-title>
          <v-card-text>
            <v-table v-if="world" density="compact">
              <tbody>
                <tr><td>时间</td><td>{{ world.clock }}</td></tr>
                <tr><td>天气</td><td>{{ world.weather }}</td></tr>
                <tr><td>地点</td><td>{{ world.location }}</td></tr>
                <tr><td>活动</td><td>{{ world.activity }}</td></tr>
                <tr><td>心情</td><td>{{ moodText }}</td></tr>
                <tr><td>已应用阶段</td><td>{{ (world.appliedPhases || []).join('、') || '—' }}</td></tr>
              </tbody>
            </v-table>
            <p v-else class="text-medium-emphasis">暂无世界状态。</p>
          </v-card-text>
        </v-card>
        <v-card>
          <v-card-title class="d-flex align-center">
            今日计划
            <v-spacer />
            <v-chip v-if="plan?.sourceLabel" size="small" variant="tonal">{{ plan.sourceLabel }}</v-chip>
          </v-card-title>
          <v-card-subtitle v-if="plan?.date">{{ plan.date }}</v-card-subtitle>
          <v-card-text>
            <v-table v-if="plan?.items.length" density="compact">
              <thead>
                <tr><th>时间</th><th>活动</th><th>地点</th><th>原因</th><th>能量</th></tr>
              </thead>
              <tbody>
                <tr v-for="(item, index) in plan.items" :key="index">
                  <td>{{ item.at }}</td>
                  <td>{{ item.activity }}</td>
                  <td>{{ item.location || '—' }}</td>
                  <td>{{ item.reason || '—' }}</td>
                  <td>{{ formatSigned(item.energyCost) }}</td>
                </tr>
              </tbody>
            </v-table>
            <p v-else class="text-medium-emphasis">暂无今日计划。</p>
          </v-card-text>
        </v-card>
      </v-col>
      <v-col cols="12" md="6">
        <v-card class="mb-4">
          <v-card-title>写入事件</v-card-title>
          <v-card-text>
            <v-select v-model="eventType" :items="['note', 'event', 'system']" label="类型" variant="outlined" density="compact" />
            <v-text-field v-model="eventText" label="事件内容" variant="outlined" density="compact" />
            <v-btn color="primary" :loading="busy === 'event'" :disabled="!eventText.trim()" @click="submitEvent">写入事件</v-btn>
          </v-card-text>
        </v-card>
        <v-card class="mb-4">
          <v-card-title>新建日程 / 演算</v-card-title>
          <v-card-text>
            <v-row>
              <v-col cols="12" sm="6"><v-select v-model="schedForm.kind" :items="kindItems" label="类型" variant="outlined" density="compact" hide-details /></v-col>
              <v-col cols="12" sm="6"><v-text-field v-model="schedForm.title" label="标题" variant="outlined" density="compact" hide-details /></v-col>
              <v-col cols="12" sm="6"><v-text-field v-model="schedForm.location" label="地点" variant="outlined" density="compact" hide-details /></v-col>
              <v-col cols="12" sm="6"><v-text-field v-model="schedForm.startsAt" label="开始（ISO 时间）" variant="outlined" density="compact" hide-details /></v-col>
              <v-col cols="12" sm="6"><v-text-field v-model="schedForm.endsAt" label="结束（ISO 时间）" variant="outlined" density="compact" hide-details /></v-col>
            </v-row>
            <div class="d-flex ga-2 mt-3">
              <v-btn color="primary" variant="tonal" :loading="busy === 'schedule'" @click="submitSchedule(false)">写入（候选）</v-btn>
              <v-btn variant="tonal" :loading="busy === 'dry'" @click="submitSchedule(true)">演算（不落盘）</v-btn>
              <v-btn variant="tonal" :loading="busy === 'trace'" @click="loadTrace">世界轨迹</v-btn>
            </div>
            <p class="text-caption text-medium-emphasis mt-2">新建日程强制为候选（candidate），在下方日程表确认后才生效；演算只预览演化结果。</p>
            <pre v-if="traceText" class="result-box mt-3">{{ traceText }}</pre>
          </v-card-text>
        </v-card>
        <v-card>
          <v-card-title>日程</v-card-title>
          <v-data-table :headers="scheduleHeaders" :items="schedule" density="compact" :items-per-page="10">
            <template #item.startsAt="{ item }">{{ item.startsAt }}</template>
            <template #item.trust="{ item }">
              <v-chip size="small" :color="item.trust === 'confirmed' ? 'success' : item.trust === 'rejected' ? 'error' : 'warning'">
                {{ trustLabel(item.trust) }}
              </v-chip>
            </template>
            <template #item.actions="{ item }">
              <v-btn size="small" variant="text" :disabled="item.trust === 'confirmed'" @click="setTrust(item, 'confirmed')">确认</v-btn>
              <v-btn size="small" variant="text" :disabled="item.trust === 'rejected'" @click="setTrust(item, 'rejected')">拒绝</v-btn>
            </template>
          </v-data-table>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { pageErrorMessage } from '@/utils/mohoPages.mjs';
import { formatSigned, normalizeDayPlan } from './displayFormat.mjs';

interface WorldState {
  clock?: string; weather?: string; location?: string; activity?: string;
  mood?: Record<string, number>; appliedPhases?: string[];
}
interface ScheduledEvent {
  id: string; kind?: string; title?: string; location?: string;
  startsAt?: string; endsAt?: string;
  trust?: 'candidate' | 'confirmed' | 'rejected';
}

type DayPlan = ReturnType<typeof normalizeDayPlan>;

const loading = ref(false);
const busy = ref('');
const error = ref('');
const notice = ref('');
const world = ref<WorldState | null>(null);
const plan = ref<DayPlan | null>(null);
const schedule = ref<ScheduledEvent[]>([]);
const eventType = ref('note');
const eventText = ref('');

const scheduleHeaders = [
  { title: '开始', key: 'startsAt' },
  { title: '类型', key: 'kind' },
  { title: '标题', key: 'title' },
  { title: '地点', key: 'location' },
  { title: '信任', key: 'trust' },
  { title: '操作', key: 'actions', sortable: false },
];
const kindItems = ['trip', 'concert', 'rehearsal', 'rest', 'news'];
const schedForm = ref({ kind: 'rest', title: '', location: '', startsAt: '', endsAt: '' });
const traceText = ref('');

const moodText = computed(() => {
  const mood = world.value?.mood;
  if (!mood) return '—';
  return Object.entries(mood).map(([k, v]) => `${k} ${v}`).join('、');
});

function trustLabel(trust?: string): string {
  if (trust === 'confirmed') return '已确认';
  if (trust === 'rejected') return '已拒绝';
  return '候选';
}
function fail(e: unknown, fallback: string) {
  error.value = pageErrorMessage(e, fallback);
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
    const wd = (w.value.data ?? {}) as Record<string, unknown>;
    world.value = (wd.world ?? null) as WorldState | null;
  } else {
    failures.push(`世界状态：${pageErrorMessage(w.reason, '读取失败')}`);
  }
  if (p.status === 'fulfilled') {
    plan.value = normalizeDayPlan(p.value.data ?? {});
  } else {
    failures.push(`今日计划：${pageErrorMessage(p.reason, '读取失败')}`);
  }
  if (s.status === 'fulfilled') {
    const sd = (s.value.data ?? {}) as Record<string, unknown>;
    schedule.value = Array.isArray(sd.schedule) ? (sd.schedule as ScheduledEvent[]) : [];
  } else {
    failures.push(`日程：${pageErrorMessage(s.reason, '读取失败')}`);
  }
  error.value = failures.join('；');
  loading.value = false;
}

async function tick() {
  busy.value = 'tick';
  error.value = '';
  try {
    await mohoV1.worldWriteTick({ body: {} });
    notice.value = '已推进世界时间。';
    await load();
  } catch (e) {
    fail(e, '推进时间失败');
  } finally {
    busy.value = '';
  }
}

async function submitEvent() {
  busy.value = 'event';
  error.value = '';
  const payload = { type: eventType.value, text: eventText.value.trim() };
  try {
    await mohoV1.worldWriteEvents({ body: payload });
    notice.value = '已写入世界事件。';
    eventText.value = '';
    await load();
  } catch (e) {
    fail(e, '写入事件失败');
  } finally {
    busy.value = '';
  }
}

async function setTrust(event: ScheduledEvent, trust: 'confirmed' | 'rejected') {
  busy.value = `trust:${event.id}`;
  error.value = '';
  const label = trust === 'confirmed' ? '已确认' : '已拒绝';
  try {
    await confirmed(
      `调整日程信任状态为“${label}”`,
      'POST',
      `/api/v1/moho/world/schedule/${encodeURIComponent(event.id)}/trust`,
      { trust },
      (headers) => mohoV1.worldScheduleConfirm({ path: { scheduleId: event.id }, body: { trust }, headers }),
    );
    notice.value = `已将日程标记为${label}。`;
    await load();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    fail(e, '调整信任状态失败');
  } finally {
    busy.value = '';
  }
}

async function submitSchedule(dry: boolean) {
  const body = { ...schedForm.value, title: schedForm.value.title.trim(), location: schedForm.value.location.trim() };
  if (!body.title || !body.location || !body.startsAt || !body.endsAt) {
    error.value = '请填写日程标题、地点与起止时间。';
    return;
  }
  busy.value = dry ? 'dry' : 'schedule';
  error.value = '';
  try {
    const res = dry
      ? await mohoV1.worldScheduleDryRun({ body })
      : await mohoV1.worldScheduleCreate({ body });
    if (dry) {
      traceText.value = JSON.stringify((res.data as Record<string, unknown>)?.world ?? res.data, null, 2);
      notice.value = '演算完成（未落盘）。';
    } else {
      notice.value = '日程已写入（候选，待确认）。';
      await load();
    }
  } catch (e) {
    fail(e, dry ? '演算失败' : '写入日程失败');
  } finally {
    busy.value = '';
  }
}

async function loadTrace() {
  busy.value = 'trace';
  error.value = '';
  try {
    const res = await mohoV1.worldTrace({ query: { limit: 20 } });
    traceText.value = JSON.stringify((res.data as Record<string, unknown>)?.traces ?? [], null, 2);
  } catch (e) {
    fail(e, '读取世界轨迹失败');
  } finally {
    busy.value = '';
  }
}

onMounted(load);
</script>

<style scoped>
.result-box { max-height: 280px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
</style>
