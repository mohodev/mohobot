<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { knowledgeApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import {
  Button,
  Dialog,
  Icon,
  IconButton,
  Pagination,
  Progress,
  SearchInput,
  Select,
  Table,
  Tabs,
  TextField,
  type TableColumn,
} from '@/ui';
import {
  KB_ACCEPT_ATTR,
  formatFileSize,
  parseImportUrls,
  uploadStageSuffix,
} from './kbLogic.mjs';

const props = defineProps<{ kbId: string; kb: Record<string, any> }>();
const emit = defineEmits<{ refresh: [] }>();

const { t, locale } = useI18n();
const router = useRouter();
const toast = useToastStore();
const confirmStore = useConfirmStore();

type Row = Record<string, any>;

const loading = ref(false);
const uploading = ref(false);
const documents = ref<Row[]>([]);
const page = ref(1);
const pageSize = ref(10);
const total = ref(0);
const searchQuery = ref('');
let requestId = 0;
let pollTimer: number | null = null;

const columns = computed<TableColumn[]>(() => [
  { key: 'doc_name', label: t('knowledge.documents.name') },
  { key: 'file_type', label: t('knowledge.documents.type') },
  { key: 'file_size', label: t('knowledge.documents.size') },
  { key: 'chunk_count', label: t('knowledge.documents.chunks') },
  { key: 'created_at', label: t('knowledge.documents.createdAt') },
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);
const pageSizeOptions = [10, 25, 50, 100].map((n) => ({
  value: String(n),
  label: String(n),
}));
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize.value)));

function formatDate(value: string) {
  if (!value) return '-';
  return new Date(value).toLocaleString(locale.value, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function loadDocuments() {
  const id = ++requestId;
  loading.value = true;
  try {
    const response = await knowledgeApi.documents(props.kbId, {
      page: page.value,
      page_size: pageSize.value,
      search: searchQuery.value.trim() || undefined,
    });
    if (id !== requestId) return;
    if (response.data.status === 'ok') {
      documents.value = response.data.data.items || [];
      total.value = response.data.data.total || 0;
    }
  } catch {
    if (id === requestId) toast.error(t('knowledge.documents.loadFailed'));
  } finally {
    if (id === requestId) loading.value = false;
  }
}

let searchTimer: number | null = null;
watch(searchQuery, () => {
  if (searchTimer) window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    page.value = 1;
    void loadDocuments();
  }, 300);
});

/* ------------------------------------------------------------ upload */
const uploadOpen = ref(false);
const uploadMode = ref('file');
const selectedFiles = ref<File[]>([]);
const isDragging = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);
const urlText = ref('');
const settings = reactive({
  chunk_size: '',
  chunk_overlap: '',
  batch_size: '32',
  tasks_limit: '3',
  max_retries: '3',
});

function initSettings() {
  settings.chunk_size = props.kb?.chunk_size ? String(props.kb.chunk_size) : '';
  settings.chunk_overlap = props.kb?.chunk_overlap ? String(props.kb.chunk_overlap) : '';
  settings.batch_size = '32';
  settings.tasks_limit = '3';
  settings.max_retries = '3';
}

function openUpload() {
  initSettings();
  uploadMode.value = 'file';
  selectedFiles.value = [];
  urlText.value = '';
  uploadOpen.value = true;
}

function addFiles(files: File[]) {
  selectedFiles.value.push(...files);
}
function onFileSelect(event: Event) {
  const target = event.target as HTMLInputElement;
  if (target.files?.length) addFiles(Array.from(target.files));
  target.value = '';
}
function onDrop(event: DragEvent) {
  isDragging.value = false;
  if (event.dataTransfer?.files.length) addFiles(Array.from(event.dataTransfer.files));
}

const uploadDisabled = computed(() => {
  if (uploading.value) return true;
  return uploadMode.value === 'file'
    ? selectedFiles.value.length === 0
    : parseImportUrls(urlText.value).length === 0;
});

function stageLabel(stage: string) {
  const suffix = uploadStageSuffix(stage);
  return t(`knowledge.upload.stage${suffix[0].toUpperCase()}${suffix.slice(1)}`);
}
function uploadPercent(doc: Row) {
  const progress = doc.uploadProgress;
  if (!progress?.total) return 0;
  return Math.round((progress.current / progress.total) * 100);
}

function stopPolling() {
  if (pollTimer) window.clearInterval(pollTimer);
  pollTimer = null;
}

function startPolling(taskId: string) {
  stopPolling();
  pollTimer = window.setInterval(async () => {
    try {
      const response = await knowledgeApi.task(taskId);
      if (response.data.status !== 'ok') {
        stopPolling();
        documents.value = documents.value.filter((d) => d.taskId !== taskId);
        return;
      }
      const data = response.data.data;
      if (data.status === 'processing' && data.progress) {
        const progress = data.progress;
        documents.value = documents.value.map((doc) => {
          if (doc.taskId !== taskId) return doc;
          const docIndex = Number(String(doc.doc_id).split('_').pop() || 0);
          if (docIndex !== (progress.file_index || 0)) return doc;
          return {
            ...doc,
            uploadProgress: {
              stage: progress.stage || 'waiting',
              current: progress.current || 0,
              total: progress.total || 100,
            },
          };
        });
      } else if (data.status === 'completed') {
        stopPolling();
        const success = data.result?.success_count || 0;
        const failed = data.result?.failed_count || 0;
        documents.value = documents.value.filter((d) => d.taskId !== taskId);
        await loadDocuments();
        emit('refresh');
        if (failed === 0) toast.success(t('knowledge.upload.uploadDone', { success }));
        else toast.warning(t('knowledge.upload.uploadDonePartial', { success, failed }));
      } else if (data.status === 'failed') {
        stopPolling();
        documents.value = documents.value.filter((d) => d.taskId !== taskId);
        toast.error(data.error || t('knowledge.upload.uploadFailed'));
      }
    } catch {
      // Transient poll failure: keep polling.
    }
  }, 500);
}

async function uploadFiles() {
  if (selectedFiles.value.length === 0) {
    toast.warning(t('knowledge.upload.fileRequired'));
    return;
  }
  uploading.value = true;
  try {
    const formData = new FormData();
    selectedFiles.value.forEach((file, index) => {
      formData.append(`file${index}`, file);
    });
    formData.append('kb_id', props.kbId);
    if (settings.chunk_size) formData.append('chunk_size', settings.chunk_size);
    if (settings.chunk_overlap) formData.append('chunk_overlap', settings.chunk_overlap);
    formData.append('batch_size', settings.batch_size || '32');
    formData.append('tasks_limit', settings.tasks_limit || '3');
    formData.append('max_retries', settings.max_retries || '3');
    const response = await knowledgeApi.uploadDocument(props.kbId, formData);
    if (response.data.status === 'ok') {
      const result = response.data.data;
      const taskId = result.task_id;
      toast.info(t('knowledge.upload.uploading', { count: result.file_count ?? selectedFiles.value.length }));
      const placeholders = selectedFiles.value.map((file, index) => ({
        doc_id: `uploading_${taskId}_${index}`,
        doc_name: file.name,
        file_type: file.name.split('.').pop() || '',
        file_size: file.size,
        chunk_count: 0,
        created_at: new Date().toISOString(),
        uploading: true,
        taskId,
        uploadProgress: { stage: 'waiting', current: 0, total: 100 },
      }));
      documents.value = [...placeholders, ...documents.value];
      uploadOpen.value = false;
      if (taskId) startPolling(taskId);
    } else {
      toast.error(response.data.message || t('knowledge.upload.uploadFailed'));
    }
  } catch {
    toast.error(t('knowledge.upload.uploadFailed'));
  } finally {
    uploading.value = false;
  }
}

async function importUrls() {
  const urls = parseImportUrls(urlText.value);
  if (urls.length === 0) {
    toast.warning(t('knowledge.upload.urlRequired'));
    return;
  }
  uploading.value = true;
  try {
    const response = await knowledgeApi.importDocumentFromUrl(props.kbId, { urls });
    if (response.data.status === 'ok') {
      const data = response.data.data;
      const success = data.success_count ?? urls.length;
      const failed = data.failed_count ?? 0;
      uploadOpen.value = false;
      await loadDocuments();
      emit('refresh');
      if (failed === 0) toast.success(t('knowledge.upload.uploadDone', { success }));
      else toast.warning(t('knowledge.upload.uploadDonePartial', { success, failed }));
    } else {
      toast.error(response.data.message || t('knowledge.upload.uploadFailed'));
    }
  } catch (error: any) {
    toast.error(
      error?.response?.data?.message || t('knowledge.upload.uploadFailed'),
    );
  } finally {
    uploading.value = false;
  }
}

function startUpload() {
  if (uploadMode.value === 'file') void uploadFiles();
  else void importUrls();
}

function viewDocument(doc: Row) {
  router.push({
    name: 'NativeDocumentDetail',
    params: { kbId: props.kbId, docId: doc.doc_id },
  });
}

async function removeDocument(doc: Row) {
  const ok = await confirmStore.confirm({
    title: t('knowledge.documents.deleteTitle'),
    message: `${t('knowledge.documents.deleteConfirm', { name: doc.doc_name || '' })} ${t('knowledge.documents.deleteWarning')}`,
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  try {
    const response = await knowledgeApi.deleteDocument(props.kbId, doc.doc_id);
    if (response.data.status === 'ok') {
      toast.success(t('knowledge.documents.deleteSuccess'));
      if (documents.value.length === 1 && page.value > 1) page.value -= 1;
      await loadDocuments();
      emit('refresh');
    } else {
      toast.error(response.data.message || t('knowledge.documents.deleteFailed'));
    }
  } catch {
    toast.error(t('knowledge.documents.deleteFailed'));
  }
}

onMounted(loadDocuments);
onUnmounted(() => {
  stopPolling();
  if (searchTimer) window.clearTimeout(searchTimer);
});
</script>

<template>
  <div class="docs-tab">
    <div class="docs-toolbar">
      <Button variant="outlined" icon="upload" @click="openUpload">
        {{ t('knowledge.documents.upload') }}
      </Button>
      <SearchInput
        v-model="searchQuery"
        :placeholder="t('knowledge.documents.searchPlaceholder')"
        class="docs-search"
      />
    </div>

    <Progress v-if="loading" />
    <Table
      :columns="columns"
      :rows="documents"
      row-key="doc_id"
      :empty-text="t('knowledge.documents.empty')"
    >
      <template #cell-doc_name="{ row }">
        <div class="doc-name">
          <Icon name="file" :size="18" />
          <div>
            <span class="doc-name-text">{{ row.doc_name }}</span>
            <div v-if="row.uploading" class="doc-progress">
              <span>
                {{ stageLabel(row.uploadProgress?.stage || 'waiting') }}
                <template v-if="row.uploadProgress?.current">
                  ({{ row.uploadProgress.current }} / {{ row.uploadProgress.total }})
                </template>
              </span>
              <Progress :value="uploadPercent(row)" />
            </div>
          </div>
        </div>
      </template>
      <template #cell-file_size="{ row }">{{ formatFileSize(row.file_size) }}</template>
      <template #cell-created_at="{ row }">{{ formatDate(row.created_at) }}</template>
      <template #cell-actions="{ row }">
        <span v-if="!row.uploading" class="doc-actions">
          <IconButton icon="eye" :label="t('common.actions')" size="sm" @click="viewDocument(row)" />
          <IconButton icon="trash" :label="t('common.delete')" size="sm" @click="removeDocument(row)" />
        </span>
      </template>
    </Table>

    <div v-if="total > 0" class="docs-pager">
      <span class="docs-showing">
        {{
          t('knowledge.documents.showing', {
            from: (page - 1) * pageSize + 1,
            to: Math.min(page * pageSize, total),
            total,
          })
        }}
      </span>
      <Select
        :model-value="String(pageSize)"
        :options="pageSizeOptions"
        class="docs-pagesize"
        @update:model-value="
          pageSize = Number($event);
          page = 1;
          loadDocuments();
        "
      />
      <Pagination v-model="page" :total-pages="totalPages" @update:model-value="loadDocuments()" />
    </div>

    <Dialog v-model="uploadOpen" :title="t('knowledge.upload.title')" :width="650" persistent>
      <Tabs
        v-model="uploadMode"
        variant="segmented"
        :items="[
          { value: 'file', label: t('knowledge.upload.fileTab'), icon: 'file' },
          { value: 'url', label: t('knowledge.upload.urlTab'), icon: 'link' },
        ]"
        class="upload-tabs"
      />
      <template v-if="uploadMode === 'file'">
        <div
          class="dropzone"
          :class="{ 'is-dragging': isDragging }"
          @drop.prevent="onDrop"
          @dragover.prevent="isDragging = true"
          @dragleave="isDragging = false"
          @click="fileInput?.click()"
        >
          <Icon name="upload" :size="40" />
          <p class="dropzone-title">{{ t('knowledge.upload.dropzone') }}</p>
          <p class="dropzone-hint">{{ t('knowledge.upload.supported') }}</p>
          <input
            ref="fileInput"
            type="file"
            multiple
            hidden
            :accept="KB_ACCEPT_ATTR"
            @change="onFileSelect"
          />
        </div>
        <div v-if="selectedFiles.length" class="selected-files">
          <div class="selected-head">
            <span>{{ t('knowledge.upload.selected', { count: selectedFiles.length }) }}</span>
            <Button variant="text" size="sm" @click="selectedFiles = []">
              {{ t('knowledge.upload.clear') }}
            </Button>
          </div>
          <div v-for="(file, index) in selectedFiles" :key="index" class="selected-file">
            <Icon name="file" :size="18" />
            <div class="selected-file-text">
              <span>{{ file.name }}</span>
              <small>{{ formatFileSize(file.size) }}</small>
            </div>
            <IconButton
              icon="x"
              :label="t('common.delete')"
              size="sm"
              @click="selectedFiles.splice(index, 1)"
            />
          </div>
        </div>
      </template>
      <TextField
        v-else
        v-model="urlText"
        :label="t('knowledge.upload.urlLabel')"
        :placeholder="t('knowledge.upload.urlPlaceholder')"
        :hint="t('knowledge.upload.urlHint')"
        multiline
        :rows="4"
      />

      <h3 class="upload-section">{{ t('knowledge.upload.chunkSettings') }}</h3>
      <div class="upload-grid">
        <TextField
          v-model="settings.chunk_size"
          :label="t('knowledge.upload.chunkSize')"
          :hint="t('knowledge.upload.chunkSizeHint')"
          :placeholder="String(props.kb?.chunk_size || 512)"
          type="number"
        />
        <TextField
          v-model="settings.chunk_overlap"
          :label="t('knowledge.upload.chunkOverlap')"
          :hint="t('knowledge.upload.chunkOverlapHint')"
          :placeholder="String(props.kb?.chunk_overlap || 50)"
          type="number"
        />
      </div>
      <h3 class="upload-section">{{ t('knowledge.upload.batchSettings') }}</h3>
      <div class="upload-grid is-3">
        <TextField
          v-model="settings.batch_size"
          :label="t('knowledge.upload.batchSize')"
          :hint="t('knowledge.upload.batchSizeHint')"
          type="number"
        />
        <TextField
          v-model="settings.tasks_limit"
          :label="t('knowledge.upload.tasksLimit')"
          :hint="t('knowledge.upload.tasksLimitHint')"
          type="number"
        />
        <TextField
          v-model="settings.max_retries"
          :label="t('knowledge.upload.maxRetries')"
          :hint="t('knowledge.upload.maxRetriesHint')"
          type="number"
        />
      </div>

      <template #actions>
        <Button variant="text" :disabled="uploading" @click="uploadOpen = false">
          {{ t('common.cancel') }}
        </Button>
        <Button :loading="uploading" :disabled="uploadDisabled" @click="startUpload">
          {{ t('knowledge.upload.submit') }}
        </Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.docs-toolbar {
  display: flex; align-items: center; justify-content: space-between;
  gap: var(--moa-space-3); margin-bottom: var(--moa-space-4); flex-wrap: wrap;
}
.docs-search { max-width: 320px; flex: 1; min-width: min(200px, 100%); }
.doc-name { display: flex; align-items: flex-start; gap: var(--moa-space-2); }
.doc-name-text { font-weight: var(--moa-weight-medium); overflow-wrap: anywhere; }
.doc-progress {
  display: flex; flex-direction: column; gap: var(--moa-space-1);
  margin-top: var(--moa-space-1); min-width: min(180px, 100%);
  font-size: var(--moa-type-body-small); color: var(--moa-color-on-surface-variant);
}
.doc-actions { display: inline-flex; gap: var(--moa-space-1); }
.docs-pager {
  display: flex; align-items: center; gap: var(--moa-space-3);
  margin-top: var(--moa-space-3); flex-wrap: wrap;
}
.docs-showing { color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small); }
.docs-pagesize { width: 96px; }
.upload-tabs { margin-bottom: var(--moa-space-4); }
.dropzone {
  display: flex; flex-direction: column; align-items: center; gap: var(--moa-space-2);
  padding: var(--moa-space-8) var(--moa-space-4); text-align: center; cursor: pointer;
  border: 2px dashed var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-card);
  background: var(--moa-color-surface-container-low);
  color: var(--moa-color-primary);
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.dropzone.is-dragging { background: var(--moa-color-secondary-container); }
.dropzone-title {
  margin: 0; color: var(--moa-color-on-surface);
  font-size: var(--moa-type-title-medium); font-weight: var(--moa-weight-medium);
}
.dropzone-hint {
  margin: 0; color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.selected-files { margin-top: var(--moa-space-4); display: flex; flex-direction: column; gap: var(--moa-space-2); }
.selected-head { display: flex; align-items: center; justify-content: space-between; }
.selected-file {
  display: flex; align-items: center; gap: var(--moa-space-3);
  padding: var(--moa-space-3); border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container);
  color: var(--moa-color-on-surface);
}
.selected-file-text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.selected-file-text span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.selected-file-text small { color: var(--moa-color-on-surface-variant); }
.upload-section {
  margin: var(--moa-space-6) 0 var(--moa-space-3);
  font-size: var(--moa-type-title-small); color: var(--moa-color-on-surface);
}
.upload-grid { display: grid; grid-template-columns: repeat(var(--moa-form-columns), minmax(0, 1fr)); gap: var(--moa-space-3); }
.upload-grid.is-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
@media (max-width: 839px) {
  .upload-grid.is-3 { grid-template-columns: repeat(var(--moa-form-columns), minmax(0, 1fr)); }
}
@media (max-width: 599px) {
  .docs-search { flex-basis: 100%; max-width: none; }
  .dropzone { padding: var(--moa-space-6) var(--moa-space-3); }
  .selected-file { flex-wrap: wrap; }
}
</style>
