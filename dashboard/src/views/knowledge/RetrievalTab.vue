<script setup lang="ts">
import { ref } from 'vue';
import { knowledgeApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { Button, Card, Chip, EmptyState, Progress, Switch, TextField } from '@/ui';

const props = defineProps<{ kbId: string; kbName: string }>();
const { t } = useI18n();
const toast = useToastStore();

type Row = Record<string, any>;

const loading = ref(false);
const query = ref('');
const topK = ref('5');
const debugMode = ref(false);
const results = ref<Row[]>([]);
const hasSearched = ref(false);
const debugVisualize = ref<string | null>(null);

async function search() {
  if (!query.value.trim()) {
    toast.warning(t('knowledge.retrieval.queryRequired'));
    return;
  }
  loading.value = true;
  hasSearched.value = false;
  debugVisualize.value = null;
  try {
    const response = await knowledgeApi.retrieve(props.kbId, {
      query: query.value,
      kb_names: [props.kbName],
      top_k: Number(topK.value) || 5,
      debug: debugMode.value,
    });
    if (response.data.status === 'ok') {
      results.value = response.data.data.results || [];
      hasSearched.value = true;
      if (debugMode.value && response.data.data.visualization) {
        debugVisualize.value = response.data.data.visualization;
      }
      toast.success(t('knowledge.retrieval.success', { count: results.value.length }));
    } else {
      toast.error(response.data.message || t('knowledge.retrieval.failed'));
    }
  } catch {
    toast.error(t('knowledge.retrieval.failed'));
  } finally {
    loading.value = false;
  }
}

function scoreText(result: Row) {
  const score = Number(result.score);
  return Number.isFinite(score) ? score.toFixed(4) : String(result.score ?? '-');
}
</script>

<template>
  <Card variant="outlined" padding="lg">
    <template #header>
      <div>
        <h2 class="retrieval-title">{{ t('knowledge.retrieval.title') }}</h2>
        <p class="retrieval-subtitle">{{ t('knowledge.retrieval.subtitle') }}</p>
      </div>
    </template>
    <Progress v-if="loading" class="retrieval-progress" />
    <div class="retrieval-grid">
      <div>
        <TextField
          v-model="query"
          :label="t('knowledge.retrieval.query')"
          :placeholder="t('knowledge.retrieval.queryPlaceholder')"
          multiline
          :rows="3"
        />
        <img
          v-if="debugVisualize"
          class="retrieval-debug"
          :src="`data:image/png;base64,${debugVisualize}`"
          :alt="t('knowledge.retrieval.debugImageAlt')"
        />
      </div>
      <Card variant="filled" class="retrieval-settings">
        <TextField
          v-model="topK"
          :label="t('knowledge.retrieval.topK')"
          :hint="t('knowledge.retrieval.topKHint')"
          type="number"
        />
        <Switch v-model="debugMode" :label="t('knowledge.retrieval.debug')" />
      </Card>
    </div>
    <div class="retrieval-actions">
      <Button icon="search" :loading="loading" :disabled="!query.trim()" @click="search">
        {{ loading ? t('knowledge.retrieval.searching') : t('knowledge.retrieval.search') }}
      </Button>
    </div>

    <template v-if="hasSearched">
      <div class="retrieval-results-head">
        <h3>{{ t('knowledge.retrieval.results') }}</h3>
        <Chip variant="filter" selected>
          {{ t('knowledge.retrieval.resultsCount', { count: results.length }) }}
        </Chip>
      </div>
      <div v-if="results.length" class="retrieval-results">
        <Card v-for="(result, index) in results" :key="result.chunk_id || index" variant="outlined">
          <div class="result-head">
            <Chip variant="filter" selected>#{{ index + 1 }}</Chip>
            <span class="result-chunk">
              {{ t('knowledge.retrieval.chunkIndex', { index: result.chunk_index }) }}
            </span>
            <Chip icon="file">{{ result.doc_name }}</Chip>
            <Chip>{{ t('knowledge.retrieval.charCount', { count: result.char_count }) }}</Chip>
            <span class="result-score">
              {{ t('knowledge.retrieval.score') }}: {{ scoreText(result) }}
            </span>
          </div>
          <div class="result-content">{{ result.content }}</div>
        </Card>
      </div>
      <EmptyState
        v-else
        icon="search"
        :title="t('knowledge.retrieval.noResults')"
        :description="t('knowledge.retrieval.noResultsHint')"
      />
    </template>
  </Card>
</template>

<style scoped>
.retrieval-title {
  margin: 0; font-size: var(--moa-type-title-large);
  color: var(--moa-color-on-surface); font-weight: var(--moa-weight-medium);
}
.retrieval-subtitle {
  margin: var(--moa-space-1) 0 0; color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
}
.retrieval-progress { margin-bottom: var(--moa-space-3); }
.retrieval-grid {
  display: grid; grid-template-columns: 2fr 1fr; gap: var(--moa-space-4);
}
.retrieval-settings { display: flex; flex-direction: column; gap: var(--moa-space-4); height: fit-content; }
.retrieval-debug {
  width: 100%; margin-top: var(--moa-space-3);
  border-radius: var(--moa-radius-card);
  border: 1px solid var(--moa-color-outline-variant);
}
.retrieval-actions { display: flex; justify-content: flex-end; margin: var(--moa-space-4) 0; }
.retrieval-results-head {
  display: flex; align-items: center; gap: var(--moa-space-3);
  margin-bottom: var(--moa-space-3);
}
.retrieval-results-head h3 {
  margin: 0; font-size: var(--moa-type-title-medium); color: var(--moa-color-on-surface);
}
.retrieval-results { display: flex; flex-direction: column; gap: var(--moa-space-3); }
.result-head {
  display: flex; align-items: center; flex-wrap: wrap; gap: var(--moa-space-2);
  margin-bottom: var(--moa-space-3);
}
.result-chunk { font-weight: var(--moa-weight-medium); color: var(--moa-color-on-surface); }
.result-score { margin-left: auto; color: var(--moa-color-primary); font-weight: var(--moa-weight-semibold); }
.result-content {
  padding: var(--moa-space-4); border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-low);
  color: var(--moa-color-on-surface);
  white-space: pre-wrap; overflow-wrap: anywhere;
  font-size: var(--moa-type-body-medium); line-height: var(--moa-type-body-medium-line);
}
@media (max-width: 760px) {
  .retrieval-grid { grid-template-columns: 1fr; }
}
@media (max-width: 599px) {
  .retrieval-actions > .moa-btn.is-filled { flex: 1 1 100%; }
  .result-content { padding: var(--moa-space-3); }
  .result-score { margin-left: 0; }
}
</style>
