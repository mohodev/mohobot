<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { skillApi } from "@/api/v1";
import { useModuleI18n } from "@/i18n/composables";
import {
  mergeSkillPatch,
  normalizeSkills,
  skillMatches,
} from "./skillsPage.mjs";

const { tm } = useModuleI18n("features/extension");

interface SkillRow {
  name: string;
  display_name: string;
  description: string;
  enabled: boolean;
  scripts_enabled: boolean;
  scripts_supported: boolean;
  file_count?: number;
  [key: string]: unknown;
}

const skills = ref<SkillRow[]>([]);
const search = ref("");
const loading = ref(false);
const loadFailed = ref(false);
const errorMessage = ref("");
const successMessage = ref("");
const busy = ref<Record<string, boolean>>({});

const filteredSkills = computed(() =>
  skills.value.filter((skill) => skillMatches(skill, search.value)),
);

function errorText(error: unknown, fallback: string): string {
  const e = error as {
    response?: { data?: { message?: string } };
    message?: string;
  };
  return e?.response?.data?.message || e?.message || fallback;
}

async function loadSkills() {
  loading.value = true;
  loadFailed.value = false;
  try {
    const response = await skillApi.list();
    if (response.data?.status === "error") {
      throw new Error(response.data?.message || tm("skills.loadFailed"));
    }
    skills.value = normalizeSkills(response.data?.data ?? []) as SkillRow[];
  } catch (error) {
    loadFailed.value = true;
    errorMessage.value = errorText(error, tm("skills.loadFailed"));
  } finally {
    loading.value = false;
  }
}

async function patchSkill(
  skill: SkillRow,
  field: "enabled" | "scripts_enabled",
  value: boolean,
) {
  const busyKey = `${skill.name}:${field}`;
  if (busy.value[busyKey]) return;
  busy.value = { ...busy.value, [busyKey]: true };
  errorMessage.value = "";
  try {
    const response = field === "enabled"
      ? await skillApi.setEnabled(skill.name, value)
      : await skillApi.setScriptsEnabled(skill.name, value);
    if (response.data?.status === "error") {
      throw new Error(response.data?.message || tm("skills.updateFailed"));
    }
    const merged = mergeSkillPatch(
      skill,
      response.data?.data ?? {},
      { [field]: value },
    ) as SkillRow;
    skills.value = skills.value.map((row) =>
      row.name === skill.name ? merged : row,
    );
    successMessage.value = tm("skills.updateSuccess");
  } catch (error) {
    // Controlled switches: the row keeps its previous value on failure.
    errorMessage.value = errorText(error, tm("skills.updateFailed"));
  } finally {
    busy.value = { ...busy.value, [busyKey]: false };
  }
}

onMounted(() => {
  void loadSkills();
});
</script>

<template>
  <div class="plugin-section-page">
    <div class="mb-4 pt-4 pb-4">
      <div class="d-flex flex-column" style="gap: 6px">
        <h2 class="text-h2 mb-0">{{ tm("tabs.skills") }}</h2>
        <div class="text-body-2 text-medium-emphasis">
          {{ tm("skills.pageSubtitle") }}
        </div>
      </div>
    </div>

    <v-alert
      v-if="errorMessage"
      type="error"
      variant="tonal"
      density="compact"
      closable
      class="mb-4"
      @click:close="errorMessage = ''"
    >
      {{ errorMessage }}
    </v-alert>

    <div class="d-flex align-center ga-3 mb-4">
      <v-text-field
        v-model="search"
        :label="tm('skills.searchPlaceholder')"
        prepend-inner-icon="mdi-magnify"
        density="compact"
        variant="solo-filled"
        flat
        clearable
        hide-details
        single-line
        class="skills-search"
      />
      <v-btn
        variant="tonal"
        size="small"
        prepend-icon="mdi-refresh"
        :loading="loading"
        @click="loadSkills"
      >
        {{ tm("skills.refresh") }}
      </v-btn>
    </div>

    <v-progress-linear v-if="loading" indeterminate color="primary" class="mb-4" />

    <div v-else-if="!loadFailed && skills.length === 0" class="text-center pa-8">
      <v-icon size="64" color="grey-lighten-1">mdi-puzzle-outline</v-icon>
      <p class="text-grey mt-4">{{ tm("skills.empty") }}</p>
      <p class="text-grey text-body-2">{{ tm("skills.emptyHint") }}</p>
    </div>

    <div v-else-if="!loadFailed && filteredSkills.length === 0" class="text-center pa-8">
      <v-icon size="64" color="grey-lighten-1">mdi-magnify</v-icon>
      <p class="text-grey mt-4">{{ tm("skills.noSearchResult") }}</p>
    </div>

    <div v-else class="skills-list">
      <v-card
        v-for="skill in filteredSkills"
        :key="skill.name"
        variant="outlined"
        rounded="lg"
        class="skill-card"
      >
        <div class="skill-card__main">
          <div class="d-flex align-center flex-wrap ga-2">
            <strong>{{ skill.display_name }}</strong>
            <v-chip size="x-small" variant="tonal">{{ skill.name }}</v-chip>
          </div>
          <p class="text-body-2 text-medium-emphasis mt-1 mb-0">
            {{ skill.description || tm("skills.noDescription") }}
          </p>
        </div>

        <div class="skill-card__switches">
          <div class="skill-switch">
            <span class="skill-switch__label">{{ tm("status.enabled") }}</span>
            <v-switch
              :model-value="skill.enabled"
              color="primary"
              inset
              density="compact"
              hide-details
              :loading="busy[`${skill.name}:enabled`]"
              :disabled="busy[`${skill.name}:enabled`]"
              :aria-label="tm('skills.enable')"
              @update:model-value="patchSkill(skill, 'enabled', Boolean($event))"
            />
          </div>

          <div class="skill-switch">
            <span class="skill-switch__label">
              {{ tm("skills.scriptsEnabled") }}
              <span class="skill-switch__hint">
                {{
                  skill.scripts_supported
                    ? tm("skills.scriptsEnabledHint")
                    : tm("skills.scriptsUnsupported")
                }}
              </span>
            </span>
            <v-switch
              :model-value="skill.scripts_enabled"
              color="warning"
              inset
              density="compact"
              hide-details
              :loading="busy[`${skill.name}:scripts_enabled`]"
              :disabled="!skill.scripts_supported || busy[`${skill.name}:scripts_enabled`]"
              :aria-label="tm('skills.scriptsEnabled')"
              @update:model-value="patchSkill(skill, 'scripts_enabled', Boolean($event))"
            />
          </div>
        </div>
      </v-card>
    </div>

    <v-snackbar
      :model-value="Boolean(successMessage)"
      :timeout="3000"
      color="success"
      location="top"
      @update:model-value="successMessage = $event ? successMessage : ''"
    >
      {{ successMessage }}
    </v-snackbar>
  </div>
</template>

<style scoped>
.plugin-section-page {
  margin: 0 auto;
  max-width: 1200px;
  padding: 0 12px;
  width: 100%;
}
.skills-search {
  flex: 1 1 auto;
  min-width: 0;
}
.skills-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-bottom: 24px;
}
.skill-card {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  justify-content: space-between;
  padding: 16px;
}
.skill-card__main {
  flex: 1 1 320px;
  min-width: 0;
}
.skill-card__switches {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.skill-switch {
  align-items: center;
  display: flex;
  gap: 12px;
  justify-content: space-between;
}
.skill-switch__label {
  display: flex;
  flex-direction: column;
  font-size: 0.875rem;
  max-width: 340px;
}
.skill-switch__hint {
  color: rgba(var(--v-theme-on-surface), 0.6);
  font-size: 0.75rem;
}
</style>
