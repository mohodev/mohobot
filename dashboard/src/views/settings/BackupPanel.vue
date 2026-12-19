<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  Button,
  Chip,
  Dialog,
  EmptyState,
  Icon,
  IconButton,
  Progress,
  Tabs,
  TextField,
} from '@/ui';
import { useI18n } from '@/i18n';
import { backupApi } from '@/api/v1';
import { getSessionToken } from '@/api/http';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { backupRenameError, formatBytes, formatDateTime } from './settingsLib.mjs';
import { useChunkedUpload } from './useChunkedUpload';

// Backup export / import / list. Import is chunked-upload -> pre-check
// (version + AstrBot partial-import plan shown honestly) -> confirm ->
// progress poll. Download uses the token query because a native browser
// download cannot carry the Authorization header.
const props = defineProps<{
  modelValue: boolean;
  restartDisabled: boolean;
  restartEnv: string;
}>();
const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  restart: [];
}>();
const { t } = useI18n();
const confirm = useConfirmStore();
const toast = useToastStore();

const activeTab = ref('export');
const tabs = computed(() => [
  { value: 'export', label: t('settings.backup.tabExport'), icon: 'upload' as const },
  { value: 'import', label: t('settings.backup.tabImport'), icon: 'download' as const },
  { value: 'list', label: t('settings.backup.tabList'), icon: 'listChecks' as const },
]);

// Export state
const exportStatus = ref<'idle' | 'processing' | 'completed' | 'failed'>('idle');
const exportProgress = ref({ current: 0, total: 100, message: '' });
const exportResult = ref<any>(null);
const exportError = ref('');

// Import state
const importStatus = ref<
  'idle' | 'uploading' | 'confirm' | 'processing' | 'completed' | 'failed'
>('idle');
const importFile = ref<File | null>(null);
const importProgress = ref({ current: 0, total: 100, message: '' });
const importError = ref('');
const uploadedFilename = ref('');
const checkResult = ref<any>(null);
const importResult = ref<any>(null);
const uploader = useChunkedUpload(backupApi);
const uploadMessageOverride = ref('');
const uploadMessage = computed(
  () =>
    uploadMessageOverride.value ||
    {
      init: t('settings.backup.uploadInit'),
      chunks: t('settings.backup.uploadingChunks'),
      complete: t('settings.backup.uploadComplete'),
    }[uploader.phase.value],
);
const isAstrbotBackup = computed(() => checkResult.value?.format === 'astrbot');
const importPlan = computed(
  () => checkResult.value?.backup_summary?.import_plan || null,
);
const versionAlertKind = computed(() => {
  if (isAstrbotBackup.value) return 'is-warning';
  const status = checkResult.value?.version_status;
  if (status === 'major_diff') return 'is-error';
  if (status === 'minor_diff') return 'is-warning';
  return 'is-info';
});
const versionAlertMessage = computed(() => {
  if (isAstrbotBackup.value) return t('settings.backup.astrbotHint');
  const status = checkResult.value?.version_status;
  if (status === 'major_diff') return t('settings.backup.versionMajorDiff');
  if (status === 'minor_diff') return t('settings.backup.versionMinorDiff');
  return t('settings.backup.versionMatch');
});

// List state
const loadingList = ref(false);
const backupList = ref<any[]>([]);
const renameOpen = ref(false);
const renameOld = ref('');
const renameNew = ref('');
const renameError = ref('');
const renameLoading = ref(false);

const isProcessing = computed(
  () =>
    exportStatus.value === 'processing' ||
    importStatus.value === 'processing' ||
    importStatus.value === 'uploading',
);

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      void loadList();
    } else {
      void resetAll();
    }
  },
);
watch(activeTab, (tab) => {
  if (tab === 'list') void loadList();
});

function close() {
  if (isProcessing.value) return;
  emit('update:modelValue', false);
}

async function loadList() {
  loadingList.value = true;
  try {
    const res = await backupApi.list();
    if (res.data.status === 'ok') {
      backupList.value = res.data.data.items || [];
    } else {
      toast.error(res.data.message || t('settings.backup.loadListFailed'));
    }
  } catch (error: any) {
    toast.error(error?.response?.data?.message || t('settings.backup.loadListFailed'));
  } finally {
    loadingList.value = false;
  }
}

async function pollTask(
  taskId: string,
  onProgress: (progress: any) => void,
): Promise<any> {
  for (;;) {
    const res = await backupApi.progress(taskId);
    if (res.data.status !== 'ok') {
      throw new Error(res.data.message || 'progress failed');
    }
    const data = res.data.data;
    if (data.status === 'completed') return data.result;
    if (data.status === 'failed') throw new Error(data.error || 'task failed');
    if (data.progress) onProgress(data.progress);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function startExport() {
  exportStatus.value = 'processing';
  exportProgress.value = { current: 0, total: 100, message: '' };
  exportError.value = '';
  try {
    const res = await backupApi.create();
    if (res.data.status !== 'ok') throw new Error(res.data.message || 'request failed');
    exportResult.value = await pollTask(res.data.data.task_id, (progress) => {
      exportProgress.value = {
        current: progress.current || 0,
        total: progress.total || 100,
        message: progress.message || '',
      };
    });
    exportStatus.value = 'completed';
    void loadList();
  } catch (error: any) {
    exportStatus.value = 'failed';
    exportError.value = error?.response?.data?.message || error?.message || '';
  }
}

function resetExport() {
  exportStatus.value = 'idle';
  exportProgress.value = { current: 0, total: 100, message: '' };
  exportResult.value = null;
  exportError.value = '';
}

function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  importFile.value = input.files?.[0] ?? null;
}

async function uploadAndCheck(resume = false) {
  if (!resume && !importFile.value) return;
  importStatus.value = 'uploading';
  importError.value = '';
  uploadMessageOverride.value = '';
  const result = resume
    ? await uploader.resume()
    : await uploader.start(importFile.value!);
  if (!result) {
    if (uploader.status.value === 'error') {
      importStatus.value = 'failed';
      importError.value = uploader.errorMessage.value;
    }
    return;
  }
  uploadedFilename.value = result.filename;
  await checkUploaded();
}

async function checkUploaded() {
  uploadMessageOverride.value = t('settings.backup.checking');
  try {
    const res = await backupApi.check(uploadedFilename.value);
    if (res.data.status !== 'ok') throw new Error(res.data.message || 'request failed');
    checkResult.value = res.data.data;
    if (!checkResult.value.valid) {
      importStatus.value = 'failed';
      importError.value = checkResult.value.error || t('settings.backup.invalidBackup');
      return;
    }
    importStatus.value = 'confirm';
  } catch (error: any) {
    importStatus.value = 'failed';
    importError.value =
      error?.response?.data?.message || error?.message || t('settings.backup.importFailed');
  }
}

async function confirmImport() {
  if (!uploadedFilename.value) return;
  importStatus.value = 'processing';
  importProgress.value = { current: 0, total: 100, message: '' };
  try {
    const res = await backupApi.import(uploadedFilename.value, true);
    if (res.data.status !== 'ok') throw new Error(res.data.message || 'request failed');
    importResult.value = await pollTask(res.data.data.task_id, (progress) => {
      importProgress.value = {
        current: progress.current || 0,
        total: progress.total || 100,
        message: progress.message || '',
      };
    });
    importStatus.value = 'completed';
    void loadList();
  } catch (error: any) {
    importStatus.value = 'failed';
    importError.value =
      error?.response?.data?.message || error?.message || t('settings.backup.importFailed');
  }
}

async function resetImport() {
  await uploader.cancel();
  importStatus.value = 'idle';
  importFile.value = null;
  importProgress.value = { current: 0, total: 100, message: '' };
  importError.value = '';
  uploadedFilename.value = '';
  checkResult.value = null;
  importResult.value = null;
  uploadMessageOverride.value = '';
}

async function resetAll() {
  resetExport();
  await resetImport();
  activeTab.value = 'export';
}

function download(filename: string) {
  const token = getSessionToken();
  if (!token || !filename) return;
  const link = document.createElement('a');
  link.href = backupApi.downloadUrl(filename, token);
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

async function restoreFromList(filename: string) {
  uploadedFilename.value = filename;
  try {
    const res = await backupApi.check(filename);
    if (res.data.status !== 'ok') throw new Error(res.data.message || 'request failed');
    checkResult.value = res.data.data;
    if (!checkResult.value.valid) {
      toast.error(checkResult.value.error || t('settings.backup.invalidBackup'));
      return;
    }
    activeTab.value = 'import';
    importStatus.value = 'confirm';
  } catch (error: any) {
    toast.error(error?.response?.data?.message || error?.message || t('settings.backup.importFailed'));
  }
}

async function removeBackup(filename: string) {
  if (
    !(await confirm.confirm({
      title: t('settings.backup.confirmDelete'),
      danger: true,
    }))
  ) {
    return;
  }
  try {
    const res = await backupApi.delete(filename);
    if (res.data.status === 'ok') {
      await loadList();
    } else {
      toast.error(res.data.message || t('settings.backup.deleteFailed'));
    }
  } catch (error: any) {
    toast.error(error?.response?.data?.message || t('settings.backup.deleteFailed'));
  }
}

function openRename(filename: string) {
  renameOld.value = filename;
  renameNew.value = filename.replace(/\.zip$/i, '');
  renameError.value = '';
  renameOpen.value = true;
}

async function confirmRename() {
  const invalid = backupRenameError(renameNew.value);
  if (invalid) {
    renameError.value = t(`settings.backup.${invalid}`);
    return;
  }
  renameLoading.value = true;
  renameError.value = '';
  try {
    const res = await backupApi.rename(renameOld.value, {
      new_name: renameNew.value.trim(),
    });
    if (res.data.status !== 'ok') {
      renameError.value = res.data.message || t('settings.backup.renameFailed');
      return;
    }
    renameOpen.value = false;
    await loadList();
  } catch (error: any) {
    renameError.value =
      error?.response?.data?.message || t('settings.backup.renameFailed');
  } finally {
    renameLoading.value = false;
  }
}

function progressPercent(progress: { current: number; total: number }): number {
  return progress.total > 0
    ? Math.round((progress.current / progress.total) * 100)
    : 0;
}
</script>

<template>
  <Dialog
    :model-value="modelValue"
    :title="t('settings.backup.title')"
    :width="720"
    :persistent="isProcessing"
    @update:model-value="close"
  >
    <div class="set-stack">
      <Tabs v-model="activeTab" :items="tabs" />

      <template v-if="activeTab === 'export'">
        <div v-if="exportStatus === 'idle'" class="set-center">
          <Icon name="archive" :size="48" />
          <h3>{{ t('settings.backup.exportTitle') }}</h3>
          <p>{{ t('settings.backup.exportHint') }}</p>
          <div class="set-alert is-info">{{ t('settings.backup.exportIncludes') }}</div>
          <Button variant="filled" size="lg" icon="upload" @click="startExport">
            {{ t('settings.backup.exportButton') }}
          </Button>
        </div>
        <div v-else-if="exportStatus === 'processing'" class="set-center">
          <Progress variant="circular" :size="56" />
          <h3>{{ t('settings.backup.exportProcessing') }}</h3>
          <p>{{ exportProgress.message || t('settings.backup.exportWait') }}</p>
          <div class="set-progress-block">
            <Progress :value="progressPercent(exportProgress)" />
          </div>
        </div>
        <div v-else-if="exportStatus === 'completed'" class="set-center">
          <Icon name="check" :size="48" />
          <h3>{{ t('settings.backup.exportCompleted') }}</h3>
          <p class="set-mono">{{ exportResult?.filename }}</p>
          <div class="set-actions">
            <Button variant="filled" icon="download" @click="download(exportResult?.filename)">
              {{ t('settings.backup.download') }}
            </Button>
            <Button variant="text" @click="resetExport">
              {{ t('settings.backup.exportAnother') }}
            </Button>
          </div>
        </div>
        <div v-else class="set-center">
          <Icon name="alert" :size="48" />
          <h3>{{ t('settings.backup.exportFailed') }}</h3>
          <div class="set-alert is-error">{{ exportError }}</div>
          <Button variant="tonal" @click="resetExport">{{ t('common.retry') }}</Button>
        </div>
      </template>

      <template v-else-if="activeTab === 'import'">
        <div v-if="importStatus === 'idle'" class="set-stack">
          <div class="set-alert is-warning">{{ t('settings.backup.importWarning') }}</div>
          <label class="set-stack" style="gap: var(--moa-space-2)">
            <span class="set-row-title">{{ t('settings.backup.selectFile') }}</span>
            <input type="file" accept=".zip" @change="onFileChange" />
            <span v-if="importFile" class="set-muted">
              {{ importFile.name }} · {{ formatBytes(importFile.size) }}
            </span>
          </label>
          <div class="set-actions">
            <Button
              variant="filled"
              size="lg"
              icon="upload"
              :disabled="!importFile"
              @click="uploadAndCheck(false)"
            >
              {{ t('settings.backup.uploadAndCheck') }}
            </Button>
          </div>
        </div>
        <div v-else-if="importStatus === 'uploading'" class="set-center">
          <Icon name="upload" :size="48" />
          <h3>{{ t('settings.backup.uploading') }}</h3>
          <p>{{ uploadMessage || t('settings.backup.uploadWait') }}</p>
          <p>
            {{ formatBytes(uploader.uploadedBytes.value) }} /
            {{ formatBytes(uploader.totalBytes.value) }} ({{ uploader.percent.value }}%)
          </p>
          <div class="set-progress-block">
            <Progress :value="uploader.percent.value" />
          </div>
        </div>
        <div v-else-if="importStatus === 'confirm'" class="set-stack">
          <div class="set-alert" :class="versionAlertKind">
            <div class="set-row-title">
              {{
                isAstrbotBackup
                  ? t('settings.backup.astrbotTitle')
                  : t('settings.backup.contents')
              }}
            </div>
            <div>
              {{ t('settings.backup.backupVersion') }}: {{ checkResult?.backup_version }} ·
              {{ t('settings.backup.currentVersion') }}: {{ checkResult?.current_version }}
            </div>
            <div v-if="checkResult?.backup_time">
              {{ t('settings.backup.backupTime') }}:
              {{ formatDateTime(checkResult.backup_time) }}
            </div>
            <p style="margin: var(--moa-space-2) 0 0">{{ versionAlertMessage }}</p>
          </div>
          <div v-if="checkResult?.backup_summary" class="set-stack">
            <div class="set-row-title">{{ t('settings.backup.contents') }}</div>
            <div class="set-chip-row">
              <Chip v-if="checkResult.backup_summary.tables?.length" variant="assist">
                {{ checkResult.backup_summary.tables.length }} {{ t('settings.backup.tables') }}
              </Chip>
              <Chip v-if="checkResult.backup_summary.has_knowledge_bases" variant="assist">
                {{ t('settings.backup.knowledgeBases') }}
              </Chip>
              <Chip v-if="checkResult.backup_summary.has_config" variant="assist">
                {{ t('settings.backup.configFiles') }}
              </Chip>
              <Chip
                v-for="dir in checkResult.backup_summary.directories || []"
                :key="dir"
                variant="assist"
              >
                {{ dir }}
              </Chip>
            </div>
          </div>
          <div v-if="isAstrbotBackup && importPlan" class="set-stack">
            <div class="set-row-title">{{ t('settings.backup.mapped') }}</div>
            <div class="set-chip-row">
              <Chip v-for="item in importPlan.mapped" :key="item.kind" variant="assist" selected>
                {{ item.kind }} × {{ item.count }}
              </Chip>
              <span v-if="!importPlan.mapped?.length">—</span>
            </div>
            <div class="set-row-title">{{ t('settings.backup.dropped') }}</div>
            <div v-for="item in importPlan.dropped" :key="item.kind" class="set-muted">
              {{ item.kind }} × {{ item.count }}
              <template v-if="item.reason">— {{ item.reason }}</template>
            </div>
            <div v-if="!importPlan.dropped?.length" class="set-muted">—</div>
          </div>
          <div v-if="checkResult?.warnings?.length" class="set-alert is-warning">
            <div class="set-row-title">{{ t('settings.backup.warnings') }}</div>
            <div v-for="(warning, index) in checkResult.warnings" :key="index">
              {{ warning }}
            </div>
          </div>
          <div class="set-actions">
            <Button variant="text" @click="resetImport">
              {{ t('settings.backup.cancelImport') }}
            </Button>
            <Button
              v-if="checkResult?.can_import"
              variant="danger"
              icon="alert"
              @click="confirmImport"
            >
              {{ t('settings.backup.confirmImport') }}
            </Button>
          </div>
        </div>
        <div v-else-if="importStatus === 'processing'" class="set-center">
          <Progress variant="circular" :size="56" />
          <h3>{{ t('settings.backup.importProcessing') }}</h3>
          <p>{{ importProgress.message || t('settings.backup.importWait') }}</p>
          <div class="set-progress-block">
            <Progress :value="progressPercent(importProgress)" />
          </div>
        </div>
        <div v-else-if="importStatus === 'completed'" class="set-center">
          <Icon name="check" :size="48" />
          <h3>{{ t('settings.backup.importCompleted') }}</h3>
          <div class="set-alert is-info" style="text-align: left">
            <div>{{ t('settings.backup.restartRequired') }}</div>
            <template v-if="importResult?.format === 'astrbot'">
              <div>
                {{
                  t('settings.backup.astrbotImported', {
                    count: importResult.restored_files ?? 0,
                  })
                }}
              </div>
              <div v-for="(count, kind) in importResult.imported || {}" :key="kind">
                <template v-if="count">{{ kind }} × {{ count }}</template>
              </div>
              <div v-for="note in importResult.notes || []" :key="note" class="set-muted">
                {{ note }}
              </div>
            </template>
            <div v-if="restartDisabled">
              {{ t('settings.backup.restartDisabled', { env: restartEnv }) }}
            </div>
          </div>
          <div class="set-actions">
            <Button
              variant="filled"
              icon="refresh"
              :disabled="restartDisabled"
              @click="emit('restart')"
            >
              {{ t('settings.backup.restartNow') }}
            </Button>
            <Button variant="text" @click="resetImport">{{ t('common.close') }}</Button>
          </div>
        </div>
        <div v-else class="set-center">
          <Icon name="alert" :size="48" />
          <h3>{{ t('settings.backup.importFailed') }}</h3>
          <div class="set-alert is-error">{{ importError }}</div>
          <div class="set-actions">
            <Button v-if="uploader.canResume.value" variant="filled" icon="play" @click="uploadAndCheck(true)">
              {{ t('settings.backup.resumeUpload') }}
            </Button>
            <Button variant="text" @click="resetImport">{{ t('common.retry') }}</Button>
          </div>
        </div>
      </template>

      <template v-else>
        <div v-if="loadingList" class="set-center">
          <Progress variant="circular" />
        </div>
        <EmptyState
          v-else-if="backupList.length === 0"
          icon="folder"
          :title="t('settings.backup.listEmpty')"
        />
        <div v-else class="set-list">
          <div v-for="backup in backupList" :key="backup.filename" class="set-list-item">
            <Icon :name="backup.type === 'uploaded' ? 'upload' : 'archive'" :size="22" />
            <div class="set-list-main">
              <div class="set-list-title">{{ backup.filename }}</div>
              <div class="set-list-sub">
                {{ formatBytes(backup.size) }} · {{ formatDateTime(backup.created_at) }}
                <Chip variant="assist">
                  v{{ backup.mohobot_version ?? backup.astrbot_version }}
                </Chip>
                <Chip v-if="backup.type === 'uploaded'" variant="assist">
                  {{ t('settings.backup.uploaded') }}
                </Chip>
              </div>
            </div>
            <IconButton icon="refresh" :label="t('settings.backup.restore')" @click="restoreFromList(backup.filename)" />
            <IconButton icon="pencil" :label="t('settings.backup.rename')" @click="openRename(backup.filename)" />
            <IconButton icon="download" :label="t('settings.backup.download')" @click="download(backup.filename)" />
            <IconButton icon="trash" :label="t('common.delete')" @click="removeBackup(backup.filename)" />
          </div>
        </div>
        <div class="set-actions">
          <Button variant="text" icon="refresh" :loading="loadingList" @click="loadList">
            {{ t('common.refresh') }}
          </Button>
        </div>
        <p class="set-muted">{{ t('settings.backup.ftpHint') }}</p>
      </template>
    </div>
    <template #actions>
      <Button variant="text" :disabled="isProcessing" @click="close">
        {{ t('common.close') }}
      </Button>
    </template>
  </Dialog>

  <Dialog v-model="renameOpen" :title="t('settings.backup.renameTitle')" :width="450" persistent>
    <div class="set-stack">
      <TextField
        v-model="renameNew"
        :label="t('settings.backup.newName')"
        :error="renameError"
        :hint="t('settings.backup.renameHint')"
        @enter="confirmRename"
      />
    </div>
    <template #actions>
      <Button variant="text" @click="renameOpen = false">{{ t('common.cancel') }}</Button>
      <Button variant="filled" :loading="renameLoading" :disabled="!renameNew" @click="confirmRename">
        {{ t('common.confirm') }}
      </Button>
    </template>
  </Dialog>
</template>
