<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/i18n';
import { Tabs } from '@/ui';

// Persona workspace shell: personas plus the moa persona-domain views
// (world/device/affinity/memory/jargon) as tabs of one workspace.
const { t } = useI18n();
const route = useRoute();
const router = useRouter();

const tabs = computed(() => [
  { value: 'personas', label: t('persona.tabs.personas'), icon: 'users' as const, routeName: 'PersonaList' },
  { value: 'world', label: t('persona.tabs.world'), icon: 'globe' as const, routeName: 'PersonaWorld' },
  { value: 'device', label: t('persona.tabs.device'), icon: 'smartphone' as const, routeName: 'PersonaDevice' },
  { value: 'affinity', label: t('persona.tabs.affinity'), icon: 'heart' as const, routeName: 'PersonaAffinity' },
  { value: 'memory', label: t('persona.tabs.memory'), icon: 'brain' as const, routeName: 'PersonaMemory' },
  { value: 'jargon', label: t('persona.tabs.jargon'), icon: 'message' as const, routeName: 'PersonaJargon' },
]);
const activeTab = computed(() => String(route.meta.personaTab || 'personas'));

function onTab(value: string) {
  const tab = tabs.value.find((item) => item.value === value);
  if (tab) router.push({ name: tab.routeName });
}
</script>

<template>
  <div class="persona-shell">
    <Tabs
      :model-value="activeTab"
      :items="tabs"
      class="persona-tabs"
      @update:model-value="onTab"
    />
    <RouterView />
  </div>
</template>

<style scoped>
.persona-shell { max-width: 1200px; margin: 0 auto; width: 100%; min-width: 0; }
@media (min-width: 600px) and (max-width: 839px) {
  .persona-shell { max-width: var(--moa-content-max-width-medium); }
}
@media (max-width: 599px) {
  .persona-tabs { overflow-x: auto; -webkit-overflow-scrolling: touch; }
}
.persona-tabs { margin-bottom: var(--moa-space-5); }
</style>
