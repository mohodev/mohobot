<template>
  <section class="ai-config-panel">
    <header class="ai-config-panel__header">
      <div class="ai-config-panel__heading">
        <h2 class="ai-config-panel__title">{{ tm('aiSettings.title') }}</h2>
        <p class="ai-config-panel__subtitle">{{ tm('aiSettings.runners.astrbot.summary') }}</p>
      </div>

      <div class="ai-config-panel__actions">
        <label class="ai-enable-control">
          <v-switch
            v-model="aiEnabled"
            color="primary"
            density="compact"
            hide-details
            inset
            :aria-label="tm('aiSettings.enable')"
            :title="tm('aiSettings.enable')"
          />
        </label>

      </div>
    </header>

    <template v-if="aiEnabled">
      <section class="ai-config-panel__section">
        <div class="ai-config-panel__section-heading">
          <div>
            <h3 class="ai-config-panel__section-title">
              <span>{{ tm('aiSettings.localSettingsTitle') }}</span>
              <AstrBotLogo class="ai-config-panel__brand-logo" />
            </h3>
            <p class="ai-config-panel__section-subtitle">
              {{ tm('aiSettings.runners.astrbot.description') }}
            </p>
          </div>
        </div>

        <v-alert
          v-if="unsupportedRunner"
          type="warning"
          variant="tonal"
          density="compact"
          class="mb-4"
        >
          <div>{{ tm('aiSettings.unsupportedRunner', { runtime: unsupportedRunner }) }}</div>
          <v-btn size="small" variant="tonal" class="mt-2" @click="resetUnsupportedRunner">
            {{ tm('aiSettings.resetRunner') }}
          </v-btn>
        </v-alert>

        <template>
          <div
            v-if="visibleLocalTabs.length > 1"
            class="ai-config-tabs"
            role="tablist"
            :aria-label="tm('aiSettings.localSettingsTitle')"
          >
            <button
              v-for="item in visibleLocalTabs"
              :key="item.value"
              type="button"
              class="ai-config-tabs__item"
              :class="{ 'ai-config-tabs__item--active': activeLocalTab === item.value }"
              role="tab"
              :aria-selected="activeLocalTab === item.value"
              @click="activeLocalTab = item.value"
            >
              {{ item.label }}
            </button>
          </div>

          <div class="config-product-groups">
            <AstrBotConfigV4
              v-for="group in activeLocalGroups"
              :key="group.key"
              :metadata="{ [group.key]: group.metadata }"
              :iterable="configData"
              :metadata-key="group.key"
              :search-keyword="searchKeyword"
            />
          </div>
        </template>

      </section>

      <section v-if="commonGroups.length" class="ai-config-panel__section ai-config-panel__section--common">
        <div class="ai-config-panel__section-heading">
          <div>
            <h3 class="ai-config-panel__section-title">{{ tm('aiSettings.common.title') }}</h3>
            <p class="ai-config-panel__section-subtitle">
              {{ tm('aiSettings.common.subtitle') }}
            </p>
          </div>
        </div>

        <div class="config-product-groups">
          <AstrBotConfigV4
            v-for="group in commonGroups"
            :key="group.key"
            :metadata="{ [group.key]: group.metadata }"
            :iterable="configData"
            :metadata-key="group.key"
            :search-keyword="searchKeyword"
          />
        </div>
      </section>
    </template>

    <div v-else class="ai-disabled-state">
      <v-icon size="30">mdi-robot-off-outline</v-icon>
      <div>
        <div class="ai-disabled-state__title">{{ tm('aiSettings.disabled.title') }}</div>
        <div class="ai-disabled-state__subtitle">{{ tm('aiSettings.disabled.subtitle') }}</div>
      </div>
    </div>

  </section>
</template>

<script setup>
import { computed, ref, watch } from 'vue';
import AstrBotLogo from '@/components/chat/ChatUILogo.vue';
import AstrBotConfigV4 from '@/components/shared/AstrBotConfigV4.vue';
import { useModuleI18n } from '@/i18n/composables';

const props = defineProps({
  metadata: {
    type: Object,
    required: true,
    default: () => ({})
  },
  configData: {
    type: Object,
    required: true,
    default: () => ({})
  },
  searchKeyword: {
    type: String,
    default: ''
  }
});

const { tm } = useModuleI18n('features/config');

const activeLocalTab = ref('model');

const aiEnabled = computed({
  get() {
    return props.configData?.provider_settings?.enable !== false;
  },
  set(value) {
    if (!props.configData.provider_settings) {
      props.configData.provider_settings = {};
    }
    props.configData.provider_settings.enable = value;
  }
});

// MohoBot only has the built-in runtime; there is no runner selector.
// A legacy profile may still carry an unsupported agent.runtime (saved
// before the backend started rejecting it): surface that honestly
// instead of pretending that runtime is answering.
const unsupportedRunner = computed(() => {
  const runtime = props.configData?.agent?.runtime;
  return typeof runtime === 'string' && runtime && runtime !== 'astrbot' ? runtime : null;
});

function resetUnsupportedRunner() {
  props.configData.agent = { runtime: 'astrbot' };
}

const localTabs = computed(() => [
  { value: 'model', label: tm('aiSettings.tabs.model') },
  { value: 'persona', label: tm('aiSettings.tabs.persona') },
  { value: 'capabilities', label: tm('aiSettings.tabs.capabilities') },
  { value: 'advanced', label: tm('aiSettings.tabs.advanced') }
]);

function filterMetadataGroup(groupKey, itemFilter, overrides = {}) {
  const source = props.metadata?.[groupKey];
  if (!source) return null;
  const items = Object.fromEntries(
    Object.entries(source.items || {}).filter(([itemKey, itemMeta]) => (
      itemFilter(itemKey, itemMeta)
    ))
  );
  if (Object.keys(items).length === 0) return null;
  return {
    key: groupKey,
    metadata: {
      ...source,
      ...overrides,
      items
    }
  };
}

const localTabGroups = computed(() => {
  const modelGroup = filterMetadataGroup(
    'ai',
    (itemKey) => itemKey.startsWith('agent.config.model.'),
    {
      description: tm('aiSettings.groups.model'),
      hint: tm('aiSettings.groups.modelHint')
    }
  );
  const executionGroup = filterMetadataGroup(
    'others',
    (itemKey) => itemKey.startsWith('agent.config.misc.'),
    {
      description: tm('aiSettings.groups.execution'),
      hint: tm('aiSettings.groups.executionHint')
    }
  );

  return {
    model: [modelGroup].filter(Boolean),
    persona: props.metadata?.persona
      ? [{ key: 'persona', metadata: props.metadata.persona }]
      : [],
    capabilities: [
      'websearch',
      'agent_computer_use',
      'subagents',
      'knowledgebase',
      'proactive_capability'
    ].filter((key) => props.metadata?.[key]).map((key) => ({
      key,
      metadata: props.metadata[key]
    })),
    advanced: [
      props.metadata?.truncate_and_compress
        ? { key: 'truncate_and_compress', metadata: props.metadata.truncate_and_compress }
        : null,
      executionGroup
    ].filter(Boolean)
  };
});

// Tabs with no metadata-backed fields (persona/capabilities/advanced
// today) are not rendered at all instead of opening onto an empty pane.
const visibleLocalTabs = computed(() => (
  localTabs.value.filter((item) => (localTabGroups.value[item.value] || []).length > 0)
));

const activeLocalGroups = computed(() => {
  const active = localTabGroups.value[activeLocalTab.value];
  if (active?.length) return active;
  const firstVisible = visibleLocalTabs.value[0];
  return firstVisible ? localTabGroups.value[firstVisible.value] : [];
});

const commonGroups = computed(() => [
  filterMetadataGroup(
    'ai',
    (itemKey) => !itemKey.startsWith('agent.config.'),
    {
      description: tm('aiSettings.groups.storedOnly'),
      hint: tm('aiSettings.groups.storedOnlyHint')
    }
  ),
  filterMetadataGroup(
    'others',
    (itemKey) => !itemKey.startsWith('agent.config.'),
    {
      description: tm('aiSettings.groups.behavior'),
      hint: tm('aiSettings.groups.behaviorHint')
    }
  )
].filter(Boolean));

watch(visibleLocalTabs, (tabs) => {
  if (tabs.length && !tabs.some((item) => item.value === activeLocalTab.value)) {
    activeLocalTab.value = tabs[0].value;
  }
});
</script>

<style scoped>
.ai-config-panel {
  min-width: 0;
}

.ai-config-panel__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 30px;
}

.ai-config-panel__heading {
  min-width: 0;
}

.ai-config-panel__title {
  margin: 0;
  color: rgb(var(--v-theme-on-surface));
  font-size: 1.34rem;
  font-weight: 780;
  letter-spacing: 0;
  line-height: 1.25;
}

.ai-config-panel__subtitle,
.ai-config-panel__section-subtitle {
  margin: 5px 0 0;
  color: rgba(var(--v-theme-on-surface), 0.62);
  font-size: 0.78rem;
  line-height: 1.45;
}

.ai-config-panel__actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}

.ai-enable-control {
  display: flex;
  align-items: center;
  cursor: pointer;
}

.ai-enable-control :deep(.v-switch) {
  flex: 0 0 auto;
}

.ai-config-panel__section {
  min-width: 0;
}

.ai-config-panel__section--common {
  margin-top: 32px;
  padding-top: 28px;
  border-top: 1px solid rgba(17, 24, 39, 0.09);
}

.ai-config-panel__section-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 12px;
}

.ai-config-panel__section-title {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  color: rgb(var(--v-theme-on-surface));
  font-size: 1.04rem;
  font-weight: 760;
  line-height: 1.32;
}

.ai-config-panel__brand-logo {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
}

.ai-config-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 14px;
  overflow-x: auto;
}

.ai-config-tabs__item {
  flex: 0 0 auto;
  min-height: 30px;
  padding: 5px 12px;
  border: 0;
  border-radius: var(--astrbot-radius-control);
  background: transparent;
  color: rgba(var(--v-theme-on-surface), 0.58);
  cursor: pointer;
  font: inherit;
  font-size: 0.78rem;
  font-weight: 650;
}

.ai-config-tabs__item:hover {
  color: rgb(var(--v-theme-on-surface));
  background: rgba(var(--v-theme-on-surface), 0.045);
}

.ai-config-tabs__item--active {
  color: rgb(var(--v-theme-on-surface));
  background: rgba(var(--v-theme-on-surface), 0.08);
  font-weight: 740;
}

.ai-disabled-state {
  display: flex;
  align-items: center;
  gap: 14px;
  min-height: 88px;
  padding: 16px 18px;
  border: 1px solid rgba(17, 24, 39, 0.13);
  border-radius: var(--astrbot-radius-card);
  color: rgba(var(--v-theme-on-surface), 0.5);
  background: rgb(var(--v-theme-surface));
}

.ai-disabled-state__title {
  color: rgba(var(--v-theme-on-surface), 0.78);
  font-size: 0.88rem;
  font-weight: 700;
}

.ai-disabled-state__subtitle {
  margin-top: 3px;
  font-size: 0.78rem;
  line-height: 1.45;
}

@media (max-width: 600px) {
  .ai-config-panel__header {
    align-items: stretch;
    flex-direction: column;
    gap: 14px;
  }

  .ai-config-panel__actions {
    justify-content: space-between;
  }

  .ai-enable-control {
    flex: 1;
  }
}
</style>
