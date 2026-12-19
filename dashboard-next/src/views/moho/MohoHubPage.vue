<script setup lang="ts">
import { useRouter } from 'vue-router';
import { useI18n } from '@/i18n';
import { Alert, Tile, type IconName } from '@/ui';
import PageHead from './components/PageHead.vue';
import BehaviorPanel from './hub/BehaviorPanel.vue';
import CharactersPanel from './hub/CharactersPanel.vue';
import ConfigPublicationPanel from './hub/ConfigPublicationPanel.vue';
import FeatureToggles from './hub/FeatureToggles.vue';
import MemoryGovernance from './hub/MemoryGovernance.vue';
import NeoSkillsPanel from './hub/NeoSkillsPanel.vue';
import OpsPanel from './hub/OpsPanel.vue';
import './page.css';

const { t } = useI18n();
const router = useRouter();

// Entry tiles in QS language; features with their own page link out,
// the rest are panels below (same split as the previous hub).
const ENTRIES: Array<{ key: string; to: string; icon: IconName }> = [
  { key: 'bots', to: '/bots', icon: 'bot' },
  { key: 'world', to: '/persona/world', icon: 'globe' },
  { key: 'device', to: '/persona/device', icon: 'battery' },
  { key: 'affinity', to: '/persona/affinity', icon: 'heart' },
  { key: 'memory', to: '/persona/memory', icon: 'database' },
  { key: 'jargon', to: '/persona/jargon', icon: 'message' },
  { key: 'tasks', to: '/tasks', icon: 'clock' },
  { key: 'models', to: '/models', icon: 'cpu' },
  { key: 'sessions', to: '/data/sessions', icon: 'listChecks' },
  { key: 'users', to: '/settings#access', icon: 'users' },
  { key: 'mcp', to: '/extension/mcp', icon: 'terminal' },
  { key: 'providers', to: '/providers', icon: 'box' },
];
</script>

<template>
  <div class="p7-page">
    <PageHead :title="t('moho.hub.title')" :subtitle="t('moho.hub.subtitle')" />
    <div class="p7-tile-grid">
      <Tile
        v-for="entry in ENTRIES"
        :key="entry.to"
        :icon="entry.icon"
        :label="t(`moho.hub.entries.${entry.key}.title`)"
        :sublabel="t(`moho.hub.entries.${entry.key}.hint`)"
        @click="router.push(entry.to)"
      />
    </div>
    <Alert variant="info">{{ t('moho.hub.broadcastNote') }}</Alert>
    <FeatureToggles />
    <MemoryGovernance />
    <BehaviorPanel />
    <CharactersPanel />
    <NeoSkillsPanel />
    <OpsPanel />
    <ConfigPublicationPanel />
  </div>
</template>
