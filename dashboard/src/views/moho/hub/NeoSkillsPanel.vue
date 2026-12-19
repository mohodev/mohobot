<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1, type MohoV1CallOptions } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { Alert, Button, Card, Chip, Table, TextField, type TableColumn } from '@/ui';
import JsonBox from '../components/JsonBox.vue';
import { errorMessage, isCancelled } from '../shared';
import '../page.css';

type Row = Record<string, unknown>;
const { t } = useI18n();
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

const skillColumns = computed<TableColumn[]>(() => [
  { key: 'name', label: t('moho.neo.colName') },
  { key: 'enabled', label: t('moho.neo.colState') },
  { key: 'description', label: t('moho.neo.colDescription') },
  { key: 'actions', label: t('common.actions') },
]);
const candidateColumns = computed<TableColumn[]>(() => [
  { key: 'candidate_id', label: t('moho.neo.colCandidateId') },
  { key: 'skill_key', label: t('moho.neo.colSkill') },
  { key: 'status', label: t('moho.neo.colStatus') },
  { key: 'source', label: t('moho.neo.colSource') },
  { key: 'updated_at', label: t('moho.shared.updatedAt') },
  { key: 'actions', label: t('common.actions') },
]);
const releaseColumns = computed<TableColumn[]>(() => [
  { key: 'release_id', label: t('moho.neo.colReleaseId') },
  { key: 'skill_key', label: t('moho.neo.colSkill') },
  { key: 'version', label: t('moho.neo.colVersion') },
  { key: 'stage', label: t('moho.neo.colStage') },
  { key: 'updated_at', label: t('moho.shared.updatedAt') },
  { key: 'actions', label: t('common.actions') },
]);

function fail(e: unknown, fallback: string) {
  if (!isCancelled(e)) error.value = errorMessage(e, fallback);
}

async function load() {
  busy.value = 'load';
  error.value = '';
  const [sk, cand, rel] = await Promise.allSettled([
    mohoV1.skillsList(),
    mohoV1.neoCandidates(),
    mohoV1.neoReleases(),
  ]);
  const failures: string[] = [];
  if (sk.status === 'fulfilled') skills.value = (sk.value.data?.items as Row[]) ?? [];
  else failures.push(`${t('moho.neo.loadSkillsFailed')}：${errorMessage(sk.reason, t('moho.shared.readFailed'))}`);
  if (cand.status === 'fulfilled') candidates.value = (cand.value.data?.items as Row[]) ?? [];
  else failures.push(`${t('moho.neo.loadCandidatesFailed')}：${errorMessage(cand.reason, t('moho.shared.readFailed'))}`);
  if (rel.status === 'fulfilled') releases.value = (rel.value.data?.items as Row[]) ?? [];
  else failures.push(`${t('moho.neo.loadReleasesFailed')}：${errorMessage(rel.reason, t('moho.shared.readFailed'))}`);
  if (failures.length) error.value = failures.join('；');
  busy.value = '';
}

async function toggleSkill(item: Row) {
  const name = String(item.name ?? '');
  const body = { skill_name: name, enabled: !item.enabled };
  try {
    await confirmed(
      t('moho.neo.toggleConfirm', {
        action: t(item.enabled ? 'moho.neo.disable' : 'moho.neo.enable'),
        name,
      }),
      'PATCH',
      '/api/v1/skills/by-name',
      body,
      (h) => mohoV1.skillUpdate({ body, headers: h }),
    );
    notice.value = t('moho.neo.updated');
    await load();
  } catch (e) {
    fail(e, t('moho.neo.updateFailed'));
  }
}

async function showPayload(item: Row) {
  const refValue = String(item.payload_ref ?? '');
  if (!refValue) {
    error.value = t('moho.neo.noPayloadRef');
    return;
  }
  try {
    const res = await mohoV1.neoPayload({ query: { payload_ref: refValue } });
    result.value = JSON.stringify(res.data, null, 2);
  } catch (e) {
    fail(e, t('moho.neo.payloadFailed'));
  }
}

type NeoKind = 'promote' | 'rollback' | 'sync' | 'candidateDelete' | 'releaseDelete';
async function neoAct(kind: NeoKind, item: Row) {
  const routes: Record<
    NeoKind,
    [string, string, Record<string, unknown>, (o: MohoV1CallOptions) => Promise<{ data: unknown }>]
  > = {
    promote: ['/api/v1/skills/neo/promote', t('moho.neo.promoteLabel'), { candidate_id: String(item.candidate_id ?? '') }, mohoV1.neoPromote],
    rollback: ['/api/v1/skills/neo/rollback', t('moho.neo.rollbackLabel'), { release_id: String(item.release_id ?? '') }, mohoV1.neoRollback],
    sync: ['/api/v1/skills/neo/sync', t('moho.neo.syncLabel'), { release_id: String(item.release_id ?? '') }, mohoV1.neoSync],
    candidateDelete: ['/api/v1/skills/neo/candidates/delete', t('moho.neo.candidateDeleteLabel'), { candidate_id: String(item.candidate_id ?? '') }, mohoV1.neoCandidateDelete],
    releaseDelete: ['/api/v1/skills/neo/releases/delete', t('moho.neo.releaseDeleteLabel'), { release_id: String(item.release_id ?? '') }, mohoV1.neoReleaseDelete],
  };
  const [path, label, body, fn] = routes[kind];
  try {
    const res = await confirmed(label, 'POST', path, body, (h) => fn({ body, headers: h }));
    result.value = JSON.stringify(res.data, null, 2);
    notice.value = t('moho.neo.done', { label });
    await load();
  } catch (e) {
    fail(e, t('moho.neo.failed', { label }));
  }
}

async function evaluate() {
  if (!evalMd.value.trim()) {
    error.value = t('moho.neo.needSkillMd');
    return;
  }
  const body: Record<string, unknown> = { skill_md: evalMd.value, source: 'manual' };
  if (evalKey.value.trim()) body.skill_key = evalKey.value.trim();
  if (evalNote.value.trim()) body.note = evalNote.value.trim();
  busy.value = 'evaluate';
  error.value = '';
  try {
    const res = await confirmed(
      t('moho.neo.evaluateConfirm'),
      'POST',
      '/api/v1/skills/neo/evaluate',
      body,
      (h) => mohoV1.neoEvaluate({ body, headers: h }),
    );
    result.value = JSON.stringify(res.data, null, 2);
    notice.value = t('moho.neo.evaluated');
    await load();
  } catch (e) {
    fail(e, t('moho.neo.evaluateFailed'));
  } finally {
    busy.value = '';
  }
}

async function syncInbox() {
  const body = {};
  busy.value = 'sync';
  error.value = '';
  try {
    const res = await confirmed(
      t('moho.neo.syncConfirm'),
      'POST',
      '/api/v1/skills/neo/sync',
      body,
      (h) => mohoV1.neoSync({ body, headers: h }),
    );
    result.value = JSON.stringify(res.data, null, 2);
    notice.value = t('moho.neo.synced');
    await load();
  } catch (e) {
    fail(e, t('moho.neo.syncFailed'));
  } finally {
    busy.value = '';
  }
}

onMounted(load);
</script>

<template>
  <Card>
    <template #header>
      <span>{{ t('moho.neo.title') }}</span>
      <span class="p7-spacer" />
      <Button variant="tonal" icon="refresh" :loading="busy === 'load'" @click="load">
        {{ t('common.refresh') }}
      </Button>
    </template>
    <div class="p7-stack">
      <Alert v-if="error" variant="error">{{ error }}</Alert>
      <Alert v-if="notice" variant="success">{{ notice }}</Alert>
      <p class="p7-subtitle">{{ t('moho.neo.intro') }}</p>
      <div>
        <h3 class="p7-section-title">{{ t('moho.neo.installed', { count: skills.length }) }}</h3>
        <Table :columns="skillColumns" :rows="skills" row-key="name" :empty-text="t('moho.neo.emptySkills')">
          <template #cell-enabled="{ row }">
            <Chip :selected="Boolean(row.enabled)">
              {{ t(row.enabled ? 'common.enabled' : 'common.disabled') }}
            </Chip>
          </template>
          <template #cell-actions="{ row }">
            <Button variant="text" size="sm" @click="toggleSkill(row)">
              {{ t(row.enabled ? 'moho.neo.disable' : 'moho.neo.enable') }}
            </Button>
          </template>
        </Table>
      </div>
      <div>
        <h3 class="p7-section-title">{{ t('moho.neo.candidates', { count: candidates.length }) }}</h3>
        <Table :columns="candidateColumns" :rows="candidates" row-key="candidate_id" :empty-text="t('moho.neo.emptyCandidates')">
          <template #cell-actions="{ row }">
            <div class="p7-actions">
              <Button variant="text" size="sm" @click="showPayload(row)">{{ t('moho.shared.payload') }}</Button>
              <Button variant="text" size="sm" @click="neoAct('promote', row)">{{ t('moho.neo.promote') }}</Button>
              <Button variant="text" size="sm" @click="neoAct('candidateDelete', row)">{{ t('common.delete') }}</Button>
            </div>
          </template>
        </Table>
      </div>
      <div>
        <h3 class="p7-section-title">{{ t('moho.neo.releases', { count: releases.length }) }}</h3>
        <Table :columns="releaseColumns" :rows="releases" row-key="release_id" :empty-text="t('moho.neo.emptyReleases')">
          <template #cell-actions="{ row }">
            <div class="p7-actions">
              <Button variant="text" size="sm" @click="showPayload(row)">{{ t('moho.shared.payload') }}</Button>
              <Button variant="text" size="sm" @click="neoAct('rollback', row)">{{ t('moho.neo.rollbackTo') }}</Button>
              <Button variant="text" size="sm" @click="neoAct('sync', row)">{{ t('moho.neo.sync') }}</Button>
              <Button variant="text" size="sm" @click="neoAct('releaseDelete', row)">{{ t('common.delete') }}</Button>
            </div>
          </template>
        </Table>
      </div>
      <div>
        <h3 class="p7-section-title">{{ t('moho.neo.evalTitle') }}</h3>
        <div class="p7-grid-2">
          <TextField v-model="evalKey" :label="t('moho.neo.skillKey')" />
          <TextField v-model="evalNote" :label="t('moho.neo.noteOptional')" />
        </div>
        <div style="margin-top: var(--moa-space-3)">
          <TextField v-model="evalMd" :label="t('moho.neo.skillMd')" multiline :rows="4" />
        </div>
        <div class="p7-row" style="margin-top: var(--moa-space-3)">
          <Button variant="tonal" icon="send" :loading="busy === 'evaluate'" @click="evaluate">
            {{ t('moho.neo.evaluate') }}
          </Button>
          <Button variant="tonal" icon="refresh" :loading="busy === 'sync'" @click="syncInbox">
            {{ t('moho.neo.syncInbox') }}
          </Button>
        </div>
      </div>
      <JsonBox v-if="result" :value="result" />
    </div>
  </Card>
</template>
