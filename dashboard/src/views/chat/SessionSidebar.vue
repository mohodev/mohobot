<script setup lang="ts">
// Conversation navigation: search, projects (expandable, with their
// sessions), flat session list with paging, multi-select batch delete,
// per-session rename/delete/move-to-project menus.
import { computed, ref } from 'vue';
import {
  Button,
  Checkbox,
  Icon,
  IconButton,
  Menu,
  Progress,
  Skeleton,
  SearchInput,
  type MenuItem,
  entityIcon,
} from '@/ui';
import { useI18n } from '@/i18n';
import type { ChatProject, ChatSession } from './types';

const props = defineProps<{
  sessions: ChatSession[];
  projects: ChatProject[];
  projectSessions: Record<string, ChatSession[]>;
  expandedProjects: string[];
  currentSessionId: string;
  selectedProjectId: string | null;
  loading: boolean;
  loadError: boolean;
  hasMore: boolean;
  runningSessionIds: string[];
}>();

const emit = defineEmits<{
  newChat: [];
  selectSession: [sessionId: string];
  selectProject: [projectId: string];
  toggleProject: [projectId: string, expanded: boolean];
  createProject: [];
  editProject: [project: ChatProject];
  deleteProject: [project: ChatProject];
  renameSession: [session: ChatSession];
  deleteSession: [session: ChatSession];
  moveSession: [session: ChatSession, projectId: string | null];
  loadMore: [];
  retry: [];
  batchDelete: [sessionIds: string[]];
}>();

const { t } = useI18n();
const search = ref('');
const selectMode = ref(false);
const checked = ref<string[]>([]);

function matches(session: ChatSession): boolean {
  const query = search.value.trim().toLowerCase();
  if (!query) return true;
  return (session.display_name || '').toLowerCase().includes(query);
}

const visibleSessions = computed(() => props.sessions.filter(matches));
const visibleProjects = computed(() => {
  const query = search.value.trim().toLowerCase();
  if (!query) return props.projects;
  return props.projects.filter(
    (project) =>
      project.title.toLowerCase().includes(query) ||
      (props.projectSessions[project.project_id] || []).some(matches),
  );
});

function sessionMenuItems(session: ChatSession, inProject: boolean): MenuItem[] {
  const items: MenuItem[] = [
    { value: 'rename', label: t('chat.rename'), icon: 'pencil' },
  ];
  for (const project of props.projects) {
    items.push({
      value: `move:${project.project_id}`,
      label: `${t('chat.moveToProject')} · ${project.title}`,
      icon: entityIcon(project.emoji, 'folder'),
    });
  }
  if (inProject) {
    items.push({ value: 'move:', label: t('chat.removeFromProject'), icon: 'x' });
  }
  items.push({
    value: 'delete',
    label: t('chat.deleteSession'),
    icon: 'trash',
    danger: true,
    dividerBefore: true,
  });
  return items;
}

function onSessionMenu(session: ChatSession, value: string): void {
  if (value === 'rename') emit('renameSession', session);
  else if (value === 'delete') emit('deleteSession', session);
  else if (value.startsWith('move:')) {
    emit('moveSession', session, value.slice(5) || null);
  }
}

function projectMenuItems(): MenuItem[] {
  return [
    { value: 'edit', label: t('chat.editProject'), icon: 'pencil' },
    {
      value: 'delete',
      label: t('chat.deleteProject'),
      icon: 'trash',
      danger: true,
      dividerBefore: true,
    },
  ];
}

function toggleChecked(sessionId: string, value: boolean): void {
  checked.value = value
    ? [...checked.value, sessionId]
    : checked.value.filter((id) => id !== sessionId);
}

function exitSelectMode(): void {
  selectMode.value = false;
  checked.value = [];
}

function sessionTime(session: ChatSession): string {
  const date = new Date(session.updated_at || session.created_at);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString([], { month: 'numeric', day: 'numeric' });
}
</script>

<template>
  <div class="session-sidebar">
    <div class="sidebar-head">
      <Button icon="plus" block @click="emit('newChat')">{{ t('chat.newChat') }}</Button>
      <SearchInput v-model="search" :placeholder="t('chat.searchSessions')" />
    </div>

    <div class="sidebar-scroll">
      <div class="section-head">
        <span>{{ t('chat.projects') }}</span>
        <IconButton icon="plus" :label="t('chat.newProject')" @click="emit('createProject')" />
      </div>
      <div v-for="project in visibleProjects" :key="project.project_id" class="project">
        <div
          class="nav-row"
          :class="{ selected: selectedProjectId === project.project_id }"
        >
          <button
            type="button"
            class="nav-row-main"
            @click="emit('selectProject', project.project_id)"
          >
            <span class="project-emoji"><Icon :name="entityIcon(project.emoji, 'folder')" :size="20" :filled="selectedProjectId === project.project_id" /></span>
            <span class="nav-row-title">{{ project.title }}</span>
          </button>
          <IconButton
            :icon="expandedProjects.includes(project.project_id) ? 'chevronUp' : 'chevronDown'"
            :label="project.title"
            @click="
              emit(
                'toggleProject',
                project.project_id,
                !expandedProjects.includes(project.project_id),
              )
            "
          />
          <Menu
            :items="projectMenuItems()"
            align="end"
            @select="
              $event === 'edit' ? emit('editProject', project) : emit('deleteProject', project)
            "
          >
            <template #activator="{ toggle }">
              <IconButton icon="moreVertical" :label="t('common.actions')" @click="toggle" />
            </template>
          </Menu>
        </div>
        <div v-if="expandedProjects.includes(project.project_id)" class="project-sessions">
          <p
            v-if="!(projectSessions[project.project_id] || []).filter(matches).length"
            class="empty-note"
          >
            {{ t('chat.projectSessionsEmpty') }}
          </p>
          <div
            v-for="session in (projectSessions[project.project_id] || []).filter(matches)"
            :key="session.session_id"
            class="nav-row session-row"
            :class="{ selected: currentSessionId === session.session_id }"
          >
            <button
              type="button"
              class="nav-row-main"
              @click="emit('selectSession', session.session_id)"
            >
              <Icon name="message" :size="16" />
              <span class="nav-row-title">
                {{ session.display_name || t('chat.untitled') }}
              </span>
              <span v-if="runningSessionIds.includes(session.session_id)" class="running-dot" />
            </button>
            <Menu
              :items="sessionMenuItems(session, true)"
              align="end"
              @select="onSessionMenu(session, $event)"
            >
              <template #activator="{ toggle }">
                <IconButton icon="moreVertical" :label="t('common.actions')" @click="toggle" />
              </template>
            </Menu>
          </div>
        </div>
      </div>

      <div class="section-head">
        <span>{{ t('chat.sessions') }}</span>
        <IconButton
          icon="listChecks"
          :label="t('chat.selectMode')"
          :active="selectMode"
          @click="selectMode ? exitSelectMode() : (selectMode = true)"
        />
      </div>

      <div v-if="selectMode" class="batch-bar">
        <span>{{ checked.length }}</span>
        <Button
          variant="danger"
          size="sm"
          :disabled="!checked.length"
          @click="emit('batchDelete', [...checked]); exitSelectMode()"
        >
          {{ t('chat.batchDelete') }}
        </Button>
        <Button variant="text" size="sm" @click="exitSelectMode">
          {{ t('common.cancel') }}
        </Button>
      </div>

      <p v-if="loadError" class="empty-note error">
        {{ t('chat.sessionsLoadFailed') }}
        <Button variant="text" size="sm" @click="emit('retry')">{{ t('common.retry') }}</Button>
      </p>
      <p v-else-if="!loading && !visibleSessions.length" class="empty-note">
        {{ t('chat.sessionsEmpty') }}
      </p>

      <div
        v-for="session in visibleSessions"
        :key="session.session_id"
        class="nav-row session-row"
        :class="{ selected: currentSessionId === session.session_id }"
      >
        <Checkbox
          v-if="selectMode"
          :model-value="checked.includes(session.session_id)"
          @update:model-value="toggleChecked(session.session_id, $event)"
        />
        <button
          type="button"
          class="nav-row-main"
          @click="emit('selectSession', session.session_id)"
        >
          <Icon name="message" :size="16" />
          <span class="nav-row-title">
            {{ session.display_name || t('chat.untitled') }}
          </span>
          <span v-if="runningSessionIds.includes(session.session_id)" class="running-dot" />
          <span class="nav-row-time">{{ sessionTime(session) }}</span>
        </button>
        <Menu
          v-if="!selectMode"
          :items="sessionMenuItems(session, false)"
          align="end"
          @select="onSessionMenu(session, $event)"
        >
          <template #activator="{ toggle }">
            <IconButton icon="moreVertical" :label="t('common.actions')" @click="toggle" />
          </template>
        </Menu>
      </div>

      <Button
        v-if="hasMore"
        variant="text"
        size="sm"
        block
        :loading="loading"
        @click="emit('loadMore')"
      >
        {{ t('chat.loadMore') }}
      </Button>
      <Skeleton v-else-if="loading && !visibleSessions.length" variant="list" :rows="5" />
      <Progress v-else-if="loading" class="sidebar-loading" />
    </div>
  </div>
</template>

<style scoped>
.session-sidebar {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}
.sidebar-head {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-3);
  padding: var(--moa-space-4);
  padding-bottom: var(--moa-space-2);
}
.sidebar-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--moa-space-3) var(--moa-space-4);
}
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--moa-space-3) var(--moa-space-2) var(--moa-space-1);
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-medium);
  color: var(--moa-color-on-surface-variant);
}
.nav-row {
  display: flex;
  align-items: center;
  gap: var(--moa-space-1);
  border-radius: var(--moa-radius-control);
  padding: 0 var(--moa-space-1) 0 var(--moa-space-2);
  min-height: var(--moa-nav-item-height);
}
.nav-row:hover {
  background: var(--moa-color-surface-container);
}
.nav-row.selected {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.nav-row-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  font-size: var(--moa-type-body-medium);
  text-align: start;
  cursor: pointer;
  min-height: var(--moa-touch-target);
  padding: var(--moa-space-2) 0;
}
.nav-row-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nav-row-time {
  flex: none;
  font-size: var(--moa-type-label-small);
  color: var(--moa-color-on-surface-variant);
}
.project-emoji {
  flex: none;
  width: 20px;
  text-align: center;
}
.project-sessions {
  margin-inline-start: var(--moa-space-4);
  border-inline-start: 1px solid var(--moa-color-outline-variant);
  padding-inline-start: var(--moa-space-1);
}
.empty-note {
  padding: var(--moa-space-2) var(--moa-space-3);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.empty-note.error {
  color: var(--moa-color-error);
}
.running-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary);
  animation: moa-pulse 1.2s infinite;
}
@keyframes moa-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.batch-bar {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  padding: var(--moa-space-2);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container);
  font-size: var(--moa-type-body-medium);
}
.sidebar-loading {
  margin: var(--moa-space-3) 0;
}
</style>
