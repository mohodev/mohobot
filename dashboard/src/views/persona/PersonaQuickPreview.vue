<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { personaApi, skillApi, toolApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { Alert, Button, Chip, Dialog, Icon, Progress } from '@/ui';
import CapabilitiesEditor from './CapabilitiesEditor.vue';

// Quick preview: system prompt + capability scope that persists
// immediately on toggle (with rollback on failure), plus the full
// persona details (preset dialogs, timestamps).
type Row = Record<string, any>;

const props = defineProps<{
  modelValue: boolean;
  personaId: string;
  editable?: boolean;
}>();
const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  edit: [];
  saved: [];
}>();
const { t, locale } = useI18n();

const loading = ref(false);
const persona = ref<Row | null>(null);
const availableTools = ref<Row[]>([]);
const availableSkills = ref<Row[]>([]);
const savingCapability = ref('');
const saveError = ref('');
const saved = ref(false);
let savedTimer: number | undefined;
let loadVersion = 0;

const open = computed({
  get: () => props.modelValue,
  set: (value) => emit('update:modelValue', value),
});
const title = computed(() => {
  if (!props.personaId) return t('persona.previewPanel.title');
  const name =
    props.personaId === 'default' ? t('persona.defaultPersona') : props.personaId;
  return t('persona.previewPanel.titleWithName', { name });
});
const canEdit = computed(() => Boolean(props.editable && persona.value));

function formatDate(value?: string) {
  return value ? new Date(value).toLocaleString(locale.value) : '';
}

async function persistCapabilities(
  field: 'tools' | 'skills',
  next: string[] | null,
  previous: string[] | null,
): Promise<boolean> {
  const personaId = props.personaId;
  if (!persona.value) return false;
  persona.value = { ...persona.value, [field]: next };
  savingCapability.value = field;
  saveError.value = '';
  saved.value = false;
  try {
    const response = await personaApi.update(personaId, { [field]: next });
    if (response.data?.status !== 'ok') {
      throw new Error(response.data?.message || t('persona.form.saveFailed'));
    }
    if (props.personaId === personaId) {
      saved.value = true;
      window.clearTimeout(savedTimer);
      savedTimer = window.setTimeout(() => {
        saved.value = false;
      }, 1600);
      emit('saved');
    }
    return true;
  } catch (error: any) {
    if (props.personaId === personaId && persona.value) {
      persona.value = { ...persona.value, [field]: previous };
      saveError.value =
        error?.response?.data?.message || error?.message || t('persona.form.saveFailed');
    }
    return false;
  } finally {
    savingCapability.value = '';
  }
}

async function loadMeta() {
  try {
    const response = await toolApi.list();
    availableTools.value =
      response.data?.status === 'ok' ? response.data?.data || [] : [];
  } catch {
    availableTools.value = [];
  }
  try {
    const response = await skillApi.list();
    if (response.data?.status === 'ok') {
      const payload = response.data?.data || [];
      const skills = Array.isArray(payload) ? payload : payload.skills || [];
      availableSkills.value = skills.filter((skill: Row) => skill.active !== false);
    } else {
      availableSkills.value = [];
    }
  } catch {
    availableSkills.value = [];
  }
}

async function loadPersona(personaId: string) {
  const version = ++loadVersion;
  if (!personaId) {
    loading.value = false;
    persona.value = null;
    return;
  }
  loading.value = true;
  try {
    const response = await personaApi.get(personaId);
    if (version === loadVersion) {
      persona.value =
        response.data?.status === 'ok' ? response.data?.data || null : null;
    }
  } catch {
    if (version === loadVersion) persona.value = null;
  } finally {
    if (version === loadVersion) loading.value = false;
  }
}

function onPersonaSaved() {
  if (props.modelValue && props.personaId) void loadPersona(props.personaId);
}

watch(
  () => [props.modelValue, props.personaId] as const,
  ([isOpen, personaId]) => {
    if (!isOpen) return;
    saveError.value = '';
    saved.value = false;
    void loadPersona(personaId);
    void loadMeta();
  },
  { immediate: true },
);
onMounted(() => window.addEventListener('moa:persona-saved', onPersonaSaved));
onBeforeUnmount(() => {
  window.clearTimeout(savedTimer);
  window.removeEventListener('moa:persona-saved', onPersonaSaved);
});
</script>

<template>
  <Dialog v-model="open" :title="title" :width="760">
    <div class="preview-head">
      <small v-if="editable && canEdit" class="preview-hint">
        {{ t('persona.previewPanel.editHint') }}
      </small>
      <span class="preview-state" aria-live="polite">
        <template v-if="savingCapability">
          <Progress variant="circular" :size="16" />{{ t('persona.previewPanel.saving') }}
        </template>
        <template v-else-if="saved">
          <Icon name="check" :size="16" />{{ t('persona.previewPanel.saved') }}
        </template>
      </span>
    </div>

    <div v-if="loading" class="preview-loading">
      <Progress variant="circular" :size="24" />
      <span>{{ t('persona.previewPanel.loading') }}</span>
    </div>
    <p v-else-if="!persona" class="preview-empty">
      {{ t('persona.previewPanel.notFound') }}
    </p>
    <div v-else class="preview-body">
      <h3 class="preview-section">{{ t('persona.previewPanel.systemPrompt') }}</h3>
      <pre class="preview-prompt">{{ persona.system_prompt || '' }}</pre>
      <Alert kind="warning">{{ t('persona.form.storedOnlyNotice') }}</Alert>

      <template v-if="persona.custom_error_message">
        <h3 class="preview-section">{{ t('persona.form.customError') }}</h3>
        <pre class="preview-prompt">{{ persona.custom_error_message }}</pre>
      </template>

      <template v-if="persona.begin_dialogs?.length">
        <h3 class="preview-section">{{ t('persona.form.presetDialogs') }}</h3>
        <div v-for="(dialog, index) in persona.begin_dialogs" :key="index" class="preview-dialog">
          <Chip variant="filter" :selected="Number(index) % 2 === 0">
            {{ Number(index) % 2 === 0 ? t('persona.form.userMessage') : t('persona.form.assistantMessage') }}
          </Chip>
          <div class="preview-dialog-text">{{ dialog }}</div>
        </div>
      </template>

      <Alert v-if="saveError" kind="error">
        {{ t('persona.previewPanel.saveFailed', { message: saveError }) }}
      </Alert>
      <CapabilitiesEditor
        :tools="persona.tools"
        :skills="persona.skills"
        :available-tools="availableTools"
        :available-skills="availableSkills"
        :readonly="!canEdit"
        :saving="savingCapability"
        :update-capability="persistCapabilities"
      />

      <p class="preview-meta">
        {{ t('persona.createdAt') }}: {{ formatDate(persona.created_at) }}
        <template v-if="persona.updated_at">
          · {{ t('persona.updatedAt') }}: {{ formatDate(persona.updated_at) }}
        </template>
      </p>
    </div>

    <template #actions>
      <Button v-if="persona" variant="tonal" icon="pencil" @click="emit('edit')">
        {{ t('persona.edit') }}
      </Button>
      <Button variant="text" @click="open = false">{{ t('common.close') }}</Button>
    </template>
  </Dialog>
</template>

<style scoped>
.preview-head {
  display: flex; align-items: center; justify-content: space-between;
  gap: var(--moa-space-3); margin-bottom: var(--moa-space-3);
}
.preview-hint { color: var(--moa-color-on-surface-variant); }
.preview-state {
  display: inline-flex; align-items: center; gap: var(--moa-space-1);
  color: var(--moa-color-success); font-size: var(--moa-type-body-small);
}
.preview-loading {
  display: flex; align-items: center; gap: var(--moa-space-2);
  padding: var(--moa-space-6); color: var(--moa-color-on-surface-variant);
}
.preview-empty { color: var(--moa-color-on-surface-variant); padding: var(--moa-space-4) 0; }
.preview-body { display: flex; flex-direction: column; gap: var(--moa-space-3); }
.preview-section {
  margin: var(--moa-space-2) 0 0;
  font-size: var(--moa-type-title-small); color: var(--moa-color-on-surface);
}
.preview-prompt {
  margin: 0; max-height: 320px; overflow: auto;
  padding: var(--moa-space-3); border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-low);
  color: var(--moa-color-on-surface);
  font-family: inherit; font-size: var(--moa-type-body-medium);
  line-height: var(--moa-type-body-medium-line);
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.preview-dialog { display: flex; flex-direction: column; gap: var(--moa-space-1); }
.preview-dialog-text {
  padding: var(--moa-space-2) var(--moa-space-3);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-low);
  color: var(--moa-color-on-surface);
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.preview-meta { color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small); }
@media (max-width: 599px) {
  .preview-head { flex-wrap: wrap; }
  .preview-prompt { padding: var(--moa-space-3); }
}
</style>
