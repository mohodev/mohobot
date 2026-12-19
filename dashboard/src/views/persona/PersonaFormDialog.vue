<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { personaApi, skillApi, toolApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { Alert, Button, Chip, Dialog, IconButton, TextField } from '@/ui';
import CapabilitiesEditor from './CapabilitiesEditor.vue';

type Row = Record<string, any>;

const props = defineProps<{
  modelValue: boolean;
  editingPersona?: Row | null;
  currentFolderId?: string | null;
  currentFolderName?: string | null;
}>();
const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  saved: [message: string];
  deleted: [message: string];
  error: [message: string];
}>();
const { t } = useI18n();
const confirmStore = useConfirmStore();

const saving = ref(false);
const availableTools = ref<Row[]>([]);
const availableSkills = ref<Row[]>([]);
const loadingTools = ref(false);
const loadingSkills = ref(false);
const existingIds = ref<string[]>([]);

const form = reactive({
  persona_id: '',
  system_prompt: '',
  custom_error_message: '',
  begin_dialogs: [] as string[],
  tools: null as string[] | null,
  skills: null as string[] | null,
  folder_id: null as string | null,
});

const open = computed({
  get: () => props.modelValue,
  set: (value) => emit('update:modelValue', value),
});
const folderDisplayName = computed(
  () => props.currentFolderName || props.currentFolderId || t('persona.root'),
);
const idError = computed(() => {
  if (!form.persona_id) return t('persona.form.required');
  if (
    props.editingPersona?.persona_id !== form.persona_id &&
    existingIds.value.includes(form.persona_id)
  ) {
    return t('persona.form.idExists');
  }
  return '';
});
const promptError = computed(() => {
  if (!form.system_prompt) return t('persona.form.required');
  if (form.system_prompt.length < 10) return t('persona.form.minLength', { min: 10 });
  return '';
});
const formValid = computed(() => !idError.value && !promptError.value);

function initialize(persona?: Row | null) {
  form.persona_id = persona?.persona_id || '';
  form.system_prompt = persona?.system_prompt || '';
  form.custom_error_message = persona?.custom_error_message || '';
  form.begin_dialogs = [...(persona?.begin_dialogs || [])];
  form.tools =
    persona?.tools === null || !persona ? null : [...(persona.tools || [])];
  form.skills =
    persona?.skills === null || !persona ? null : [...(persona.skills || [])];
  form.folder_id = persona?.folder_id ?? props.currentFolderId ?? null;
}

async function loadTools() {
  loadingTools.value = true;
  try {
    const response = await toolApi.list();
    availableTools.value =
      response.data?.status === 'ok' ? response.data?.data || [] : [];
    if (response.data?.status !== 'ok') {
      emit('error', response.data?.message || t('persona.capabilities.noTools'));
    }
  } catch (error: any) {
    availableTools.value = [];
    emit('error', error?.response?.data?.message || t('persona.capabilities.noTools'));
  } finally {
    loadingTools.value = false;
  }
}

async function loadSkills() {
  loadingSkills.value = true;
  try {
    const response = await skillApi.list();
    if (response.data?.status === 'ok') {
      const payload = response.data?.data || [];
      const skills = Array.isArray(payload) ? payload : payload.skills || [];
      availableSkills.value = skills.filter((skill: Row) => skill.active !== false);
    } else {
      availableSkills.value = [];
      emit('error', response.data?.message || t('persona.capabilities.noSkills'));
    }
  } catch (error: any) {
    availableSkills.value = [];
    emit('error', error?.response?.data?.message || t('persona.capabilities.noSkills'));
  } finally {
    loadingSkills.value = false;
  }
}

async function loadExistingIds() {
  try {
    const response = await personaApi.list();
    existingIds.value =
      response.data?.status === 'ok'
        ? (response.data?.data || []).map((persona: Row) => persona.persona_id)
        : [];
  } catch {
    existingIds.value = [];
  }
}

async function save() {
  if (!formValid.value) return;
  for (let index = 0; index < form.begin_dialogs.length; index += 1) {
    if (!form.begin_dialogs[index]?.trim()) {
      emit(
        'error',
        t('persona.form.dialogRequired', {
          type:
            index % 2 === 0
              ? t('persona.form.userMessage')
              : t('persona.form.assistantMessage'),
        }),
      );
      return;
    }
  }
  saving.value = true;
  const payload = {
    persona_id: form.persona_id,
    system_prompt: form.system_prompt,
    custom_error_message: form.custom_error_message,
    begin_dialogs: [...form.begin_dialogs],
    tools: form.tools === null ? null : [...form.tools],
    skills: form.skills === null ? null : [...form.skills],
    folder_id: form.folder_id,
  };
  try {
    const response = props.editingPersona
      ? await personaApi.update(form.persona_id, payload)
      : await personaApi.create(payload);
    if (response.data?.status === 'ok') {
      emit('saved', response.data?.message || t('persona.form.saveSuccess'));
      window.dispatchEvent(new CustomEvent('moa:persona-saved'));
      open.value = false;
    } else {
      emit('error', response.data?.message || t('persona.form.saveFailed'));
    }
  } catch (error: any) {
    emit('error', error?.response?.data?.message || t('persona.form.saveFailed'));
  } finally {
    saving.value = false;
  }
}

async function remove() {
  if (!props.editingPersona) return;
  const ok = await confirmStore.confirm({
    title: t('common.delete'),
    message: t('persona.form.deleteConfirm', { id: props.editingPersona.persona_id }),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  saving.value = true;
  try {
    const response = await personaApi.delete(props.editingPersona.persona_id);
    if (response.data?.status === 'ok') {
      emit('deleted', response.data?.message || t('persona.form.deleteSuccess'));
      open.value = false;
    } else {
      emit('error', response.data?.message || t('persona.form.deleteFailed'));
    }
  } catch (error: any) {
    emit('error', error?.response?.data?.message || t('persona.form.deleteFailed'));
  } finally {
    saving.value = false;
  }
}

function addDialogPair() {
  form.begin_dialogs.push('', '');
}
function removeDialog(index: number) {
  form.begin_dialogs.splice(index % 2 === 0 ? index : index - 1, 2);
}
function dialogError(index: number) {
  return form.begin_dialogs[index]?.trim()
    ? ''
    : t('persona.form.dialogRequired', {
        type:
          index % 2 === 0
            ? t('persona.form.userMessage')
            : t('persona.form.assistantMessage'),
      });
}

watch(
  () => props.modelValue,
  (isOpen) => {
    if (!isOpen) return;
    initialize(props.editingPersona);
    if (!props.editingPersona) void loadExistingIds();
    void loadTools();
    void loadSkills();
  },
  { immediate: true },
);
watch(
  () => props.editingPersona,
  (persona) => {
    if (props.modelValue) initialize(persona);
  },
);
</script>

<template>
  <Dialog
    v-model="open"
    :title="editingPersona ? t('persona.form.editTitle') : t('persona.form.createTitle')"
    :width="1100"
    persistent
  >
    <Alert v-if="!editingPersona" kind="info" icon="folder" class="form-alert">
      {{ t('persona.form.createInFolder', { folder: folderDisplayName }) }}
    </Alert>
    <Alert kind="warning" class="form-alert">{{ t('persona.form.storedOnlyNotice') }}</Alert>

    <div class="form-grid">
      <div class="form-col">
        <TextField
          v-model="form.persona_id"
          :label="t('persona.form.personaId')"
          :error="idError"
          :disabled="Boolean(editingPersona)"
          required
        />
        <TextField
          v-model="form.system_prompt"
          :label="t('persona.form.systemPrompt')"
          :error="promptError"
          multiline
          :rows="14"
          required
        />
        <TextField
          v-model="form.custom_error_message"
          :label="t('persona.form.customError')"
          :hint="t('persona.form.customErrorHint')"
          multiline
          :rows="3"
        />
      </div>
      <div class="form-col">
        <section>
          <h3 class="form-section">{{ t('persona.form.capabilities') }}</h3>
          <p class="form-section-hint">{{ t('persona.form.capabilitiesHelp') }}</p>
          <CapabilitiesEditor
            v-model:tools="form.tools"
            v-model:skills="form.skills"
            :available-tools="availableTools"
            :available-skills="availableSkills"
            :loading-tools="loadingTools"
            :loading-skills="loadingSkills"
          />
        </section>
        <section>
          <h3 class="form-section">
            {{ t('persona.form.presetDialogs') }}
            <Chip v-if="form.begin_dialogs.length" variant="filter" selected>
              {{ form.begin_dialogs.length / 2 }}
            </Chip>
          </h3>
          <p class="form-section-hint">{{ t('persona.form.presetDialogsHelp') }}</p>
          <div v-for="(_, index) in form.begin_dialogs" :key="index" class="dialog-row">
            <TextField
              v-model="form.begin_dialogs[index]"
              :label="
                index % 2 === 0
                  ? t('persona.form.userMessage')
                  : t('persona.form.assistantMessage')
              "
              :error="dialogError(index)"
              multiline
              :rows="2"
            />
            <IconButton
              icon="trash"
              :label="t('common.delete')"
              size="sm"
              @click="removeDialog(index)"
            />
          </div>
          <Button variant="tonal" icon="plus" block @click="addDialogPair">
            {{ t('persona.form.addDialogPair') }}
          </Button>
        </section>
      </div>
    </div>

    <template #actions>
      <Button
        v-if="editingPersona && editingPersona.persona_id !== 'default'"
        variant="danger"
        class="form-delete"
        @click="remove"
      >
        {{ t('common.delete') }}
      </Button>
      <Button variant="text" @click="open = false">{{ t('common.cancel') }}</Button>
      <Button :loading="saving" :disabled="!formValid" @click="save">
        {{ t('common.save') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.form-alert { margin-bottom: var(--moa-space-3); }
.form-grid {
  display: grid; grid-template-columns: 1fr 1fr; gap: var(--moa-space-6);
  align-items: start;
}
.form-col { display: flex; flex-direction: column; gap: var(--moa-space-4); min-width: 0; }
.form-section {
  display: flex; align-items: center; gap: var(--moa-space-2);
  margin: 0 0 var(--moa-space-1);
  font-size: var(--moa-type-title-medium); color: var(--moa-color-on-surface);
}
.form-section-hint {
  margin: 0 0 var(--moa-space-3);
  color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-medium);
}
.dialog-row { display: flex; align-items: flex-start; gap: var(--moa-space-2); margin-bottom: var(--moa-space-3); }
.dialog-row > :first-child { flex: 1; }
.form-delete { margin-right: auto; }
@media (max-width: 860px) {
  .form-grid { grid-template-columns: 1fr; }
}
@media (max-width: 599px) {
  .form-grid { gap: var(--moa-space-4); }
  .dialog-row { flex-wrap: wrap; }
  .dialog-row > :first-child { flex: 1 1 100%; min-width: 0; }
}
</style>
