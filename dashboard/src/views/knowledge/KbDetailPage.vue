<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { knowledgeApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { Button, Card, Chip, EmptyState, Icon, Progress, Tabs, Tile, entityIcon } from '@/ui';
import BindingsTab from './BindingsTab.vue';
import DocumentsTab from './DocumentsTab.vue';
import RetrievalTab from './RetrievalTab.vue';
import SettingsTab from './SettingsTab.vue';

const props = defineProps<{ kbId: string }>();
const emit = defineEmits<{ 'title-change': [title: string] }>();
const { t, locale } = useI18n();
const toast = useToastStore();
const route = useRoute();

type Row = Record<string, any>;

const kbId = computed(() => props.kbId || String(route.params.kbId || ''));
const loading = ref(true);
const loadError = ref(false);
const activeTab = ref('overview');
const kb = ref<Row>({});

const tabs = computed(() => [
  { value: 'overview', label: t('knowledge.detail.tabs.overview'), icon: 'info' as const },
  {
    value: 'documents',
    label: t('knowledge.detail.tabs.documents'),
    icon: 'file' as const,
    badge: kb.value.doc_count || 0,
  },
  { value: 'retrieval', label: t('knowledge.detail.tabs.retrieval'), icon: 'search' as const },
  {
    value: 'bindings',
    label: t('knowledge.detail.tabs.bindings'),
    icon: 'link' as const,
    badge: kb.value.binding_count ?? 0,
  },
  { value: 'settings', label: t('knowledge.detail.tabs.settings'), icon: 'settings' as const },
]);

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

async function load() {
  loading.value = true;
  loadError.value = false;
  try {
    const response = await knowledgeApi.get(kbId.value);
    if (response.data.status === 'ok') {
      kb.value = response.data.data;
      emit('title-change', kb.value.kb_name || '');
    } else {
      loadError.value = true;
      toast.error(response.data.message || t('knowledge.detail.loadError'));
    }
  } catch {
    loadError.value = true;
    toast.error(t('knowledge.detail.loadError'));
  } finally {
    loading.value = false;
  }
}

watch(
  () => kb.value?.kb_name,
  (name) => emit('title-change', name || ''),
);
watch(kbId, load);
onMounted(load);
</script>

<template>
  <div class="kb-detail">
    <div v-if="loading" class="kb-detail-loading">
      <Progress variant="circular" :size="48" />
    </div>
    <Card v-else-if="loadError" variant="filled" padding="lg">
      <EmptyState icon="alert" :title="t('knowledge.detail.loadError')">
        <Button variant="tonal" icon="refresh" @click="load">{{ t('common.retry') }}</Button>
      </EmptyState>
    </Card>
    <template v-else>
      <Tabs v-model="activeTab" :items="tabs" class="kb-detail-tabs" />

      <div v-if="activeTab === 'overview'" class="overview-grid">
        <Card variant="outlined" padding="lg">
          <template #header>
            <h2 class="overview-title">{{ t('knowledge.detail.overview') }}</h2>
          </template>
          <dl class="overview-list">
            <div><dt><Icon name="book" :size="18" />{{ t('knowledge.detail.name') }}</dt><dd>{{ kb.kb_name }}</dd></div>
            <div v-if="kb.description">
              <dt><Icon name="file" :size="18" />{{ t('knowledge.detail.description') }}</dt>
              <dd>{{ kb.description }}</dd>
            </div>
            <div><dt><Icon name="palette" :size="18" />{{ t('knowledge.detail.emoji') }}</dt><dd><Icon :name="entityIcon(kb.emoji, 'book')" :size="22" filled /></dd></div>
            <div><dt><Icon name="calendar" :size="18" />{{ t('knowledge.detail.createdAt') }}</dt><dd>{{ formatDate(kb.created_at) }}</dd></div>
            <div><dt><Icon name="pencil" :size="18" />{{ t('knowledge.detail.updatedAt') }}</dt><dd>{{ formatDate(kb.updated_at) }}</dd></div>
            <div>
              <dt><Icon name="link" :size="18" />{{ t('knowledge.detail.bindingStatus') }}</dt>
              <dd class="overview-binding">
                <Chip variant="filter" :selected="(kb.binding_count ?? 0) > 0">
                  {{
                    (kb.binding_count ?? 0) > 0
                      ? t('knowledge.detail.boundCount', { count: kb.binding_count })
                      : t('knowledge.detail.unbound')
                  }}
                </Chip>
                <Button variant="text" size="sm" @click="activeTab = 'bindings'">
                  {{ t('knowledge.detail.goBindings') }}
                </Button>
              </dd>
            </div>
          </dl>
        </Card>

        <div class="overview-side">
          <div class="tile-grid">
            <Tile
              icon="file"
              :label="String(kb.doc_count || 0)"
              :sublabel="t('knowledge.detail.docCount')"
              @click="activeTab = 'documents'"
            />
            <Tile
              icon="layers"
              :label="String(kb.chunk_count || 0)"
              :sublabel="t('knowledge.detail.chunkCount')"
              @click="activeTab = 'documents'"
            />
          </div>
          <Card variant="outlined" padding="lg">
            <template #header>
              <h2 class="overview-title">{{ t('knowledge.detail.models') }}</h2>
            </template>
            <dl class="overview-list">
              <div>
                <dt><Icon name="sparkles" :size="18" />{{ t('knowledge.detail.embeddingModel') }}</dt>
                <dd>{{ kb.embedding_provider_id || t('knowledge.detail.notSet') }}</dd>
              </div>
              <div>
                <dt><Icon name="listChecks" :size="18" />{{ t('knowledge.detail.rerankModel') }}</dt>
                <dd>{{ kb.rerank_provider_id || t('knowledge.detail.notSet') }}</dd>
              </div>
            </dl>
          </Card>
        </div>
      </div>

      <DocumentsTab
        v-else-if="activeTab === 'documents'"
        :kb-id="kbId"
        :kb="kb"
        @refresh="load"
      />
      <RetrievalTab
        v-else-if="activeTab === 'retrieval'"
        :kb-id="kbId"
        :kb-name="kb.kb_name || ''"
      />
      <BindingsTab v-else-if="activeTab === 'bindings'" :kb-id="kbId" @refresh="load" />
      <SettingsTab v-else-if="activeTab === 'settings'" :kb="kb" @updated="load" />
    </template>
  </div>
</template>

<style scoped>
.kb-detail-loading {
  display: flex; justify-content: center; padding: var(--moa-space-8);
}
.kb-detail-tabs { margin-bottom: var(--moa-space-6); }
.overview-grid {
  display: grid; grid-template-columns: 1fr 1fr; gap: var(--moa-space-4);
  align-items: start;
}
.overview-side { display: flex; flex-direction: column; gap: var(--moa-space-4); }
.tile-grid {
  display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--moa-tile-gap);
}
.overview-title {
  margin: 0; font-size: var(--moa-type-title-large);
  color: var(--moa-color-on-surface); font-weight: var(--moa-weight-medium);
}
.overview-list { margin: 0; display: flex; flex-direction: column; }
.overview-list > div {
  display: grid; grid-template-columns: 160px 1fr; gap: var(--moa-space-3);
  padding: var(--moa-space-3) 0;
  border-top: 1px solid var(--moa-color-outline-variant);
}
.overview-list > div:first-child { border-top: 0; padding-top: 0; }
.overview-list dt {
  display: flex; align-items: center; gap: var(--moa-space-2);
  color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-medium);
}
.overview-list dd {
  margin: 0; color: var(--moa-color-on-surface);
  font-size: var(--moa-type-body-medium); overflow-wrap: anywhere;
}
.overview-binding { display: flex; align-items: center; gap: var(--moa-space-2); flex-wrap: wrap; }
@media (max-width: 820px) {
  .overview-grid { grid-template-columns: 1fr; }
  .overview-list > div { grid-template-columns: 120px 1fr; }
}
@media (max-width: 599px) {
  .overview-list > div { grid-template-columns: 96px minmax(0, 1fr); }
  .kb-detail-tabs { overflow-x: auto; -webkit-overflow-scrolling: touch; }
}
</style>
