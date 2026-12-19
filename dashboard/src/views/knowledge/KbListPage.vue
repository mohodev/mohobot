<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { botApi, knowledgeApi, providerApi } from '@/api/v1';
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
  IconButton,
  Pagination,
  PullToRefresh,
  Skeleton,
  Select,
  TextField,
  entityIcon,
  ENTITY_ICON_CHOICES,
} from '@/ui';
import { kbBindingSummary } from './kbLogic.mjs';

const { t } = useI18n();
const router = useRouter();
const toast = useToastStore();
const confirmStore = useConfirmStore();

type Row = Record<string, any>;

const loading = ref(false);
const loadError = ref(false);
const saving = ref(false);
const kbList = ref<Row[]>([]);
const bots = ref<Row[]>([]);
const page = ref(1);
const pageSize = 20;
const total = ref(0);
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)));

const embeddingProviders = ref<Row[]>([]);
const rerankProviders = ref<Row[]>([]);
const embeddingOptions = computed(() =>
  embeddingProviders.value.map((p) => ({
    value: String(p.id),
    label: `${p.embedding_model || p.id} · ${t('knowledge.form.providerInfo', {
      id: p.id,
      dimensions: p.embedding_dimensions || 'N/A',
    })}`,
  })),
);
const rerankOptions = computed(() => [
  { value: '', label: t('knowledge.form.rerankNone') },
  ...rerankProviders.value.map((p) => ({
    value: String(p.id),
    label: `${p.rerank_model || p.id} (${p.id})`,
  })),
]);

const dialogOpen = ref(false);
const editingKb = ref<Row | null>(null);
const form = reactive({
  kb_name: '',
  description: '',
  emoji: '📚',
  embedding_provider_id: '',
  rerank_provider_id: '',
});
const nameError = computed(() =>
  dialogOpen.value && !form.kb_name.trim() ? t('knowledge.form.nameRequired') : '',
);
const embeddingError = computed(() =>
  dialogOpen.value && !editingKb.value && !form.embedding_provider_id
    ? t('knowledge.form.embeddingRequired')
    : '',
);
const EMOJI_CHOICES = ENTITY_ICON_CHOICES;

function bindingChip(kb: Row): { label: string; title: string; selected: boolean } {
  const summary = kbBindingSummary(kb, bots.value);
  if (summary.status === 'active') {
    return {
      label: t('knowledge.bindingActive', { count: summary.activeBotIds.length }),
      title: `${t('knowledge.bindingActiveHint')} ${summary.activeBotIds.join(', ')}`,
      selected: true,
    };
  }
  if (summary.status === 'bound-disabled') {
    return {
      label: t('knowledge.bindingBoundDisabled', { count: summary.bindingCount }),
      title: t('knowledge.bindingBoundDisabledHint'),
      selected: false,
    };
  }
  return {
    label: t('knowledge.bindingUnbound'),
    title: t('knowledge.bindingUnboundHint'),
    selected: false,
  };
}

async function loadBots() {
  try {
    const response = await botApi.list();
    bots.value = response.data?.data?.bots ?? [];
  } catch {
    // Binding chips degrade to binding counts when bots fail to load.
    bots.value = [];
  }
}

async function load(refreshStats = false) {
  loading.value = true;
  loadError.value = false;
  if (refreshStats) page.value = 1;
  void loadBots();
  try {
    const response = await knowledgeApi.list({
      page: page.value,
      page_size: pageSize,
      refresh_stats: refreshStats,
    });
    if (response.data.status === 'ok') {
      kbList.value = response.data.data.items || [];
      total.value = response.data.data.total || 0;
    } else {
      loadError.value = true;
      toast.error(response.data.message || t('knowledge.loadError'));
    }
  } catch {
    loadError.value = true;
    toast.error(t('knowledge.loadError'));
  } finally {
    loading.value = false;
  }
}

async function loadProviders() {
  try {
    const response = await providerApi.listByProviderType('embedding,rerank');
    if (response.data.status === 'ok') {
      const all = response.data.data || [];
      embeddingProviders.value = all.filter((p: Row) => p.provider_type === 'embedding');
      rerankProviders.value = all.filter((p: Row) => p.provider_type === 'rerank');
    }
  } catch {
    embeddingProviders.value = [];
    rerankProviders.value = [];
  }
}

function openCreate() {
  editingKb.value = null;
  Object.assign(form, {
    kb_name: '',
    description: '',
    emoji: '📚',
    embedding_provider_id: '',
    rerank_provider_id: '',
  });
  dialogOpen.value = true;
}

function openEdit(kb: Row) {
  editingKb.value = kb;
  Object.assign(form, {
    kb_name: kb.kb_name || '',
    description: kb.description || '',
    emoji: kb.emoji || '📚',
    embedding_provider_id: kb.embedding_provider_id || '',
    rerank_provider_id: kb.rerank_provider_id || '',
  });
  dialogOpen.value = true;
}

async function submit() {
  if (nameError.value || embeddingError.value) return;
  saving.value = true;
  const payload = {
    kb_name: form.kb_name.trim(),
    description: form.description,
    emoji: form.emoji || '📚',
    embedding_provider_id: form.embedding_provider_id || null,
    rerank_provider_id: form.rerank_provider_id || null,
  };
  try {
    const response = editingKb.value
      ? await knowledgeApi.update(editingKb.value.kb_id, payload)
      : await knowledgeApi.create(payload);
    if (response.data.status === 'ok') {
      toast.success(
        editingKb.value
          ? t('knowledge.messages.updateSuccess')
          : t('knowledge.messages.createSuccess'),
      );
      dialogOpen.value = false;
      await load();
    } else {
      toast.error(
        response.data.message ||
          (editingKb.value
            ? t('knowledge.messages.updateFailed')
            : t('knowledge.messages.createFailed')),
      );
    }
  } catch {
    toast.error(
      editingKb.value
        ? t('knowledge.messages.updateFailed')
        : t('knowledge.messages.createFailed'),
    );
  } finally {
    saving.value = false;
  }
}

async function remove(kb: Row) {
  const ok = await confirmStore.confirm({
    title: t('knowledge.deleteDialog.title'),
    message: `${t('knowledge.deleteDialog.confirm', { name: kb.kb_name || '' })} ${t('knowledge.deleteDialog.warning')}`,
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  try {
    const response = await knowledgeApi.delete(kb.kb_id);
    if (response.data.status === 'ok') {
      toast.success(t('knowledge.messages.deleteSuccess'));
      if (kbList.value.length === 1 && page.value > 1) page.value -= 1;
      await load();
    } else {
      toast.error(response.data.message || t('knowledge.messages.deleteFailed'));
    }
  } catch {
    toast.error(t('knowledge.messages.deleteFailed'));
  }
}

function openDetail(kb: Row) {
  if (kb.init_error) return;
  router.push({ name: 'NativeKBDetail', params: { kbId: kb.kb_id } });
}

onMounted(() => {
  void load(true);
  void loadProviders();
});
</script>

<template>
  <PullToRefresh :refreshing="loading" @refresh="load()">
  <div class="kb-list-page">
    <div class="kb-toolbar">
      <Button variant="tonal" icon="refresh" :loading="loading" @click="load()">
        {{ t('knowledge.refresh') }}
      </Button>
      <Button icon="plus" @click="openCreate">{{ t('knowledge.create') }}</Button>
    </div>

    <Skeleton v-if="loading && kbList.length === 0" variant="list" :rows="4" />

    <Card v-else-if="loadError && kbList.length === 0" variant="filled" padding="lg">
      <EmptyState icon="alert" :title="t('knowledge.loadError')">
        <Button variant="tonal" icon="refresh" @click="load()">{{ t('common.retry') }}</Button>
      </EmptyState>
    </Card>

    <div v-else-if="kbList.length > 0" class="kb-list">
      <Card
        v-for="kb in kbList"
        :key="kb.kb_id"
        variant="outlined"
        class="kb-row"
        :class="{ 'is-clickable': !kb.init_error }"
        @click="openDetail(kb)"
      >
        <div class="kb-row-main">
          <span class="kb-emoji" aria-hidden="true"><Icon :name="entityIcon(kb.emoji, 'book')" :size="28" filled /></span>
          <div class="kb-row-text">
            <div class="kb-row-title">
              <span class="kb-name">{{ kb.kb_name }}</span>
              <Chip v-if="kb.init_error" variant="filter">{{ t('knowledge.initError') }}</Chip>
              <Chip
                v-else
                variant="filter"
                :selected="bindingChip(kb).selected"
                :title="bindingChip(kb).title"
              >
                {{ bindingChip(kb).label }}
              </Chip>
            </div>
            <Alert v-if="kb.init_error" kind="error" class="kb-error">
              {{ kb.init_error }}
            </Alert>
            <template v-else>
              <p class="kb-desc">{{ kb.description || t('knowledge.noDescription') }}</p>
              <div class="kb-stats">
                <span><Icon name="file" :size="16" />{{ t('knowledge.documentsCount', { count: kb.doc_count || 0 }) }}</span>
                <span><Icon name="layers" :size="16" />{{ t('knowledge.chunksCount', { count: kb.chunk_count || 0 }) }}</span>
              </div>
            </template>
          </div>
          <div class="kb-row-actions" @click.stop>
            <IconButton
              v-if="!kb.init_error"
              icon="pencil"
              :label="t('common.edit')"
              @click="openEdit(kb)"
            />
            <IconButton icon="trash" :label="t('common.delete')" @click="remove(kb)" />
          </div>
        </div>
      </Card>
      <Pagination
        v-if="total > pageSize"
        v-model="page"
        :total-pages="totalPages"
        @update:model-value="load()"
      />
    </div>

    <Card v-else variant="filled" padding="lg">
      <EmptyState icon="book" :title="t('knowledge.empty')" :description="t('knowledge.emptyHint')">
        <Button icon="plus" @click="openCreate">{{ t('knowledge.create') }}</Button>
      </EmptyState>
    </Card>

    <Dialog
      v-model="dialogOpen"
      :title="editingKb ? t('knowledge.form.editTitle') : t('knowledge.form.createTitle')"
      :width="600"
      persistent
    >
      <div class="kb-form">
        <TextField
          v-model="form.kb_name"
          :label="t('knowledge.form.name')"
          :placeholder="t('knowledge.form.namePlaceholder')"
          :hint="t('knowledge.form.nameChangeHint')"
          :error="nameError"
          required
        />
        <div class="kb-emoji-field">
          <TextField v-model="form.emoji" :label="t('knowledge.form.emoji')" />
          <div class="kb-emoji-choices">
            <button
              v-for="emoji in EMOJI_CHOICES"
              :key="emoji"
              type="button"
              class="kb-emoji-choice"
              :class="{ 'is-active': entityIcon(form.emoji, 'book') === emoji }"
              @click="form.emoji = emoji"
            >
              <Icon :name="emoji" :size="20" :filled="entityIcon(form.emoji, 'book') === emoji" />
            </button>
          </div>
        </div>
        <TextField
          v-model="form.description"
          :label="t('knowledge.form.description')"
          :placeholder="t('knowledge.form.descriptionPlaceholder')"
          multiline
          :rows="3"
        />
        <Select
          v-model="form.embedding_provider_id"
          :label="t('knowledge.form.embedding')"
          :options="embeddingOptions"
          :hint="t('knowledge.form.embeddingLockedHint')"
          :error="embeddingError"
          :disabled="editingKb !== null"
          required
        />
        <Select
          v-model="form.rerank_provider_id"
          :label="t('knowledge.form.rerank')"
          :options="rerankOptions"
        />
      </div>
      <template #actions>
        <Button variant="text" @click="dialogOpen = false">{{ t('common.cancel') }}</Button>
        <Button
          :loading="saving"
          :disabled="Boolean(nameError || embeddingError)"
          @click="submit"
        >
          {{ editingKb ? t('knowledge.form.submitEdit') : t('knowledge.form.submitCreate') }}
        </Button>
      </template>
    </Dialog>
  </div>
  </PullToRefresh>
</template>

<style scoped>
.kb-toolbar {
  display: flex; justify-content: flex-end; gap: var(--moa-space-2); flex-wrap: wrap;
  margin-bottom: var(--moa-space-4);
}
.kb-loading {
  display: flex; flex-direction: column; align-items: center; gap: var(--moa-space-3);
  padding: var(--moa-space-8); color: var(--moa-color-on-surface-variant);
}
.kb-list { display: flex; flex-direction: column; gap: var(--moa-space-3); }
.kb-row.is-clickable { cursor: pointer; }
.kb-row-main { display: flex; align-items: flex-start; gap: var(--moa-space-4); }
.kb-emoji { font-size: 28px; line-height: 1.2; }
.kb-row-text { flex: 1; min-width: 0; }
.kb-row-title {
  display: flex; align-items: center; flex-wrap: wrap; gap: var(--moa-space-2);
}
.kb-name {
  font-size: var(--moa-type-title-medium); font-weight: var(--moa-weight-semibold);
  color: var(--moa-color-on-surface);
}
.kb-desc {
  margin: var(--moa-space-1) 0 0; color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.kb-error { margin-top: var(--moa-space-2); }
.kb-stats {
  display: flex; flex-wrap: wrap; gap: var(--moa-space-2) var(--moa-space-4); margin-top: var(--moa-space-2);
  color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small);
}
.kb-stats span { display: inline-flex; align-items: center; gap: var(--moa-space-1); }
.kb-row-actions { display: flex; gap: var(--moa-space-1); }
.kb-form { display: flex; flex-direction: column; gap: var(--moa-space-4); }
.kb-emoji-choices { display: flex; flex-wrap: wrap; gap: var(--moa-space-1); margin-top: var(--moa-space-2); }
.kb-emoji-choice {
  width: var(--moa-touch-target); height: var(--moa-touch-target); border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-md); background: var(--moa-color-surface-container-low);
  font-size: 20px; cursor: pointer;
}
.kb-emoji-choice.is-active {
  background: var(--moa-color-secondary-container);
  border-color: transparent;
}
@media (max-width: 599px) {
  .kb-toolbar > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
  .kb-row-main { gap: var(--moa-space-3); }
  .kb-row-actions { flex-wrap: wrap; }
}
</style>
