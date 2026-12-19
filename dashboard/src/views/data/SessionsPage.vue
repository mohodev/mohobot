<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { confirmed, opsChatLogRead } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { umoSessionApi } from '@/api/v1';
import { Alert, Button, Card, Progress, Select, Switch, Table, Tabs, TextField } from '@/ui';
import type { TableColumn } from '@/ui';
import { errorMessage, fmtDateTime } from '@/utils/format';

// Sessions operations: conversation sessions (delete), UMO sessions
// (batch provider / service switches), chat log, Discord log, admin /
// disclosure / operator audits. Each source loads independently so one
// failing endpoint does not blank the page. Writes go through the
// manual confirmation flow (type “确认”, nonce bound to the body).
const { t, locale } = useI18n();
const toast = useToastStore();

type Row = Record<string, any>;

const loading = ref(false);
const error = ref('');
const tab = ref('sessions');
const sessions = ref<Row[]>([]);
const chatLog = ref<Row[]>([]);
const discordLog = ref<Row[]>([]);
const audit = ref<Row[]>([]);
const disclosure = ref<Row[]>([]);
const operatorAudit = ref<Row[]>([]);
const umoSessions = ref<Row[]>([]);
const umoSearch = ref('');
const umoScope = ref('all');
const umoProviderId = ref('');
const umoBusy = ref(false);
const umoService = ref({ session_enabled: true, llm_enabled: true, tts_enabled: true });

const tabItems = computed(() =>
  ['sessions', 'umo', 'chatlog', 'discord', 'audit', 'disclosure', 'operator'].map(
    (value) => ({ value, label: t(`data.sessions.tabs.${value}`) }),
  ),
);
const umoScopeOptions = computed(() => [
  { value: 'all', label: t('data.sessions.umo.scopeAll') },
  { value: 'group', label: t('data.sessions.umo.scopeGroup') },
  { value: 'private', label: t('data.sessions.umo.scopePrivate') },
]);

const col = (key: string): TableColumn => ({
  key,
  label: t(`data.sessions.columns.${key}`),
});
const sessionColumns = computed<TableColumn[]>(() => [
  col('id'), col('bot'), col('channel'), col('user'),
  col('messageCount'), col('updatedAt'),
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);
const umoColumns = computed<TableColumn[]>(() => [
  col('umo'), col('platform'), col('type'), col('provider'),
  col('session'), { key: 'llm', label: 'LLM' }, { key: 'tts', label: 'TTS' },
  col('active'),
]);
const chatColumns = computed<TableColumn[]>(() => [
  col('time'), col('bot'), col('channel'), col('role'), col('content'),
]);
const discordColumns = computed<TableColumn[]>(() => [
  col('time'), col('channel'), col('author'), col('content'),
]);
const auditColumns = computed<TableColumn[]>(() => [
  col('time'), col('actor'), col('action'), col('outcome'), col('method'), col('status'),
]);
const disclosureColumns = computed<TableColumn[]>(() => [
  col('time'), col('kind'), col('detail'),
]);
const operatorColumns = computed<TableColumn[]>(() => [
  col('time'), col('action'), col('outcome'), col('detail'),
]);

function withIds(rows: Row[], prefix: string): Row[] {
  return rows.map((row, index) => ({
    ...row,
    _rowId: String(row.id ?? row.key ?? `${prefix}-${index}`),
  }));
}
function pageItems(data: Record<string, unknown>, key: string): Row[] {
  const page = data[key];
  if (Array.isArray(page)) return page as Row[];
  const items = (page as Record<string, unknown> | undefined)?.items;
  return Array.isArray(items) ? (items as Row[]) : [];
}
function cellText(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}
function onOff(value: unknown): string {
  return value ? t('data.sessions.columns.on') : t('data.sessions.columns.off');
}

async function loadAll() {
  loading.value = true;
  error.value = '';
  try {
    const results = await Promise.allSettled([
      mohoV1.opsSessionsRead({ query: { limit: 50 } }),
      opsChatLogRead({ query: { limit: 50 } }),
      mohoV1.opsDiscordChatLogRead({ query: { limit: 50 } }),
      mohoV1.auditRead({ query: { limit: 50 } }),
      mohoV1.socialDisclosureAuditRead({ query: { limit: 50 } }),
      mohoV1.opsOperatorAuditRead({ query: { limit: 50 } }),
    ]);
    const dataOf = (i: number): Record<string, unknown> => {
      const r = results[i];
      return r?.status === 'fulfilled' ? ((r.value.data ?? {}) as Record<string, unknown>) : {};
    };
    sessions.value = withIds(pageItems(dataOf(0), 'sessions'), 'session');
    chatLog.value = withIds(pageItems(dataOf(1), 'messages'), 'chat');
    discordLog.value = withIds(pageItems(dataOf(2), 'messages'), 'discord');
    audit.value = withIds(pageItems(dataOf(3), 'audit'), 'audit');
    disclosure.value = withIds(pageItems(dataOf(4), 'entries'), 'disclosure');
    operatorAudit.value = withIds(pageItems(dataOf(5), 'entries'), 'operator');
    await loadUmo();
    const failed = results.find((r) => r.status === 'rejected');
    if (failed?.status === 'rejected') {
      error.value = errorMessage(failed.reason, t('data.partialFailed'));
    }
  } catch (e) {
    error.value = errorMessage(e, t('data.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function deleteSession(row: Row) {
  const key = String(row.key ?? row.id ?? '');
  if (!key) return;
  try {
    // v1 conversations 删除需 body.user_id（UMO），nonce 同绑此 body。
    const body = { user_id: String(row.user_id ?? '') };
    await confirmed(
      `${t('common.delete')} ${key}`,
      'DELETE',
      `/api/v1/conversations/${encodeURIComponent(key)}`,
      body,
      (headers) => mohoV1.opsSessionsDelete({ path: { sessionKey: key }, body, headers }),
    );
    toast.success(t('data.sessions.deleted'));
    await loadAll();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    toast.error(errorMessage(e, t('data.sessions.deleteFailed')));
  }
}

async function loadUmo() {
  try {
    const res = await umoSessionApi.list({
      page: 1,
      page_size: 100,
      ...(umoSearch.value ? { search: umoSearch.value } : {}),
    });
    umoSessions.value = withIds(
      (res.data.data.sessions ?? []) as Row[],
      'umo',
    );
  } catch (e) {
    error.value = errorMessage(e, t('data.loadFailed'));
  }
}

async function applyUmoProvider() {
  umoBusy.value = true;
  try {
    const body: Record<string, unknown> = {
      scope: umoScope.value,
      provider_type: 'chat_completion',
      provider_id: umoProviderId.value.trim() || null,
    };
    await confirmed(
      `${t('data.sessions.umo.applyProvider')} (${umoScope.value}: ${umoProviderId.value.trim() || '—'})`,
      'PATCH',
      '/api/v1/sessions/provider',
      body,
      (headers) => umoSessionApi.patchProvider(body, headers),
    );
    toast.success(t('data.sessions.umo.providerApplied'));
    await loadUmo();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    toast.error(errorMessage(e, t('data.sessions.umo.applyFailed')));
  } finally {
    umoBusy.value = false;
  }
}

async function applyUmoService() {
  umoBusy.value = true;
  try {
    const body: Record<string, unknown> = { scope: umoScope.value, ...umoService.value };
    await confirmed(
      `${t('data.sessions.umo.applyService')} (${umoScope.value})`,
      'PATCH',
      '/api/v1/sessions/service',
      body,
      (headers) => umoSessionApi.patchService(body, headers),
    );
    toast.success(t('data.sessions.umo.serviceApplied'));
    await loadUmo();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    toast.error(errorMessage(e, t('data.sessions.umo.applyFailed')));
  } finally {
    umoBusy.value = false;
  }
}

onMounted(loadAll);
</script>

<template>
  <div class="sessions">
    <div class="toolbar">
      <span class="spacer" />
      <Button variant="tonal" icon="refresh" :loading="loading" @click="loadAll">
        {{ t('common.refresh') }}
      </Button>
    </div>
    <Alert v-if="error" tone="error" class="block-alert">{{ error }}</Alert>
    <Progress v-if="loading" class="block-progress" />

    <Tabs v-model="tab" :items="tabItems" class="sessions-tabs" />

    <Card v-if="tab === 'sessions'" padding="none">
      <Table
        :columns="sessionColumns"
        :rows="sessions"
        row-key="_rowId"
        :empty-text="t('data.sessions.empty')"
      >
        <template #cell-id="{ row }"><code>{{ cellText(row.id) }}</code></template>
        <template #cell-bot="{ row }">{{ cellText(row.botId) }}</template>
        <template #cell-channel="{ row }">{{ cellText(row.channelId) }}</template>
        <template #cell-user="{ row }">{{ cellText(row.userId) }}</template>
        <template #cell-messageCount="{ row }">{{ cellText(row.messageCount) }}</template>
        <template #cell-updatedAt="{ row }">{{ fmtDateTime(row.updatedAt, locale) }}</template>
        <template #cell-actions="{ row }">
          <Button
            v-if="row.deletable !== false"
            variant="text" size="sm" icon="trash"
            @click="deleteSession(row)"
          >
            {{ t('common.delete') }}
          </Button>
        </template>
      </Table>
    </Card>

    <template v-else-if="tab === 'umo'">
      <Card padding="lg" class="umo-panel">
        <div class="umo-row">
          <TextField
            v-model="umoSearch"
            :label="t('data.sessions.umo.search')"
            class="umo-search"
            @enter="loadUmo"
          />
          <Button variant="tonal" icon="search" @click="loadUmo">{{ t('common.search') }}</Button>
          <Select
            :model-value="umoScope"
            :options="umoScopeOptions"
            :label="t('data.sessions.umo.scope')"
            class="umo-scope"
            @update:model-value="umoScope = $event"
          />
          <TextField
            v-model="umoProviderId"
            :label="t('data.sessions.umo.providerId')"
            :hint="t('data.sessions.umo.providerHint')"
            class="umo-provider"
          />
          <Button variant="tonal" :loading="umoBusy" @click="applyUmoProvider">
            {{ t('data.sessions.umo.applyProvider') }}
          </Button>
        </div>
        <div class="umo-row">
          <Switch v-model="umoService.session_enabled" :label="t('data.sessions.umo.sessionEnabled')" />
          <Switch v-model="umoService.llm_enabled" :label="t('data.sessions.umo.llmEnabled')" />
          <Switch v-model="umoService.tts_enabled" :label="t('data.sessions.umo.ttsEnabled')" />
          <Button variant="tonal" :loading="umoBusy" @click="applyUmoService">
            {{ t('data.sessions.umo.applyService') }}
          </Button>
        </div>
        <p class="muted small">{{ t('data.sessions.umo.serviceNote') }}</p>
      </Card>
      <Card padding="none">
        <Table
          :columns="umoColumns"
          :rows="umoSessions"
          row-key="_rowId"
          :empty-text="t('data.sessions.empty')"
        >
          <template #cell-umo="{ row }"><code>{{ cellText(row.umo) }}</code></template>
          <template #cell-platform="{ row }">{{ cellText(row.platform) }}</template>
          <template #cell-type="{ row }">{{ cellText(row.message_type) }}</template>
          <template #cell-provider="{ row }">{{ cellText(row.provider_id) }}</template>
          <template #cell-session="{ row }">{{ onOff(row.session_enabled) }}</template>
          <template #cell-llm="{ row }">{{ onOff(row.llm_enabled) }}</template>
          <template #cell-tts="{ row }">{{ onOff(row.tts_enabled) }}</template>
          <template #cell-active="{ row }">{{ onOff(row.active) }}</template>
        </Table>
      </Card>
    </template>

    <Card v-else-if="tab === 'chatlog'" padding="none">
      <Table :columns="chatColumns" :rows="chatLog" row-key="_rowId" :empty-text="t('data.sessions.empty')">
        <template #cell-time="{ row }">{{ fmtDateTime(row.at, locale) }}</template>
        <template #cell-bot="{ row }">{{ cellText(row.botId) }}</template>
        <template #cell-channel="{ row }">{{ cellText(row.channelId) }}</template>
        <template #cell-role="{ row }">{{ cellText(row.role) }}</template>
        <template #cell-content="{ row }"><span class="cell-content">{{ cellText(row.content) }}</span></template>
      </Table>
    </Card>

    <Card v-else-if="tab === 'discord'" padding="none">
      <Table :columns="discordColumns" :rows="discordLog" row-key="_rowId" :empty-text="t('data.sessions.empty')">
        <template #cell-time="{ row }">{{ fmtDateTime(row.at, locale) }}</template>
        <template #cell-channel="{ row }">{{ cellText(row.channelId) }}</template>
        <template #cell-author="{ row }">{{ cellText(row.author) }}</template>
        <template #cell-content="{ row }"><span class="cell-content">{{ cellText(row.content) }}</span></template>
      </Table>
    </Card>

    <Card v-else-if="tab === 'audit'" padding="none">
      <Table :columns="auditColumns" :rows="audit" row-key="_rowId" :empty-text="t('data.sessions.empty')">
        <template #cell-time="{ row }">{{ fmtDateTime(row.at, locale) }}</template>
        <template #cell-actor="{ row }">{{ cellText(row.actor) }}</template>
        <template #cell-action="{ row }">{{ cellText(row.action) }}</template>
        <template #cell-outcome="{ row }">{{ cellText(row.outcome) }}</template>
        <template #cell-method="{ row }">{{ cellText(row.method) }}</template>
        <template #cell-status="{ row }">{{ cellText(row.status) }}</template>
      </Table>
    </Card>

    <Card v-else-if="tab === 'disclosure'" padding="none">
      <Table :columns="disclosureColumns" :rows="disclosure" row-key="_rowId" :empty-text="t('data.sessions.empty')">
        <template #cell-time="{ row }">{{ fmtDateTime(row.at, locale) }}</template>
        <template #cell-kind="{ row }">{{ cellText(row.kind) }}</template>
        <template #cell-detail="{ row }"><span class="cell-content">{{ cellText(row.detail) }}</span></template>
      </Table>
    </Card>

    <Card v-else padding="none">
      <Table :columns="operatorColumns" :rows="operatorAudit" row-key="_rowId" :empty-text="t('data.sessions.empty')">
        <template #cell-time="{ row }">{{ fmtDateTime(row.at, locale) }}</template>
        <template #cell-action="{ row }">{{ cellText(row.action) }}</template>
        <template #cell-outcome="{ row }">{{ cellText(row.outcome) }}</template>
        <template #cell-detail="{ row }"><span class="cell-content">{{ cellText(row.detail) }}</span></template>
      </Table>
    </Card>
  </div>
</template>

<style scoped>
.toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--moa-space-2); margin-bottom: var(--moa-space-4); }
.spacer { flex: 1; }
.block-alert, .block-progress { margin-bottom: var(--moa-space-4); }
.sessions-tabs { margin-bottom: var(--moa-space-4); overflow-x: auto; }
.muted { color: var(--moa-color-on-surface-variant); }
.muted.small { font-size: var(--moa-type-body-small); margin: var(--moa-space-3) 0 0; }
.umo-panel { margin-bottom: var(--moa-space-4); }
.umo-row {
  display: flex; align-items: flex-end; gap: var(--moa-space-4);
  flex-wrap: wrap; margin-bottom: var(--moa-space-4);
}
.umo-row:last-of-type { margin-bottom: 0; }
.umo-search { min-width: min(220px, 100%); }
.umo-scope { min-width: min(160px, 100%); }
.umo-provider { min-width: min(240px, 100%); }
code { font-family: var(--moa-font-family-mono); font-size: var(--moa-type-body-small); overflow-wrap: anywhere; }
.cell-content { white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 599px) {
  .umo-row > * { flex: 1 1 100%; }
  .toolbar > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
</style>
