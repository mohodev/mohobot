<script setup lang="ts">
// Project workspace file browser: lazy directory tree, text preview with
// syntax highlighting, download. Session-type workspaces need a session.
import { computed, ref, watch } from 'vue';
import { highlightCode } from './highlight';
import { Button, Icon, IconButton, Progress, SearchInput } from '@/ui';
import { useI18n } from '@/i18n';
import { chatApi } from '@/api/v1';

interface WorkspaceEntry {
  name: string;
  path: string;
  type: 'directory' | 'file';
  size: number;
  readable: boolean;
  children?: WorkspaceEntry[];
  expanded?: boolean;
  loading?: boolean;
}

const props = defineProps<{
  projectId: string;
  workspaceType?: 'session' | 'project' | 'custom';
  sessionId?: string;
}>();

const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();

const rootEntries = ref<WorkspaceEntry[]>([]);
const rootLoading = ref(false);
const treeError = ref('');
const filter = ref('');
const selectedPath = ref('');
const fileContent = ref('');
const fileError = ref('');
const fileLoading = ref(false);
const downloading = ref(false);
let treeGeneration = 0;
let fileGeneration = 0;

const needsSession = computed(
  () => (props.workspaceType || 'session') === 'session' && !props.sessionId,
);

const visibleEntries = computed(() => {
  const query = filter.value.trim().toLowerCase();
  const flattened: { entry: WorkspaceEntry; depth: number }[] = [];
  const visit = (entries: WorkspaceEntry[], depth: number) => {
    for (const entry of entries) {
      if (!query || entry.type === 'directory' || entry.name.toLowerCase().includes(query)) {
        flattened.push({ entry, depth });
      }
      if (entry.type === 'directory' && entry.expanded && entry.children) {
        visit(entry.children, depth + 1);
      }
    }
  };
  visit(rootEntries.value, 0);
  return flattened;
});

const highlighted = computed(() => {
  if (!fileContent.value || !selectedPath.value) return '';
  const name = selectedPath.value.split('/').pop()?.toLowerCase() || '';
  const language = name.includes('.') ? name.split('.').pop() || '' : '';
  return highlightCode(fileContent.value, language) || '';
});

async function loadDirectory(path: string, parent?: WorkspaceEntry): Promise<void> {
  if (!props.projectId || needsSession.value || rootLoading.value || parent?.loading) return;
  const generation = treeGeneration;
  if (parent) parent.loading = true;
  else rootLoading.value = true;
  treeError.value = '';
  try {
    const response = await chatApi.listProjectWorkspaceFiles(
      props.projectId,
      path,
      props.sessionId || undefined,
    );
    if (generation !== treeGeneration) return;
    if (response.data?.status !== 'ok') {
      throw new Error(response.data?.message || t('chat.workspaceLoadFailed'));
    }
    const entries = ((response.data?.data?.entries || []) as WorkspaceEntry[]).map(
      (entry) => ({ ...entry }),
    );
    if (parent) parent.children = entries;
    else rootEntries.value = entries;
  } catch (error) {
    if (generation !== treeGeneration) return;
    treeError.value =
      (error as { response?: { data?: { message?: string } } })?.response?.data
        ?.message ||
      (error as Error)?.message ||
      t('chat.workspaceLoadFailed');
    if (parent) parent.expanded = false;
  } finally {
    if (generation === treeGeneration) {
      if (parent) parent.loading = false;
      else rootLoading.value = false;
    }
  }
}

async function openEntry(entry: WorkspaceEntry): Promise<void> {
  if (entry.type === 'directory') {
    entry.expanded = !entry.expanded;
    if (entry.expanded && !entry.children) await loadDirectory(entry.path, entry);
    return;
  }
  selectedPath.value = entry.path;
  fileContent.value = '';
  fileError.value = '';
  const generation = ++fileGeneration;
  if (!entry.readable) {
    fileError.value = t('chat.previewUnavailable');
    return;
  }
  fileLoading.value = true;
  try {
    const response = await chatApi.getProjectWorkspaceFile(
      props.projectId,
      entry.path,
      props.sessionId || undefined,
    );
    if (generation !== fileGeneration) return;
    if (response.data?.status !== 'ok') {
      throw new Error(response.data?.message || t('chat.previewUnavailable'));
    }
    fileContent.value = response.data?.data?.content || '';
  } catch (error) {
    if (generation !== fileGeneration) return;
    fileError.value =
      (error as { response?: { data?: { message?: string } } })?.response?.data
        ?.message ||
      (error as Error)?.message ||
      t('chat.previewUnavailable');
  } finally {
    if (generation === fileGeneration) fileLoading.value = false;
  }
}

async function downloadSelected(): Promise<void> {
  if (!selectedPath.value || downloading.value) return;
  downloading.value = true;
  try {
    const response = await chatApi.downloadProjectWorkspaceFile(
      props.projectId,
      selectedPath.value,
      props.sessionId || undefined,
    );
    const url = URL.createObjectURL(response.data);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = selectedPath.value.split('/').pop() || 'download';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  } catch {
    fileError.value = t('chat.actionFailed');
  } finally {
    downloading.value = false;
  }
}

function formatSize(size: number): string {
  if (!Number.isFinite(size) || size < 1024) return `${size || 0} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 102.4) / 10} KB`;
  return `${Math.round(size / (1024 * 102.4)) / 10} MB`;
}

function refresh(): void {
  treeGeneration++;
  rootEntries.value = [];
  selectedPath.value = '';
  fileContent.value = '';
  fileError.value = '';
  void loadDirectory('');
}

watch(
  () => [props.projectId, props.sessionId, props.workspaceType] as const,
  () => refresh(),
  { immediate: true },
);
</script>

<template>
  <aside class="workspace-panel">
    <div class="panel-head">
      <span class="panel-title">{{ t('chat.workspaceFiles') }}</span>
      <IconButton icon="refresh" :label="t('common.refresh')" @click="refresh" />
      <IconButton icon="x" :label="t('chat.closePanel')" @click="emit('close')" />
    </div>
    <SearchInput v-model="filter" :placeholder="t('common.search')" class="panel-search" />

    <div class="panel-body">
      <p v-if="needsSession" class="note">{{ t('chat.workspaceEmpty') }}</p>
      <p v-else-if="treeError" class="note error">
        {{ treeError }}
        <Button variant="text" size="sm" @click="refresh">{{ t('common.retry') }}</Button>
      </p>
      <Progress v-else-if="rootLoading" />
      <p v-else-if="!visibleEntries.length" class="note">{{ t('chat.workspaceEmpty') }}</p>
      <template v-else>
        <button
          v-for="{ entry, depth } in visibleEntries"
          :key="entry.path"
          type="button"
          class="entry"
          :class="{ selected: selectedPath === entry.path }"
          :style="{ paddingInlineStart: `${12 + depth * 16}px` }"
          @click="openEntry(entry)"
        >
          <Icon
            :name="
              entry.type === 'directory'
                ? entry.expanded
                  ? 'chevronDown'
                  : 'chevronRight'
                : 'file'
            "
            :size="16"
          />
          <Icon v-if="entry.type === 'directory'" name="folder" :size="16" />
          <span class="entry-name">{{ entry.name }}</span>
          <span v-if="entry.type === 'file'" class="entry-size">
            {{ formatSize(entry.size) }}
          </span>
        </button>
      </template>
    </div>

    <div v-if="selectedPath" class="preview">
      <div class="preview-head">
        <span class="preview-path">{{ selectedPath }}</span>
        <Button
          variant="tonal"
          size="sm"
          icon="download"
          :loading="downloading"
          @click="downloadSelected"
        >
          {{ t('chat.download') }}
        </Button>
      </div>
      <Progress v-if="fileLoading" />
      <p v-else-if="fileError" class="note error">{{ fileError }}</p>
      <!-- eslint-disable-next-line vue/no-v-html -- highlight.js escaped output -->
      <pre v-else-if="highlighted" class="preview-code hljs" v-html="highlighted" />
      <pre v-else class="preview-code">{{ fileContent }}</pre>
    </div>
  </aside>
</template>

<style scoped>
.workspace-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  width: min(clamp(300px, 28vw, 420px), 92vw);
  border-inline-start: 1px solid var(--moa-color-outline-variant);
  background: var(--moa-color-surface-container-low);
}
.panel-head {
  display: flex;
  align-items: center;
  gap: var(--moa-space-1);
  padding: var(--moa-space-3) var(--moa-space-3) var(--moa-space-2);
}
.panel-title {
  flex: 1;
  font-size: var(--moa-type-title-small);
  font-weight: var(--moa-weight-medium);
}
.panel-search {
  margin: 0 var(--moa-space-3) var(--moa-space-2);
}
.panel-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--moa-space-2) var(--moa-space-3);
}
.note {
  padding: var(--moa-space-3);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
}
.note.error {
  color: var(--moa-color-error);
}
.entry {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  width: 100%;
  box-sizing: border-box;
  border: 0;
  background: none;
  color: var(--moa-color-on-surface);
  font: inherit;
  font-size: var(--moa-type-body-medium);
  text-align: start;
  min-height: var(--moa-touch-target);
  padding-top: var(--moa-space-2);
  padding-bottom: var(--moa-space-2);
  padding-inline-end: var(--moa-space-2);
  border-radius: var(--moa-radius-control);
  cursor: pointer;
}
.entry:hover {
  background: var(--moa-color-surface-container);
}
.entry.selected {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.entry-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.entry-size {
  flex: none;
  font-size: var(--moa-type-label-small);
  color: var(--moa-color-on-surface-variant);
}
.preview {
  flex: none;
  max-height: 45%;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--moa-color-outline-variant);
  padding: var(--moa-space-3);
  gap: var(--moa-space-2);
}
.preview-head {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
}
.preview-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
}
.preview-code {
  margin: 0;
  overflow: auto;
  padding: var(--moa-space-3);
  border-radius: var(--moa-radius-notification-inner);
  background: var(--moa-color-surface-container-highest);
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
  white-space: pre;
}
.preview-code :deep(.hljs-keyword) { color: var(--moa-color-primary); }
.preview-code :deep(.hljs-string) { color: var(--moa-color-tertiary); }
.preview-code :deep(.hljs-number) { color: var(--moa-color-secondary); }
.preview-code :deep(.hljs-comment) {
  color: var(--moa-color-on-surface-variant);
  font-style: italic;
}
</style>
