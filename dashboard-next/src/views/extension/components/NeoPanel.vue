<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Button, Card, Chip, EmptyState, IconButton, Progress, TextField } from '@/ui';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { errorMessage, formatDateTime } from '../shared';

// Neo skill candidates/releases. Writes go through the manual
// type-to-confirm flow (confirmed()) exactly like the old panel;
// there is no remote Neo source, sync is local-inbox only.
const { t, locale } = useI18n();
const toast = useToastStore();

const loading = ref(false);
const loadError = ref('');
const candidates = ref<Array<Record<string, any>>>([]);
const releases = ref<Array<Record<string, any>>>([]);
const result = ref('');
const busy = ref(false);

const skillMd = ref('');
const skillKey = ref('');
const note = ref('');

function itemsOf(res: any): Array<Record<string, any>> {
  const data = res?.data || {};
  if (Array.isArray(data.items)) return data.items;
  if (Array.isArray(data.candidates)) return data.candidates;
  if (Array.isArray(data.releases)) return data.releases;
  return [];
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    const [candidateRes, releaseRes] = await Promise.all([
      mohoV1.neoCandidates(),
      mohoV1.neoReleases(),
    ]);
    candidates.value = itemsOf(candidateRes);
    releases.value = itemsOf(releaseRes);
  } catch (err) {
    loadError.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

function showResult(value: unknown) {
  result.value = JSON.stringify(value, null, 2);
}

async function runWrite(
  actionLabel: string,
  path: string,
  body: Record<string, unknown>,
  run: (headers: Record<string, string>) => Promise<any>,
) {
  if (busy.value) return;
  busy.value = true;
  try {
    const res = await confirmed(actionLabel, 'POST', path, body, run);
    showResult(res?.data ?? res);
    toast.success(t('extension.neo.actionDone', { action: actionLabel }));
    await load();
  } catch (err) {
    if (errorMessage(err) !== '操作已取消') {
      toast.error(
        t('extension.neo.actionFailed', { action: actionLabel }),
        errorMessage(err),
      );
      showResult({ error: errorMessage(err) });
    }
  } finally {
    busy.value = false;
  }
}

async function viewPayload(record: Record<string, any>) {
  const payloadRef = record.payload_ref;
  if (!payloadRef) {
    toast.info(t('extension.neo.noPayloadRef'));
    return;
  }
  try {
    const res = await mohoV1.neoPayload({ query: { payload_ref: payloadRef } });
    showResult(res.data);
  } catch (err) {
    toast.error(t('extension.neo.payload'), errorMessage(err));
  }
}

function promote(candidate: Record<string, any>) {
  const body = { candidate_id: candidate.candidate_id };
  void runWrite(t('extension.neo.promote'), '/api/v1/skills/neo/promote', body, (headers) =>
    mohoV1.neoPromote({ body, headers }),
  );
}

function deleteCandidate(candidate: Record<string, any>) {
  const body = { candidate_id: candidate.candidate_id };
  void runWrite(
    t('extension.actions.delete'),
    '/api/v1/skills/neo/candidates/delete',
    body,
    (headers) => mohoV1.neoCandidateDelete({ body, headers }),
  );
}

function rollback(release: Record<string, any>) {
  const body = { release_id: release.release_id };
  void runWrite(t('extension.neo.rollback'), '/api/v1/skills/neo/rollback', body, (headers) =>
    mohoV1.neoRollback({ body, headers }),
  );
}

function syncRelease(release: Record<string, any>) {
  const body = { release_id: release.release_id };
  void runWrite(t('extension.neo.sync'), '/api/v1/skills/neo/sync', body, (headers) =>
    mohoV1.neoSync({ body, headers }),
  );
}

function deleteRelease(release: Record<string, any>) {
  const body = { release_id: release.release_id };
  void runWrite(
    t('extension.actions.delete'),
    '/api/v1/skills/neo/releases/delete',
    body,
    (headers) => mohoV1.neoReleaseDelete({ body, headers }),
  );
}

function syncInbox() {
  const body: Record<string, unknown> = {};
  void runWrite(t('extension.neo.syncInbox'), '/api/v1/skills/neo/sync', body, (headers) =>
    mohoV1.neoSync({ body, headers }),
  );
}

function evaluate() {
  if (!skillMd.value.trim()) {
    toast.warning(t('extension.neo.skillMdRequired'));
    return;
  }
  const body: Record<string, unknown> = {
    skill_md: skillMd.value,
    source: 'manual',
    ...(skillKey.value.trim() ? { skill_key: skillKey.value.trim() } : {}),
    ...(note.value.trim() ? { note: note.value.trim() } : {}),
  };
  void runWrite(t('extension.neo.evaluate'), '/api/v1/skills/neo/evaluate', body, (headers) =>
    mohoV1.neoEvaluate({ body, headers }),
  );
}

onMounted(load);
</script>

<template>
  <Card padding="lg" class="neo-card">
    <div class="neo-head">
      <div>
        <h2>{{ t('extension.neo.title') }}</h2>
        <p>{{ t('extension.neo.subtitle') }}</p>
      </div>
      <div class="neo-actions">
        <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
          {{ t('extension.actions.refresh') }}
        </Button>
        <Button variant="tonal" icon="download" :disabled="busy" @click="syncInbox">
          {{ t('extension.neo.syncInbox') }}
        </Button>
      </div>
    </div>

    <div v-if="loading && !candidates.length && !releases.length" class="state">
      <Progress variant="circular" />
    </div>
    <EmptyState
      v-else-if="loadError"
      icon="alert"
      :title="t('extension.neo.loadFailed')"
      :description="loadError"
    />

    <template v-else>
      <h3>{{ t('extension.neo.candidates', { count: candidates.length }) }}</h3>
      <p v-if="!candidates.length" class="empty-line">
        {{ t('extension.neo.emptyCandidates') }}
      </p>
      <div v-for="candidate in candidates" :key="candidate.candidate_id" class="record-row">
        <div class="record-main">
          <span class="record-title">
            {{ candidate.skill_key || candidate.candidate_id }}
            <Chip variant="suggestion">{{ candidate.status || '' }}</Chip>
          </span>
          <span class="record-sub">
            {{ t('extension.neo.candidateId') }}: {{ candidate.candidate_id }}
            <template v-if="candidate.source">
              · {{ t('extension.neo.source') }}: {{ candidate.source }}
            </template>
            <template v-if="candidate.updated_at">
              · {{ formatDateTime(candidate.updated_at, locale) }}
            </template>
          </span>
          <span v-if="candidate.note" class="record-sub">{{ candidate.note }}</span>
        </div>
        <Button size="sm" variant="text" @click="viewPayload(candidate)">
          {{ t('extension.neo.payload') }}
        </Button>
        <Button size="sm" variant="tonal" :disabled="busy" @click="promote(candidate)">
          {{ t('extension.neo.promote') }}
        </Button>
        <IconButton
          icon="trash"
          :label="t('extension.actions.delete')"
          :disabled="busy"
          @click="deleteCandidate(candidate)"
        />
      </div>

      <h3>{{ t('extension.neo.releases', { count: releases.length }) }}</h3>
      <p v-if="!releases.length" class="empty-line">
        {{ t('extension.neo.emptyReleases') }}
      </p>
      <div v-for="release in releases" :key="release.release_id" class="record-row">
        <div class="record-main">
          <span class="record-title">
            {{ release.skill_key || release.release_id }}
            <Chip v-if="release.version" variant="suggestion">v{{ release.version }}</Chip>
            <Chip v-if="release.stage" variant="suggestion">{{ release.stage }}</Chip>
          </span>
          <span class="record-sub">
            {{ t('extension.neo.releaseId') }}: {{ release.release_id }}
            <template v-if="release.updated_at">
              · {{ formatDateTime(release.updated_at, locale) }}
            </template>
          </span>
        </div>
        <Button size="sm" variant="text" @click="viewPayload(release)">
          {{ t('extension.neo.payload') }}
        </Button>
        <Button size="sm" variant="tonal" :disabled="busy" @click="syncRelease(release)">
          {{ t('extension.neo.sync') }}
        </Button>
        <Button size="sm" variant="tonal" :disabled="busy" @click="rollback(release)">
          {{ t('extension.neo.rollback') }}
        </Button>
        <IconButton
          icon="trash"
          :label="t('extension.actions.delete')"
          :disabled="busy"
          @click="deleteRelease(release)"
        />
      </div>

      <h3>{{ t('extension.neo.submitTitle') }}</h3>
      <div class="submit-form">
        <TextField
          v-model="skillMd"
          class="mono-field"
          :label="t('extension.neo.skillMd')"
          multiline
          :rows="8"
        />
        <div class="submit-row">
          <TextField v-model="skillKey" :label="t('extension.neo.skillKey')" />
          <TextField v-model="note" :label="t('extension.neo.note')" />
        </div>
        <Button icon="send" :disabled="busy" @click="evaluate">
          {{ t('extension.neo.evaluate') }}
        </Button>
      </div>

      <template v-if="result">
        <h3>{{ t('extension.neo.result') }}</h3>
        <pre class="result">{{ result }}</pre>
      </template>
    </template>
  </Card>
</template>

<style scoped>
.neo-card h2 {
  margin: 0;
  font-size: var(--moa-type-title-large);
}
.neo-card h3 {
  margin: var(--moa-space-5) 0 var(--moa-space-2);
  font-size: var(--moa-type-title-medium);
}
.neo-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--moa-space-3);
}
.neo-head p {
  margin: var(--moa-space-1) 0 0;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
  max-width: 72ch;
}
.neo-actions {
  display: flex;
  gap: var(--moa-space-2);
}
.state {
  display: flex;
  justify-content: center;
  padding: var(--moa-space-6) 0;
}
.empty-line {
  margin: 0;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.record-row {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  padding: var(--moa-space-3) 0;
  border-top: 1px solid var(--moa-color-outline-variant);
}
.record-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.record-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--moa-space-2);
  font-weight: var(--moa-weight-semibold);
}
.record-sub {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
  overflow-wrap: anywhere;
}
.submit-form {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--moa-space-3);
}
.submit-form > * {
  width: 100%;
}
.submit-form > button {
  width: auto;
}
.submit-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--moa-space-3);
}
@media (max-width: 700px) {
  .submit-row {
    grid-template-columns: 1fr;
  }
}
.mono-field :deep(textarea) {
  font-family: var(--moa-font-family-mono);
}
.result {
  margin: 0;
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-high);
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 420px;
  overflow-y: auto;
}
</style>
