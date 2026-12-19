<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { conversationApi } from '@/api/v1';
import {
  Alert, Button, Card, Checkbox, Chip, Dialog, EmptyState, Icon, IconButton,
  Pagination, Progress, SearchInput, Select, Switch, TextField,
} from '@/ui';
import { copyToClipboard } from '@/utils/clipboard';
import { errorMessage, fmtDateTime, fmtNum } from '@/utils/format';
import { historyRecords, type HistoryRecord } from './conversationHistory.mjs';

// Conversations workspace: filtered/paged list (keyword, UMO, platform,
// message type, sort, group-by-session), multi-select export (jsonl)
// and batch delete, message preview with raw JSON and title rename.
// API: conversationApi.filterOptions/list/get/update/export/batchDelete.
interface UmoInfo {
  umo?: string;
  platform?: string;
  message_type?: string;
  session_id?: string;
  auto_name?: string;
  user_alias?: string;
  display_name?: string;
}
interface Conversation {
  platform_id: string;
  user_id: string;
  cid: string;
  title?: string | null;
  created_at?: number;
  updated_at?: number;
  history?: string | unknown[];
  umo_info?: UmoInfo;
  [key: string]: unknown;
}

const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const confirmStore = useConfirmStore();
const toast = useToastStore();

const initialUmo = Array.isArray(route.query.umo) ? route.query.umo[0] : route.query.umo;
const conversations = ref<Conversation[]>([]);
const availableBots = ref<Array<{ id: string; type: string }>>([]);
const keyword = ref('');
const umoQuery = ref(typeof initialUmo === 'string' ? initialUmo : '');
const selectedBotIds = ref<string[]>([]);
const selectedTypes = ref<string[]>([]);
const sortValue = ref('updated_at:desc');
const groupBySession = ref(false);
const expandedSessions = ref<Record<string, boolean>>({});
const page = ref(1);
const pageSize = 30;
const total = ref(0);
const totalPages = ref(1);
const listLoading = ref(false);
const listError = ref('');
const selectedByKey = ref<Record<string, Conversation>>({});
const activeConversation = ref<Conversation | null>(null);
const records = ref<HistoryRecord[]>([]);
const previewLoading = ref(false);
const rawDialog = ref(false);
const rawText = ref('');
const editDialog = ref(false);
const editedTitle = ref('');
const editedConversation = ref<Conversation | null>(null);
const actionLoading = ref(false);
let fetchTimer: ReturnType<typeof setTimeout> | null = null;
let listController: AbortController | null = null;
let listRequestId = 0;
let previewRequestId = 0;

const hasFilters = computed(() =>
  Boolean(keyword.value.trim()) ||
  Boolean(umoQuery.value.trim()) ||
  selectedBotIds.value.length > 0 ||
  selectedTypes.value.length > 0 ||
  sortValue.value !== 'updated_at:desc',
);
const selectedItems = computed(() => Object.values(selectedByKey.value));
const keyOf = (item: Conversation) => `${item.user_id}\u0000${item.cid}`;
const allPageSelected = computed(() =>
  conversations.value.length > 0 &&
  conversations.value.every((item) => selectedByKey.value[keyOf(item)]),
);
const somePageSelected = computed(() =>
  !allPageSelected.value &&
  conversations.value.some((item) => selectedByKey.value[keyOf(item)]),
);

interface SessionGroup {
  userId: string;
  sample: Conversation;
  items: Conversation[];
  selectedCount: number;
}
const sessionGroups = computed<SessionGroup[]>(() => {
  const groups = new Map<string, Conversation[]>();
  for (const item of conversations.value) {
    const items = groups.get(item.user_id);
    if (items) items.push(item);
    else groups.set(item.user_id, [item]);
  }
  return [...groups].map(([userId, items]) => ({
    userId,
    sample: items[0],
    items,
    selectedCount: items.filter((item) => selectedByKey.value[keyOf(item)]).length,
  }));
});
type Entry =
  | { kind: 'session'; key: string; group: SessionGroup }
  | { kind: 'conversation'; key: string; item: Conversation; grouped: boolean };
const entries = computed<Entry[]>(() => {
  if (!groupBySession.value) {
    return conversations.value.map((item) => ({
      kind: 'conversation' as const, key: keyOf(item), item, grouped: false,
    }));
  }
  const list: Entry[] = [];
  for (const group of sessionGroups.value) {
    list.push({ kind: 'session', key: `session:${group.userId}`, group });
    if (expandedSessions.value[group.userId]) {
      for (const item of group.items) {
        list.push({ kind: 'conversation', key: keyOf(item), item, grouped: true });
      }
    }
  }
  return list;
});

const sortOptions = computed(() => [
  { value: 'updated_at:desc', label: t('data.conversations.sortUpdatedDesc') },
  { value: 'created_at:desc', label: t('data.conversations.sortCreatedDesc') },
  { value: 'updated_at:asc', label: t('data.conversations.sortUpdatedAsc') },
  { value: 'created_at:asc', label: t('data.conversations.sortCreatedAsc') },
]);
const typeOptions = computed(() => [
  { value: 'FriendMessage', label: t('data.conversations.friend') },
  { value: 'GroupMessage', label: t('data.conversations.group') },
]);

function umoInfo(item: Conversation | null): Required<UmoInfo> {
  const umo = item?.user_id || item?.umo_info?.umo || '';
  const parts = umo.split(':');
  const info = item?.umo_info ?? {};
  return {
    umo,
    platform: info.platform || parts[0] || '',
    message_type: info.message_type || parts[1] || '',
    session_id: info.session_id || parts.slice(2).join(':') || umo,
    auto_name: info.auto_name || '',
    user_alias: info.user_alias || '',
    display_name: info.display_name || umo,
  };
}
function identity(item: Conversation): string {
  const info = umoInfo(item);
  return info.user_alias || info.auto_name || info.session_id || info.umo;
}
function typeLabel(item: Conversation): string {
  const type = umoInfo(item).message_type;
  if (type === 'GroupMessage' || type === 'group') return t('data.conversations.group');
  if (type === 'FriendMessage' || type === 'friend' || type === 'private') {
    return t('data.conversations.friend');
  }
  return t('data.conversations.unknownType');
}
function roleLabel(record: HistoryRecord): string {
  return record.knownRole
    ? t(`data.conversations.preview.roles.${record.role}`)
    : record.role === 'unknown'
      ? t('data.conversations.preview.roles.unknown')
      : record.role;
}

watch([keyword, umoQuery], () => {
  listController?.abort();
  if (fetchTimer) clearTimeout(fetchTimer);
  fetchTimer = setTimeout(() => {
    page.value = 1;
    void fetchConversations();
  }, 320);
});
watch([selectedBotIds, selectedTypes, sortValue, groupBySession], () => {
  page.value = 1;
  expandedSessions.value =
    groupBySession.value && activeConversation.value
      ? { [activeConversation.value.user_id]: true }
      : {};
  void fetchConversations();
});

async function fetchFilterOptions() {
  try {
    const response = await conversationApi.filterOptions();
    if (response.data.status === 'ok') {
      availableBots.value = response.data.data?.bots ?? [];
    }
  } catch (error) {
    console.error('Failed to load conversation filter options:', error);
  }
}

async function fetchConversations() {
  listController?.abort();
  const controller = new AbortController();
  const requestId = ++listRequestId;
  listController = controller;
  listLoading.value = true;
  listError.value = '';
  const [sortBy, sortOrder] = sortValue.value.split(':');
  const params: Record<string, string | number | boolean> = {
    page: page.value,
    page_size: pageSize,
    include_history: false,
    sort_by: sortBy,
    sort_order: sortOrder,
    group_by_session: groupBySession.value,
  };
  if (keyword.value.trim()) params.keyword = keyword.value.trim();
  if (umoQuery.value.trim()) params.umo = umoQuery.value.trim();
  if (selectedBotIds.value.length) params.platforms = selectedBotIds.value.join(',');
  if (selectedTypes.value.length) params.message_types = selectedTypes.value.join(',');
  try {
    const response = await conversationApi.list(params, { signal: controller.signal });
    if (requestId !== listRequestId) return;
    if (response.data.status !== 'ok') {
      throw new Error(response.data.message || t('data.conversations.messages.fetchError'));
    }
    const data = response.data.data ?? {};
    conversations.value = Array.isArray(data.conversations) ? data.conversations : [];
    total.value = data.pagination?.total ?? 0;
    totalPages.value = Math.max(data.pagination?.total_pages ?? 1, 1);
    if (activeConversation.value) {
      const current = conversations.value.find(
        (item) => keyOf(item) === keyOf(activeConversation.value!),
      );
      if (current) activeConversation.value = { ...activeConversation.value, ...current };
    }
  } catch (error) {
    if (controller.signal.aborted || requestId !== listRequestId) return;
    listError.value = errorMessage(error, t('data.conversations.messages.fetchError'));
  } finally {
    if (requestId === listRequestId) {
      listLoading.value = false;
      if (listController === controller) listController = null;
    }
  }
}

function resetFilters() {
  keyword.value = '';
  umoQuery.value = '';
  if ('umo' in route.query) {
    const query = { ...route.query };
    delete query.umo;
    void router.replace({ query });
  }
  selectedBotIds.value = [];
  selectedTypes.value = [];
  sortValue.value = 'updated_at:desc';
  page.value = 1;
}

function toggleItem(item: Conversation) {
  const next = { ...selectedByKey.value };
  if (next[keyOf(item)]) delete next[keyOf(item)];
  else next[keyOf(item)] = item;
  selectedByKey.value = next;
}
function togglePage() {
  const next = { ...selectedByKey.value };
  for (const item of conversations.value) {
    if (allPageSelected.value) delete next[keyOf(item)];
    else next[keyOf(item)] = item;
  }
  selectedByKey.value = next;
}
function toggleGroupSelection(group: SessionGroup) {
  const next = { ...selectedByKey.value };
  const all = group.selectedCount === group.items.length;
  for (const item of group.items) {
    if (all) delete next[keyOf(item)];
    else next[keyOf(item)] = item;
  }
  selectedByKey.value = next;
}
function toggleBot(id: string) {
  selectedBotIds.value = selectedBotIds.value.includes(id)
    ? selectedBotIds.value.filter((v) => v !== id)
    : [...selectedBotIds.value, id];
}
function toggleType(value: string) {
  selectedTypes.value = selectedTypes.value.includes(value)
    ? selectedTypes.value.filter((v) => v !== value)
    : [...selectedTypes.value, value];
}

async function openConversation(item: Conversation) {
  rawDialog.value = false;
  activeConversation.value = item;
  records.value = [];
  previewLoading.value = true;
  const requestId = ++previewRequestId;
  try {
    const response = await conversationApi.get(item.user_id, item.cid);
    if (requestId !== previewRequestId) return;
    if (response.data.status !== 'ok') {
      throw new Error(response.data.message || t('data.conversations.messages.historyError'));
    }
    const detail = (response.data.data ?? {}) as Conversation;
    activeConversation.value = { ...item, ...detail };
    records.value = historyRecords(detail.history ?? []);
    rawText.value = JSON.stringify(
      typeof detail.history === 'string'
        ? JSON.parse(detail.history || '[]')
        : (detail.history ?? []),
      null, 2,
    );
  } catch (error) {
    if (requestId !== previewRequestId) return;
    records.value = [];
    toast.error(errorMessage(error, t('data.conversations.messages.historyError')));
  } finally {
    if (requestId === previewRequestId) previewLoading.value = false;
  }
}
function closePreview() {
  previewRequestId += 1;
  rawDialog.value = false;
  activeConversation.value = null;
  records.value = [];
  previewLoading.value = false;
}

function startEditing(item: Conversation) {
  editedConversation.value = item;
  editedTitle.value = item.title ?? '';
  editDialog.value = true;
}
async function saveTitle() {
  if (!editedConversation.value) return;
  actionLoading.value = true;
  try {
    const item = editedConversation.value;
    const response = await conversationApi.update(item.user_id, item.cid, {
      title: editedTitle.value.trim(),
    });
    if (response.data.status !== 'ok') {
      throw new Error(response.data.message || t('data.conversations.messages.saveError'));
    }
    for (const conversation of conversations.value) {
      if (keyOf(conversation) === keyOf(item)) conversation.title = editedTitle.value.trim();
    }
    if (activeConversation.value && keyOf(activeConversation.value) === keyOf(item)) {
      activeConversation.value.title = editedTitle.value.trim();
    }
    editDialog.value = false;
    toast.success(t('data.conversations.messages.saveSuccess'));
  } catch (error) {
    toast.error(errorMessage(error, t('data.conversations.messages.saveError')));
  } finally {
    actionLoading.value = false;
  }
}

async function exportSelected() {
  if (!selectedItems.value.length) return;
  actionLoading.value = true;
  try {
    const response = await conversationApi.export({
      conversations: selectedItems.value.map((item) => ({
        user_id: item.user_id,
        cid: item.cid,
      })),
    });
    const url = URL.createObjectURL(response.data);
    const link = document.createElement('a');
    link.href = url;
    link.download = `moa_conversations_${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast.success(t('data.conversations.messages.exportSuccess'));
  } catch (error) {
    toast.error(errorMessage(error, t('data.conversations.messages.exportError')));
  } finally {
    actionLoading.value = false;
  }
}

async function deleteSelected() {
  if (!selectedItems.value.length) return;
  const confirmed = await confirmStore.confirm({
    title: t('data.conversations.deleteSelected'),
    message: t('data.conversations.messages.batchDeleteConfirm', {
      count: selectedItems.value.length,
    }),
    danger: true,
  });
  if (!confirmed) return;
  actionLoading.value = true;
  const deletingKeys = new Set(selectedItems.value.map(keyOf));
  try {
    const response = await conversationApi.batchDelete({
      conversations: selectedItems.value.map((item) => ({
        user_id: item.user_id,
        cid: item.cid,
      })),
    });
    if (response.data.status !== 'ok') {
      throw new Error(response.data.message || t('data.conversations.messages.batchDeleteError'));
    }
    const result = response.data.data ?? {};
    selectedByKey.value = {};
    if (activeConversation.value && deletingKeys.has(keyOf(activeConversation.value))) {
      closePreview();
    }
    if (conversations.value.length === deletingKeys.size && page.value > 1) page.value -= 1;
    await fetchConversations();
    if (result.failed_count) {
      toast.error(t('data.conversations.messages.batchDeletePartial', {
        deleted: result.deleted_count ?? 0,
        failed: result.failed_count,
      }));
    } else {
      toast.success(t('data.conversations.messages.batchDeleteSuccess', {
        count: result.deleted_count ?? deletingKeys.size,
      }));
    }
  } catch (error) {
    toast.error(errorMessage(error, t('data.conversations.messages.batchDeleteError')));
  } finally {
    actionLoading.value = false;
  }
}

async function copyText(text: string) {
  const ok = await copyToClipboard(text);
  if (ok) toast.success(t('data.conversations.messages.copySuccess'));
  else toast.error(t('data.conversations.messages.copyError'));
}

function changePage(next: number) {
  if (next < 1 || next > totalPages.value || next === page.value) return;
  page.value = next;
  void fetchConversations();
}

onMounted(() => {
  void Promise.all([fetchFilterOptions(), fetchConversations()]);
});
onBeforeUnmount(() => {
  if (fetchTimer) clearTimeout(fetchTimer);
  listController?.abort();
  previewRequestId += 1;
});
</script>

<template>
  <div class="conversations">
    <div class="toolbar">
      <span class="muted">{{ t('data.conversations.total', { total: fmtNum(total, locale) }) }}</span>
      <span class="spacer" />
      <Button variant="text" icon="refresh" :loading="listLoading" @click="fetchConversations">
        {{ t('common.refresh') }}
      </Button>
    </div>

    <Alert v-if="listError" tone="error" class="block-alert">
      {{ listError }}
      <template #actions>
        <Button variant="text" size="sm" @click="fetchConversations">{{ t('common.retry') }}</Button>
      </template>
    </Alert>

    <div class="workspace" :class="{ 'has-preview': activeConversation }">
      <Card padding="lg" class="filter-panel">
        <template #header>
          <Icon name="filter" :size="20" />
          <span>{{ t('data.conversations.filters') }}</span>
          <span class="spacer" />
          <Button v-if="hasFilters" variant="text" size="sm" icon="refresh" @click="resetFilters">
            {{ t('data.conversations.reset') }}
          </Button>
        </template>
        <div class="filter-fields">
          <SearchInput
            v-model="keyword"
            :placeholder="t('data.conversations.keywordPlaceholder')"
          />
          <TextField
            v-model="umoQuery"
            :label="t('data.conversations.umo')"
            :placeholder="t('data.conversations.umoPlaceholder')"
          />
          <div v-if="availableBots.length" class="filter-group">
            <p class="filter-label">{{ t('data.conversations.platforms') }}</p>
            <div class="chip-row">
              <button
                v-for="bot in availableBots"
                :key="bot.id"
                type="button"
                class="chip-button"
                @click="toggleBot(bot.id)"
              >
                <Chip variant="filter" icon="bot" :selected="selectedBotIds.includes(bot.id)">
                  {{ bot.id }}<template v-if="bot.type"> · {{ bot.type }}</template>
                </Chip>
              </button>
            </div>
          </div>
          <div class="filter-group">
            <p class="filter-label">{{ t('data.conversations.messageTypes') }}</p>
            <div class="chip-row">
              <button
                v-for="option in typeOptions"
                :key="option.value"
                type="button"
                class="chip-button"
                @click="toggleType(option.value)"
              >
                <Chip variant="filter" :selected="selectedTypes.includes(option.value)">
                  {{ option.label }}
                </Chip>
              </button>
            </div>
          </div>
          <Select
            :model-value="sortValue"
            :options="sortOptions"
            :label="t('data.conversations.sort')"
            @update:model-value="sortValue = $event"
          />
          <Switch v-model="groupBySession" :label="t('data.conversations.groupBySession')" />
        </div>
      </Card>

      <Card padding="none" class="list-panel">
        <div class="list-toolbar">
          <Checkbox
            :model-value="allPageSelected"
            :indeterminate="somePageSelected"
            :label="t('data.conversations.selectPage')"
            @update:model-value="togglePage"
          />
          <span v-if="selectedItems.length" class="muted">
            {{ t('data.conversations.selected', { count: selectedItems.length }) }}
          </span>
          <span class="spacer" />
          <Button
            variant="tonal" size="sm" icon="download"
            :disabled="!selectedItems.length" :loading="actionLoading"
            @click="exportSelected"
          >
            {{ t('data.conversations.export') }}
          </Button>
          <Button
            variant="danger" size="sm" icon="trash"
            :disabled="!selectedItems.length" :loading="actionLoading"
            @click="deleteSelected"
          >
            {{ t('data.conversations.deleteSelected') }}
          </Button>
        </div>
        <Progress v-if="listLoading" class="list-progress" />
        <div class="conversation-list">
          <template v-for="entry in entries" :key="entry.key">
            <div v-if="entry.kind === 'session'" class="session-row">
              <Checkbox
                :model-value="entry.group.selectedCount === entry.group.items.length"
                :indeterminate="entry.group.selectedCount > 0 && entry.group.selectedCount < entry.group.items.length"
                @update:model-value="toggleGroupSelection(entry.group)"
              />
              <button
                type="button"
                class="session-main"
                @click="expandedSessions[entry.group.userId] = !expandedSessions[entry.group.userId]"
              >
                <Icon
                  :name="expandedSessions[entry.group.userId] ? 'chevronDown' : 'chevronRight'"
                  :size="18"
                />
                <span class="session-identity">{{ identity(entry.group.sample) }}</span>
                <Chip>{{ typeLabel(entry.group.sample) }}</Chip>
                <span class="muted">
                  {{ t('data.conversations.groupCount', { count: entry.group.items.length }) }}
                  <template v-if="entry.group.selectedCount">
                    · {{ t('data.conversations.groupSelected', { count: entry.group.selectedCount }) }}
                  </template>
                </span>
              </button>
            </div>
            <div
              v-else
              class="conversation-row"
              :class="{
                grouped: entry.grouped,
                active: activeConversation && keyOf(activeConversation) === entry.key,
              }"
            >
              <Checkbox
                :model-value="Boolean(selectedByKey[entry.key])"
                @update:model-value="toggleItem(entry.item)"
              />
              <button type="button" class="conversation-main" @click="openConversation(entry.item)">
                <span class="conversation-title">
                  {{ entry.item.title || t('data.conversations.untitled') }}
                </span>
                <span class="conversation-meta">
                  <Chip>{{ typeLabel(entry.item) }}</Chip>
                  <span>{{ identity(entry.item) }}</span>
                  <span v-if="entry.item.platform_id">{{ entry.item.platform_id }}</span>
                  <span>{{ fmtDateTime(entry.item.updated_at, locale) }}</span>
                </span>
              </button>
              <IconButton
                icon="pencil"
                size="sm"
                :label="t('data.conversations.preview.editTitle')"
                @click="startEditing(entry.item)"
              />
            </div>
          </template>
          <EmptyState
            v-if="!entries.length && !listLoading"
            icon="message"
            :title="t('data.conversations.empty')"
          />
        </div>
        <div v-if="totalPages > 1" class="list-footer">
          <Pagination
            :model-value="page"
            :total-pages="totalPages"
            @update:model-value="changePage"
          />
        </div>
      </Card>

      <Card v-if="activeConversation" padding="lg" class="preview-panel">
        <template #header>
          <span class="preview-title">
            {{ activeConversation.title || t('data.conversations.untitled') }}
          </span>
          <span class="spacer" />
          <IconButton
            icon="pencil" size="sm"
            :label="t('data.conversations.preview.editTitle')"
            @click="startEditing(activeConversation)"
          />
          <IconButton
            icon="x" size="sm"
            :label="t('data.conversations.preview.close')"
            @click="closePreview"
          />
        </template>
        <div class="preview-meta">
          <Chip>{{ typeLabel(activeConversation) }}</Chip>
          <span>{{ identity(activeConversation) }}</span>
          <span class="muted">{{ fmtDateTime(activeConversation.updated_at, locale) }}</span>
        </div>
        <div class="preview-umo">
          <code>{{ activeConversation.user_id }}</code>
          <Button variant="text" size="sm" icon="copy" @click="copyText(activeConversation.user_id)">
            {{ t('data.conversations.preview.copyUmo') }}
          </Button>
          <Button variant="text" size="sm" icon="code" @click="rawDialog = true">
            {{ t('data.conversations.preview.rawJson') }}
          </Button>
        </div>
        <Progress v-if="previewLoading" />
        <p class="muted">
          {{ t('data.conversations.preview.messages', { count: records.length }) }}
        </p>
        <div class="history">
          <article
            v-for="(record, index) in records"
            :key="index"
            class="history-record"
            :class="`role-${record.role}`"
          >
            <header>
              <Chip :tone="record.role === 'assistant' ? 'primary' : record.role === 'tool' ? 'warning' : 'neutral'">
                {{ roleLabel(record) }}
              </Chip>
              <code v-if="record.toolCallId" class="tool-call-id">{{ record.toolCallId }}</code>
            </header>
            <template v-for="(part, partIndex) in record.parts" :key="partIndex">
              <p v-if="part.kind === 'text'" class="history-text">{{ part.text }}</p>
              <img
                v-else-if="part.kind === 'image'"
                class="history-image"
                :src="part.text"
                :alt="t('data.conversations.preview.imageAlt')"
                loading="lazy"
              />
              <details v-else-if="part.kind === 'reasoning'" class="history-fold">
                <summary>{{ t('data.conversations.preview.reasoning') }}</summary>
                <p class="history-text">{{ part.text }}</p>
              </details>
              <details v-else-if="part.kind === 'tool'" class="history-fold">
                <summary>
                  {{ t('data.conversations.preview.toolCall') }}
                  <template v-if="part.label"> · {{ part.label }}</template>
                </summary>
                <pre>{{ part.text }}</pre>
              </details>
              <p v-else class="history-text muted">
                {{ t('data.conversations.preview.unsupported') }}
              </p>
            </template>
            <p v-if="!record.parts.length" class="muted">—</p>
          </article>
          <EmptyState
            v-if="!records.length && !previewLoading"
            icon="message"
            :title="t('data.conversations.preview.emptyHistory')"
          />
        </div>
      </Card>
    </div>

    <Dialog
      v-model="editDialog"
      :title="t('data.conversations.preview.editTitle')"
      :width="480"
    >
      <TextField
        v-model="editedTitle"
        :label="t('data.conversations.preview.titleLabel')"
        @enter="saveTitle"
      />
      <template #actions>
        <span class="spacer" />
        <Button variant="text" @click="editDialog = false">{{ t('common.cancel') }}</Button>
        <Button variant="filled" :loading="actionLoading" @click="saveTitle">
          {{ t('common.save') }}
        </Button>
      </template>
    </Dialog>

    <Dialog
      v-model="rawDialog"
      :title="t('data.conversations.preview.rawJson')"
      :width="760"
    >
      <pre class="raw-json">{{ rawText }}</pre>
      <template #actions>
        <span class="spacer" />
        <Button variant="tonal" icon="copy" @click="copyText(rawText)">
          {{ t('data.conversations.preview.copyRaw') }}
        </Button>
        <Button variant="text" @click="rawDialog = false">{{ t('common.close') }}</Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.toolbar { display: flex; align-items: center; gap: var(--moa-space-3); flex-wrap: wrap; margin-bottom: var(--moa-space-4); }
.muted { color: var(--moa-color-on-surface-variant); }
.spacer { flex: 1; }
.block-alert { margin-bottom: var(--moa-space-4); }
.workspace {
  display: grid; grid-template-columns: 300px minmax(0, 1fr);
  gap: var(--moa-space-5); align-items: start;
}
.workspace.has-preview { grid-template-columns: 300px minmax(0, 1fr) minmax(0, 1.1fr); }
.filter-fields { display: flex; flex-direction: column; gap: var(--moa-space-4); }
.filter-label {
  margin: 0 0 var(--moa-space-2); color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-large); font-weight: var(--moa-weight-medium);
}
.chip-row { display: flex; flex-wrap: wrap; gap: var(--moa-space-2); }
.chip-button { border: 0; background: transparent; padding: 0; cursor: pointer; min-height: var(--moa-touch-target); display: inline-flex; align-items: center; }
.list-toolbar {
  display: flex; align-items: center; gap: var(--moa-space-3); flex-wrap: wrap;
  padding: var(--moa-space-3) var(--moa-space-4);
  border-bottom: 1px solid var(--moa-color-outline-variant);
}
.list-progress { border-radius: 0; }
.conversation-list { max-height: calc(100dvh - 360px); min-height: 240px; overflow-y: auto; }
.session-row, .conversation-row {
  display: flex; align-items: center; gap: var(--moa-space-3);
  padding: var(--moa-space-2) var(--moa-space-4);
  border-bottom: 1px solid var(--moa-color-outline-variant);
}
.conversation-row.grouped { padding-inline-start: var(--moa-space-8); }
.conversation-row.active { background: var(--moa-color-secondary-container); }
.session-main, .conversation-main {
  flex: 1; min-width: 0; display: flex; align-items: center; gap: var(--moa-space-2);
  border: 0; background: transparent; padding: var(--moa-space-2) 0;
  text-align: start; cursor: pointer; color: inherit;
}
.conversation-main { flex-direction: column; align-items: stretch; gap: var(--moa-space-1); }
.session-identity, .conversation-title {
  font-weight: var(--moa-weight-medium); overflow-wrap: anywhere;
}
.conversation-meta {
  display: flex; align-items: center; gap: var(--moa-space-2); flex-wrap: wrap;
  color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small);
}
.list-footer {
  display: flex; justify-content: center; padding: var(--moa-space-3);
  border-top: 1px solid var(--moa-color-outline-variant);
}
.preview-title { overflow-wrap: anywhere; }
.preview-meta {
  display: flex; align-items: center; gap: var(--moa-space-2); flex-wrap: wrap;
}
.preview-umo {
  display: flex; align-items: center; gap: var(--moa-space-2); flex-wrap: wrap;
  margin: var(--moa-space-3) 0;
}
.preview-umo code {
  font-family: var(--moa-font-family-mono); font-size: var(--moa-type-body-small);
  overflow-wrap: anywhere;
}
.history {
  display: flex; flex-direction: column; gap: var(--moa-space-3);
  max-height: calc(100dvh - 420px); overflow-y: auto; margin-top: var(--moa-space-3);
}
.history-record {
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-card);
  background: var(--moa-color-surface-container-high);
}
.history-record.role-user { background: var(--moa-color-primary-container); color: var(--moa-color-on-primary-container); }
.history-record header { display: flex; align-items: center; gap: var(--moa-space-2); margin-bottom: var(--moa-space-2); }
.tool-call-id { font-family: var(--moa-font-family-mono); font-size: var(--moa-type-body-small); overflow-wrap: anywhere; }
.history-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; line-height: var(--moa-type-body-large-line); }
.history-image { max-width: 100%; border-radius: var(--moa-radius-md); }
.history-fold summary { cursor: pointer; color: var(--moa-color-primary); }
.history-fold pre, .raw-json {
  white-space: pre-wrap; overflow-wrap: anywhere;
  font-family: var(--moa-font-family-mono); font-size: var(--moa-type-body-small);
}
.raw-json { max-height: 60dvh; overflow-y: auto; margin: 0; }
@media (max-width: 1200px) {
  .workspace, .workspace.has-preview { grid-template-columns: 1fr; }
  .conversation-list, .history { max-height: none; }
}
@media (max-width: 599px) {
  .session-row, .conversation-row { padding-inline: var(--moa-space-3); }
  .conversation-row.grouped { padding-inline-start: var(--moa-space-6); }
  .history-record { padding: var(--moa-space-3); }
  .toolbar > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
</style>
