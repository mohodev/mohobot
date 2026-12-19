<script setup lang="ts">
import { ref, watch } from 'vue';
import { sessionApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { Alert, Button, Chip, Dialog, Progress, TextField } from '@/ui';
import { pageErrorMessage } from '@/utils/p3Pages.mjs';

// 会话分组 CRUD（/api/v1/session-groups）：绑定/覆盖时整组选中。
const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  changed: [];
}>();
const { t } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();

interface Group {
  id: string;
  name: string;
  umos: string[];
}

const loading = ref(false);
const saving = ref(false);
const error = ref('');
const groups = ref<Group[]>([]);
const editingId = ref('');
const formName = ref('');
const formUmos = ref('');
const formOpen = ref(false);

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await sessionApi.listGroups();
    if (res.data?.status === 'error') throw new Error(res.data?.message || t('config.groups.loadFailed'));
    groups.value = (res.data?.data?.groups ?? []) as Group[];
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.groups.loadFailed'));
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) void load();
  },
);

function startCreate() {
  editingId.value = '';
  formName.value = '';
  formUmos.value = '';
  formOpen.value = true;
}
function startEdit(group: Group) {
  editingId.value = group.id;
  formName.value = group.name;
  formUmos.value = (group.umos || []).join('\n');
  formOpen.value = true;
}

async function save() {
  const name = formName.value.trim();
  if (!name) {
    error.value = t('config.groups.name');
    return;
  }
  const umos = formUmos.value
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  saving.value = true;
  error.value = '';
  try {
    const res = editingId.value
      ? await sessionApi.updateGroup(editingId.value, { name, umos })
      : await sessionApi.createGroup({ name, umos });
    if (res.data?.status === 'error') throw new Error(res.data?.message || t('config.groups.saveFailed'));
    formOpen.value = false;
    toast.success(t('config.groups.saved'));
    emit('changed');
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.groups.saveFailed'));
  } finally {
    saving.value = false;
  }
}

async function remove(group: Group) {
  const ok = await confirm.confirm({
    title: t('config.groups.deleteConfirmTitle', { name: group.name }),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  error.value = '';
  try {
    const res = await sessionApi.deleteGroup(group.id);
    if (res.data?.status === 'error') throw new Error(res.data?.message || t('config.groups.deleteFailed'));
    toast.success(t('config.groups.deleted'));
    emit('changed');
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.groups.deleteFailed'));
  }
}
</script>

<template>
  <Dialog
    :model-value="modelValue"
    :title="t('config.groups.title')"
    :width="640"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="p3-form">
      <p class="groups-note">{{ t('config.groups.body') }}</p>
      <Alert v-if="error" kind="error" closable :close-label="t('common.close')" @close="error = ''">{{ error }}</Alert>
      <Progress v-if="loading" />
      <div v-else-if="groups.length" class="groups-list">
        <div v-for="group in groups" :key="group.id" class="groups-item">
          <div class="groups-item-copy">
            <span class="groups-item-name">{{ group.name }}</span>
            <span class="p3-muted">{{ t('config.mappings.groupMembers', { count: group.umos?.length || 0 }) }}</span>
            <span v-if="group.umos?.length" class="p3-chip-row">
              <Chip v-for="umo in group.umos" :key="umo" variant="assist">
                <span class="p3-mono">{{ umo }}</span>
              </Chip>
            </span>
          </div>
          <div class="p3-row-actions">
            <Button size="sm" variant="text" @click="startEdit(group)">{{ t('common.edit') }}</Button>
            <Button size="sm" variant="text" @click="remove(group)">{{ t('common.delete') }}</Button>
          </div>
        </div>
      </div>
      <p v-else class="p3-muted">{{ t('config.groups.empty') }}</p>

      <div v-if="formOpen" class="groups-form">
        <TextField v-model="formName" :label="t('config.groups.name')" required />
        <TextField v-model="formUmos" multiline :rows="5" :label="t('config.groups.members')" />
        <div class="groups-form-actions">
          <Button variant="text" :disabled="saving" @click="formOpen = false">{{ t('common.cancel') }}</Button>
          <Button :loading="saving" @click="save">{{ t('common.save') }}</Button>
        </div>
      </div>
      <Button v-else variant="tonal" icon="plus" @click="startCreate">{{ t('config.groups.new') }}</Button>
    </div>
    <template #actions>
      <Button variant="text" @click="emit('update:modelValue', false)">{{ t('common.close') }}</Button>
    </template>
  </Dialog>
</template>

<style scoped src="../shared/page.css"></style>
<style scoped>
.groups-note { margin: 0; color: var(--moa-color-on-surface-variant); }
.groups-list { display: flex; flex-direction: column; gap: var(--moa-space-2); }
.groups-item {
  display: flex;
  gap: var(--moa-space-3);
  align-items: flex-start;
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-card);
  background: var(--moa-color-surface-container-high);
}
.groups-item-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: var(--moa-space-1); }
.groups-item-name { font-weight: var(--moa-weight-medium); }
.groups-form {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-4);
  padding: var(--moa-space-4);
  border-radius: var(--moa-radius-card);
  background: var(--moa-color-surface-container-high);
}
.groups-form-actions { display: flex; justify-content: flex-end; gap: var(--moa-space-2); }
@media (max-width: 599px) {
  .groups-item { flex-wrap: wrap; padding-inline: var(--moa-space-3); }
  .groups-form { padding: var(--moa-space-3); }
  .groups-form-actions { flex-wrap: wrap; }
  .groups-form-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
</style>
