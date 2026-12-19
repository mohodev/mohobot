<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { configProfileApi, configRouteApi, sessionApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import {
  Alert,
  Button,
  Checkbox,
  Chip,
  Dialog,
  IconButton,
  Progress,
  SearchInput,
  Select,
  Table,
  Tabs,
  TextField,
  type TableColumn,
} from '@/ui';
import {
  buildMappingRows,
  pageErrorMessage,
} from '@/utils/p3Pages.mjs';
import SessionGroupsDialog from './SessionGroupsDialog.vue';
import SessionOverrides from './SessionOverrides.vue';

// 会话绑定弹窗：列表（会话规则 + 路由模式行）→ 选目标（活跃会话/
// 分组/手填 UMO）→ 编辑（绑定配置档 或 会话覆盖）。路由行保存走
// config-routes replace，会话行走 sessions/rules upsert。
const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();
const { t } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();

type Rec = Record<string, any>;

const view = ref<'list' | 'target' | 'editor'>('list');
const destination = ref<'profile' | 'overrides'>('profile');
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const search = ref('');
const profiles = ref<Array<{ id: string; name: string }>>([]);
const routes = ref<Record<string, string>>({});
const groups = ref<Array<{ id: string; name: string; umos: string[] }>>([]);
const rows = ref<Rec[]>([]);
const activeSessions = ref<Array<{ umo: string; display_name?: string }>>([]);

const selectedUmos = ref<string[]>([]);
const selectedGroups = ref<string[]>([]);
const manualUmo = ref('');
const editTargets = ref<string[]>([]);
const targetLabel = ref('');
const editingRoute = ref(false);
const profileChoice = ref<string | null>(null);
const originalProfile = ref<string | null>(null);
const groupDialogOpen = ref(false);
const overrideEditor = ref<InstanceType<typeof SessionOverrides> | null>(null);

const targets = computed<string[]>(() => [
  ...new Set([
    ...selectedUmos.value,
    ...groups.value
      .filter((group) => selectedGroups.value.includes(group.id))
      .flatMap((group) => group.umos || []),
  ]),
]);
const columns = computed<TableColumn[]>(() => [
  { key: 'target', label: t('config.mappings.colTarget') },
  { key: 'profile', label: t('config.mappings.colProfile') },
  { key: 'overrides', label: t('config.mappings.colOverrides') },
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);
const profileOptions = computed(() => [
  ...(!editingRoute.value
    ? [{ value: '', label: t('config.mappings.followRouting') }]
    : []),
  ...profiles.value.map((profile) => ({
    value: profile.id,
    label: profile.id === 'default' ? t('config.defaultProfile') : profile.name || profile.id,
  })),
]);
const filteredRows = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return rows.value;
  return rows.value.filter((row) =>
    `${row.target} ${row.display_name || ''} ${row.profile?.name || ''}`
      .toLowerCase()
      .includes(q),
  );
});
const destinationTabs = computed(() => [
  { value: 'profile', label: t('config.mappings.destinationProfile') },
  { value: 'overrides', label: t('config.mappings.destinationOverrides') },
]);

function assertOk(
  res: { data?: { status?: string; message?: string | null } },
  fallback: string,
) {
  if (res.data?.status === 'error') throw new Error(res.data?.message || fallback);
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [profileRes, routeRes, groupRes] = await Promise.all([
      configProfileApi.list(),
      configRouteApi.list(),
      sessionApi.listGroups(),
    ]);
    for (const res of [profileRes, routeRes, groupRes]) {
      assertOk(res, t('config.mappings.loadFailed'));
    }
    profiles.value = (profileRes.data.data.info_list ?? []) as Array<{
      id: string;
      name: string;
    }>;
    routes.value = routeRes.data.data.routing || {};
    groups.value = groupRes.data.data.groups || [];
    const sessions: Rec[] = [];
    let page = 1;
    for (;;) {
      const res = await sessionApi.listRules({ page, page_size: 100 });
      assertOk(res, t('config.mappings.loadFailed'));
      const items = res.data.data.rules || [];
      sessions.push(...items);
      if (!items.length || sessions.length >= (res.data.data.total ?? 0)) break;
      page += 1;
    }
    rows.value = buildMappingRows({
      sessions,
      routes: routes.value,
      profiles: profiles.value,
    });
    try {
      const activeRes = await sessionApi.activeUmos();
      const raw = (activeRes.data?.data?.umos ?? activeRes.data?.data ?? []) as unknown[];
      activeSessions.value = raw
        .map((row) =>
          typeof row === 'string'
            ? { umo: row }
            : {
                umo: String((row as Rec)?.umo ?? ''),
                display_name: String((row as Rec)?.display_name ?? ''),
              },
        )
        .filter((row) => row.umo);
    } catch {
      activeSessions.value = sessions.map((session) => ({
        umo: session.umo,
        display_name: session.display_name,
      }));
    }
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.mappings.loadFailed'));
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      view.value = 'list';
      search.value = '';
      void load();
    }
  },
);

function startAdd() {
  selectedUmos.value = [];
  selectedGroups.value = [];
  editTargets.value = [];
  editingRoute.value = false;
  profileChoice.value = null;
  originalProfile.value = null;
  destination.value = 'profile';
  error.value = '';
  view.value = 'target';
}

function toggleUmo(umo: string, next: boolean) {
  selectedUmos.value = next
    ? [...new Set([...selectedUmos.value, umo])]
    : selectedUmos.value.filter((item) => item !== umo);
}
function toggleGroup(id: string, next: boolean) {
  selectedGroups.value = next
    ? [...new Set([...selectedGroups.value, id])]
    : selectedGroups.value.filter((item) => item !== id);
}
function addManualUmo() {
  const umo = manualUmo.value.trim();
  if (!umo) return;
  toggleUmo(umo, true);
  manualUmo.value = '';
}

function proceedToEditor() {
  editTargets.value = targets.value;
  targetLabel.value = targets.value.join(', ');
  profileChoice.value = null;
  originalProfile.value = null;
  view.value = 'editor';
}

function edit(item: Rec, kind: 'profile' | 'overrides') {
  editTargets.value = [item.target];
  editingRoute.value = item.targetType === 'umop';
  targetLabel.value = item.display_name || item.target;
  destination.value = kind;
  profileChoice.value = item.profile_id ?? '';
  originalProfile.value = profileChoice.value;
  error.value = '';
  view.value = 'editor';
}

async function canLeave(): Promise<boolean> {
  if (saving.value) return false;
  if (view.value !== 'list' && destination.value === 'overrides') {
    return (await overrideEditor.value?.canLeave()) ?? true;
  }
  if (view.value !== 'list' && profileChoice.value !== originalProfile.value) {
    return confirm.confirm({
      title: t('config.mappings.discardConfirm'),
      confirmText: t('config.discardAndContinue'),
      cancelText: t('common.cancel'),
      danger: true,
    });
  }
  return true;
}
defineExpose({ canLeave });

async function close() {
  if (await canLeave()) emit('update:modelValue', false);
}
async function back() {
  if (await canLeave()) {
    view.value = 'list';
    error.value = '';
    await load();
  }
}

async function changeDestination(value: string) {
  if (value !== 'profile' && value !== 'overrides') return;
  if (value === destination.value) return;
  if (!(await canLeave())) return;
  destination.value = value;
  if (value === 'profile') {
    profileChoice.value = editingRoute.value ? profileChoice.value : null;
    originalProfile.value = profileChoice.value;
  }
}

async function saveProfile() {
  if (profileChoice.value === null || !editTargets.value.length || saving.value) return;
  saving.value = true;
  error.value = '';
  try {
    for (const target of editTargets.value) {
      const res = editingRoute.value
        ? await configRouteApi.replace({
            routing: { ...routes.value, [target]: profileChoice.value },
          })
        : await sessionApi.upsertRule({
            umo: target,
            rule_key: 'config_overrides',
            rule_value: {},
            profile_id: profileChoice.value || null,
          });
      if (res.data?.status === 'error') {
        throw new Error(`${target}: ${res.data?.message || t('config.mappings.saveFailed')}`);
      }
    }
    originalProfile.value = profileChoice.value;
    toast.success(t('config.mappings.saved'));
    view.value = 'list';
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.mappings.saveFailed'));
  } finally {
    saving.value = false;
  }
}

async function remove(item: Rec) {
  const ok = await confirm.confirm({
    title: t('config.mappings.removeConfirmTitle', {
      name: item.display_name || item.target,
    }),
    message: t('config.mappings.removeConfirmBody'),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  saving.value = true;
  error.value = '';
  try {
    const res =
      item.targetType === 'umop'
        ? await configRouteApi.delete(item.target)
        : await sessionApi.deleteRules({ umo: item.target, rule_key: 'config_binding' });
    assertOk(res, t('config.mappings.removeFailed'));
    toast.success(t('config.mappings.removed'));
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.mappings.removeFailed'));
  } finally {
    saving.value = false;
  }
}

function overrideCount(item: Rec): number {
  return Object.keys(item.overrides || {}).length;
}
</script>

<template>
  <Dialog
    :model-value="modelValue"
    :title="
      view === 'list'
        ? t('config.mappings.title')
        : view === 'target'
          ? t('config.mappings.add')
          : t(destination === 'profile' ? 'config.mappings.destinationProfile' : 'config.mappings.destinationOverrides')
    "
    :width="920"
    @update:model-value="(value: boolean) => { if (!value) void close(); }"
  >
    <div class="p3-form">
      <p v-if="view === 'list'" class="mappings-note">{{ t('config.mappings.body') }}</p>
      <Alert v-if="error" kind="error" closable :close-label="t('common.close')" @close="error = ''">{{ error }}</Alert>
      <Progress v-if="loading" />

      <!-- 列表 -->
      <template v-if="view === 'list'">
        <div class="mappings-toolbar">
          <SearchInput v-model="search" class="mappings-search" :placeholder="t('config.mappings.search')" />
          <Button variant="outlined" icon="users" @click="groupDialogOpen = true">
            {{ t('config.mappings.groups') }}
          </Button>
          <Button icon="plus" @click="startAdd">{{ t('config.mappings.add') }}</Button>
        </div>
        <div class="p3-dialog-scroll">
          <Table
            :columns="columns"
            :rows="filteredRows as never[]"
            row-key="key"
            :empty-text="t('config.mappings.empty')"
          >
            <template #cell-target="{ row }">
              <div class="mappings-target">
                <span>{{ (row as Rec).display_name || (row as Rec).target }}</span>
                <span v-if="(row as Rec).display_name && (row as Rec).display_name !== (row as Rec).target" class="p3-mono p3-muted">
                  {{ (row as Rec).target }}
                </span>
                <Chip v-if="(row as Rec).targetType === 'umop'" variant="assist">
                  {{ t('config.mappings.routeOrder', { order: ((row as Rec).order ?? 0) + 1 }) }}
                </Chip>
              </div>
            </template>
            <template #cell-profile="{ row }">
              <Button size="sm" variant="text" @click="edit(row as Rec, 'profile')">
                {{
                  (row as Rec).profile
                    ? t('config.mappings.followsProfile', {
                        name:
                          (row as Rec).profile.id === 'default'
                            ? t('config.defaultProfile')
                            : (row as Rec).profile.name || (row as Rec).profile.id,
                      })
                    : t('config.mappings.followRouting')
                }}
              </Button>
            </template>
            <template #cell-overrides="{ row }">
              <Button
                v-if="(row as Rec).targetType === 'umo'"
                size="sm"
                variant="text"
                @click="edit(row as Rec, 'overrides')"
              >
                {{
                  overrideCount(row as Rec)
                    ? t('config.mappings.overrideCount', { count: overrideCount(row as Rec) })
                    : t('config.mappings.addOverride')
                }}
              </Button>
              <span v-else class="p3-muted">—</span>
            </template>
            <template #cell-actions="{ row }">
              <IconButton
                icon="trash"
                size="sm"
                :label="t('common.delete')"
                :disabled="saving"
                @click="remove(row as Rec)"
              />
            </template>
          </Table>
        </div>
      </template>

      <!-- 选目标 -->
      <template v-else-if="view === 'target'">
        <p class="mappings-note">{{ t('config.mappings.pickTargetsHint') }}</p>
        <h4 class="mappings-subtitle">{{ t('config.mappings.activeSessions') }}</h4>
        <div v-if="activeSessions.length" class="mappings-pick-list">
          <Checkbox
            v-for="session in activeSessions"
            :key="session.umo"
            :model-value="selectedUmos.includes(session.umo)"
            :label="session.display_name ? `${session.display_name}（${session.umo}）` : session.umo"
            @update:model-value="toggleUmo(session.umo, $event)"
          />
        </div>
        <p v-else class="p3-muted">{{ t('config.mappings.empty') }}</p>

        <h4 class="mappings-subtitle">{{ t('config.mappings.groups') }}</h4>
        <div v-if="groups.length" class="mappings-pick-list">
          <Checkbox
            v-for="group in groups"
            :key="group.id"
            :model-value="selectedGroups.includes(group.id)"
            :label="`${group.name}（${t('config.mappings.groupMembers', { count: group.umos?.length || 0 })}）`"
            @update:model-value="toggleGroup(group.id, $event)"
          />
        </div>
        <p v-else class="p3-muted">{{ t('config.groups.empty') }}</p>

        <div class="mappings-manual">
          <TextField
            v-model="manualUmo"
            :label="t('config.mappings.manualUmo')"
            :placeholder="t('config.mappings.manualUmoPlaceholder')"
            @enter="addManualUmo"
          />
          <Button variant="outlined" icon="plus" @click="addManualUmo">
            {{ t('config.mappings.addTarget') }}
          </Button>
        </div>

        <div v-if="targets.length">
          <h4 class="mappings-subtitle">
            {{ t('config.mappings.selectedTargets', { count: targets.length }) }}
          </h4>
          <div class="p3-chip-row">
            <Chip v-for="umo in targets" :key="umo" variant="input" closable @close="toggleUmo(umo, false)">
              <span class="p3-mono">{{ umo }}</span>
            </Chip>
          </div>
        </div>
      </template>

      <!-- 编辑 -->
      <template v-else>
        <p class="mappings-note p3-mono">{{ targetLabel }}</p>
        <Tabs
          v-if="!editingRoute"
          :model-value="destination"
          :items="destinationTabs"
          variant="segmented"
          @update:model-value="changeDestination"
        />
        <template v-if="destination === 'profile'">
          <p class="mappings-note">{{ t('config.mappings.profileHint') }}</p>
          <Select
            :model-value="profileChoice ?? ''"
            :options="profileOptions"
            :label="t('config.profile')"
            @update:model-value="profileChoice = $event"
          />
          <p v-if="editTargets.length > 1" class="mappings-note">
            {{ t('config.mappings.batchHint', { count: editTargets.length }) }}
          </p>
        </template>
        <SessionOverrides
          v-else
          ref="overrideEditor"
          :target-umos="editTargets"
          :profiles="profiles"
          @saved="load"
        />
      </template>
    </div>

    <template #actions>
      <Button v-if="view !== 'list'" variant="text" icon="arrowLeft" @click="back">{{ t('common.back') }}</Button>
      <span class="mappings-spacer" />
      <Button variant="text" @click="close">{{ t('common.close') }}</Button>
      <Button
        v-if="view === 'target'"
        :disabled="!targets.length"
        @click="proceedToEditor"
      >
        {{ t('common.confirm') }}
      </Button>
      <Button
        v-if="view === 'editor' && destination === 'profile'"
        :disabled="profileChoice === null || saving"
        :loading="saving"
        @click="saveProfile"
      >
        {{ t('common.save') }}
      </Button>
    </template>

    <SessionGroupsDialog v-model="groupDialogOpen" @changed="load" />
  </Dialog>
</template>

<style scoped src="../shared/page.css"></style>
<style scoped>
.mappings-note { margin: 0; color: var(--moa-color-on-surface-variant); overflow-wrap: anywhere; }
.mappings-toolbar { display: flex; gap: var(--moa-space-2); flex-wrap: wrap; align-items: center; }
.mappings-search { flex: 1; min-width: min(200px, 100%); max-width: 340px; }
.mappings-target { display: flex; flex-direction: column; gap: var(--moa-space-1); align-items: flex-start; overflow-wrap: anywhere; }
.mappings-subtitle { margin: 0; font-size: var(--moa-type-title-small); }
.mappings-pick-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr));
  gap: var(--moa-space-2) var(--moa-space-4);
  max-height: 240px;
  overflow-y: auto;
  padding: var(--moa-space-3);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-high);
}
.mappings-manual { display: flex; gap: var(--moa-space-2); align-items: flex-end; }
.mappings-manual > :first-child { flex: 1; min-width: 0; }
.mappings-spacer { flex: 1; }
@media (max-width: 599px) {
  .mappings-search { flex-basis: 100%; max-width: none; }
  .mappings-pick-list { grid-template-columns: 1fr; }
  .mappings-manual { flex-wrap: wrap; }
  .mappings-toolbar > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
</style>
