<template>
  <div class="persona-page">
    <nav class="persona-tabs" role="tablist" :aria-label="t('core.navigation.persona')">
      <RouterLink
        v-for="tab in tabs"
        :key="tab.value"
        v-slot="{ href, navigate }"
        custom
        :to="{ name: tab.routeName }"
      >
        <a
          :href="href"
          class="data-tab"
          :class="{ 'data-tab--active': activeTab === tab.value }"
          role="tab"
          :aria-selected="activeTab === tab.value"
          @click="navigate"
        >
          <component :is="tab.icon" :size="16" :stroke-width="1.8" aria-hidden="true" />
          <span>{{ tab.label }}</span>
        </a>
      </RouterLink>
    </nav>
    <RouterView />
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { RouterLink, RouterView, useRoute } from "vue-router";
import {
  Brain,
  Globe,
  Heart,
  MessagesSquare,
  Smartphone,
  Users,
} from "@lucide/vue";
import { useI18n } from "@/i18n/composables";

const { t } = useI18n();
const route = useRoute();

// AstrBot has a single Persona entry. MohoBot's persona-domain views
// (world/device/affinity/memory/jargon) are tabs of this workspace,
// not separate top-level pages.
const tabs = computed(() => [
  { value: "personas", label: t("core.navigation.persona"), routeName: "PersonaList", icon: Users },
  { value: "world", label: t("core.navigation.world"), routeName: "PersonaWorld", icon: Globe },
  { value: "device", label: t("core.navigation.device"), routeName: "PersonaDevice", icon: Smartphone },
  { value: "affinity", label: t("core.navigation.affinity"), routeName: "PersonaAffinity", icon: Heart },
  { value: "memory", label: t("core.navigation.memory"), routeName: "PersonaMemory", icon: Brain },
  { value: "jargon", label: t("core.navigation.jargon"), routeName: "PersonaJargon", icon: MessagesSquare },
]);

const activeTab = computed(() => String(route.meta.personaTab || "personas"));
</script>

<style scoped>
.persona-page {
  margin: 0 auto;
  max-width: 1200px;
  padding: 24px;
  width: 100%;
}

.persona-tabs {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}

@media (max-width: 768px) {
  .persona-page {
    padding: 16px;
  }
}
</style>
