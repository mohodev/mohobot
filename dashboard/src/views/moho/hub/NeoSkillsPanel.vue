<template>
  <v-card class="mb-4">
    <v-card-title class="d-flex align-center">
      技能包 / Neo Skills
      <v-spacer />
      <v-btn variant="tonal" :loading="busy === 'load'" @click="load">刷新</v-btn>
    </v-card-title>
    <v-card-text>
      <v-alert v-if="error" type="error" variant="tonal" class="mb-3">{{ error }}</v-alert>
      <v-alert v-if="notice" type="success" variant="tonal" class="mb-3">{{ notice }}</v-alert>
      <p class="text-body-2 text-medium-emphasis mb-3">
        已安装技能包与 Neo 候选/发布流水线。此前 skills API 无 UI；技能脚本永不执行，
        注入上下文需在上方开启对应 bot 的「技能包注入」。上传/文件编辑仍走 API，后端未提供 WebUI 流程。
      </p>

      <div class="text-subtitle-2 mb-2">已安装技能（{{ skills.length }}）</div>
      <v-data-table :headers="skillHeaders" :items="skills" density="compact" :items-per-page="10" class="mb-3">
        <template #item.enabled="{ item }">
          <v-chip size="small" :color="item.enabled ? 'success' : 'default'">{{ item.enabled ? '启用' : '停用' }}</v-chip>
        </template>
        <template #item.actions="{ item }">
          <v-btn size="small" variant="text" @click="toggleSkill(item)">{{ item.enabled ? '停用' : '启用' }}</v-btn>
        </template>
        <template #no-data><p class="text-medium-emphasis py-4">暂无技能包。</p></template>
      </v-data-table>

      <div class="text-subtitle-2 mb-2">Neo 候选（{{ candidates.length }}）</div>
      <v-data-table :headers="candidateHeaders" :items="candidates" density="compact" :items-per-page="10" class="mb-3">
        <template #item.actions="{ item }">
          <v-btn size="small" variant="text" @click="showPayload(item)">载荷</v-btn>
          <v-btn size="small" variant="text" @click="neoAct('promote', item)">晋升</v-btn>
          <v-btn size="small" variant="text" color="error" @click="neoAct('candidateDelete', item)">删除</v-btn>
        </template>
        <template #no-data><p class="text-medium-emphasis py-4">暂无候选。</p></template>
      </v-data-table>

      <div class="text-subtitle-2 mb-2">Neo 发布（{{ releases.length }}）</div>
      <v-data-table :headers="releaseHeaders" :items="releases" density="compact" :items-per-page="10" class="mb-3">
        <template #item.actions="{ item }">
          <v-btn size="small" variant="text" @click="showPayload(item)">载荷</v-btn>
          <v-btn size="small" variant="text" @click="neoAct('rollback', item)">回滚到此版</v-btn>
          <v-btn size="small" variant="text" @click="neoAct('sync', item)">同步</v-btn>
          <v-btn size="small" variant="text" color="error" @click="neoAct('releaseDelete', item)">删除</v-btn>
        </template>
        <template #no-data><p class="text-medium-emphasis py-4">暂无发布。</p></template>
      </v-data-table>

      <div class="text-subtitle-2 mb-2">提交候选并评估</div>
      <v-row>
        <v-col cols="12" sm="4"><v-text-field v-model="evalKey" label="skill_key" variant="outlined" density="compact" hide-details /></v-col>
        <v-col cols="12" sm="8"><v-text-field v-model="evalNote" label="备注（可选）" variant="outlined" density="compact" hide-details /></v-col>
      </v-row>
      <v-textarea v-model="evalMd" label="SKILL.md 内容" variant="outlined" density="compact" rows="4" class="mt-3" />
      <div class="d-flex ga-2">
        <v-btn color="primary" variant="tonal" :loading="busy === 'evaluate'" @click="evaluate">提交评估</v-btn>
        <v-btn variant="tonal" :loading="busy === 'sync'" @click="syncInbox">同步本地收件箱</v-btn>
      </div>
      <pre v-if="result" class="result-box mt-3">{{ result }}</pre>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { pageErrorMessage } from '@/utils/mohoPages.mjs';

type Row = Record<string, unknown>;
const busy = ref('');
const error = ref('');
const notice = ref('');
const result = ref('');
const skills = ref<Row[]>([]);
const candidates = ref<Row[]>([]);
const releases = ref<Row[]>([]);
const evalKey = ref('');
const evalNote = ref('');
const evalMd = ref('');
const skillHeaders = [
  { title: '名称', key: 'name' }, { title: '状态', key: 'enabled' },
  { title: '说明', key: 'description', sortable: false }, { title: '操作', key: 'actions', sortable: false },
];
const candidateHeaders = [
  { title: '候选 ID', key: 'candidate_id' }, { title: '技能', key: 'skill_key' },
  { title: '状态', key: 'status' }, { title: '来源', key: 'source' },
  { title: '更新', key: 'updated_at' }, { title: '操作', key: 'actions', sortable: false },
];
const releaseHeaders = [
  { title: '发布 ID', key: 'release_id' }, { title: '技能', key: 'skill_key' },
  { title: '版本', key: 'version' }, { title: '阶段', key: 'stage' },
  { title: '更新', key: 'updated_at' }, { title: '操作', key: 'actions', sortable: false },
];

function fail(e: unknown, fallback: string) {
  if (e instanceof Error && e.message === '操作已取消') return;
  error.value = pageErrorMessage(e, fallback);
}

async function load() {
  busy.value = 'load'; error.value = '';
  const [sk, cand, rel] = await Promise.allSettled([mohoV1.skillsList(), mohoV1.neoCandidates(), mohoV1.neoReleases()]);
  const failures: string[] = [];
  if (sk.status === 'fulfilled') skills.value = (sk.value.data?.items as Row[]) ?? [];
  else failures.push(`技能：${pageErrorMessage(sk.reason, '读取失败')}`);
  if (cand.status === 'fulfilled') candidates.value = (cand.value.data?.items as Row[]) ?? [];
  else failures.push(`候选：${pageErrorMessage(cand.reason, '读取失败')}`);
  if (rel.status === 'fulfilled') releases.value = (rel.value.data?.items as Row[]) ?? [];
  else failures.push(`发布：${pageErrorMessage(rel.reason, '读取失败')}`);
  if (failures.length) error.value = failures.join('；');
  busy.value = '';
}

async function toggleSkill(item: Row) {
  const name = String(item.name ?? '');
  const body = { skill_name: name, enabled: !item.enabled };
  try {
    await confirmed(`${item.enabled ? '停用' : '启用'}技能 ${name}`, 'PATCH', '/api/v1/skills/by-name', body,
      (h) => mohoV1.skillUpdate({ body, headers: h }));
    notice.value = '技能状态已更新。';
    await load();
  } catch (e) { fail(e, '更新技能失败'); }
}

async function showPayload(item: Row) {
  const refValue = String(item.payload_ref ?? '');
  if (!refValue) { error.value = '该记录没有 payload_ref。'; return; }
  try {
    const res = await mohoV1.neoPayload({ query: { payload_ref: refValue } });
    result.value = JSON.stringify(res.data, null, 2);
  } catch (e) { fail(e, '读取载荷失败'); }
}

async function neoAct(kind: 'promote' | 'rollback' | 'sync' | 'candidateDelete' | 'releaseDelete', item: Row) {
  const routes = {
    promote: ['/api/v1/skills/neo/promote', '晋升候选', { candidate_id: String(item.candidate_id ?? '') }, mohoV1.neoPromote],
    rollback: ['/api/v1/skills/neo/rollback', '回滚发布', { release_id: String(item.release_id ?? '') }, mohoV1.neoRollback],
    sync: ['/api/v1/skills/neo/sync', '同步发布', { release_id: String(item.release_id ?? '') }, mohoV1.neoSync],
    candidateDelete: ['/api/v1/skills/neo/candidates/delete', '删除候选', { candidate_id: String(item.candidate_id ?? '') }, mohoV1.neoCandidateDelete],
    releaseDelete: ['/api/v1/skills/neo/releases/delete', '删除发布', { release_id: String(item.release_id ?? '') }, mohoV1.neoReleaseDelete],
  } as const;
  const [path, label, body, fn] = routes[kind];
  try {
    const res = await confirmed(label, 'POST', path, body, (h) => fn({ body, headers: h }));
    result.value = JSON.stringify(res.data, null, 2);
    notice.value = `${label}完成。`;
    await load();
  } catch (e) { fail(e, `${label}失败`); }
}

async function evaluate() {
  if (!evalMd.value.trim()) { error.value = '请填写 SKILL.md 内容。'; return; }
  const body: Record<string, unknown> = { skill_md: evalMd.value, source: 'manual' };
  if (evalKey.value.trim()) body.skill_key = evalKey.value.trim();
  if (evalNote.value.trim()) body.note = evalNote.value.trim();
  busy.value = 'evaluate'; error.value = '';
  try {
    const res = await confirmed('提交 Neo 候选并评估', 'POST', '/api/v1/skills/neo/evaluate', body,
      (h) => mohoV1.neoEvaluate({ body, headers: h }));
    result.value = JSON.stringify(res.data, null, 2);
    notice.value = '评估完成。';
    await load();
  } catch (e) { fail(e, '评估失败'); } finally { busy.value = ''; }
}

async function syncInbox() {
  const body = {};
  busy.value = 'sync'; error.value = '';
  try {
    const res = await confirmed('同步 Neo 本地收件箱', 'POST', '/api/v1/skills/neo/sync', body,
      (h) => mohoV1.neoSync({ body, headers: h }));
    result.value = JSON.stringify(res.data, null, 2);
    notice.value = '同步完成（无远程 Neo 源，结果以回包为准）。';
    await load();
  } catch (e) { fail(e, '同步失败'); } finally { busy.value = ''; }
}

onMounted(load);
</script>

<style scoped>
.result-box { max-height: 320px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
</style>
