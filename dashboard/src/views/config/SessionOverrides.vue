<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { configProfileApi, sessionApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { Alert, Button, Chip, Dialog, Progress, Select, Switch, TextField } from '@/ui';
import {
  BLACKLIST_PATH,
  applyBlacklistToggle,
  cloneJson,
  editorOverrideValues,
  overrideDisplayKind,
  overrideFields,
  pageErrorMessage,
  type OverrideField,
} from '@/utils/p3Pages.mjs';
import SchemaField from './SchemaField.vue';

// 会话覆盖编辑器（嵌入绑定弹窗）：字段表来自 p3Pages.overrideFields，
// 值经 schema 渲染器编辑；继承值来自 /api/v1/sessions/overrides。
// 黑名单呈现为「会话启用」布尔，保存时按每会话自己的名单反推。
// 批量模式（targetUmos>1）只写改过的字段。
const props = withDefaults(
  defineProps<{
    targetUmos: string[];
    profiles?: Array<{ id: string; name: string }>;
  }>(),
  { profiles: () => [] },
);
const emit = defineEmits<{ saved: [] }>();
const { t } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();

type Rec = Record<string, any>;

const loading = ref(false);
const saving = ref(false);
const error = ref('');
const details = ref<Rec | null>(null);
const previewDetails = ref<Rec | null>(null);
const profileId = ref('');
const profileChoice = ref('');
const profileDialogOpen = ref(false);
const draft = ref<Rec>({});
const original = ref<Rec>({});
const alias = ref('');
const onlyOverrides = ref(false);
const touchedFields = ref(new Set<string>());
const editingField = ref<OverrideField | null>(null);
const editingMode = ref<'inherit' | 'override'>('inherit');
const editingValue = ref<unknown>(null);
const fieldDialogOpen = ref(false);
const localProfiles = ref<Array<{ id: string; name: string }>>([]);

const primaryUmo = computed(() => props.targetUmos[0] || '');
const batchMode = computed(() => props.targetUmos.length > 1);
const effectiveDetails = computed(() => {
  const source = previewDetails.value || details.value;
  return source
    ? { ...source, inherited: editorOverrideValues(source.inherited, primaryUmo.value) }
    : null;
});
const fields = computed(() =>
  overrideFields((effectiveDetails.value as Rec | null)?.runtime),
);
const visibleGroups = computed(() =>
  ['session', 'ai', 'voice', 'knowledge', 'plugins']
    .map((key) => ({
      key,
      fields: fields.value.filter(
        (field) =>
          field.group === key && (!onlyOverrides.value || field.path in draft.value),
      ),
    }))
    .filter((group) => group.fields.length),
);
const changes = computed<Rec>(() => {
  if (batchMode.value) {
    return Object.fromEntries(
      [...touchedFields.value].map((key) => [
        key,
        key in draft.value ? draft.value[key] : null,
      ]),
    );
  }
  return Object.fromEntries(
    [...new Set([...Object.keys(original.value), ...Object.keys(draft.value)])]
      .filter(
        (key) => JSON.stringify(original.value[key]) !== JSON.stringify(draft.value[key]),
      )
      .map((key) => [key, key in draft.value ? draft.value[key] : null]),
  );
});
const dirty = computed(
  () =>
    profileId.value !== (details.value?.profile_id || '') ||
    Object.keys(changes.value).length > 0 ||
    alias.value !== (details.value?.user_alias || ''),
);
const profileOptions = computed(() => {
  const list = props.profiles.length ? props.profiles : localProfiles.value;
  return [
    { value: '', label: t('config.mappings.followRouting') },
    ...list.map((profile) => ({
      value: profile.id,
      label: profile.id === 'default' ? t('config.defaultProfile') : profile.name || profile.id,
    })),
  ];
});

function displayText(value: unknown, path: string): string {
  const display = overrideDisplayKind(value, path);
  return display.kind === 'raw'
    ? display.text || ''
    : t(`config.overrides.value.${display.kind}`);
}

async function load() {
  if (!primaryUmo.value) return;
  loading.value = true;
  error.value = '';
  try {
    const res = await sessionApi.overrides(primaryUmo.value);
    if (res.data?.status === 'error') {
      throw new Error(res.data?.message || t('config.overrides.loadFailed'));
    }
    details.value = res.data.data;
    profileId.value = details.value?.profile_id || '';
    previewDetails.value = null;
    original.value = cloneJson(editorOverrideValues(details.value?.overrides, primaryUmo.value));
    draft.value = batchMode.value ? {} : cloneJson(original.value);
    touchedFields.value = new Set();
    alias.value = details.value?.user_alias || '';
    if (!props.profiles.length) {
      const profileRes = await configProfileApi.list();
      localProfiles.value = (profileRes.data?.data?.info_list ?? []) as Array<{
        id: string;
        name: string;
      }>;
    }
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.overrides.loadFailed'));
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.targetUmos.join('\n'),
  () => void load(),
  { immediate: true },
);

async function chooseProfile() {
  loading.value = true;
  error.value = '';
  try {
    const res = await sessionApi.overrides(primaryUmo.value, profileChoice.value);
    if (res.data?.status === 'error') {
      throw new Error(res.data?.message || t('config.overrides.loadFailed'));
    }
    previewDetails.value = res.data.data;
    profileId.value = profileChoice.value;
    profileDialogOpen.value = false;
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.overrides.loadFailed'));
  } finally {
    loading.value = false;
  }
}

function openField(field: OverrideField) {
  editingField.value = field;
  const overridden = field.path in draft.value;
  editingMode.value = overridden ? 'override' : 'inherit';
  editingValue.value = cloneJson(
    overridden
      ? draft.value[field.path]
      : effectiveDetails.value?.inherited?.[field.path],
  );
  fieldDialogOpen.value = true;
}

function applyField() {
  const field = editingField.value;
  if (!field) return;
  const next = { ...draft.value };
  if (editingMode.value === 'inherit') {
    delete next[field.path];
  } else {
    next[field.path] = cloneJson(editingValue.value);
  }
  draft.value = next;
  touchedFields.value = new Set([...touchedFields.value, field.path]);
  fieldDialogOpen.value = false;
}

async function resetAll() {
  const ok = await confirm.confirm({
    title: t('config.overrides.resetAll'),
    message: t('config.overrides.resetConfirm'),
    confirmText: t('common.confirm'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  draft.value = {};
  if (batchMode.value) {
    touchedFields.value = new Set(fields.value.map((field) => field.path));
  }
}

async function canLeave(): Promise<boolean> {
  if (saving.value) return false;
  if (!dirty.value) return true;
  return confirm.confirm({
    title: t('config.overrides.discardConfirm'),
    confirmText: t('config.discardAndContinue'),
    cancelText: t('common.cancel'),
    danger: true,
  });
}
defineExpose({ canLeave, dirty, saving });

async function save() {
  if (!details.value || saving.value) return;
  saving.value = true;
  error.value = '';
  const patch = cloneJson(changes.value);
  const profileChanged = profileId.value !== (details.value?.profile_id || '');
  try {
    let selectedResponse: Rec | null = null;
    for (const umo of props.targetUmos) {
      const sessionPatch: Rec = { ...patch };
      if (typeof patch[BLACKLIST_PATH] === 'boolean') {
        // 每会话按自己的名单反推，绝不抄别人的黑名单。
        const current = await sessionApi.overrides(
          umo,
          profileChanged ? profileId.value : undefined,
        );
        if (current.data?.status === 'error') {
          throw new Error(`${umo}: ${current.data?.message}`);
        }
        const source =
          current.data.data.overrides?.[BLACKLIST_PATH] ??
          current.data.data.inherited?.[BLACKLIST_PATH] ??
          [];
        sessionPatch[BLACKLIST_PATH] = applyBlacklistToggle(
          source,
          umo,
          patch[BLACKLIST_PATH],
        );
      }
      const res = await sessionApi.upsertRule({
        umo,
        rule_key: 'config_overrides',
        rule_value: sessionPatch,
        ...(profileChanged ? { profile_id: profileId.value || null } : {}),
        ...(!batchMode.value ? { user_alias: alias.value } : {}),
      });
      if (res.data?.status === 'error') {
        throw new Error(`${umo}: ${res.data?.message || t('config.overrides.saveFailed')}`);
      }
      if (umo === primaryUmo.value) selectedResponse = res.data.data;
    }
    if (selectedResponse) {
      details.value = selectedResponse;
      profileId.value = selectedResponse.profile_id || '';
      previewDetails.value = null;
      original.value = cloneJson(
        editorOverrideValues(selectedResponse.overrides, primaryUmo.value),
      );
      draft.value = batchMode.value ? {} : cloneJson(original.value);
      touchedFields.value = new Set();
      if (!batchMode.value) alias.value = selectedResponse.user_alias || '';
    }
    toast.success(t('config.overrides.saved'));
    emit('saved');
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.overrides.saveFailed'));
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="overrides">
    <Alert v-if="error" kind="error" closable :close-label="t('common.close')" @close="error = ''">{{ error }}</Alert>
    <Alert v-if="batchMode" kind="info">{{ t('config.overrides.batchHint') }}</Alert>
    <p class="overrides-note">{{ t('config.overrides.body') }}</p>
    <Progress v-if="loading" />

    <template v-else-if="details">
      <div class="overrides-head">
        <div class="overrides-profile">
          <span class="overrides-label">{{ t('config.overrides.profile') }}</span>
          <Button size="sm" variant="tonal" @click="profileChoice = profileId; profileDialogOpen = true">
            {{
              profileOptions.find((option) => option.value === profileId)?.label ||
              t('config.mappings.followRouting')
            }}
          </Button>
        </div>
        <Switch v-model="onlyOverrides" :label="t('config.overrides.onlyOverrides')" />
        <span class="overrides-spacer" />
        <Button size="sm" variant="text" @click="resetAll">{{ t('config.overrides.resetAll') }}</Button>
        <Button size="sm" :disabled="!dirty" :loading="saving" @click="save">{{ t('common.save') }}</Button>
      </div>

      <TextField
        v-if="!batchMode"
        v-model="alias"
        :label="t('config.overrides.alias')"
        :hint="t('config.overrides.aliasHint')"
      />

      <section v-for="group in visibleGroups" :key="group.key" class="overrides-group">
        <h4 class="overrides-group-title">{{ t(`config.overrides.group.${group.key}`) }}</h4>
        <button
          v-for="field in group.fields"
          :key="field.path"
          type="button"
          class="overrides-field"
          @click="openField(field)"
        >
          <span class="overrides-field-copy">
            <span class="overrides-field-label">
              {{ t(`config.overrides.field.${field.label}`) }}
              <Chip v-if="field.path in draft" variant="filter" selected>
                {{ t('config.overrides.overridden') }}
              </Chip>
              <Chip v-else variant="assist">{{ t('config.overrides.inherited') }}</Chip>
            </span>
            <span class="overrides-field-value">
              {{
                displayText(
                  field.path in draft
                    ? draft[field.path]
                    : effectiveDetails?.inherited?.[field.path],
                  field.path,
                )
              }}
            </span>
          </span>
        </button>
      </section>
    </template>

    <!-- 字段编辑 -->
    <Dialog
      v-model="fieldDialogOpen"
      :title="editingField ? t(`config.overrides.field.${editingField.label}`) : ''"
      :width="560"
    >
      <div v-if="editingField" class="p3-form">
        <div class="overrides-mode">
          <Button
            size="sm"
            :variant="editingMode === 'inherit' ? 'tonal' : 'text'"
            @click="editingMode = 'inherit'"
          >
            {{ t('config.overrides.restoreInherit') }}
          </Button>
          <Button
            size="sm"
            :variant="editingMode === 'override' ? 'tonal' : 'text'"
            @click="editingMode = 'override'"
          >
            {{ t('config.overrides.overridden') }}
          </Button>
        </div>
        <p class="overrides-note">
          {{ t('config.overrides.inherited') }}:
          {{ displayText(effectiveDetails?.inherited?.[editingField.path], editingField.path) }}
        </p>
        <SchemaField
          v-if="editingMode === 'override'"
          :field-key="editingField.path"
          :meta="editingField.meta"
          :model-value="editingValue"
          :config-root="details || {}"
          hide-label
          @update:model-value="editingValue = $event"
        />
      </div>
      <template #actions>
        <Button variant="text" @click="fieldDialogOpen = false">{{ t('common.cancel') }}</Button>
        <Button @click="applyField">{{ t('common.confirm') }}</Button>
      </template>
    </Dialog>

    <!-- 绑定配置档预览 -->
    <Dialog v-model="profileDialogOpen" :title="t('config.overrides.profile')" :width="480">
      <div class="p3-form">
        <p class="overrides-note">{{ t('config.overrides.profilePreviewHint') }}</p>
        <Select v-model="profileChoice" :options="profileOptions" :label="t('config.profile')" />
      </div>
      <template #actions>
        <Button variant="text" @click="profileDialogOpen = false">{{ t('common.cancel') }}</Button>
        <Button :loading="loading" @click="chooseProfile">{{ t('common.confirm') }}</Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped src="../shared/page.css"></style>
<style scoped>
.overrides { display: flex; flex-direction: column; gap: var(--moa-space-4); min-width: 0; }
.overrides-note { margin: 0; color: var(--moa-color-on-surface-variant); }
.overrides-head { display: flex; align-items: center; gap: var(--moa-space-3); flex-wrap: wrap; }
.overrides-profile { display: flex; align-items: center; gap: var(--moa-space-2); }
.overrides-label { font-weight: var(--moa-weight-medium); }
.overrides-spacer { flex: 1; }
.overrides-group { display: flex; flex-direction: column; gap: var(--moa-space-1); }
.overrides-group-title {
  margin: var(--moa-space-2) 0;
  color: var(--moa-color-primary);
  font-size: var(--moa-type-title-small);
}
.overrides-field {
  display: flex;
  width: 100%;
  min-height: 56px;
  padding: var(--moa-space-2) var(--moa-space-3);
  border: 0;
  border-radius: var(--moa-radius-control);
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: start;
}
.overrides-field:hover { background: var(--moa-color-surface-container-high); }
.overrides-field-copy { display: flex; flex-direction: column; gap: var(--moa-space-1); min-width: 0; }
.overrides-field-label {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  font-weight: var(--moa-weight-medium);
  flex-wrap: wrap;
}
.overrides-field-value {
  color: var(--moa-color-on-surface-variant);
  overflow-wrap: anywhere;
}
.overrides-mode { display: flex; gap: var(--moa-space-2); }
@media (max-width: 599px) {
  .overrides-profile { flex-wrap: wrap; }
  .overrides-mode { flex-wrap: wrap; }
}
</style>
