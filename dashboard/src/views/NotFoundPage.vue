<script setup lang="ts">
import { computed } from "vue";
import { useRoute } from "vue-router";
import { useI18n } from "@/i18n/composables";

const route = useRoute();
const { t } = useI18n();
const attemptedPath = computed(() => route.fullPath);
</script>

<template>
  <div class="not-found-page">
    <div class="not-found-code" aria-hidden="true">404</div>
    <h1>{{ t("core.navigation.notFoundPage.title") }}</h1>
    <p>{{ t("core.navigation.notFoundPage.description") }}</p>
    <code class="not-found-path">{{ attemptedPath }}</code>
    <v-btn color="primary" variant="flat" to="/welcome">
      {{ t("core.navigation.notFoundPage.backHome") }}
    </v-btn>
  </div>
</template>

<style scoped>
.not-found-page {
  min-height: 60vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  text-align: center;
  padding: 24px;
}
.not-found-code {
  font-size: 64px;
  font-weight: 700;
  line-height: 1;
  opacity: 0.35;
}
.not-found-page h1 {
  font-size: 22px;
  margin: 0;
}
.not-found-page p {
  margin: 0;
  opacity: 0.75;
}
.not-found-path {
  max-width: 100%;
  overflow-wrap: anywhere;
  opacity: 0.6;
}
</style>
