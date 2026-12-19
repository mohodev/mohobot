<script setup lang="ts">
import { computed } from 'vue';
import { RouterView, useRoute, useRouter } from 'vue-router';
import { Tabs } from '@/ui';
import { useI18n } from '@/i18n';

// Plugin workspace shell: installed plugins / skills / MCP / behavior.
// The market lives inside the plugins page as a second tab (honest
// incompatibility notice), matching the old workspace layout.
const route = useRoute();
const router = useRouter();
const { t } = useI18n();

const tabRoutes: Record<string, string> = {
  installed: 'Extensions',
  skills: 'ExtensionSkills',
  mcp: 'ExtensionMcp',
  components: 'ExtensionComponents',
};

const activeTab = computed(() => {
  const name = String(route.name || '');
  if (name === 'ExtensionSkills') return 'skills';
  if (name === 'ExtensionMcp') return 'mcp';
  if (name === 'ExtensionComponents') return 'components';
  return 'installed';
});

const showTabs = computed(() => route.name !== 'ExtensionDetails');

function onTabChange(tab: string) {
  const name = tabRoutes[tab];
  if (name && route.name !== name) void router.push({ name });
}
</script>

<template>
  <div class="workspace">
    <header class="workspace-head">
      <div>
        <h1>{{ t('extension.title') }}</h1>
        <p>{{ t('extension.subtitle') }}</p>
      </div>
    </header>
    <Tabs
      v-if="showTabs"
      :model-value="activeTab"
      :items="[
        { value: 'installed', label: t('extension.tabs.installed'), icon: 'puzzle' },
        { value: 'skills', label: t('extension.tabs.skills'), icon: 'sparkles' },
        { value: 'mcp', label: t('extension.tabs.mcp'), icon: 'server' },
        { value: 'components', label: t('extension.tabs.components'), icon: 'sliders' },
      ]"
      @update:model-value="onTabChange"
    />
    <RouterView />
  </div>
</template>

<style scoped>
.workspace {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-5);
  max-width: var(--moa-content-max-width);
  margin: 0 auto;
  width: 100%;
}
.workspace-head h1 {
  margin: 0;
  font-size: var(--moa-type-headline-small);
  line-height: var(--moa-type-headline-small-line);
}
.workspace-head p {
  margin: var(--moa-space-1) 0 0;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
}
</style>
