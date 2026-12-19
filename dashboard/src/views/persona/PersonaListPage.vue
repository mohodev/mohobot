<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { personaApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import {
  Alert,
  Button,
  Card,
  Chip,
  Dialog,
  EmptyState,
  Icon,
  Menu,
  Progress,
  SearchInput,
  TextField,
  type MenuItem,
} from '@/ui';
import FolderTreeNode from './FolderTreeNode.vue';
import PersonaFormDialog from './PersonaFormDialog.vue';
import PersonaQuickPreview from './PersonaQuickPreview.vue';
import {
  collectFolderAndChildrenIds,
  filterFolderTree,
  findFolderNode,
  findFolderPath,
  flattenFolders,
  nextImportedPersonaId,
  reorderAfterDrop,
  type FolderNode,
} from './personaLogic.mjs';

const { t, locale } = useI18n();
const toast = useToastStore();
const confirmStore = useConfirmStore();

type Row = Record<string, any>;

const loading = ref(false);
const loadError = ref('');
const folderTree = ref<FolderNode[]>([]);
const currentFolderId = ref<string | null>(null);
const currentFolders = ref<Row[]>([]);
const currentPersonas = ref<Row[]>([]);
const expandedIds = ref<string[]>([]);
const folderSearch = ref('');
const rootDragOver = ref(false);
const dragOverCard = ref('');

const hasFolders = computed(() => folderTree.value.length > 0);
const breadcrumb = computed(() => findFolderPath(folderTree.value, currentFolderId.value));
const currentFolderName = computed(() => {
  const path = breadcrumb.value;
  return path.length ? path[path.length - 1].name : null;
});
const filteredTree = computed(() => filterFolderTree(folderTree.value, folderSearch.value));

function displayName(persona: Row) {
  return persona.persona_id === 'default'
    ? t('persona.defaultPersona')
    : persona.persona_id;
}
function formatDate(value?: string) {
  return value ? new Date(value).toLocaleString(locale.value) : '';
}
function errorMessage(error: any, fallback: string) {
  return error?.response?.data?.message || error?.message || fallback;
}
function ensureOk(response: any, fallback: string) {
  if (response.data?.status !== 'ok') {
    throw new Error(response.data?.message || fallback);
  }
  return response.data.data;
}

/* ------------------------------------------------------------ loading */
async function loadTree() {
  const response = await personaApi.tree();
  folderTree.value = ensureOk(response, t('persona.loadError')) || [];
}
async function navigate(folderId: string | null) {
  loading.value = true;
  loadError.value = '';
  currentFolderId.value = folderId;
  try {
    const [foldersRes, personasRes] = await Promise.all([
      personaApi.folders(folderId),
      personaApi.list(folderId),
    ]);
    currentFolders.value = ensureOk(foldersRes, t('persona.loadError')) || [];
    currentPersonas.value = ensureOk(personasRes, t('persona.loadError')) || [];
  } catch (error) {
    loadError.value = errorMessage(error, t('persona.loadError'));
  } finally {
    loading.value = false;
  }
}
async function refresh() {
  await Promise.all([loadTree(), navigate(currentFolderId.value)]);
}
onMounted(async () => {
  loading.value = true;
  try {
    await Promise.all([loadTree(), navigate(null)]);
  } catch (error) {
    loadError.value = errorMessage(error, t('persona.loadError'));
    loading.value = false;
  }
});

function toggleExpanded(folderId: string) {
  const index = expandedIds.value.indexOf(folderId);
  if (index === -1) expandedIds.value.push(folderId);
  else expandedIds.value.splice(index, 1);
}
function setExpanded(payload: { folderId: string; expanded: boolean }) {
  const index = expandedIds.value.indexOf(payload.folderId);
  if (payload.expanded && index === -1) expandedIds.value.push(payload.folderId);
  if (!payload.expanded && index !== -1) expandedIds.value.splice(index, 1);
}

/* ----------------------------------------------------- persona CRUD */
const formOpen = ref(false);
const editingPersona = ref<Row | null>(null);
const previewOpen = ref(false);
const previewId = ref('');

function openCreate() {
  editingPersona.value = null;
  formOpen.value = true;
}
function openEdit(persona: Row) {
  editingPersona.value = persona;
  formOpen.value = true;
}
function openPreview(persona: Row) {
  previewId.value = persona.persona_id;
  previewOpen.value = true;
}
async function onSaved(message: string) {
  toast.success(message);
  await refresh();
}
async function deletePersona(persona: Row) {
  const ok = await confirmStore.confirm({
    title: t('common.delete'),
    message: t('persona.form.deleteConfirm', { id: persona.persona_id }),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  try {
    ensureOk(await personaApi.delete(persona.persona_id), t('persona.form.deleteFailed'));
    toast.success(t('persona.form.deleteSuccess'));
    await navigate(currentFolderId.value);
  } catch (error) {
    toast.error(errorMessage(error, t('persona.form.deleteFailed')));
  }
}

async function exportPersona(persona: Row) {
  const ok = await confirmStore.confirm({
    title: t('persona.export'),
    message: t('persona.messages.exportConfirm'),
    confirmText: t('persona.export'),
    cancelText: t('common.cancel'),
  });
  if (!ok) return;
  try {
    const data = {
      persona_id: persona.persona_id,
      system_prompt: persona.system_prompt,
      begin_dialogs: persona.begin_dialogs || [],
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `persona_${persona.persona_id}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast.success(t('persona.messages.exportSuccess'));
  } catch (error) {
    toast.error(
      t('persona.messages.exportFailed', { error: errorMessage(error, String(error)) }),
    );
  }
}

const importInput = ref<HTMLInputElement | null>(null);
function triggerImport() {
  if (importInput.value) {
    importInput.value.value = '';
    importInput.value.click();
  }
}
async function onImportFile(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    let data: Row;
    try {
      data = JSON.parse(await file.text());
    } catch {
      toast.error(t('persona.messages.importFormatError'));
      return;
    }
    if (!data.system_prompt) {
      toast.error(t('persona.messages.importMissingPrompt'));
      return;
    }
    const listRes = await personaApi.list();
    const existingIds =
      listRes.data?.status === 'ok'
        ? (listRes.data.data || []).map((p: Row) => p.persona_id)
        : [];
    const { id, renamed } = nextImportedPersonaId(existingIds, data.persona_id || '');
    ensureOk(
      await personaApi.create({
        persona_id: id,
        system_prompt: data.system_prompt,
        begin_dialogs: data.begin_dialogs || [],
        tools: null,
        skills: null,
        folder_id: currentFolderId.value,
      }),
      t('persona.messages.importFailed', { error: '' }),
    );
    await navigate(currentFolderId.value);
    toast.success(
      renamed
        ? t('persona.messages.importRenamed', { id })
        : t('persona.messages.importSuccess'),
    );
  } catch (error) {
    toast.error(
      t('persona.messages.importFailed', { error: errorMessage(error, String(error)) }),
    );
  }
}

/* ------------------------------------------------------ folder CRUD */
const folderDialogOpen = ref(false);
const folderForm = ref({ name: '', description: '' });
const folderSaving = ref(false);
async function createFolder() {
  if (!folderForm.value.name.trim()) return;
  folderSaving.value = true;
  try {
    ensureOk(
      await personaApi.createFolder({
        name: folderForm.value.name.trim(),
        description: folderForm.value.description.trim() || undefined,
        parent_id: currentFolderId.value,
      }),
      t('persona.folder.createFailed'),
    );
    toast.success(t('persona.folder.createSuccess'));
    folderDialogOpen.value = false;
    folderForm.value = { name: '', description: '' };
    await refresh();
  } catch (error) {
    toast.error(errorMessage(error, t('persona.folder.createFailed')));
  } finally {
    folderSaving.value = false;
  }
}

const renameOpen = ref(false);
const renameTarget = ref<Row | null>(null);
const renameName = ref('');
const renameSaving = ref(false);
function openRename(folder: Row) {
  renameTarget.value = folder;
  renameName.value = folder.name;
  renameOpen.value = true;
}
async function submitRename() {
  if (!renameTarget.value || !renameName.value.trim()) return;
  renameSaving.value = true;
  try {
    ensureOk(
      await personaApi.updateFolder(renameTarget.value.folder_id, {
        folder_id: renameTarget.value.folder_id,
        name: renameName.value.trim(),
      }),
      t('persona.folder.renameFailed'),
    );
    toast.success(t('persona.folder.renameSuccess'));
    renameOpen.value = false;
    await refresh();
  } catch (error) {
    toast.error(errorMessage(error, t('persona.folder.renameFailed')));
  } finally {
    renameSaving.value = false;
  }
}

async function deleteFolder(folder: Row) {
  const ok = await confirmStore.confirm({
    title: t('persona.folder.deleteTitle'),
    message: `${t('persona.folder.deleteConfirm', { name: folder.name })} ${t('persona.folder.deleteWarning')}`,
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  try {
    const node = findFolderNode(folderTree.value, folder.folder_id);
    const deletingCurrent =
      currentFolderId.value === folder.folder_id ||
      breadcrumb.value.some((item) => item.folder_id === folder.folder_id);
    ensureOk(
      await personaApi.deleteFolder(folder.folder_id),
      t('persona.folder.deleteFailed'),
    );
    toast.success(t('persona.folder.deleteSuccess'));
    await loadTree();
    await navigate(deletingCurrent ? (node?.parent_id ?? null) : currentFolderId.value);
  } catch (error) {
    toast.error(errorMessage(error, t('persona.folder.deleteFailed')));
  }
}

/* ------------------------------------------------------------ moving */
const moveOpen = ref(false);
const moveType = ref<'persona' | 'folder'>('persona');
const moveItem = ref<Row | null>(null);
const moveTargetId = ref<string | null>(null);
const moveSaving = ref(false);

const moveDisabledIds = computed(() =>
  moveType.value === 'folder' && moveItem.value
    ? collectFolderAndChildrenIds(folderTree.value, moveItem.value.folder_id)
    : [],
);
const moveRows = computed(() => flattenFolders(folderTree.value));

function openMove(type: 'persona' | 'folder', item: Row) {
  moveType.value = type;
  moveItem.value = item;
  moveTargetId.value =
    type === 'persona' ? (item.folder_id ?? null) : (item.parent_id ?? null);
  moveOpen.value = true;
}

async function movePersonaTo(personaId: string, targetFolderId: string | null) {
  ensureOk(await personaApi.move(personaId, targetFolderId), t('persona.messages.moveFailed'));
}
async function moveFolderTo(folderId: string, targetParentId: string | null) {
  ensureOk(
    await personaApi.updateFolder(folderId, { parent_id: targetParentId }),
    t('persona.moveDialog.failed'),
  );
}

async function submitMove() {
  if (!moveItem.value) return;
  moveSaving.value = true;
  try {
    if (moveType.value === 'persona') {
      await movePersonaTo(moveItem.value.persona_id, moveTargetId.value);
    } else {
      await moveFolderTo(moveItem.value.folder_id, moveTargetId.value);
    }
    toast.success(t('persona.moveDialog.success'));
    moveOpen.value = false;
    await refresh();
  } catch (error) {
    toast.error(errorMessage(error, t('persona.moveDialog.failed')));
  } finally {
    moveSaving.value = false;
  }
}

async function onDropped(payload: { type: string; id: string; targetFolderId: string | null }) {
  try {
    if (payload.type === 'persona') {
      await movePersonaTo(payload.id, payload.targetFolderId);
      toast.success(t('persona.messages.moveSuccess'));
      await loadTree();
      await navigate(payload.targetFolderId);
    } else if (payload.type === 'folder') {
      if (
        payload.targetFolderId &&
        collectFolderAndChildrenIds(folderTree.value, payload.id).includes(
          payload.targetFolderId,
        )
      ) {
        return;
      }
      await moveFolderTo(payload.id, payload.targetFolderId);
      toast.success(t('persona.moveDialog.success'));
      await refresh();
    }
  } catch (error) {
    toast.error(errorMessage(error, t('persona.messages.moveFailed')));
  }
}

/* ------------------------------------------------- drag + reorder */
function dragPayload(event: DragEvent, type: 'persona' | 'folder', id: string) {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData(
    'application/json',
    JSON.stringify(
      type === 'persona' ? { type, persona_id: id } : { type, folder_id: id },
    ),
  );
}
function readPayload(event: DragEvent): { type: string; id: string } | null {
  try {
    const data = JSON.parse(event.dataTransfer?.getData('application/json') || '{}');
    const id = data.persona_id || data.folder_id || data.id;
    return data.type && id ? { type: data.type, id } : null;
  } catch {
    return null;
  }
}

async function onCardDrop(event: DragEvent, targetType: 'persona' | 'folder', target: Row) {
  dragOverCard.value = '';
  const payload = readPayload(event);
  if (!payload) return;
  const targetId = targetType === 'persona' ? target.persona_id : target.folder_id;
  if (payload.id === targetId) return;
  // Dropping a persona onto a folder card moves it into that folder;
  // dropping onto a same-kind card reorders within the current folder.
  if (payload.type === 'persona' && targetType === 'folder') {
    await onDropped({ type: 'persona', id: payload.id, targetFolderId: targetId });
    return;
  }
  if (payload.type !== targetType) return;
  const items = [
    ...currentFolders.value.map((f) => ({ id: f.folder_id, type: 'folder' as const })),
    ...currentPersonas.value.map((p) => ({ id: p.persona_id, type: 'persona' as const })),
  ];
  const reordered = reorderAfterDrop(items, payload.id, targetId);
  if (!reordered) return;
  try {
    ensureOk(await personaApi.reorder(reordered), t('persona.messages.reorderFailed'));
    toast.success(t('persona.messages.reorderSuccess'));
    await navigate(currentFolderId.value);
  } catch (error) {
    toast.error(errorMessage(error, t('persona.messages.reorderFailed')));
  }
}

function personaMenuItems(persona: Row): MenuItem[] {
  const items: MenuItem[] = [
    { value: 'preview', label: t('persona.preview'), icon: 'eye' },
    { value: 'edit', label: t('persona.edit'), icon: 'pencil' },
    { value: 'move', label: t('persona.move'), icon: 'move' },
    { value: 'export', label: t('persona.export'), icon: 'download' },
  ];
  if (persona.persona_id !== 'default') {
    items.push({
      value: 'delete',
      label: t('common.delete'),
      icon: 'trash',
      danger: true,
      dividerBefore: true,
    });
  }
  return items;
}
function onPersonaMenu(persona: Row, value: string) {
  if (value === 'preview') openPreview(persona);
  else if (value === 'edit') openEdit(persona);
  else if (value === 'move') openMove('persona', persona);
  else if (value === 'export') void exportPersona(persona);
  else if (value === 'delete') void deletePersona(persona);
}
function folderMenuItems(): MenuItem[] {
  return [
    { value: 'open', label: t('persona.folder.open'), icon: 'folder' },
    { value: 'rename', label: t('persona.folder.rename'), icon: 'pencil' },
    { value: 'move', label: t('persona.move'), icon: 'move' },
    { value: 'delete', label: t('common.delete'), icon: 'trash', danger: true, dividerBefore: true },
  ];
}
function onFolderMenu(folder: Row, value: string) {
  if (value === 'open') void navigate(folder.folder_id);
  else if (value === 'rename') openRename(folder);
  else if (value === 'move') openMove('folder', folder);
  else if (value === 'delete') void deleteFolder(folder);
}
const createMenuItems = computed<MenuItem[]>(() => [
  { value: 'import', label: t('persona.import'), icon: 'upload' },
  { value: 'folder', label: t('persona.folderCreate'), icon: 'folder' },
]);
function onCreateMenu(value: string) {
  if (value === 'import') triggerImport();
  else if (value === 'folder') folderDialogOpen.value = true;
}
function onRootDrop(event: DragEvent) {
  rootDragOver.value = false;
  const payload = readPayload(event);
  if (payload) void onDropped({ ...payload, targetFolderId: null });
}
function onPreviewEdit() {
  previewOpen.value = false;
  const persona = currentPersonas.value.find((p) => p.persona_id === previewId.value);
  if (persona) openEdit(persona);
}
</script>

<template>
  <div class="persona-manager">
    <header class="manager-head">
      <div>
        <h1 class="manager-title">{{ t('persona.title') }}</h1>
        <p class="manager-subtitle">{{ t('persona.subtitle') }}</p>
      </div>
      <div class="manager-actions">
        <Button icon="plus" @click="openCreate">{{ t('persona.create') }}</Button>
        <Menu :items="createMenuItems" align="end" @select="onCreateMenu">
          <template #activator="{ toggle }">
            <Button variant="tonal" icon="chevronDown" @click="toggle">
              {{ t('persona.more') }}
            </Button>
          </template>
        </Menu>
        <input
          ref="importInput"
          type="file"
          accept=".json"
          hidden
          @change="onImportFile"
        />
      </div>
    </header>

    <Alert v-if="loadError" kind="error" class="manager-error">
      {{ loadError }}
      <template #actions>
        <Button variant="text" size="sm" @click="refresh">{{ t('common.retry') }}</Button>
      </template>
    </Alert>

    <div class="manager-layout">
      <aside v-if="hasFolders" class="manager-sidebar">
        <div class="sidebar-head">
          <span>{{ t('persona.folders') }}</span>
          <Button variant="text" size="sm" icon="plus" @click="folderDialogOpen = true">
            {{ t('persona.folderCreate') }}
          </Button>
        </div>
        <SearchInput v-model="folderSearch" :placeholder="t('persona.searchFolder')" />
        <nav class="folder-tree">
          <div
            class="tree-root"
            :class="{ 'is-active': currentFolderId === null, 'is-drag-over': rootDragOver }"
            role="button"
            tabindex="0"
            @click="navigate(null)"
            @keydown.enter="navigate(null)"
            @dragover.prevent="rootDragOver = true"
            @dragleave="rootDragOver = false"
            @drop.prevent="onRootDrop"
          >
            <Icon name="home" :size="18" />
            <span>{{ t('persona.root') }}</span>
          </div>
          <FolderTreeNode
            v-for="folder in filteredTree"
            :key="folder.folder_id"
            :folder="folder"
            :depth="0"
            :current-folder-id="currentFolderId"
            :expanded-ids="expandedIds"
            :search-query="folderSearch"
            @select="navigate"
            @rename="openRename"
            @move="openMove('folder', $event)"
            @delete="deleteFolder"
            @toggle="toggleExpanded"
            @set-expanded="setExpanded"
            @dropped="onDropped"
          />
          <p v-if="filteredTree.length === 0" class="tree-empty">
            {{ t('persona.noFolders') }}
          </p>
        </nav>
      </aside>

      <main class="manager-main">
        <nav v-if="hasFolders" class="breadcrumb" :aria-label="t('persona.folders')">
          <button type="button" @click="navigate(null)">{{ t('persona.root') }}</button>
          <template v-for="folder in breadcrumb" :key="folder.folder_id">
            <Icon name="chevronRight" :size="16" />
            <button type="button" @click="navigate(folder.folder_id)">
              {{ folder.name }}
            </button>
          </template>
        </nav>

        <div v-if="loading" class="manager-loading">
          <Progress variant="circular" :size="40" />
        </div>
        <template v-else>
          <section v-if="currentFolders.length" class="manager-section">
            <h2 class="section-head">
              {{ t('persona.folders') }} <span>{{ currentFolders.length }}</span>
            </h2>
            <div class="card-grid">
              <Card
                v-for="folder in currentFolders"
                :key="folder.folder_id"
                variant="outlined"
                class="folder-card"
                :class="{ 'is-drag-over': dragOverCard === folder.folder_id }"
                draggable="true"
                @click="navigate(folder.folder_id)"
                @dragstart="dragPayload($event, 'folder', folder.folder_id)"
                @dragover.prevent="dragOverCard = folder.folder_id"
                @dragleave="dragOverCard = ''"
                @drop.prevent="onCardDrop($event, 'folder', folder)"
              >
                <div class="card-row">
                  <Icon name="folder" :size="28" class="folder-icon" />
                  <div class="card-text">
                    <span class="card-name">{{ folder.name }}</span>
                    <small v-if="folder.description">{{ folder.description }}</small>
                  </div>
                  <span @click.stop>
                    <Menu :items="folderMenuItems()" align="end" @select="onFolderMenu(folder, $event)">
                      <template #activator="{ toggle }">
                        <button type="button" class="card-menu-btn" :aria-label="t('persona.more')" @click="toggle">
                          <Icon name="moreVertical" :size="18" />
                        </button>
                      </template>
                    </Menu>
                  </span>
                </div>
              </Card>
            </div>
          </section>

          <section v-if="currentPersonas.length" class="manager-section">
            <h2 v-if="currentFolders.length" class="section-head">
              {{ t('persona.personas') }} <span>{{ currentPersonas.length }}</span>
            </h2>
            <div class="card-grid">
              <Card
                v-for="persona in currentPersonas"
                :key="persona.persona_id"
                variant="outlined"
                class="persona-card"
                :class="{ 'is-drag-over': dragOverCard === persona.persona_id }"
                draggable="true"
                @click="openPreview(persona)"
                @dragstart="dragPayload($event, 'persona', persona.persona_id)"
                @dragover.prevent="dragOverCard = persona.persona_id"
                @dragleave="dragOverCard = ''"
                @drop.prevent="onCardDrop($event, 'persona', persona)"
              >
                <div class="card-row">
                  <Icon name="grip" :size="18" class="grip-icon" />
                  <div class="card-text">
                    <span class="card-name">{{ displayName(persona) }}</span>
                    <p class="persona-prompt">{{ persona.system_prompt }}</p>
                  </div>
                  <span @click.stop>
                    <Menu
                      :items="personaMenuItems(persona)"
                      align="end"
                      @select="onPersonaMenu(persona, $event)"
                    >
                      <template #activator="{ toggle }">
                        <button type="button" class="card-menu-btn" :aria-label="t('persona.more')" @click="toggle">
                          <Icon name="moreVertical" :size="18" />
                        </button>
                      </template>
                    </Menu>
                  </span>
                </div>
                <div class="persona-meta">
                  <Chip v-if="persona.begin_dialogs?.length" icon="message">
                    {{ t('persona.presetDialogsCount', { count: persona.begin_dialogs.length / 2 }) }}
                  </Chip>
                  <Chip v-if="persona.tools === null" icon="wrench">{{ t('persona.allTools') }}</Chip>
                  <Chip v-else-if="persona.tools?.length" icon="wrench">
                    {{ t('persona.toolsCount', { count: persona.tools.length }) }}
                  </Chip>
                  <Chip v-if="persona.skills === null" icon="zap">{{ t('persona.allSkills') }}</Chip>
                  <Chip v-else-if="persona.skills?.length" icon="zap">
                    {{ t('persona.skillsCount', { count: persona.skills.length }) }}
                  </Chip>
                </div>
                <p class="persona-created">
                  {{ t('persona.createdAt') }}: {{ formatDate(persona.created_at) }}
                </p>
              </Card>
            </div>
          </section>

          <Card
            v-if="currentFolders.length === 0 && currentPersonas.length === 0"
            variant="filled"
            padding="lg"
          >
            <EmptyState icon="folder" :title="t('persona.empty')" :description="t('persona.emptyHint')">
              <Button icon="plus" @click="openCreate">{{ t('persona.create') }}</Button>
              <Button variant="outlined" icon="folder" @click="folderDialogOpen = true">
                {{ t('persona.folderCreate') }}
              </Button>
            </EmptyState>
          </Card>
        </template>
      </main>
    </div>

    <PersonaFormDialog
      v-model="formOpen"
      :editing-persona="editingPersona"
      :current-folder-id="currentFolderId"
      :current-folder-name="currentFolderName"
      @saved="onSaved"
      @deleted="onSaved"
      @error="toast.error($event)"
    />
    <PersonaQuickPreview
      v-model="previewOpen"
      :persona-id="previewId"
      editable
      @edit="onPreviewEdit"
      @saved="navigate(currentFolderId)"
    />

    <Dialog v-model="folderDialogOpen" :title="t('persona.folder.createTitle')" :width="440">
      <div class="dialog-form">
        <TextField
          v-model="folderForm.name"
          :label="t('persona.folder.name')"
          :error="folderForm.name ? '' : t('persona.folder.nameRequired')"
          required
          @enter="createFolder"
        />
        <TextField
          v-model="folderForm.description"
          :label="t('persona.folder.description')"
          multiline
          :rows="2"
        />
      </div>
      <template #actions>
        <Button variant="text" @click="folderDialogOpen = false">{{ t('common.cancel') }}</Button>
        <Button :loading="folderSaving" :disabled="!folderForm.name.trim()" @click="createFolder">
          {{ t('persona.folderCreate') }}
        </Button>
      </template>
    </Dialog>

    <Dialog v-model="renameOpen" :title="t('persona.folder.renameTitle')" :width="400">
      <TextField
        v-model="renameName"
        :label="t('persona.folder.name')"
        :error="renameName ? '' : t('persona.folder.nameRequired')"
        required
        @enter="submitRename"
      />
      <template #actions>
        <Button variant="text" @click="renameOpen = false">{{ t('common.cancel') }}</Button>
        <Button :loading="renameSaving" :disabled="!renameName.trim()" @click="submitRename">
          {{ t('common.save') }}
        </Button>
      </template>
    </Dialog>

    <Dialog v-model="moveOpen" :title="t('persona.moveDialog.title')" :width="500" persistent>
      <p class="move-desc">
        {{
          t('persona.moveDialog.description', {
            name:
              moveType === 'persona'
                ? moveItem?.persona_id || ''
                : moveItem?.name || '',
          })
        }}
      </p>
      <div class="move-tree">
        <button
          type="button"
          class="move-row"
          :class="{ 'is-active': moveTargetId === null }"
          @click="moveTargetId = null"
        >
          <Icon name="home" :size="18" />{{ t('persona.root') }}
        </button>
        <button
          v-for="{ folder, depth } in moveRows"
          :key="folder.folder_id"
          type="button"
          class="move-row"
          :class="{ 'is-active': moveTargetId === folder.folder_id }"
          :disabled="moveDisabledIds.includes(folder.folder_id)"
          :style="{ paddingLeft: `${16 + depth * 20}px` }"
          @click="moveTargetId = folder.folder_id"
        >
          <Icon name="folder" :size="18" />{{ folder.name }}
        </button>
      </div>
      <template #actions>
        <Button variant="text" @click="moveOpen = false">{{ t('common.cancel') }}</Button>
        <Button :loading="moveSaving" @click="submitMove">
          {{ t('persona.moveDialog.submit') }}
        </Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.manager-head {
  display: flex; align-items: flex-start; justify-content: space-between;
  gap: var(--moa-space-4); flex-wrap: wrap; margin-bottom: var(--moa-space-5);
}
.manager-title {
  margin: 0 0 var(--moa-space-1);
  font-size: var(--moa-page-title-size);
  line-height: var(--moa-page-title-line);
  font-weight: var(--moa-weight-semibold); color: var(--moa-color-on-surface);
}
.manager-subtitle { margin: 0; color: var(--moa-color-on-surface-variant); }
.manager-actions { display: flex; gap: var(--moa-space-2); flex-wrap: wrap; }
.manager-error { margin-bottom: var(--moa-space-4); }
.manager-layout { display: flex; gap: var(--moa-space-6); align-items: flex-start; }
.manager-sidebar {
  width: 248px; flex: none; display: flex; flex-direction: column;
  gap: var(--moa-space-3); position: sticky; top: var(--moa-space-4);
}
.sidebar-head {
  display: flex; align-items: center; justify-content: space-between;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-large); font-weight: var(--moa-weight-medium);
}
.folder-tree { display: flex; flex-direction: column; gap: 2px; max-height: 60vh; overflow-y: auto; }
.tree-root {
  display: flex; align-items: center; gap: var(--moa-space-2);
  min-height: var(--moa-touch-target); padding: 0 var(--moa-space-3);
  border-radius: var(--moa-radius-full);
  color: var(--moa-color-on-surface-variant); cursor: pointer;
}
.tree-root:hover { background: color-mix(in srgb, var(--moa-color-on-surface) 6%, transparent); }
.tree-root.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  font-weight: var(--moa-weight-medium);
}
.tree-root.is-drag-over {
  background: var(--moa-color-primary-container);
  outline: 2px dashed var(--moa-color-primary); outline-offset: -2px;
}
.tree-empty { color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small); }
.manager-main { flex: 1; min-width: 0; }
.breadcrumb {
  display: flex; align-items: center; flex-wrap: wrap; gap: var(--moa-space-1);
  margin-bottom: var(--moa-space-4); color: var(--moa-color-on-surface-variant);
}
.breadcrumb button {
  border: 0; background: transparent;
  min-height: var(--moa-touch-target);
  padding: var(--moa-space-3) var(--moa-space-2);
  font: inherit; color: inherit; cursor: pointer; border-radius: var(--moa-radius-sm);
}
.breadcrumb button:hover { color: var(--moa-color-primary); }
.manager-loading { display: flex; justify-content: center; padding: var(--moa-space-8); }
.manager-section { margin-bottom: var(--moa-space-6); }
.section-head {
  display: flex; align-items: center; gap: var(--moa-space-2);
  margin: 0 0 var(--moa-space-3);
  font-size: var(--moa-type-title-medium); color: var(--moa-color-on-surface);
}
.section-head span { color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small); }
.card-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--moa-space-3); }
.folder-card, .persona-card { cursor: grab; }
.folder-card.is-drag-over, .persona-card.is-drag-over {
  outline: 2px dashed var(--moa-color-primary); outline-offset: -2px;
  background: var(--moa-color-primary-container);
}
.card-row { display: flex; align-items: flex-start; gap: var(--moa-space-3); }
.folder-icon { color: var(--moa-color-primary); flex: none; }
.grip-icon { color: var(--moa-color-on-surface-variant); flex: none; margin-top: 2px; }
.card-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.card-name {
  font-weight: var(--moa-weight-semibold); color: var(--moa-color-on-surface);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.card-text small { color: var(--moa-color-on-surface-variant); }
.card-menu-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: var(--moa-touch-target); height: var(--moa-touch-target); border: 0; border-radius: var(--moa-radius-full); flex: none;
  background: transparent; color: var(--moa-color-on-surface-variant); cursor: pointer;
}
.card-menu-btn:hover { background: color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent); }
.persona-prompt {
  margin: 0; color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium); line-height: var(--moa-type-body-medium-line);
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
}
.persona-meta { display: flex; flex-wrap: wrap; gap: var(--moa-space-1); margin-top: var(--moa-space-3); }
.persona-created {
  margin: var(--moa-space-2) 0 0;
  color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small);
}
.dialog-form { display: flex; flex-direction: column; gap: var(--moa-space-4); }
.move-desc { color: var(--moa-color-on-surface-variant); }
.move-tree {
  max-height: 400px; overflow-y: auto;
  border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-md); padding: var(--moa-space-2);
  display: flex; flex-direction: column; gap: 2px;
}
.move-row {
  display: flex; align-items: center; gap: var(--moa-space-2);
  min-height: var(--moa-touch-target); padding: 0 var(--moa-space-4);
  border: 0; border-radius: var(--moa-radius-full); background: transparent;
  color: var(--moa-color-on-surface); font: inherit; text-align: start; cursor: pointer;
}
.move-row:hover:not(:disabled) {
  background: color-mix(in srgb, var(--moa-color-on-surface) 6%, transparent);
}
.move-row.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  font-weight: var(--moa-weight-medium);
}
.move-row:disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
@media (max-width: 900px) {
  .manager-layout { flex-direction: column; }
  .manager-sidebar { width: 100%; position: static; }
  .folder-tree { max-height: 240px; }
}
@media (max-width: 599px) {
  /* compact 单列；medium 起双列卡片 */
  .card-grid { grid-template-columns: minmax(0, 1fr); }
  .manager-actions { width: 100%; }
  .manager-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
  .folder-tree { max-height: 200px; }
}
</style>
