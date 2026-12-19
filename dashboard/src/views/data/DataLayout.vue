<script setup lang="ts">
import { computed, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/i18n';
import { Tabs, type TabItem } from '@/ui';

// Data workspace shell: five tabs over nested routes. The last visited
// tab is remembered under the legacy `data_last_tab` key so /data
// reopens where the user left off (routeTable dataRoot redirect).
const { t } = useI18n();
const route = useRoute();
const router = useRouter();

const TABS: Array<{ value: string; routeName: string; icon: TabItem['icon'] }> = [
  { value: 'statistics', routeName: 'DataStatistics', icon: 'chart' },
  { value: 'conversations', routeName: 'Conversation', icon: 'message' },
  { value: 'logs', routeName: 'Console', icon: 'scroll' },
  { value: 'sessions', routeName: 'DataSessions', icon: 'users' },
  { value: 'trace', routeName: 'DataTrace', icon: 'waypoints' },
];

const items = computed<TabItem[]>(() =>
  TABS.map((tab) => ({
    value: tab.value,
    label: t(`data.tabs.${tab.value}`),
    icon: tab.icon,
  })),
);
const activeTab = computed(() => String(route.meta.dataTab ?? 'statistics'));

watch(
  () => route.meta.dataTab,
  (value) => {
    const tab = TABS.find((item) => item.value === value);
    if (!tab) return;
    try {
      localStorage.setItem('data_last_tab', tab.routeName);
    } catch {
      // storage unavailable: tab memory is best-effort
    }
  },
  { immediate: true },
);

function onTab(value: string) {
  const tab = TABS.find((item) => item.value === value);
  if (tab && tab.value !== activeTab.value) {
    void router.push({ name: tab.routeName });
  }
}
</script>

<template>
  <div class="data-workspace">
    <div class="data-tabs">
      <Tabs :model-value="activeTab" :items="items" @update:model-value="onTab" />
    </div>
    <RouterView />
  </div>
</template>

<style scoped>
.data-workspace { max-width: var(--moa-content-max-width); margin: 0 auto; min-width: 0; }
@media (min-width: 600px) and (max-width: 839px) {
  .data-workspace { max-width: var(--moa-content-max-width-medium); }
}
.data-tabs { margin-bottom: var(--moa-space-5); overflow-x: auto; }
</style>
