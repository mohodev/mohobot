<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from '@/i18n';
import { Icon, Menu, type MenuItem } from '@/ui';
import type { FolderNode } from './personaLogic.mjs';

// Recursive folder tree row: expand/collapse, select, context menu
// (open/rename/move/delete), and a drop target for dragged personas
// and folders.
const props = defineProps<{
  folder: FolderNode;
  depth: number;
  currentFolderId: string | null;
  expandedIds: string[];
  searchQuery: string;
}>();
const emit = defineEmits<{
  select: [folderId: string];
  rename: [folder: FolderNode];
  move: [folder: FolderNode];
  delete: [folder: FolderNode];
  toggle: [folderId: string];
  'set-expanded': [payload: { folderId: string; expanded: boolean }];
  dropped: [payload: { type: string; id: string; targetFolderId: string }];
}>();
const { t } = useI18n();

const dragOver = ref(false);
const children = computed(() => props.folder.children || []);
const expanded = computed(
  () => props.expandedIds.includes(props.folder.folder_id) || Boolean(props.searchQuery),
);
const menuItems = computed<MenuItem[]>(() => [
  { value: 'open', label: t('persona.folder.open'), icon: 'folder' },
  { value: 'rename', label: t('persona.folder.rename'), icon: 'pencil' },
  { value: 'move', label: t('persona.move'), icon: 'move' },
  { value: 'delete', label: t('common.delete'), icon: 'trash', danger: true, dividerBefore: true },
]);

function onMenu(value: string) {
  if (value === 'open') emit('select', props.folder.folder_id);
  else if (value === 'rename') emit('rename', props.folder);
  else if (value === 'move') emit('move', props.folder);
  else if (value === 'delete') emit('delete', props.folder);
}

function onDragOver(event: DragEvent) {
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  dragOver.value = true;
  if (children.value.length && !expanded.value) {
    emit('set-expanded', { folderId: props.folder.folder_id, expanded: true });
  }
}
function onDrop(event: DragEvent) {
  dragOver.value = false;
  try {
    const data = JSON.parse(event.dataTransfer?.getData('application/json') || '{}');
    const id = data.persona_id || data.folder_id || data.id;
    if (data.type && id && id !== props.folder.folder_id) {
      emit('dropped', { type: data.type, id, targetFolderId: props.folder.folder_id });
    }
  } catch {
    // Not a persona/folder drag payload; ignore.
  }
}
</script>

<template>
  <div class="tree-node">
    <div
      class="tree-row"
      :class="{
        'is-active': currentFolderId === folder.folder_id,
        'is-drag-over': dragOver,
      }"
      :style="{ paddingLeft: `${8 + depth * 18}px` }"
      role="button"
      tabindex="0"
      @click="emit('select', folder.folder_id)"
      @keydown.enter="emit('select', folder.folder_id)"
      @dragover="onDragOver"
      @dragleave="dragOver = false"
      @drop.prevent="onDrop"
    >
      <button
        v-if="children.length"
        type="button"
        class="tree-toggle"
        :aria-label="folder.name"
        @click.stop="emit('toggle', folder.folder_id)"
      >
        <Icon :name="expanded ? 'chevronDown' : 'chevronRight'" :size="16" />
      </button>
      <span v-else class="tree-toggle-spacer" />
      <Icon name="folder" :size="18" class="tree-folder-icon" />
      <span class="tree-name">{{ folder.name }}</span>
      <span @click.stop>
        <Menu :items="menuItems" align="end" @select="onMenu">
          <template #activator="{ toggle }">
            <button type="button" class="tree-menu-btn" :aria-label="t('persona.more')" @click="toggle">
              <Icon name="moreVertical" :size="16" />
            </button>
          </template>
        </Menu>
      </span>
    </div>
    <template v-if="expanded">
      <FolderTreeNode
        v-for="child in children"
        :key="child.folder_id"
        :folder="child"
        :depth="depth + 1"
        :current-folder-id="currentFolderId"
        :expanded-ids="expandedIds"
        :search-query="searchQuery"
        @select="emit('select', $event)"
        @rename="emit('rename', $event)"
        @move="emit('move', $event)"
        @delete="emit('delete', $event)"
        @toggle="emit('toggle', $event)"
        @set-expanded="emit('set-expanded', $event)"
        @dropped="emit('dropped', $event)"
      />
    </template>
  </div>
</template>

<style scoped>
.tree-row {
  display: flex; align-items: center; gap: var(--moa-space-1);
  min-height: var(--moa-touch-target); padding-right: var(--moa-space-1);
  border-radius: var(--moa-radius-full);
  color: var(--moa-color-on-surface-variant); cursor: pointer;
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.tree-row:hover {
  background: color-mix(in srgb, var(--moa-color-on-surface) 6%, transparent);
}
.tree-row.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  font-weight: var(--moa-weight-medium);
}
.tree-row.is-drag-over {
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
  outline: 2px dashed var(--moa-color-primary);
  outline-offset: -2px;
}
.tree-toggle, .tree-menu-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 40px; height: var(--moa-touch-target); border: 0; border-radius: var(--moa-radius-full);
  background: transparent; color: inherit; cursor: pointer; flex: none;
}
.tree-toggle-spacer { width: 40px; flex: none; }
.tree-folder-icon { flex: none; }
.tree-name {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--moa-type-body-medium);
}
</style>
