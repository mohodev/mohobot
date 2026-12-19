<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  Button,
  Card,
  Checkbox,
  Chip,
  Dialog,
  EmptyState,
  Icon,
  IconButton,
  Progress,
  SearchInput,
  Switch,
  TextField,
} from '@/ui';
import { skillApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import {
  mergeSkillPatch,
  normalizeSkills,
  skillMatches,
  type SkillRow,
} from './extensionLogic.mjs';
import {
  downloadBlob,
  envelopeData,
  envelopeMessage,
  errorMessage,
  formatBytes,
} from './shared';
import NeoPanel from './components/NeoPanel.vue';

const { t } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();

const loading = ref(false);
const loadError = ref('');
const skills = ref<SkillRow[]>([]);
const search = ref('');
const busyNames = ref<Set<string>>(new Set());

const uploadOpen = ref(false);
const uploadFiles = ref<File[]>([]);
const overwrite = ref(false);
const uploading = ref(false);
const uploadError = ref('');
const fileInput = ref<HTMLInputElement | null>(null);

const metaTarget = ref<SkillRow | null>(null);
const metaOpen = ref(false);
const metaName = ref('');
const metaDescription = ref('');
const metaSaving = ref(false);

const filesTarget = ref<SkillRow | null>(null);
const filesOpen = ref(false);
const filesLoading = ref(false);
const filePaths = ref<string[]>([]);
const fileSearch = ref('');
const editingPath = ref('');
const editingContent = ref('');
const editingLoading = ref(false);
const editingError = ref('');
const editingSaving = ref(false);

const visibleSkills = computed(() =>
  skills.value.filter((skill) => skillMatches(skill, search.value)),
);

const visibleFiles = computed(() => {
  const query = fileSearch.value.trim().toLowerCase();
  return filePaths.value.filter(
    (path) => !query || path.toLowerCase().includes(query),
  );
});

function setBusy(name: string, busy: boolean) {
  const next = new Set(busyNames.value);
  if (busy) next.add(name);
  else next.delete(name);
  busyNames.value = next;
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    const res = await skillApi.list();
    skills.value = normalizeSkills(envelopeData(res));
  } catch (err) {
    loadError.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

function replaceSkill(next: SkillRow) {
  skills.value = skills.value.map((skill) =>
    skill.name === next.name ? next : skill,
  );
}

async function toggleEnabled(skill: SkillRow, enabled: boolean) {
  setBusy(skill.name, true);
  try {
    const res = await skillApi.setEnabled(skill.name, enabled);
    replaceSkill(mergeSkillPatch(skill, envelopeData(res), { enabled }));
    toast.success(t('extension.skills.updateDone'), envelopeMessage(res) || undefined);
  } catch (err) {
    toast.error(t('extension.skills.updateFailed'), errorMessage(err));
    await load();
  } finally {
    setBusy(skill.name, false);
  }
}

async function toggleScripts(skill: SkillRow, enabled: boolean) {
  if (!skill.scripts_supported) return;
  setBusy(skill.name, true);
  try {
    const res = await skillApi.setScriptsEnabled(skill.name, enabled);
    replaceSkill(
      mergeSkillPatch(skill, envelopeData(res), { scripts_enabled: enabled }),
    );
    toast.success(t('extension.skills.updateDone'), envelopeMessage(res) || undefined);
  } catch (err) {
    toast.error(t('extension.skills.updateFailed'), errorMessage(err));
    await load();
  } finally {
    setBusy(skill.name, false);
  }
}

function onUploadChosen(event: Event) {
  const input = event.target as HTMLInputElement;
  uploadFiles.value = Array.from(input.files || []);
  uploadError.value = '';
}

async function upload() {
  if (!uploadFiles.value.length || uploading.value) return;
  uploading.value = true;
  uploadError.value = '';
  try {
    const res = await skillApi.uploadBatch(uploadFiles.value, overwrite.value);
    const data = envelopeData<any>(res) || {};
    const installed: any[] = Array.isArray(data.installed) ? data.installed : [];
    const failed: any[] = Array.isArray(data.failed) ? data.failed : [];
    toast.success(
      t('extension.skills.uploadDone', {
        installed: installed.length || uploadFiles.value.length - failed.length,
        failed: failed.length,
      }),
      envelopeMessage(res) || undefined,
    );
    if (failed.length) {
      uploadError.value = failed
        .map((item) => `${item?.filename || item?.name || ''}: ${item?.error || ''}`)
        .join('\n');
    } else {
      uploadOpen.value = false;
      uploadFiles.value = [];
    }
    await load();
  } catch (err) {
    uploadError.value = errorMessage(err);
  } finally {
    uploading.value = false;
  }
}

async function downloadArchive(skill: SkillRow) {
  setBusy(skill.name, true);
  try {
    const res: any = await skillApi.download(skill.name);
    const blob = res.data instanceof Blob ? res.data : new Blob([res.data]);
    downloadBlob(blob, `${skill.name}.zip`);
    toast.success(t('extension.skills.archiveDone'));
  } catch (err) {
    toast.error(t('extension.skills.archiveFailed'), errorMessage(err));
  } finally {
    setBusy(skill.name, false);
  }
}

async function remove(skill: SkillRow) {
  const ok = await confirm.confirm({
    title: t('extension.skills.deleteTitle'),
    message: t('extension.skills.deleteBody', { name: skill.display_name }),
    danger: true,
  });
  if (!ok) return;
  setBusy(skill.name, true);
  try {
    const res = await skillApi.delete(skill.name);
    toast.success(t('extension.skills.deleteDone'), envelopeMessage(res) || undefined);
    await load();
  } catch (err) {
    toast.error(t('extension.skills.deleteTitle'), errorMessage(err));
  } finally {
    setBusy(skill.name, false);
  }
}

function openMeta(skill: SkillRow) {
  metaTarget.value = skill;
  metaName.value = skill.display_name;
  metaDescription.value = skill.description;
  metaOpen.value = true;
}

async function saveMeta() {
  const skill = metaTarget.value;
  if (!skill || metaSaving.value) return;
  metaSaving.value = true;
  try {
    const res = await skillApi.updateMeta(skill.name, {
      display_name: metaName.value.trim(),
      description: metaDescription.value.trim(),
    });
    replaceSkill(mergeSkillPatch(skill, envelopeData(res)));
    toast.success(t('extension.skills.updateDone'), envelopeMessage(res) || undefined);
    metaOpen.value = false;
    await load();
  } catch (err) {
    toast.error(t('extension.skills.updateFailed'), errorMessage(err));
  } finally {
    metaSaving.value = false;
  }
}

async function openFiles(skill: SkillRow) {
  filesTarget.value = skill;
  filesOpen.value = true;
  editingPath.value = '';
  editingContent.value = '';
  editingError.value = '';
  fileSearch.value = '';
  filesLoading.value = true;
  try {
    const res = await skillApi.listFiles(skill.name);
    const data = envelopeData<any>(res) || {};
    const rows: any[] = Array.isArray(data.files)
      ? data.files
      : Array.isArray(data.items)
        ? data.items
        : [];
    filePaths.value = rows
      .map((row) => (typeof row === 'string' ? row : row?.path || ''))
      .filter(Boolean)
      .sort();
  } catch (err) {
    toast.error(t('extension.skills.fileLoadFailed'), errorMessage(err));
    filePaths.value = [];
  } finally {
    filesLoading.value = false;
  }
}

async function openFile(path: string) {
  const skill = filesTarget.value;
  if (!skill) return;
  editingPath.value = path;
  editingContent.value = '';
  editingError.value = '';
  editingLoading.value = true;
  try {
    const res = await skillApi.getFile(skill.name, path);
    const data = envelopeData<any>(res) || {};
    editingContent.value = typeof data.content === 'string' ? data.content : '';
  } catch (err) {
    editingError.value = errorMessage(err);
  } finally {
    editingLoading.value = false;
  }
}

async function saveFile() {
  const skill = filesTarget.value;
  if (!skill || !editingPath.value || editingSaving.value) return;
  editingSaving.value = true;
  try {
    const res = await skillApi.updateFile(
      skill.name,
      editingPath.value,
      editingContent.value,
    );
    toast.success(t('extension.skills.fileSaveDone'), envelopeMessage(res) || undefined);
    const updated = envelopeData<any>(res)?.skill;
    if (updated) replaceSkill(mergeSkillPatch(skill, updated));
  } catch (err) {
    toast.error(t('extension.skills.fileSaveFailed'), errorMessage(err));
  } finally {
    editingSaving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="skills-page">
    <div class="toolbar">
      <SearchInput
        v-model="search"
        class="search"
        :placeholder="t('extension.skills.searchPlaceholder')"
      />
      <div class="toolbar-actions">
        <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
          {{ t('extension.actions.refresh') }}
        </Button>
        <Button icon="upload" @click="uploadOpen = true">
          {{ t('extension.actions.upload') }}
        </Button>
      </div>
    </div>

    <div v-if="loading && !skills.length" class="state">
      <Progress variant="circular" />
    </div>
    <EmptyState
      v-else-if="loadError"
      icon="alert"
      :title="t('extension.skills.loadFailed')"
      :description="loadError"
    >
      <Button variant="tonal" @click="load">{{ t('extension.actions.refresh') }}</Button>
    </EmptyState>
    <EmptyState
      v-else-if="!skills.length"
      icon="sparkles"
      :title="t('extension.skills.empty')"
      :description="t('extension.skills.emptyHint')"
    >
      <Button icon="upload" @click="uploadOpen = true">
        {{ t('extension.actions.upload') }}
      </Button>
    </EmptyState>
    <EmptyState
      v-else-if="!visibleSkills.length"
      icon="search"
      :title="t('extension.skills.noSearchResult')"
    />
    <div v-else class="skill-grid">
      <Card v-for="skill in visibleSkills" :key="skill.name" padding="md">
        <div class="skill-head">
          <span class="skill-icon"><Icon name="sparkles" :size="24" /></span>
          <div class="skill-titles">
            <span class="skill-name">{{ skill.display_name }}</span>
            <span v-if="skill.display_name !== skill.name" class="skill-id">
              {{ skill.name }}
            </span>
          </div>
          <Switch
            :model-value="skill.enabled"
            :disabled="busyNames.has(skill.name)"
            :label="skill.enabled ? t('extension.actions.disable') : t('extension.actions.enable')"
            @update:model-value="toggleEnabled(skill, $event)"
          />
        </div>
        <p class="skill-description">
          {{ skill.description || t('extension.skills.noDescription') }}
        </p>
        <div class="chip-row">
          <Chip v-if="skill.source_label || skill.source" variant="suggestion">
            {{ skill.source_label || skill.source }}
          </Chip>
          <Chip v-if="skill.file_count !== undefined" variant="suggestion">
            {{ t('extension.skills.fileCount', { count: skill.file_count }) }}
          </Chip>
          <Chip v-if="skill.total_bytes" variant="suggestion">
            {{ formatBytes(skill.total_bytes) }}
          </Chip>
        </div>
        <div class="scripts-row">
          <Switch
            :model-value="skill.scripts_enabled"
            :disabled="!skill.scripts_supported || busyNames.has(skill.name)"
            :label="t('extension.skills.scriptsEnabled')"
            @update:model-value="toggleScripts(skill, $event)"
          />
          <span class="scripts-hint">
            {{
              skill.scripts_supported
                ? t('extension.skills.scriptsHint')
                : t('extension.skills.scriptsUnsupported')
            }}
          </span>
        </div>
        <div class="skill-actions">
          <Button size="sm" variant="tonal" icon="folder" @click="openFiles(skill)">
            {{ t('extension.actions.browseFiles') }}
          </Button>
          <Button
            size="sm"
            variant="tonal"
            icon="archive"
            :disabled="busyNames.has(skill.name)"
            @click="downloadArchive(skill)"
          >
            {{ t('extension.actions.downloadArchive') }}
          </Button>
          <IconButton
            icon="pencil"
            :label="t('extension.skills.editMeta')"
            @click="openMeta(skill)"
          />
          <IconButton
            icon="trash"
            :label="t('extension.actions.delete')"
            :disabled="busyNames.has(skill.name)"
            @click="remove(skill)"
          />
        </div>
      </Card>
    </div>

    <NeoPanel />

    <Dialog v-model="uploadOpen" :title="t('extension.skills.uploadTitle')" :width="520">
      <div class="form-body">
        <p class="hint">{{ t('extension.skills.uploadHint') }}</p>
        <input
          ref="fileInput"
          class="hidden-input"
          type="file"
          multiple
          accept=".zip,.md,.markdown,application/zip,text/markdown"
          @change="onUploadChosen"
        />
        <Button variant="tonal" icon="upload" block @click="fileInput?.click()">
          {{
            uploadFiles.length
              ? uploadFiles.map((file) => file.name).join(', ')
              : t('extension.actions.upload')
          }}
        </Button>
        <Checkbox v-model="overwrite" :label="t('extension.skills.overwrite')" />
        <p v-if="uploadError" class="error-note" role="alert">{{ uploadError }}</p>
      </div>
      <template #actions>
        <Button variant="text" @click="uploadOpen = false">
          {{ t('extension.actions.cancel') }}
        </Button>
        <Button :loading="uploading" :disabled="!uploadFiles.length" @click="upload">
          {{ t('extension.actions.upload') }}
        </Button>
      </template>
    </Dialog>

    <Dialog v-model="metaOpen" :title="t('extension.skills.editMeta')" :width="520">
      <div class="form-body">
        <TextField v-model="metaName" :label="t('extension.skills.displayName')" />
        <TextField
          v-model="metaDescription"
          :label="t('extension.skills.description')"
          multiline
          :rows="3"
        />
      </div>
      <template #actions>
        <Button variant="text" @click="metaOpen = false">
          {{ t('extension.actions.cancel') }}
        </Button>
        <Button :loading="metaSaving" @click="saveMeta">
          {{ t('extension.actions.save') }}
        </Button>
      </template>
    </Dialog>

    <Dialog
      v-model="filesOpen"
      :title="`${t('extension.skills.filesTitle')} · ${filesTarget?.display_name || ''}`"
      :width="860"
    >
      <div class="files-body">
        <div class="file-list-pane">
          <SearchInput v-model="fileSearch" :placeholder="t('common.search')" />
          <div v-if="filesLoading" class="state"><Progress variant="circular" /></div>
          <EmptyState
            v-else-if="!filePaths.length"
            icon="folder"
            :title="t('extension.skills.filesEmpty')"
          />
          <div v-else class="file-list">
            <button
              v-for="path in visibleFiles"
              :key="path"
              class="file-row"
              :class="{ 'is-active': path === editingPath }"
              type="button"
              @click="openFile(path)"
            >
              <Icon name="file" :size="17" />
              <span>{{ path }}</span>
            </button>
          </div>
        </div>
        <div class="file-editor-pane">
          <template v-if="editingPath">
            <div class="editor-head">
              <span class="editor-path">{{ editingPath }}</span>
              <Button
                size="sm"
                :loading="editingSaving"
                :disabled="!!editingError || editingLoading"
                @click="saveFile"
              >
                {{ t('extension.actions.save') }}
              </Button>
            </div>
            <div v-if="editingLoading" class="state">
              <Progress variant="circular" />
            </div>
            <EmptyState
              v-else-if="editingError"
              icon="alert"
              :title="t('extension.skills.fileLoadFailed')"
              :description="editingError"
            />
            <TextField
              v-else
              v-model="editingContent"
              class="mono-field"
              :label="t('extension.skills.fileEdit')"
              multiline
              :rows="18"
            />
          </template>
          <EmptyState
            v-else
            icon="file"
            :title="t('extension.actions.browseFiles')"
          />
        </div>
      </div>
      <template #actions>
        <Button variant="text" @click="filesOpen = false">
          {{ t('extension.actions.close') }}
        </Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.skills-page {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-5);
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--moa-space-3);
}
.search {
  flex: 1;
  min-width: min(240px, 100%);
}
.toolbar-actions {
  display: flex;
  gap: var(--moa-space-2);
}
.state {
  display: flex;
  justify-content: center;
  padding: var(--moa-space-7) 0;
}
.skill-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(340px, 100%), 1fr));
  gap: var(--moa-tile-gap);
}
.skill-head :deep(.moa-switch-label) {
  display: none;
}
.skill-head {
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
}
.skill-icon {
  flex: none;
  width: 48px;
  height: 48px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--moa-radius-lg);
  background: var(--moa-color-tertiary-container);
  color: var(--moa-color-on-tertiary-container);
}
.skill-titles {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.skill-name {
  font-size: var(--moa-type-title-medium);
  font-weight: var(--moa-weight-semibold);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.skill-id {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.skill-description {
  margin: var(--moa-space-3) 0;
  color: var(--moa-color-on-surface-variant);
  line-height: var(--moa-type-body-medium-line);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  min-height: calc(var(--moa-type-body-medium-line) * 2);
}
.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
}
.scripts-row {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-1);
  margin-top: var(--moa-space-4);
}
.scripts-hint {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.skill-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--moa-space-2);
  margin-top: var(--moa-space-4);
}
.form-body {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-4);
}
.hint {
  margin: 0;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.hidden-input {
  display: none;
}
.error-note {
  margin: 0;
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
  font-size: var(--moa-type-body-small);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.files-body {
  display: grid;
  grid-template-columns: minmax(220px, 1fr) 2fr;
  gap: var(--moa-space-4);
  min-height: 420px;
}
@media (max-width: 760px) {
  .files-body {
    grid-template-columns: 1fr;
  }
}
.file-list-pane {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-3);
  min-width: 0;
}
.file-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
  max-height: 520px;
}
.file-row {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  min-height: var(--moa-touch-target);
  padding: var(--moa-space-2) var(--moa-space-3);
  border: none;
  border-radius: var(--moa-radius-md);
  background: transparent;
  color: var(--moa-color-on-surface);
  font: inherit;
  font-size: var(--moa-type-body-small);
  text-align: left;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.file-row:hover {
  background: var(--moa-color-surface-container-high);
}
.file-row.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.file-editor-pane {
  min-width: 0;
}
.editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--moa-space-3);
  margin-bottom: var(--moa-space-3);
}
.editor-path {
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
  overflow-wrap: anywhere;
}
.mono-field :deep(textarea) {
  font-family: var(--moa-font-family-mono);
}
@media (min-width: 600px) and (max-width: 839px) {
  /* medium 双列卡片：下限降到 280，800 档可排两列 */
  .skill-grid { grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr)); }
}
@media (max-width: 599px) {
  .skill-grid { grid-template-columns: 1fr; }
  .toolbar-actions { flex-wrap: wrap; width: 100%; }
  .toolbar-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
@media (max-width: 599px) {
  .search { flex-basis: 100%; }
  .skill-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
  .editor-head { flex-wrap: wrap; }
}
</style>
