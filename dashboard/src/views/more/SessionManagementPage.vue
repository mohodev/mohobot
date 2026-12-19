<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { providerApi, sessionApi, umoSessionApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import {
  Alert,
  Button,
  Card,
  Chip,
  Combobox,
  Dialog,
  SearchInput,
  Select,
  Switch,
  Table,
  TextField,
  type TableColumn,
} from '@/ui';
import PageHead from '../moho/components/PageHead.vue';
import { errorMessage, isCancelled } from '../moho/shared';
import '../moho/page.css';

interface SessionRow {
  umo: string;
  display_name?: string;
  platform?: string;
  message_type?: string;
  profile_id?: string | null;
  provider_id?: string | null;
  providers?: Record<string, string | null>;
  session_enabled: boolean;
  llm_enabled: boolean;
  tts_enabled: boolean;
  has_rule?: boolean;
  active?: boolean;
  [key: string]: unknown;
}
interface GroupRow {
  id: string;
  name: string;
  umos: string[];
  profile_id?: string | null;
  [key: string]: unknown;
}

const KEEP = '__keep__';
const CLEAR = '__clear__';

const { t } = useI18n();
const loading = ref(false);
const saving = ref(false);
const batchBusy = ref(false);
const busyId = ref('');
const error = ref('');
const notice = ref('');
const dialogError = ref('');
const search = ref('');
const sessions = ref<SessionRow[]>([]);
const total = ref(0);
const groups = ref<GroupRow[]>([]);
const chatProviders = ref<string[]>([]);

const batchScope = ref('all');
const batchGroupId = ref('');
const batchLlm = ref(KEEP);
const batchTts = ref(KEEP);
const batchProviderId = ref(KEEP);

const addDialog = ref(false);
const addUmo = ref('');
const editDialog = ref(false);
const editForm = reactive({
  umo: '',
  providerId: KEEP,
  sessionEnabled: true,
  llmEnabled: true,
  ttsEnabled: true,
});
const groupDialog = ref(false);
const groupForm = reactive({ id: '', name: '', umos: [] as string[] });

const ruleColumns = computed<TableColumn[]>(() => [
  { key: 'umo', label: t('more.sessions.colUmo') },
  { key: 'platform', label: t('more.sessions.colPlatform') },
  { key: 'message_type', label: t('more.sessions.colType') },
  { key: 'overview', label: t('more.sessions.colOverview') },
  { key: 'actions', label: t('common.actions') },
]);
const groupColumns = computed<TableColumn[]>(() => [
  { key: 'name', label: t('more.sessions.colGroupName') },
  { key: 'umos', label: t('more.sessions.colMembers') },
  { key: 'profile_id', label: t('more.sessions.colProfile') },
  { key: 'actions', label: t('common.actions') },
]);
const scopeItems = computed(() => [
  { label: t('more.sessions.scopeAll'), value: 'all' },
  { label: t('more.sessions.scopeGroup'), value: 'group' },
  { label: t('more.sessions.scopePrivate'), value: 'private' },
  { label: t('more.sessions.scopeCustom'), value: 'custom_group' },
]);
const triStateItems = computed(() => [
  { label: t('more.sessions.keep'), value: KEEP },
  { label: t('common.enabled'), value: 'on' },
  { label: t('common.disabled'), value: 'off' },
]);
const groupItems = computed(() =>
  groups.value.map((g) => ({ label: g.name, value: g.id })),
);
const knownUmos = computed(() => sessions.value.map((s) => s.umo));
const chatProviderItems = computed(() => [
  { label: t('more.sessions.keep'), value: KEEP },
  { label: t('more.sessions.clearFollow'), value: CLEAR },
  ...chatProviders.value.map((id) => ({ label: id, value: id })),
]);
const onOff = (v: boolean) => t(v ? 'moho.shared.on' : 'moho.shared.off');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [sessionRes, groupRes, providerRes] = await Promise.allSettled([
      umoSessionApi.list({
        page: 1,
        page_size: 500,
        ...(search.value.trim() ? { search: search.value.trim() } : {}),
      }),
      sessionApi.listGroups(),
      providerApi.list({ capability: 'chat', enabled: true }),
    ]);
    if (sessionRes.status === 'fulfilled') {
      sessions.value = (sessionRes.value.data.data.sessions ?? []) as SessionRow[];
      total.value = Number(sessionRes.value.data.data.total ?? sessions.value.length);
    } else {
      error.value = errorMessage(sessionRes.reason, t('more.sessions.loadFailed'));
    }
    if (groupRes.status === 'fulfilled') {
      const data = groupRes.value.data.data as Record<string, unknown>;
      groups.value = (Array.isArray(data.groups) ? data.groups : []) as GroupRow[];
    }
    if (providerRes.status === 'fulfilled') {
      const rows = providerRes.value.data.data.providers ?? [];
      chatProviders.value = rows
        .map((p) => String((p as Record<string, unknown>).id ?? ''))
        .filter(Boolean);
    }
  } finally {
    loading.value = false;
  }
}

function batchTarget(): Record<string, unknown> {
  return batchScope.value === 'custom_group'
    ? { scope: 'custom_group', group_id: batchGroupId.value }
    : { scope: batchScope.value };
}

async function applyBatch() {
  if (batchScope.value === 'custom_group' && !batchGroupId.value) {
    error.value = t('more.sessions.needGroup');
    return;
  }
  const service: Record<string, unknown> = {};
  if (batchLlm.value !== KEEP) service.llm_enabled = batchLlm.value === 'on';
  if (batchTts.value !== KEEP) service.tts_enabled = batchTts.value === 'on';
  const changeProvider = batchProviderId.value !== KEEP;
  if (!changeProvider && Object.keys(service).length === 0) {
    error.value = t('more.sessions.noChanges');
    return;
  }
  batchBusy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const target = batchTarget();
    const done: string[] = [];
    if (Object.keys(service).length > 0) {
      const body = { ...target, ...service };
      const res = await confirmed(
        t('more.sessions.batchServiceConfirm'),
        'PATCH',
        '/api/v1/sessions/service',
        body,
        (h) => umoSessionApi.patchService(body, h),
      );
      done.push(
        t('more.sessions.serviceUpdated', {
          count: String(res.data.data.updated ?? '?'),
        }),
      );
    }
    if (changeProvider) {
      const body = {
        ...target,
        provider_type: 'chat_completion',
        provider_id: batchProviderId.value === CLEAR ? null : batchProviderId.value,
      };
      const res = await confirmed(
        t('more.sessions.batchProviderConfirm'),
        'PATCH',
        '/api/v1/sessions/provider',
        body,
        (h) => umoSessionApi.patchProvider(body, h),
      );
      done.push(
        t('more.sessions.providerUpdated', {
          count: String(res.data.data.updated ?? '?'),
        }),
      );
    }
    notice.value = done.join('；');
    await load();
  } catch (e) {
    if (!isCancelled(e)) error.value = errorMessage(e, t('more.sessions.batchFailed'));
  } finally {
    batchBusy.value = false;
  }
}

function confirmAdd() {
  const umo = String(addUmo.value || '').trim();
  if (!umo) return;
  addDialog.value = false;
  openEdit({ umo, session_enabled: true, llm_enabled: true, tts_enabled: true });
}

function openEdit(item: SessionRow) {
  dialogError.value = '';
  Object.assign(editForm, {
    umo: item.umo,
    providerId: item.provider_id || KEEP,
    sessionEnabled: item.session_enabled !== false,
    llmEnabled: item.llm_enabled !== false,
    ttsEnabled: item.tts_enabled !== false,
  });
  editDialog.value = true;
}

async function saveEdit() {
  saving.value = true;
  dialogError.value = '';
  try {
    const serviceBody = {
      umo: editForm.umo,
      session_enabled: editForm.sessionEnabled,
      llm_enabled: editForm.llmEnabled,
      tts_enabled: editForm.ttsEnabled,
    };
    await confirmed(
      t('more.sessions.saveConfirm', { umo: editForm.umo }),
      'PATCH',
      '/api/v1/sessions/service',
      serviceBody,
      (h) => umoSessionApi.patchService(serviceBody, h),
    );
    if (editForm.providerId !== KEEP) {
      const providerBody = {
        umo: editForm.umo,
        provider_type: 'chat_completion',
        provider_id: editForm.providerId === CLEAR ? null : editForm.providerId,
      };
      await umoSessionApi.patchProvider(providerBody);
    }
    editDialog.value = false;
    notice.value = t('more.sessions.saved');
    await load();
  } catch (e) {
    if (!isCancelled(e)) dialogError.value = errorMessage(e, t('more.sessions.saveFailed'));
  } finally {
    saving.value = false;
  }
}

async function deleteRule(item: SessionRow) {
  busyId.value = item.umo;
  error.value = '';
  notice.value = '';
  try {
    // deleteRules 按 rule_key 删；逐个清掉本页管理的三类规则键。
    for (const ruleKey of ['session_provider', 'session_service', 'config_overrides']) {
      await sessionApi.deleteRules({ umo: item.umo, rule_key: ruleKey });
    }
    notice.value = t('more.sessions.deleted', { umo: item.umo });
    await load();
  } catch (e) {
    error.value = errorMessage(e, t('more.sessions.deleteFailed'));
  } finally {
    busyId.value = '';
  }
}

function openGroupDialog(item?: GroupRow) {
  dialogError.value = '';
  Object.assign(groupForm, {
    id: item?.id ?? '',
    name: item?.name ?? '',
    umos: [...(item?.umos ?? [])],
  });
  groupDialog.value = true;
}

async function saveGroup() {
  if (!groupForm.name.trim()) {
    dialogError.value = t('more.sessions.groupNameRequired');
    return;
  }
  saving.value = true;
  dialogError.value = '';
  try {
    const payload = { name: groupForm.name.trim(), umos: groupForm.umos.map(String) };
    if (groupForm.id) await sessionApi.updateGroup(groupForm.id, payload);
    else await sessionApi.createGroup(payload);
    groupDialog.value = false;
    notice.value = t('more.sessions.groupSaved');
    await load();
  } catch (e) {
    dialogError.value = errorMessage(e, t('more.sessions.groupSaveFailed'));
  } finally {
    saving.value = false;
  }
}

async function deleteGroup(item: GroupRow) {
  busyId.value = `group:${item.id}`;
  error.value = '';
  notice.value = '';
  try {
    await sessionApi.deleteGroup(item.id);
    notice.value = t('more.sessions.groupDeleted', { name: item.name });
    await load();
  } catch (e) {
    error.value = errorMessage(e, t('more.sessions.groupDeleteFailed'));
  } finally {
    busyId.value = '';
  }
}

onMounted(load);
</script>

<template>
  <div class="p7-page">
    <PageHead :title="t('more.sessions.title')">
      <template #extra>
        <Chip>{{ t('more.sessions.total', { count: total }) }}</Chip>
      </template>
      <template #actions>
        <div class="p7-field-mid">
          <SearchInput
            v-model="search"
            :placeholder="t('more.sessions.search')"
            @submit="load"
          />
        </div>
        <Button variant="tonal" icon="plus" @click="addDialog = true">
          {{ t('more.sessions.addRule') }}
        </Button>
        <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
          {{ t('common.refresh') }}
        </Button>
      </template>
    </PageHead>
    <Alert v-if="error" variant="error" closable :close-label="t('common.close')" @close="error = ''">{{ error }}</Alert>
    <Alert v-if="notice" variant="success" closable @close="notice = ''">{{ notice }}</Alert>

    <Card padding="none">
      <Table
        :columns="ruleColumns"
        :rows="sessions as unknown as Record<string, unknown>[]"
        row-key="umo"
        :empty-text="t('more.sessions.empty')"
      >
        <template #cell-umo="{ row }">
          <div>{{ row.display_name || row.umo }}</div>
          <div class="p7-small p7-muted">{{ row.umo }}</div>
        </template>
        <template #cell-overview="{ row }">
          <span class="p7-chips">
            <Chip :selected="Boolean(row.has_rule)">
              {{ t(row.has_rule ? 'more.sessions.hasRule' : 'more.sessions.defaultRule') }}
            </Chip>
            <Chip>
              {{
                t('more.sessions.chatModel', {
                  model: String(row.provider_id || t('more.sessions.followDefault')),
                })
              }}
            </Chip>
            <Chip v-if="(row.providers as Record<string, string | null>)?.text_to_speech">
              {{
                t('more.sessions.ttsModel', {
                  model: String((row.providers as Record<string, string | null>).text_to_speech),
                })
              }}
            </Chip>
            <Chip :selected="Boolean(row.llm_enabled)">
              {{ t('more.sessions.llmState', { state: onOff(Boolean(row.llm_enabled)) }) }}
            </Chip>
            <Chip :selected="Boolean(row.tts_enabled)">
              {{ t('more.sessions.ttsState', { state: onOff(Boolean(row.tts_enabled)) }) }}
            </Chip>
            <Chip v-if="!row.session_enabled">{{ t('more.sessions.sessionDisabled') }}</Chip>
            <Chip v-if="row.profile_id">
              {{ t('more.sessions.profile', { id: String(row.profile_id) }) }}
            </Chip>
          </span>
        </template>
        <template #cell-actions="{ row }">
          <div class="p7-actions">
            <Button variant="text" size="sm" @click="openEdit(row as SessionRow)">
              {{ t('more.sessions.editRule') }}
            </Button>
            <Button
              v-if="row.has_rule"
              variant="text"
              size="sm"
              :loading="busyId === row.umo"
              @click="deleteRule(row as SessionRow)"
            >
              {{ t('more.sessions.deleteRule') }}
            </Button>
          </div>
        </template>
      </Table>
    </Card>

    <Card>
      <template #header>{{ t('more.sessions.batchTitle') }}</template>
      <p class="p7-subtitle" style="margin-bottom: var(--moa-space-3)">
        {{ t('more.sessions.batchIntro') }}
      </p>
      <div class="p7-row p7-row-end">
        <div class="p7-field-narrow">
          <Select v-model="batchScope" :options="scopeItems" :label="t('more.sessions.scope')" />
        </div>
        <div v-if="batchScope === 'custom_group'" class="p7-field-narrow">
          <Select v-model="batchGroupId" :options="groupItems" :label="t('more.sessions.group')" />
        </div>
        <div class="p7-field-narrow">
          <Select v-model="batchLlm" :options="triStateItems" :label="t('more.sessions.llmStatus')" />
        </div>
        <div class="p7-field-narrow">
          <Select v-model="batchTts" :options="triStateItems" :label="t('more.sessions.ttsStatus')" />
        </div>
        <div class="p7-field-mid">
          <Select
            v-model="batchProviderId"
            :options="chatProviderItems"
            :label="t('more.sessions.chatModelSelect')"
          />
        </div>
        <Button variant="tonal" :loading="batchBusy" @click="applyBatch">
          {{ t('more.sessions.apply') }}
        </Button>
      </div>
    </Card>

    <Card>
      <template #header>
        <span>{{ t('more.sessions.groupsTitle') }}</span>
        <span class="p7-spacer" />
        <Button variant="tonal" icon="plus" @click="openGroupDialog()">
          {{ t('more.sessions.newGroup') }}
        </Button>
      </template>
      <Table
        :columns="groupColumns"
        :rows="groups as unknown as Record<string, unknown>[]"
        :empty-text="t('more.sessions.emptyGroups')"
      >
        <template #cell-umos="{ row }">
          <span :title="(row.umos as string[]).join('\n')">
            {{ t('more.sessions.memberCount', { count: (row.umos as string[]).length }) }}
          </span>
        </template>
        <template #cell-actions="{ row }">
          <div class="p7-actions">
            <Button variant="text" size="sm" @click="openGroupDialog(row as GroupRow)">
              {{ t('common.edit') }}
            </Button>
            <Button
              variant="text"
              size="sm"
              :loading="busyId === `group:${row.id}`"
              @click="deleteGroup(row as GroupRow)"
            >
              {{ t('common.delete') }}
            </Button>
          </div>
        </template>
      </Table>
    </Card>

    <Dialog v-model="addDialog" :title="t('more.sessions.addTitle')" :width="560">
      <Combobox
        v-model="addUmo"
        :options="knownUmos"
        :label="t('more.sessions.addLabel')"
        :hint="t('more.sessions.addHint')"
      />
      <template #actions>
        <Button variant="text" @click="addDialog = false">{{ t('common.cancel') }}</Button>
        <Button variant="tonal" :disabled="!addUmo" @click="confirmAdd">
          {{ t('more.sessions.next') }}
        </Button>
      </template>
    </Dialog>

    <Dialog v-model="editDialog" :title="t('more.sessions.editTitle')" :width="560">
      <div class="p7-stack">
        <Alert v-if="dialogError" variant="error">{{ dialogError }}</Alert>
        <div class="p7-small p7-muted">{{ editForm.umo }}</div>
        <Select
          v-model="editForm.providerId"
          :options="chatProviderItems"
          :label="t('more.sessions.chatModelSelect')"
        />
        <div class="p7-row">
          <Switch v-model="editForm.sessionEnabled" :label="t('more.sessions.sessionEnabled')" />
          <Switch v-model="editForm.llmEnabled" :label="t('more.sessions.llmEnabled')" />
          <Switch v-model="editForm.ttsEnabled" :label="t('more.sessions.ttsEnabledPersist')" />
        </div>
      </div>
      <template #actions>
        <Button variant="text" @click="editDialog = false">{{ t('common.cancel') }}</Button>
        <Button variant="tonal" :loading="saving" @click="saveEdit">{{ t('common.save') }}</Button>
      </template>
    </Dialog>

    <Dialog
      v-model="groupDialog"
      :title="t(groupForm.id ? 'more.sessions.groupEdit' : 'more.sessions.groupNew')"
      :width="560"
    >
      <div class="p7-stack">
        <Alert v-if="dialogError" variant="error">{{ dialogError }}</Alert>
        <TextField v-model="groupForm.name" :label="t('more.sessions.groupName')" />
        <Combobox
          v-model="groupForm.umos"
          multiple
          :options="knownUmos"
          :label="t('more.sessions.members')"
        />
      </div>
      <template #actions>
        <Button variant="text" @click="groupDialog = false">{{ t('common.cancel') }}</Button>
        <Button variant="tonal" :loading="saving" @click="saveGroup">{{ t('common.save') }}</Button>
      </template>
    </Dialog>
  </div>
</template>
