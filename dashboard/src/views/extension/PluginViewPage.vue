<script setup lang="ts">
import { useRouter } from 'vue-router';
import { Button } from '@/ui';
import { useI18n } from '@/i18n';
import PluginViewFrame from './components/PluginViewFrame.vue';

defineProps<{ pluginId: string; viewName: string }>();

const router = useRouter();
const { t } = useI18n();
</script>

<template>
  <div class="plugin-view-page">
    <div class="page-head">
      <Button
        variant="text"
        icon="arrowLeft"
        @click="router.push({ name: 'Extensions' })"
      >
        {{ t('extension.pluginView.backToPlugins') }}
      </Button>
      <span class="page-title">{{ pluginId }} · {{ viewName }}</span>
    </div>
    <PluginViewFrame :plugin-id="pluginId" :view-name="viewName" />
  </div>
</template>

<style scoped>
.plugin-view-page {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-4);
  height: 100%;
  min-height: 0;
  width: 100%;
  max-width: var(--moa-content-max-width);
  margin: 0 auto;
}
.page-head {
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
}
.page-title {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
  overflow-wrap: anywhere;
}
@media (max-width: 599px) {
  .page-head { flex-wrap: wrap; }
}
</style>
