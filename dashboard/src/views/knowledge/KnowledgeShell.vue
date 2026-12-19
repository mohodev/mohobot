<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/i18n';
import { Icon } from '@/ui';

// Knowledge workspace shell: title + breadcrumb for detail routes,
// the child page renders below. Detail pages report their display
// title through the title-change event.
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const detailTitle = ref('');

const isDetail = computed(
  () => route.name === 'NativeKBDetail' || route.name === 'NativeDocumentDetail',
);
const displayTitle = computed(
  () => detailTitle.value || String(route.params.kbId || ''),
);
</script>

<template>
  <div class="kb-shell">
    <header class="kb-head">
      <h1 class="kb-title">
        <button
          v-if="isDetail"
          type="button"
          class="kb-title-parent"
          @click="router.push({ name: 'NativeKBList' })"
        >
          {{ t('knowledge.title') }}
        </button>
        <template v-else>{{ t('knowledge.title') }}</template>
        <template v-if="isDetail">
          <Icon name="chevronRight" :size="22" class="kb-title-sep" />
          <span class="kb-title-current">{{ displayTitle }}</span>
        </template>
      </h1>
      <p class="kb-subtitle">{{ t('knowledge.subtitle') }}</p>
    </header>
    <RouterView @title-change="detailTitle = $event" />
  </div>
</template>

<style scoped>
.kb-shell { max-width: 1040px; margin: 0 auto; width: 100%; min-width: 0; }
@media (min-width: 600px) and (max-width: 839px) {
  .kb-shell { max-width: var(--moa-content-max-width-medium); }
}
.kb-head { margin-bottom: var(--moa-space-6); }
.kb-title {
  display: flex; align-items: center; flex-wrap: wrap; gap: var(--moa-space-1);
  margin: 0 0 var(--moa-space-1);
  font-size: var(--moa-page-title-size);
  line-height: var(--moa-page-title-line);
  font-weight: var(--moa-weight-semibold);
  color: var(--moa-color-on-surface);
}
.kb-title-parent {
  border: 0; background: transparent; cursor: pointer;
  /* 触控 ≥48：padding 扩面，负 margin 抵消视觉位移 */
  min-height: var(--moa-touch-target);
  padding: var(--moa-space-3) var(--moa-space-2);
  margin: calc(-1 * var(--moa-space-3)) calc(-1 * var(--moa-space-2));
  font: inherit; color: inherit;
}
.kb-title-parent:hover { color: var(--moa-color-primary); }
.kb-title-sep { color: var(--moa-color-on-surface-variant); }
.kb-title-current {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.kb-subtitle {
  margin: 0;
  font-size: var(--moa-type-body-medium);
  color: var(--moa-color-on-surface-variant);
}
</style>
