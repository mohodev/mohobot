<script setup lang="ts">
// moa chat page (also the standalone ChatBox): session/project
// navigation, streaming conversation, workspace files, threads, refs.
// Visual language: SystemUI notification cards for bubbles, QS-tile
// surfaces for panels, --moa-* tokens only.
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Button,
  Chip,
  Dialog,
  EmptyState,
  Icon,
  IconButton,
  Menu,
  Progress,
  Select,
  Switch,
  TextField,
  type MenuItem,
  entityIcon,
} from '@/ui';
import { useI18n } from '@/i18n';
import { chatApi, configProfileApi, configRouteApi, providerApi } from '@/api/v1';
import { getSessionUsername } from '@/api/http';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { plainTextOf } from './chatCore.mjs';
import Composer, { type ModelOption } from './Composer.vue';
import MessageBubble from './MessageBubble.vue';
import SessionSidebar from './SessionSidebar.vue';
import ThreadPanel from './ThreadPanel.vue';
import WorkspaceFiles from './WorkspaceFiles.vue';
import { chatPreferences, readChatDraft, writeChatDraft } from './preferences';
import { useMessages } from './useMessages';
import { useUploads } from './useUploads';
import { useVoice } from './useVoice';
import type {
  ChatProject,
  ChatRecord,
  ChatSession,
  ChatThread,
  MessagePart,
  TransportMode,
} from './types';

const props = defineProps<{
  mode: 'chat' | 'chatbox';
  conversationId?: string;
}>();

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const toast = useToastStore();
const confirmStore = useConfirmStore();
const basePath = computed(() => (props.mode === 'chatbox' ? '/chatbox' : '/chat'));

// ---- sessions / projects state -------------------------------------------

const sessions = ref<ChatSession[]>([]);
const sessionsPage = ref(0);
const sessionsHasMore = ref(false);
const sessionsLoading = ref(false);
const sessionsError = ref(false);
let sessionsRequestId = 0;

const projects = ref<ChatProject[]>([]);
const projectSessions = reactive<Record<string, ChatSession[]>>({});
const selectedProjectId = ref<string | null>(null);
const expandedProjects = ref<string[]>(
  chatPreferences().global.expandedProjectIds || [],
);
const currentSessionId = ref('');
const sidebarOpen = ref(false);

// ---- chat preferences ------------------------------------------------------

const initialPrefs = chatPreferences().global;
const transportMode = ref<TransportMode>(
  initialPrefs.transportMode === 'websocket' ? 'websocket' : 'sse',
);
const enableStreaming = ref(initialPrefs.enableStreaming !== false);
const enableReasoning = ref(initialPrefs.enableReasoning !== false);
const sendShortcut = ref<'enter' | 'shift_enter'>(
  initialPrefs.sendShortcut === 'shift_enter' ? 'shift_enter' : 'enter',
);
const configId = ref(initialPrefs.configId?.trim() || 'default');
const selectedProvider = ref(initialPrefs.provider?.providerId || '');
const selectedModel = ref(initialPrefs.provider?.modelName || '');

watch(transportMode, (mode) =>
  chatPreferences((prefs) => {
    prefs.global.transportMode = mode;
  }),
);
watch(enableStreaming, (value) =>
  chatPreferences((prefs) => {
    prefs.global.enableStreaming = value;
  }),
);
watch(enableReasoning, (value) =>
  chatPreferences((prefs) => {
    prefs.global.enableReasoning = value;
  }),
);
watch(sendShortcut, (value) =>
  chatPreferences((prefs) => {
    prefs.global.sendShortcut = value;
  }),
);

// ---- messages engine ---------------------------------------------------------

const messagesEl = ref<HTMLElement>();
const stickToBottom = ref(true);
let suppressAutoScroll = false;

function scrollToBottom(resumeFollowing = false): void {
  if (resumeFollowing) stickToBottom.value = true;
  void nextTick(() => {
    const element = messagesEl.value;
    if (element) element.scrollTop = element.scrollHeight;
  });
}

const engine = useMessages({
  currentSessionId,
  onSessionsChanged: () => getSessions(),
  onStreamUpdate: (sessionId) => {
    if (sessionId === currentSessionId.value && stickToBottom.value) {
      scrollToBottom();
    }
  },
  connectionErrorText: () => t('chat.connectionError'),
  closedErrorText: () => t('chat.connectionClosed'),
});

const uploads = useUploads();
const draft = ref(readChatDraft(''));
const sending = ref(false);
const replyTarget = ref<ChatRecord | null>(null);
const composerRef = ref<InstanceType<typeof Composer>>();

let activeDraftSessionId = '';
let draftTimer: number | null = null;
watch(draft, (value) => {
  if (draftTimer !== null) window.clearTimeout(draftTimer);
  const sessionId = activeDraftSessionId;
  draftTimer = window.setTimeout(() => {
    writeChatDraft(sessionId, value);
    draftTimer = null;
  }, 300);
});
function flushDraft(): void {
  if (draftTimer !== null) {
    window.clearTimeout(draftTimer);
    draftTimer = null;
  }
  writeChatDraft(activeDraftSessionId, draft.value);
}

const voice = useVoice({
  draft,
  stagedFiles: uploads.stagedFiles,
  contextKey: () =>
    `${currentSessionId.value}:${selectedProjectId.value}:${props.mode}`,
  send: () => sendCurrentMessage(),
  onError: (kind) => {
    if (kind === 'noProvider') toast.error(t('chat.voiceNoProvider'));
    else if (kind === 'transcribeFailed') toast.error(t('chat.voiceTranscribeFailed'));
    else toast.error(t('chat.voiceFailed'));
  },
});

// ---- derived -----------------------------------------------------------------

const currentSession = computed<ChatSession | null>(
  () =>
    sessions.value.find((s) => s.session_id === currentSessionId.value) ||
    Object.values(projectSessions)
      .flat()
      .find((s) => s.session_id === currentSessionId.value) ||
    engine.sessionDetails[currentSessionId.value] ||
    null,
);
const sessionProject = computed(() =>
  currentSessionId.value
    ? engine.sessionProjects[currentSessionId.value]
    : null,
);
const selectedProject = computed(
  () =>
    projects.value.find((p) => p.project_id === selectedProjectId.value) ||
    null,
);
const activeProject = computed<ChatProject | null>(() => {
  if (selectedProject.value) return selectedProject.value;
  const projectId = sessionProject.value?.project_id;
  return projects.value.find((p) => p.project_id === projectId) || null;
});
const headerTitle = computed(
  () =>
    currentSession.value?.display_name ||
    (currentSessionId.value ? t('chat.untitled') : '') ||
    selectedProject.value?.title ||
    t('chat.newChat'),
);
const running = computed(
  () =>
    Boolean(currentSessionId.value) &&
    engine.isSessionRunning(currentSessionId.value),
);
const runningSessionIds = computed(() =>
  [...sessions.value, ...Object.values(projectSessions).flat()]
    .filter((session) => engine.isSessionRunning(session.session_id))
    .map((session) => session.session_id),
);
const activePagination = computed(() =>
  currentSessionId.value
    ? engine.paginationBySession[currentSessionId.value]
    : undefined,
);
const isEmptyChat = computed(
  () =>
    !selectedProject.value &&
    !engine.loadingMessages.value &&
    !engine.activeMessages.value.length,
);
const replyText = computed(() => {
  if (!replyTarget.value) return null;
  const text = plainTextOf(replyTarget.value);
  return text ? text.slice(0, 80) : t('chat.replyTo');
});

// ---- providers / models ---------------------------------------------------------

interface ProviderConfig {
  id: string;
  model?: string;
  enable?: boolean;
  max_context_tokens?: number;
  [key: string]: unknown;
}
const providerConfigs = ref<ProviderConfig[]>([]);
const modelMetadata = ref<Record<string, { limit?: { context?: number } }>>({});
const modelOptions = computed<ModelOption[]>(() =>
  providerConfigs.value
    .filter((provider) => provider.model)
    .map((provider) => ({
      providerId: String(provider.id),
      modelName: String(provider.model),
      label: `${provider.id} · ${provider.model}`,
    })),
);

async function loadProviders(): Promise<void> {
  try {
    const response = await providerApi.listByProviderType('chat_completion');
    if (response.data.status !== 'ok') return;
    modelMetadata.value =
      (response.data as { model_metadata?: typeof modelMetadata.value })
        .model_metadata || {};
    providerConfigs.value = (
      (response.data.data || []) as unknown as ProviderConfig[]
    ).filter((provider) => provider.enable !== false);
  } catch (error) {
    console.error('Failed to load chat providers:', error);
  }
}

const tokenUsage = computed(() => {
  const messages = engine.activeMessages.value;
  let used = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const stats = messages[index].content.agentStats as
      | Record<string, unknown>
      | undefined;
    if (!stats) continue;
    const count = (value: unknown) => {
      const parsed = Number(value || 0);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    };
    if (stats.current_context_tokens != null) {
      used = count(stats.current_context_tokens);
    } else {
      const usage = stats.token_usage as Record<string, unknown> | undefined;
      if (!usage) continue;
      used =
        count(usage.input_other) + count(usage.input_cached) + count(usage.output);
    }
    break;
  }
  const provider =
    providerConfigs.value.find((item) => item.id === selectedProvider.value) ||
    providerConfigs.value[0];
  const limit =
    Number(provider?.max_context_tokens) ||
    Number(
      provider?.model
        ? modelMetadata.value[provider.model]?.limit?.context
        : 0,
    ) ||
    0;
  if (used <= 0 || limit <= 0) return null;
  const format = (value: number) =>
    value >= 1_000_000
      ? `${Math.round(value / 100_000) / 10}M`
      : value >= 1_000
        ? `${Math.round(value / 100) / 10}K`
        : `${Math.round(value)}`;
  return t('chat.tokenUsage', {
    used: format(used),
    limit: format(limit),
    percent: Math.min(100, Math.round((used / limit) * 100)),
  });
});

function readSessionProvider(sessionId: string) {
  return chatPreferences().sessions[sessionId]?.provider || null;
}

function writeSessionProvider(
  sessionId: string,
  providerId: string,
  modelName: string,
): void {
  if (!sessionId) return;
  chatPreferences((prefs) => {
    const session = (prefs.sessions[sessionId] ||= {});
    if (providerId) session.provider = { providerId, modelName };
    else delete session.provider;
  });
}

function selectModel(providerId: string, modelName: string): void {
  selectedProvider.value = providerId;
  selectedModel.value = providerId ? modelName : '';
  chatPreferences((prefs) => {
    if (providerId) prefs.global.provider = { providerId, modelName };
    else delete prefs.global.provider;
  });
  writeSessionProvider(currentSessionId.value, providerId, modelName);
}

// ---- sessions / projects API ------------------------------------------------------

async function getSessions(append = false): Promise<void> {
  if (append && (sessionsLoading.value || !sessionsHasMore.value)) return;
  const requestId = ++sessionsRequestId;
  const lastPage = append
    ? sessionsPage.value + 1
    : Math.max(1, sessionsPage.value);
  const loaded: ChatSession[] = append ? [...sessions.value] : [];
  sessionsLoading.value = true;
  sessionsError.value = false;
  try {
    for (let page = append ? lastPage : 1; page <= lastPage; page++) {
      const response = await chatApi.listSessions({ page, page_size: 30 });
      if (requestId !== sessionsRequestId) return;
      if (response.data.status !== 'ok') {
        throw new Error(response.data.message || 'Failed to load sessions');
      }
      const payload = response.data.data;
      loaded.push(...(payload.sessions || []));
      const hasMore = page * payload.page_size < payload.total;
      if (page === lastPage || !hasMore) {
        sessions.value = [
          ...new Map(loaded.map((s) => [s.session_id, s])).values(),
        ];
        sessionsPage.value = page;
        sessionsHasMore.value = hasMore;
        break;
      }
    }
  } catch (error) {
    if (requestId !== sessionsRequestId) return;
    sessionsError.value = true;
    console.error('Failed to load sessions:', error);
  } finally {
    if (requestId === sessionsRequestId) sessionsLoading.value = false;
  }
}

async function getProjects(): Promise<void> {
  try {
    const response = await chatApi.listProjects();
    if (response.data.status === 'ok') {
      projects.value = response.data.data || [];
    }
  } catch (error) {
    console.error('Failed to load projects:', error);
  }
}

async function loadProjectSessions(projectId: string): Promise<void> {
  try {
    const response = await chatApi.listProjectSessions(projectId);
    if (response.data.status === 'ok') {
      projectSessions[projectId] = response.data.data || [];
    }
  } catch (error) {
    console.error('Failed to load project sessions:', error);
  }
}

function webchatUmo(sessionId: string): string {
  const username = getSessionUsername() || 'guest';
  return `webchat:FriendMessage:webchat!${username}!${sessionId}`;
}

async function createSession(): Promise<string> {
  const response = await chatApi.createSession();
  const sessionId = response.data.data.session_id as string;
  const platformId = response.data.data.platform_id as string;
  if (configId.value !== 'default' && platformId === 'webchat') {
    try {
      await configRouteApi.upsert(webchatUmo(sessionId), {
        config_id: configId.value,
      });
    } catch (error) {
      console.error('Failed to bind config to session:', error);
    }
  }
  return sessionId;
}

async function selectSession(sessionId: string, pushRoute = true): Promise<void> {
  selectedProjectId.value = null;
  sidebarOpen.value = false;
  currentSessionId.value = sessionId;
  replyTarget.value = null;
  closePanels();
  const ready = engine.loadedSessions[sessionId]
    ? Promise.resolve()
    : engine.loadSessionMessages(sessionId);
  if (pushRoute && route.path !== `${basePath.value}/${sessionId}`) {
    await router.push(`${basePath.value}/${sessionId}`);
    if (currentSessionId.value !== sessionId) return;
  }
  await ready;
  if (currentSessionId.value !== sessionId) return;
  const stored = readSessionProvider(sessionId);
  selectedProvider.value = stored?.providerId || '';
  selectedModel.value = stored?.modelName || '';
  scrollToBottom(true);
  composerRef.value?.focus();
}

async function newChat(): Promise<void> {
  selectedProjectId.value = null;
  currentSessionId.value = '';
  replyTarget.value = null;
  closePanels();
  sidebarOpen.value = false;
  if (route.path !== basePath.value) await router.push(basePath.value);
  composerRef.value?.focus();
}

async function selectProject(projectId: string): Promise<void> {
  selectedProjectId.value = projectId;
  currentSessionId.value = '';
  replyTarget.value = null;
  sidebarOpen.value = false;
  if (!expandedProjects.value.includes(projectId)) {
    expandedProjects.value = [...expandedProjects.value, projectId];
    persistExpanded();
  }
  await loadProjectSessions(projectId);
  if (route.path !== basePath.value) await router.push(basePath.value);
  composerRef.value?.focus();
}

function persistExpanded(): void {
  chatPreferences((prefs) => {
    prefs.global.expandedProjectIds = [...expandedProjects.value];
  });
}

async function toggleProject(projectId: string, expanded: boolean): Promise<void> {
  expandedProjects.value = expanded
    ? [...new Set([...expandedProjects.value, projectId])]
    : expandedProjects.value.filter((id) => id !== projectId);
  persistExpanded();
  if (expanded) await loadProjectSessions(projectId);
}

// ---- dialogs: rename / project / settings / edit -----------------------------------

const renameOpen = ref(false);
const renameTarget = ref<ChatSession | null>(null);
const renameTitle = ref('');

function openRename(session: ChatSession): void {
  renameTarget.value = session;
  renameTitle.value = session.display_name || '';
  renameOpen.value = true;
}

async function saveRename(): Promise<void> {
  const session = renameTarget.value;
  if (!session) return;
  const title = renameTitle.value.trim();
  try {
    await chatApi.updateSession(session.session_id, { display_name: title });
    session.display_name = title;
    const listed = sessions.value.find((s) => s.session_id === session.session_id);
    if (listed) listed.display_name = title;
    renameOpen.value = false;
  } catch (error) {
    toast.error(t('chat.actionFailed'));
    console.error('Rename failed:', error);
  }
}

async function deleteSession(session: ChatSession): Promise<void> {
  const ok = await confirmStore.confirm({
    title: t('chat.deleteSession'),
    message: t('chat.deleteSessionConfirm'),
    confirmText: t('common.delete'),
    danger: true,
  });
  if (!ok) return;
  try {
    await chatApi.deleteSession(session.session_id);
    if (currentSessionId.value === session.session_id) {
      currentSessionId.value = '';
      await router.push(basePath.value);
    }
    await getSessions();
    if (selectedProjectId.value) {
      await loadProjectSessions(selectedProjectId.value);
    }
    for (const projectId of expandedProjects.value) {
      void loadProjectSessions(projectId);
    }
  } catch (error) {
    toast.error(t('chat.actionFailed'));
    console.error('Delete session failed:', error);
  }
}

async function batchDelete(sessionIds: string[]): Promise<void> {
  const ok = await confirmStore.confirm({
    title: t('chat.batchDelete'),
    message: t('chat.batchDeleteConfirm', { count: sessionIds.length }),
    confirmText: t('common.delete'),
    danger: true,
  });
  if (!ok) return;
  try {
    const response = await chatApi.batchDeleteSessions({
      session_ids: sessionIds,
    });
    if (response.data?.status !== 'ok') {
      throw new Error(response.data?.message || 'Batch delete failed');
    }
    const data = response.data.data;
    toast.info(
      t('chat.batchDeleteResult', {
        deleted: data.deleted_count,
        failed: data.failed_count,
      }),
    );
    if (sessionIds.includes(currentSessionId.value)) {
      currentSessionId.value = '';
      await router.push(basePath.value);
    }
    await getSessions();
  } catch (error) {
    toast.error(t('chat.actionFailed'));
    console.error('Batch delete failed:', error);
  }
}

async function moveSession(
  session: ChatSession,
  projectId: string | null,
): Promise<void> {
  try {
    const response = projectId
      ? await chatApi.addProjectSession(projectId, session.session_id)
      : await chatApi.removeProjectSession(session.session_id);
    if (response.data?.status !== 'ok') throw new Error('move failed');
    if (engine.sessionProjects[session.session_id] !== undefined) {
      const project = projects.value.find((p) => p.project_id === projectId);
      engine.sessionProjects[session.session_id] = project
        ? {
            project_id: project.project_id,
            title: project.title,
            emoji: project.emoji,
          }
        : null;
    }
    await getSessions();
    for (const id of expandedProjects.value) void loadProjectSessions(id);
    if (projectId) void loadProjectSessions(projectId);
  } catch (error) {
    toast.error(t('chat.actionFailed'));
    console.error('Move session failed:', error);
  }
}

const projectDialogOpen = ref(false);
const editingProject = ref<ChatProject | null>(null);
const projectForm = reactive({
  title: '',
  emoji: '📁',
  description: '',
  workspaceType: 'project' as 'session' | 'project' | 'custom',
  workspacePath: '',
});
const projectSaving = ref(false);

function openCreateProject(): void {
  editingProject.value = null;
  projectForm.title = '';
  projectForm.emoji = '📁';
  projectForm.description = '';
  projectForm.workspaceType = 'project';
  projectForm.workspacePath = '';
  projectDialogOpen.value = true;
}

function openEditProject(project: ChatProject): void {
  editingProject.value = project;
  projectForm.title = project.title;
  projectForm.emoji = project.emoji || '📁';
  projectForm.description = project.description || '';
  projectForm.workspaceType = project.workspace_type || 'project';
  projectForm.workspacePath = project.workspace_path || '';
  projectDialogOpen.value = true;
}

async function saveProject(): Promise<void> {
  if (!projectForm.title.trim() || projectSaving.value) return;
  projectSaving.value = true;
  const payload = {
    title: projectForm.title.trim(),
    emoji: projectForm.emoji || '📁',
    description: projectForm.description,
    workspace_type: projectForm.workspaceType,
    workspace_path:
      projectForm.workspaceType === 'custom'
        ? projectForm.workspacePath
        : undefined,
  };
  try {
    const response = editingProject.value
      ? await chatApi.updateProject(editingProject.value.project_id, payload)
      : await chatApi.createProject(payload);
    if (response.data?.status !== 'ok') {
      throw new Error(response.data?.message || 'Save project failed');
    }
    projectDialogOpen.value = false;
    await getProjects();
  } catch (error) {
    toast.error(
      (error as { response?: { data?: { message?: string } } })?.response?.data
        ?.message || t('chat.actionFailed'),
    );
  } finally {
    projectSaving.value = false;
  }
}

async function deleteProject(project: ChatProject): Promise<void> {
  const ok = await confirmStore.confirm({
    title: t('chat.deleteProject'),
    message: t('chat.deleteProjectConfirm', { title: project.title }),
    confirmText: t('common.delete'),
    danger: true,
  });
  if (!ok) return;
  try {
    await chatApi.deleteProject(project.project_id);
    if (selectedProjectId.value === project.project_id) {
      selectedProjectId.value = null;
    }
    await getProjects();
    await getSessions();
  } catch (error) {
    toast.error(t('chat.actionFailed'));
    console.error('Delete project failed:', error);
  }
}

// settings dialog
const settingsOpen = ref(false);
const configOptions = ref<{ id: string; name: string }[]>([]);

async function openSettings(): Promise<void> {
  settingsOpen.value = true;
  void voice.loadProviders();
  try {
    const response = await configProfileApi.list();
    configOptions.value = (response.data.data?.info_list || []).map(
      (item: Record<string, unknown>) => ({
        id: String(item.id || ''),
        name: String(item.name || item.id || 'default'),
      }),
    );
  } catch {
    configOptions.value = [];
  }
}

async function applyConfigProfile(nextConfigId: string): Promise<void> {
  const previous = configId.value;
  configId.value = nextConfigId;
  chatPreferences((prefs) => {
    prefs.global.configId = nextConfigId;
  });
  if (!currentSessionId.value) return;
  try {
    await configRouteApi.upsert(webchatUmo(currentSessionId.value), {
      config_id: nextConfigId,
    });
  } catch (error) {
    configId.value = previous;
    chatPreferences((prefs) => {
      prefs.global.configId = previous;
    });
    toast.error(t('chat.actionFailed'));
    console.error('Apply config profile failed:', error);
  }
}

// ---- sending ------------------------------------------------------------------------

function buildOutgoingParts(text: string): MessagePart[] {
  const parts: MessagePart[] = [];
  if (replyTarget.value?.id != null) {
    parts.push({
      type: 'reply',
      message_id: replyTarget.value.id,
      selected_text: '',
    });
  }
  if (text) parts.push({ type: 'plain', text });
  for (const file of uploads.stagedFiles.value) {
    parts.push({
      type: file.type,
      attachment_id: file.attachment_id,
      filename: file.filename,
      embedded_url: file.url,
    });
  }
  return parts;
}

async function sendCurrentMessage(): Promise<void> {
  const text = draft.value.trim();
  if ((!text && !uploads.stagedFiles.value.length) || sending.value) return;
  const draftSessionId = activeDraftSessionId;
  const outgoingParts = buildOutgoingParts(text);
  sending.value = true;
  try {
    let sessionId = currentSessionId.value;
    const targetProject = selectedProject.value;
    if (!sessionId) {
      sessionId = await createSession();
      currentSessionId.value = sessionId;
      await router.push(`${basePath.value}/${sessionId}`);
      if (targetProject) {
        await chatApi.addProjectSession(targetProject.project_id, sessionId);
        engine.sessionProjects[sessionId] = {
          project_id: targetProject.project_id,
          title: targetProject.title,
          emoji: targetProject.emoji,
        };
        await loadProjectSessions(targetProject.project_id);
        selectedProjectId.value = null;
      }
      await getSessions();
    }
    const messageId =
      crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`;
    writeSessionProvider(sessionId, selectedProvider.value, selectedModel.value);
    const { userRecord, botRecord } = engine.createLocalExchange(
      sessionId,
      messageId,
      outgoingParts,
    );
    const listed = sessions.value.find((s) => s.session_id === sessionId);
    if (listed && !listed.display_name && text) {
      listed.display_name = text.slice(0, 40);
    }
    if (draftTimer !== null) {
      window.clearTimeout(draftTimer);
      draftTimer = null;
    }
    writeChatDraft(draftSessionId, '');
    writeChatDraft(activeDraftSessionId, '');
    draft.value = '';
    replyTarget.value = null;
    uploads.clearStaged(false);
    scrollToBottom(true);
    engine.sendMessageStream({
      sessionId,
      messageId,
      parts: outgoingParts,
      transport: transportMode.value,
      enableStreaming: enableStreaming.value,
      enableReasoning: enableReasoning.value,
      selectedProvider: selectedProvider.value,
      selectedModel: selectedModel.value,
      userRecord,
      botRecord,
    });
  } catch (error) {
    toast.error(t('chat.actionFailed'));
    console.error('Failed to send message:', error);
  } finally {
    sending.value = false;
    composerRef.value?.focus();
  }
}

async function stopCurrent(): Promise<void> {
  if (!currentSessionId.value) return;
  try {
    await engine.stopSession(currentSessionId.value);
  } catch (error) {
    toast.error(t('chat.actionFailed'));
    console.error('Stop failed:', error);
  }
}

const regenerateMenuItems = computed<MenuItem[]>(() => [
  { value: '__current__', label: t('chat.regenerate'), icon: 'refresh' },
  ...modelOptions.value.map((model) => ({
    value: `${model.providerId}\n${model.modelName}`,
    label: `${t('chat.regenerateWithModel')} · ${model.label}`,
    icon: 'sparkles' as const,
  })),
]);
const regenerateTarget = ref<ChatRecord | null>(null);

function onRegenerateSelect(value: string): void {
  const record = regenerateTarget.value;
  if (!record || !currentSessionId.value) return;
  let providerId = selectedProvider.value;
  let modelName = selectedModel.value;
  if (value !== '__current__') {
    [providerId, modelName] = value.split('\n');
    selectModel(providerId, modelName || '');
  }
  void engine.regenerateMessage(
    currentSessionId.value,
    record,
    providerId,
    modelName || '',
    enableStreaming.value,
    enableReasoning.value,
  );
  scrollToBottom(true);
}

// ---- message actions ------------------------------------------------------------------

async function copyMessage(record: ChatRecord): Promise<void> {
  try {
    await navigator.clipboard.writeText(plainTextOf(record));
    toast.success(t('common.copied'));
  } catch {
    toast.error(t('chat.actionFailed'));
  }
}

const editingMessage = ref<ChatRecord | null>(null);
const editDraft = ref('');
const savingEdit = ref(false);

function openEdit(record: ChatRecord): void {
  if (record.can_edit === false) return;
  editingMessage.value = record;
  editDraft.value = plainTextOf(record);
}

async function saveEdit(): Promise<void> {
  const target = editingMessage.value;
  const sessionId = currentSessionId.value;
  if (!target || !sessionId || savingEdit.value) return;
  savingEdit.value = true;
  try {
    const result = await engine.editMessage(sessionId, target, editDraft.value);
    editingMessage.value = null;
    if (result.needsRegenerate && result.truncatedAfterMessage) {
      engine.continueEditedMessage(
        sessionId,
        target,
        selectedProvider.value,
        selectedModel.value,
        enableStreaming.value,
        enableReasoning.value,
      );
      scrollToBottom(true);
    } else if (result.needsRegenerate) {
      const messages = engine.activeMessages.value;
      const index = messages.findIndex(
        (message) => String(message.id) === String(target.id),
      );
      const nextBot = messages
        .slice(index + 1)
        .find((message) => message.content.type !== 'user');
      if (nextBot) {
        void engine.regenerateMessage(
          sessionId,
          nextBot,
          selectedProvider.value,
          selectedModel.value,
          enableStreaming.value,
          enableReasoning.value,
        );
      }
    }
  } catch (error) {
    toast.error(t('chat.actionFailed'));
    console.error('Edit message failed:', error);
  } finally {
    savingEdit.value = false;
  }
}

function replyPreview(
  messageId: string | number | undefined,
  fallback?: string,
): string {
  if (fallback) return fallback.slice(0, 80);
  const found = engine.activeMessages.value.find(
    (message) => String(message.id) === String(messageId),
  );
  const text = found ? plainTextOf(found) : '';
  return text ? text.slice(0, 80) : t('chat.replyTo');
}

// ---- panels: thread / refs / workspace --------------------------------------------------

const activeThread = ref<ChatThread | null>(null);
const refsOpen = ref(false);
const selectedRefs = ref<unknown>(null);
const workspaceOpen = ref(false);

function closePanels(): void {
  activeThread.value = null;
  refsOpen.value = false;
  workspaceOpen.value = false;
}

function openThread(thread: ChatThread): void {
  refsOpen.value = false;
  workspaceOpen.value = false;
  activeThread.value = thread;
}

function openRefs(refs: unknown): void {
  activeThread.value = null;
  workspaceOpen.value = false;
  selectedRefs.value = refs;
  refsOpen.value = true;
}

const refsItems = computed<Record<string, unknown>[]>(() => {
  const value = selectedRefs.value as
    | { items?: Record<string, unknown>[] }
    | Record<string, unknown>[]
    | null;
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.items)) return value.items;
  return [];
});

async function deleteThread(thread: ChatThread): Promise<void> {
  const ok = await confirmStore.confirm({
    title: t('chat.threadDelete'),
    message: t('chat.threadDeleteConfirm'),
    confirmText: t('common.delete'),
    danger: true,
  });
  if (!ok) return;
  try {
    await chatApi.deleteThread(thread.thread_id);
    for (const message of engine.activeMessages.value) {
      if (message.threads?.length) {
        message.threads = message.threads.filter(
          (item) => item.thread_id !== thread.thread_id,
        );
      }
    }
    if (activeThread.value?.thread_id === thread.thread_id) {
      activeThread.value = null;
    }
  } catch (error) {
    toast.error(t('chat.actionFailed'));
    console.error('Delete thread failed:', error);
  }
}

// text-selection -> thread
const selection = reactive({
  visible: false,
  left: 0,
  top: 0,
  message: null as ChatRecord | null,
  text: '',
});

function onSelectText(event: MouseEvent, record: ChatRecord): void {
  if (record.id == null || String(record.id).startsWith('local-')) return;
  const container = event.currentTarget as HTMLElement | null;
  window.setTimeout(() => {
    const sel = window.getSelection();
    const text = sel?.toString().trim() || '';
    if (
      !sel ||
      !text ||
      !container ||
      !container.contains(sel.anchorNode) ||
      !container.contains(sel.focusNode)
    ) {
      selection.visible = false;
      return;
    }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    selection.message = record;
    selection.text = text;
    selection.left = Math.min(
      window.innerWidth - 200,
      Math.max(12, rect.left + rect.width / 2 - 90),
    );
    selection.top = Math.max(12, rect.top - 48);
    selection.visible = true;
  }, 0);
}

async function createThreadFromSelection(): Promise<void> {
  const message = selection.message;
  if (
    !currentSessionId.value ||
    !message?.id ||
    !selection.text ||
    message.can_fork === false
  ) {
    return;
  }
  try {
    const response = await chatApi.createThread({
      session_id: currentSessionId.value,
      parent_message_id: message.id,
      selected_text: selection.text,
    });
    if (response.data?.status !== 'ok' || !response.data?.data) {
      toast.error(response.data?.message || t('chat.threadCreateFailed'));
      return;
    }
    const thread = response.data.data as ChatThread;
    message.threads = message.threads || [];
    if (!message.threads.some((item) => item.thread_id === thread.thread_id)) {
      message.threads.push(thread);
    }
    openThread(thread);
    window.getSelection()?.removeAllRanges();
  } catch (error) {
    toast.error(
      (error as { response?: { data?: { message?: string } } })?.response?.data
        ?.message || t('chat.threadCreateFailed'),
    );
  } finally {
    selection.visible = false;
  }
}

// ---- scrolling / paging -------------------------------------------------------------------

function onMessagesScroll(): void {
  const element = messagesEl.value;
  if (!element || suppressAutoScroll) return;
  const distanceToBottom =
    element.scrollHeight - element.scrollTop - element.clientHeight;
  stickToBottom.value = distanceToBottom < 120;
  if (element.scrollTop < 80 && activePagination.value?.hasMore) {
    void loadEarlierWithAnchor();
  }
}

async function loadEarlierWithAnchor(): Promise<void> {
  const sessionId = currentSessionId.value;
  if (!sessionId || activePagination.value?.loading) return;
  const container = messagesEl.value;
  const firstId = engine.activeMessages.value[0]?.id;
  const beforeTop =
    container && firstId != null
      ? container
          .querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(String(firstId))}"]`,
          )
          ?.getBoundingClientRect().top
      : undefined;
  suppressAutoScroll = true;
  try {
    await engine.loadEarlierMessages(sessionId);
    await nextTick();
    if (container && firstId != null && beforeTop != null) {
      const row = container.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(String(firstId))}"]`,
      );
      if (row) container.scrollTop += row.getBoundingClientRect().top - beforeTop;
    }
  } finally {
    suppressAutoScroll = false;
  }
}

// ---- routing / lifecycle ---------------------------------------------------------------------

watch(currentSessionId, (sessionId) => {
  flushDraft();
  activeDraftSessionId = sessionId;
  draft.value = readChatDraft(sessionId);
});

watch(
  () => props.conversationId,
  async (conversationId) => {
    if (conversationId === 'models') {
      // Legacy deep link to the in-chat provider workspace.
      await router.replace('/providers');
      return;
    }
    if (conversationId && conversationId !== currentSessionId.value) {
      await selectSession(conversationId, false);
    } else if (!conversationId && currentSessionId.value && !sending.value) {
      currentSessionId.value = '';
    }
  },
);

onMounted(async () => {
  window.addEventListener('beforeunload', flushDraft);
  await Promise.all([getSessions(), getProjects(), loadProviders()]);
  for (const projectId of expandedProjects.value) {
    void loadProjectSessions(projectId);
  }
  if (props.conversationId && props.conversationId !== 'models') {
    await selectSession(props.conversationId, false);
  }
  composerRef.value?.focus();
});

onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', flushDraft);
  flushDraft();
});
</script>

<template>
  <div class="chat-page" :class="{ chatbox: mode === 'chatbox' }">
    <div
      v-if="sidebarOpen"
      class="sidebar-scrim"
      @click="sidebarOpen = false"
    />
    <aside class="chat-sidebar" :class="{ open: sidebarOpen }">
      <SessionSidebar
        :sessions="sessions"
        :projects="projects"
        :project-sessions="projectSessions"
        :expanded-projects="expandedProjects"
        :current-session-id="currentSessionId"
        :selected-project-id="selectedProjectId"
        :loading="sessionsLoading"
        :load-error="sessionsError"
        :has-more="sessionsHasMore"
        :running-session-ids="runningSessionIds"
        @new-chat="newChat"
        @select-session="selectSession"
        @select-project="selectProject"
        @toggle-project="toggleProject"
        @create-project="openCreateProject"
        @edit-project="openEditProject"
        @delete-project="deleteProject"
        @rename-session="openRename"
        @delete-session="deleteSession"
        @move-session="moveSession"
        @load-more="getSessions(true)"
        @retry="getSessions()"
        @batch-delete="batchDelete"
      />
    </aside>

    <section class="chat-main">
      <header class="chat-header">
        <IconButton
          icon="menu"
          :label="t('chat.openSidebar')"
          class="sidebar-toggle"
          @click="sidebarOpen = true"
        />
        <div class="chat-title-block">
          <h1 class="chat-title">{{ headerTitle }}</h1>
          <span v-if="sessionProject" class="chat-subtitle">
            <Icon :name="entityIcon(sessionProject.emoji, 'folder')" :size="16" filled /> {{ sessionProject.title }}
          </span>
          <span v-else-if="tokenUsage" class="chat-subtitle">{{ tokenUsage }}</span>
        </div>
        <Chip
          v-if="activeProject"
          variant="assist"
          icon="folder"
          :selected="workspaceOpen"
          @click="
            workspaceOpen = !workspaceOpen;
            if (workspaceOpen) { activeThread = null; refsOpen = false; }
          "
        >
          {{ t('chat.workspaceFiles') }}
        </Chip>
        <IconButton
          v-if="mode === 'chatbox'"
          icon="home"
          :label="t('chat.backToConsole')"
          @click="router.push('/welcome')"
        />
      </header>

      <div
        ref="messagesEl"
        class="messages"
        @scroll="onMessagesScroll"
      >
        <div class="messages-inner">
          <div v-if="activePagination?.hasMore" class="load-earlier">
            <Button
              variant="text"
              size="sm"
              :loading="activePagination.loading"
              @click="loadEarlierWithAnchor"
            >
              {{ t('chat.loadEarlier') }}
            </Button>
          </div>
          <p v-if="activePagination?.error" class="history-error" role="alert">
            {{ t('chat.historyLoadFailed') }}
            <Button
              variant="text"
              size="sm"
              @click="engine.loadSessionMessages(currentSessionId, true, true)"
            >
              {{ t('common.retry') }}
            </Button>
          </p>

          <EmptyState
            v-if="isEmptyChat"
            icon="message"
            :title="selectedProject ? selectedProject.title : t('chat.emptyTitle')"
            :description="
              selectedProject
                ? t('chat.startInProject')
                : t('chat.emptyBody')
            "
            class="chat-empty"
          />

          <Progress v-if="engine.loadingMessages.value" class="messages-loading" />

          <template v-for="record in engine.activeMessages.value" :key="String(record.id)">
            <div
              v-if="editingMessage && String(editingMessage.id) === String(record.id)"
              class="message-editor"
            >
              <textarea v-model="editDraft" rows="4" @keydown.esc="editingMessage = null" />
              <div class="message-editor-actions">
                <Button variant="text" size="sm" @click="editingMessage = null">
                  {{ t('common.cancel') }}
                </Button>
                <Button size="sm" :loading="savingEdit" @click="saveEdit">
                  {{ t('chat.saveEdit') }}
                </Button>
              </div>
            </div>
            <MessageBubble
              v-else
              :record="record"
              :streaming="engine.isMessageStreaming(record)"
              :show-reasoning="enableReasoning"
              :reply-preview="replyPreview"
              :run-view-action="engine.runViewAction"
              @copy="copyMessage"
              @edit="openEdit"
              @regenerate="
                (target) => {
                  regenerateTarget = target;
                }
              "
              @reply="(target) => { replyTarget = target; composerRef?.focus(); }"
              @button-click="
                (target, data) =>
                  engine.sendButtonInteraction(currentSessionId, target.id, data)
              "
              @open-thread="openThread"
              @open-refs="openRefs"
              @select-text="onSelectText"
            />
            <!-- regenerate menu anchored under the last bot message actions -->
            <div
              v-if="
                regenerateTarget &&
                String(regenerateTarget.id) === String(record.id)
              "
              class="regenerate-bar"
            >
              <Menu
                :items="regenerateMenuItems"
                @select="onRegenerateSelect($event); regenerateTarget = null"
              >
                <template #activator="{ toggle }">
                  <Button variant="tonal" size="sm" icon="refresh" @click="toggle">
                    {{ t('chat.regenerate') }}
                  </Button>
                </template>
              </Menu>
              <Button variant="text" size="sm" @click="regenerateTarget = null">
                {{ t('common.cancel') }}
              </Button>
            </div>
          </template>
        </div>
      </div>

      <footer class="chat-footer">
        <div class="chat-footer-inner">
          <Composer
            ref="composerRef"
            v-model:draft="draft"
            :staged-files="uploads.stagedFiles.value"
            :active-uploads="uploads.activeViews.value"
            :failed-uploads="uploads.failedViews.value"
            :reply-text="replyText"
            :running="running"
            :sending="sending"
            :send-shortcut="sendShortcut"
            :config-id="configId"
            :models="modelOptions"
            :selected-provider="selectedProvider"
            :selected-model="selectedModel"
            :voice-mode="voice.mode.value"
            :voice-busy="voice.busy.value"
            :voice-levels="voice.levels.value"
            @send="sendCurrentMessage"
            @stop="stopCurrent"
            @files="uploads.addFiles"
            @remove-staged="uploads.removeStaged"
            @cancel-upload="uploads.cancelActive"
            @retry-upload="uploads.retryFailed"
            @discard-upload="uploads.discardFailed"
            @cancel-reply="replyTarget = null"
            @select-model="selectModel"
            @configure-models="router.push('/providers')"
            @open-settings="openSettings"
            @start-voice="voice.start"
            @finish-voice="voice.finish"
            @cancel-voice="voice.cancel"
          />
        </div>
      </footer>
    </section>

    <ThreadPanel
      v-if="activeThread"
      :thread="activeThread"
      :show-reasoning="enableReasoning"
      :get-provider-selection="
        () => ({ providerId: selectedProvider, modelName: selectedModel })
      "
      :resolve-media="engine.resolveRecordMedia"
      @close="activeThread = null"
      @delete="deleteThread"
      @copy="copyMessage"
    />

    <aside v-else-if="refsOpen" class="refs-panel">
      <div class="panel-head">
        <span class="panel-title">{{ t('chat.refs') }}</span>
        <IconButton icon="x" :label="t('chat.closePanel')" @click="refsOpen = false" />
      </div>
      <div class="refs-body">
        <p v-if="!refsItems.length" class="note">{{ t('chat.refsEmpty') }}</p>
        <article v-for="(item, index) in refsItems" :key="index" class="ref-item">
          <strong>{{ item.title || item.name || item.source || `#${index + 1}` }}</strong>
          <a
            v-if="item.url"
            :href="String(item.url)"
            target="_blank"
            rel="noopener noreferrer"
          >
            {{ item.url }}
          </a>
          <p v-if="item.content || item.text || item.snippet">
            {{ item.content || item.text || item.snippet }}
          </p>
        </article>
      </div>
    </aside>

    <WorkspaceFiles
      v-else-if="workspaceOpen && activeProject"
      :project-id="activeProject.project_id"
      :workspace-type="activeProject.workspace_type"
      :session-id="currentSessionId || undefined"
      @close="workspaceOpen = false"
    />

    <button
      v-if="selection.visible"
      type="button"
      class="selection-popover"
      :style="{ left: `${selection.left}px`, top: `${selection.top}px` }"
      @mousedown.prevent="createThreadFromSelection"
    >
      <Icon name="branch" :size="16" />
      {{ t('chat.createThread') }}
    </button>

    <!-- rename dialog -->
    <Dialog v-model="renameOpen" :title="t('chat.renameSession')">
      <TextField
        v-model="renameTitle"
        :label="t('chat.sessionTitle')"
        @enter="saveRename"
      />
      <template #actions>
        <Button variant="text" @click="renameOpen = false">
          {{ t('common.cancel') }}
        </Button>
        <Button @click="saveRename">{{ t('common.save') }}</Button>
      </template>
    </Dialog>

    <!-- project dialog -->
    <Dialog
      v-model="projectDialogOpen"
      :title="editingProject ? t('chat.editProject') : t('chat.newProject')"
    >
      <div class="dialog-form">
        <TextField v-model="projectForm.title" :label="t('chat.projectTitle')" />
        <TextField v-model="projectForm.emoji" :label="t('chat.projectEmoji')" />
        <TextField
          v-model="projectForm.description"
          :label="t('chat.projectDescription')"
          multiline
          :rows="2"
        />
        <Select
          v-model="projectForm.workspaceType"
          :label="t('chat.workspaceType')"
          :options="[
            { value: 'project', label: t('chat.workspaceProject') },
            { value: 'session', label: t('chat.workspaceSession') },
            { value: 'custom', label: t('chat.workspaceCustom') },
          ]"
        />
        <TextField
          v-if="projectForm.workspaceType === 'custom'"
          v-model="projectForm.workspacePath"
          :label="t('chat.workspacePath')"
        />
      </div>
      <template #actions>
        <Button variant="text" @click="projectDialogOpen = false">
          {{ t('common.cancel') }}
        </Button>
        <Button
          :loading="projectSaving"
          :disabled="!projectForm.title.trim()"
          @click="saveProject"
        >
          {{ t('common.save') }}
        </Button>
      </template>
    </Dialog>

    <!-- settings dialog -->
    <Dialog v-model="settingsOpen" :title="t('chat.settings')">
      <div class="dialog-form">
        <Select
          v-model="transportMode"
          :label="t('chat.transport')"
          :options="[
            { value: 'sse', label: t('chat.transportSse') },
            { value: 'websocket', label: t('chat.transportWs') },
          ]"
        />
        <Switch v-model="enableStreaming" :label="t('chat.enableStreaming')" />
        <Switch v-model="enableReasoning" :label="t('chat.enableReasoning')" />
        <Select
          v-model="sendShortcut"
          :label="t('chat.sendShortcut')"
          :options="[
            { value: 'enter', label: t('chat.shortcutEnter') },
            { value: 'shift_enter', label: t('chat.shortcutShiftEnter') },
          ]"
        />
        <Select
          v-if="voice.sttProviders.value.length"
          v-model="voice.selectedSttProvider.value"
          :label="t('chat.sttProvider')"
          :options="
            voice.sttProviders.value.map((provider) => ({
              value: provider.value,
              label: provider.title,
            }))
          "
        />
        <Select
          :model-value="configId"
          :label="t('chat.configProfile')"
          :options="[
            { value: 'default', label: t('chat.defaultConfig') },
            ...configOptions
              .filter((option) => option.id && option.id !== 'default')
              .map((option) => ({ value: option.id, label: option.name })),
          ]"
          @update:model-value="applyConfigProfile"
        />
      </div>
      <template #actions>
        <Button @click="settingsOpen = false">{{ t('common.close') }}</Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.chat-page {
  display: flex;
  height: 100%;
  min-height: 0;
  border-radius: var(--moa-radius-notification);
  background: var(--moa-color-surface-container-lowest);
  overflow: hidden;
}
.chat-page.chatbox {
  height: 100dvh;
  border-radius: 0;
}
.chat-sidebar {
  flex: none;
  width: min(300px, 86vw);
  border-inline-end: 1px solid var(--moa-color-outline-variant);
  background: var(--moa-color-surface-container-low);
  min-height: 0;
}
.sidebar-scrim {
  display: none;
}
.sidebar-toggle {
  display: none;
}
.chat-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.chat-header {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
  padding: var(--moa-space-3) var(--moa-space-4);
  border-bottom: 1px solid var(--moa-color-outline-variant);
}
.chat-title-block {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.chat-title {
  margin: 0;
  font-size: var(--moa-type-title-medium);
  font-weight: var(--moa-weight-medium);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-subtitle {
  font-size: var(--moa-type-label-medium);
  color: var(--moa-color-on-surface-variant);
}
.messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.messages-inner {
  max-width: 880px;
  margin: 0 auto;
  /* compact 边距 16 / medium 起 24（--moa-page-margin） */
  padding: var(--moa-space-4) var(--moa-page-margin);
  display: flex;
  flex-direction: column;
}
.load-earlier {
  display: flex;
  justify-content: center;
}
.history-error {
  color: var(--moa-color-error);
  font-size: var(--moa-type-body-medium);
  text-align: center;
}
.chat-empty {
  margin: auto;
  padding: var(--moa-space-8) 0;
}
.messages-loading {
  margin: var(--moa-space-4) 0;
}
.message-editor {
  margin: var(--moa-space-2) 0;
  padding: var(--moa-space-3);
  border-radius: var(--moa-radius-notification);
  background: var(--moa-color-surface-container);
}
.message-editor textarea {
  width: 100%;
  box-sizing: border-box;
  border: 0;
  resize: vertical;
  border-radius: var(--moa-radius-notification-inner);
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface);
  font: inherit;
  font-size: var(--moa-type-body-large);
  padding: var(--moa-space-3);
  outline: none;
}
.message-editor-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--moa-space-2);
  margin-top: var(--moa-space-2);
}
.regenerate-bar {
  display: flex;
  gap: var(--moa-space-2);
  padding: 0 var(--moa-space-2) var(--moa-space-2) 52px;
}
.chat-footer {
  flex: none;
  /* 输入区贴底 + safe-area；高度由 dvh 容器收缩实现键盘避让
     （.chat-page height:100% 跟随布局，chatbox 为 100dvh） */
  padding: var(--moa-space-3) var(--moa-page-margin)
    calc(var(--moa-space-4) + var(--moa-safe-bottom));
}
.chat-footer-inner {
  max-width: 880px;
  margin: 0 auto;
}
.refs-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  width: min(clamp(300px, 28vw, 400px), 92vw);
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
.refs-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--moa-space-3) var(--moa-space-4);
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-3);
}
.ref-item {
  padding: var(--moa-space-3);
  border-radius: var(--moa-radius-notification-inner);
  background: var(--moa-color-surface-container);
  font-size: var(--moa-type-body-medium);
  overflow-wrap: anywhere;
}
.ref-item a {
  display: block;
  color: var(--moa-color-primary);
  font-size: var(--moa-type-body-small);
  margin-top: var(--moa-space-1);
}
.ref-item p {
  margin: var(--moa-space-2) 0 0;
  color: var(--moa-color-on-surface-variant);
}
.note {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
}
.selection-popover {
  position: fixed;
  z-index: 40;
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  border: 0;
  border-radius: var(--moa-radius-full);
  min-height: var(--moa-touch-target);
  max-width: calc(100vw - 32px);
  padding: var(--moa-space-2) var(--moa-space-4);
  background: var(--moa-color-inverse-surface);
  color: var(--moa-color-inverse-on-surface);
  font: inherit;
  font-size: var(--moa-type-label-large);
  box-shadow: var(--moa-shadow-menu);
  cursor: pointer;
}
.dialog-form {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-4);
}
@media (max-width: 599px) {
  .chat-header { padding-inline: var(--moa-space-3); }
  .regenerate-bar { padding-left: var(--moa-space-2); flex-wrap: wrap; }
  .message-editor-actions { flex-wrap: wrap; }
  .message-editor-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
  .chat-empty { padding: var(--moa-space-6) 0; }
}
@media (max-width: 900px) {
  .chat-sidebar {
    position: fixed;
    inset-block: 0;
    inset-inline-start: 0;
    z-index: 30;
    transform: translateX(-105%);
    transition: transform var(--moa-duration-medium2)
      var(--moa-ease-emphasized-decelerate);
    box-shadow: var(--moa-shadow-dialog);
  }
  .chat-sidebar.open {
    transform: none;
  }
  .sidebar-scrim {
    display: block;
    position: fixed;
    inset: 0;
    z-index: 29;
    background: var(--moa-scrim-bg);
  }
  .sidebar-toggle {
    display: inline-flex;
  }
  .refs-panel {
    position: fixed;
    inset-block: 0;
    inset-inline-end: 0;
    z-index: 30;
    box-shadow: var(--moa-shadow-dialog);
  }
}
</style>
