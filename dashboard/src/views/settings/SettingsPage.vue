<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Button,
  Card,
  Chip,
  Dialog,
  Icon,
  Progress,
  Select,
  Switch,
  Tabs,
  TextField,
  type IconName,
} from '@/ui';
import { LOCALES, LOCALE_LABELS, useI18n, type Locale } from '@/i18n';
import { statsApi, systemConfigApi, updatesApi } from '@/api/v1';
import { getSessionUsername } from '@/api/http';
import { useAppearanceStore, type ThemeMode } from '@/stores/appearance';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import {
  SECTION_HASHES,
  SETTINGS_SECTIONS,
  SYSTEM_CONFIG_GROUPS,
  normalizeOptIn,
  optInButtonDisabled,
  optInsFromVersion,
  readChatNavigationInSidebar,
  sectionFromHash,
  serverClockPreview,
  setConfigValue,
  writeChatNavigationInSidebar,
  UPDATE_OPT_IN_ENV,
  type OptInStatus,
  type SettingsSection,
} from './settingsLib.mjs';
import SystemConfigGroups, {
  type ConfigFieldMeta,
} from './SystemConfigGroups.vue';
import TotpPanel from './TotpPanel.vue';
import StorageCleanup from './StorageCleanup.vue';
import ProbePanel from './ProbePanel.vue';
import UsersPanel from './UsersPanel.vue';
import ApiKeysPanel from './ApiKeysPanel.vue';
import BackupPanel from './BackupPanel.vue';
import DiagnosticsDialog from './DiagnosticsDialog.vue';
import {
  desktopRestartCapable,
  reloadWithCacheBuster,
  restartAndWait,
} from './restart';
import './settings.css';

// Settings page (P8): six sections — general / appearance / security /
// maintenance / access / resources. Legacy hashes #system-config and
// #access (and the old #settings-* spellings) keep landing correctly.
const { t, locale, setLocale } = useI18n();
const route = useRoute();
const router = useRouter();
const toast = useToastStore();
const confirm = useConfirmStore();
const appearance = useAppearanceStore();

const section = ref<SettingsSection>(sectionFromHash(route.hash));
watch(
  () => route.hash,
  (hash) => {
    section.value = sectionFromHash(hash);
  },
);
function selectSection(next: SettingsSection) {
  section.value = next;
  const hash = SECTION_HASHES[next];
  if (route.hash !== hash) {
    void router.replace({ path: route.path, hash });
  }
}

const SECTION_ICONS: Record<SettingsSection, IconName> = {
  general: 'sliders',
  appearance: 'palette',
  security: 'shield',
  maintenance: 'wrench',
  access: 'users',
  resources: 'info',
};

// --- System config ---------------------------------------------------------
const configData = ref<Record<string, unknown>>({});
const configItems = ref<Record<string, ConfigFieldMeta>>({});
const configLoading = ref(false);
const configSaving = ref(false);
const configSnapshot = ref('{}');
const restartRequired = ref(false);
let autosaveTimer: ReturnType<typeof setTimeout> | null = null;

const serverUtcEpochMs = ref<number | null>(null);
const serverUtcOffsetMinutes = ref<number | null>(null);
const clockAnchorMs = ref<number | null>(null);
const clockTickMs = ref<number | null>(null);
let clockTimer: ReturnType<typeof setInterval> | null = null;

const clockPreview = computed(() => {
  if (
    serverUtcEpochMs.value === null ||
    serverUtcOffsetMinutes.value === null ||
    clockAnchorMs.value === null ||
    clockTickMs.value === null
  ) {
    return null;
  }
  return serverClockPreview(
    serverUtcEpochMs.value,
    serverUtcOffsetMinutes.value,
    clockTickMs.value - clockAnchorMs.value,
  );
});

const generalGroups = computed(() =>
  SYSTEM_CONFIG_GROUPS.filter((group) => group.section === 'general'),
);
const securityGroups = computed(() =>
  SYSTEM_CONFIG_GROUPS.filter((group) => group.section === 'security'),
);
const configHasChanges = computed(
  () => JSON.stringify(configData.value || {}) !== configSnapshot.value,
);

function anchorServerClock(data: any) {
  const parsedTime = Date.parse(data?.server_utc_time || '');
  const parsedOffset = Number(data?.server_utc_offset_minutes);
  serverUtcEpochMs.value = Number.isNaN(parsedTime) ? null : parsedTime;
  serverUtcOffsetMinutes.value = Number.isFinite(parsedOffset)
    ? parsedOffset
    : null;
  clockAnchorMs.value =
    serverUtcEpochMs.value === null ? null : performance.now();
  clockTickMs.value = clockAnchorMs.value;
}

async function loadSystemConfig() {
  configLoading.value = true;
  try {
    const res = await systemConfigApi.get();
    if (res.data.status !== 'ok') {
      toast.error(res.data.message || t('settings.config.loadFailed'));
      return;
    }
    configData.value = res.data.data?.config || {};
    configItems.value =
      res.data.data?.metadata?.system_group?.metadata?.system?.items || {};
    anchorServerClock(res.data.data);
    configSnapshot.value = JSON.stringify(configData.value || {});
    restartRequired.value = false;
  } catch (error: any) {
    toast.error(error?.response?.data?.message || t('settings.config.loadFailed'));
  } finally {
    configLoading.value = false;
  }
}

async function saveSystemConfig() {
  if (configSaving.value || configLoading.value || !configHasChanges.value) {
    return;
  }
  configSaving.value = true;
  const payload = JSON.parse(JSON.stringify(configData.value || {}));
  try {
    const res = await systemConfigApi.update(payload, {
      validateStatus: (status: number) =>
        (status >= 200 && status < 300) || status === 401,
    });
    if (res.data.status !== 'ok') {
      toast.error(res.data.message || t('settings.config.saveFailed'));
      return;
    }
    configSnapshot.value = JSON.stringify(payload);
    // Only claim a restart applies changes when the backend says a field
    // with a runtime consumer actually changed.
    restartRequired.value = res.data.data?.restart_required === true;
    const storedOnlyChanged = res.data.data?.stored_only_fields || [];
    if (storedOnlyChanged.length > 0 && !restartRequired.value) {
      toast.warning(t('settings.config.savedStoredOnly'));
    } else {
      toast.success(res.data.message || t('settings.config.saved'));
    }
    try {
      const timeRes = await systemConfigApi.get();
      if (timeRes.data.status === 'ok') anchorServerClock(timeRes.data.data);
    } catch {
      // Keep the previous preview anchor.
    }
  } catch (error: any) {
    toast.error(error?.response?.data?.message || t('settings.config.saveFailed'));
  } finally {
    configSaving.value = false;
    if (configHasChanges.value) scheduleAutosave();
  }
}

function scheduleAutosave(delay = 700) {
  if (configLoading.value) return;
  if (autosaveTimer) clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    autosaveTimer = null;
    void saveSystemConfig();
  }, delay);
}

function onConfigUpdate(key: string, value: unknown) {
  configData.value = setConfigValue(configData.value, key, value);
  scheduleAutosave();
}

// --- Appearance ------------------------------------------------------------
const themeModeItems = computed(() => [
  { value: 'light', label: t('shell.themeLight'), icon: 'sun' as IconName },
  { value: 'dark', label: t('shell.themeDark'), icon: 'moon' as IconName },
  { value: 'system', label: t('shell.themeSystem'), icon: 'monitor' as IconName },
]);
const SEED_PRESETS = [
  '#6750A4',
  '#0061A4',
  '#006A6A',
  '#386A20',
  '#8C5000',
  '#BA1A1A',
  '#984061',
  '#5B5BD6',
];
const seedInput = ref(appearance.seed);
const seedError = ref('');
watch(
  () => appearance.seed,
  (seed) => {
    seedInput.value = seed;
  },
);
function applySeedInput() {
  if (appearance.trySetSeed(seedInput.value)) {
    seedError.value = '';
  } else {
    seedError.value = t('settings.appearance.seedInvalid');
  }
}
const localeOptions = LOCALES.map((value) => ({
  value,
  label: LOCALE_LABELS[value],
}));

const chatNavInSidebar = ref(
  readChatNavigationInSidebar(
    typeof localStorage !== 'undefined' ? localStorage : null,
    getSessionUsername() || 'guest',
  ),
);
function setChatNav(value: boolean) {
  chatNavInSidebar.value = writeChatNavigationInSidebar(
    typeof localStorage !== 'undefined' ? localStorage : null,
    getSessionUsername() || 'guest',
    value,
  );
}

// --- Maintenance: opt-ins, restart, update ---------------------------------
const optIns = ref<{ restart: OptInStatus | null; update: OptInStatus | null }>({
  restart: null,
  update: null,
});
const desktopCapable = ref(false);
const backendVersion = ref('');
const restartDisabled = computed(() =>
  optInButtonDisabled(optIns.value.restart, desktopCapable.value),
);
const updateDisabled = computed(
  () => optInButtonDisabled(optIns.value.update) || updateApplying.value,
);
const backupOpen = ref(false);
const diagnosticsOpen = ref(false);
const restartWaiting = ref(false);
const restartWaitFailed = ref(false);
let restartCancelled = false;

const updateChecking = ref(false);
const updateApplying = ref(false);
const updateCheckResult = ref<any>(null);
const updateStatusMessage = ref('');
const updateSummary = computed(() => {
  const result = updateCheckResult.value;
  if (!result) return '';
  if (result.has_update === true) return t('settings.maintenance.updateHasUpdate');
  if (result.has_update === false) return t('settings.maintenance.updateUpToDate');
  return t('settings.maintenance.updateUnknown', {
    state: result.state || 'unknown',
  });
});

async function loadOptIns() {
  try {
    const [versionRes, desktop] = await Promise.all([
      statsApi.version(),
      desktopRestartCapable(),
    ]);
    const data = versionRes?.data?.data;
    optIns.value = optInsFromVersion(data);
    backendVersion.value = String(data?.version || data?.dashboard_version || '');
    desktopCapable.value = desktop;
  } catch {
    // Status unknown: buttons stay enabled and the backend refusal
    // (with how-to-enable) is surfaced on click instead.
  }
}

async function doRestart() {
  if (restartDisabled.value) return;
  if (
    !(await confirm.confirm({
      title: t('settings.maintenance.restartConfirm'),
      danger: true,
    }))
  ) {
    return;
  }
  restartCancelled = false;
  restartWaitFailed.value = false;
  restartWaiting.value = true;
  try {
    const result = await restartAndWait(() => restartCancelled);
    if (result === 'restarted') {
      reloadWithCacheBuster();
      return;
    }
    if (result === 'timeout') restartWaitFailed.value = true;
  } catch (error: any) {
    toast.error(
      error?.response?.data?.message ||
        error?.message ||
        t('settings.maintenance.restartFailed'),
    );
    restartWaiting.value = false;
  }
}

async function checkForUpdate() {
  updateChecking.value = true;
  try {
    const res = await updatesApi.check();
    const data = res?.data?.data;
    updateCheckResult.value = data || null;
    const optIn = normalizeOptIn(data?.dashboard_update, UPDATE_OPT_IN_ENV);
    if (optIn) optIns.value = { ...optIns.value, update: optIn };
  } catch (error: any) {
    toast.error(
      error?.response?.data?.message || t('settings.maintenance.updateCheckFailed'),
    );
  } finally {
    updateChecking.value = false;
  }
}

async function applyUpdate() {
  if (
    !(await confirm.confirm({
      title: t('settings.maintenance.updateConfirm'),
      danger: true,
    }))
  ) {
    return;
  }
  updateApplying.value = true;
  updateStatusMessage.value = '';
  try {
    const res = await updatesApi.applyCore();
    if (res?.data?.status !== 'ok') {
      throw new Error(res?.data?.message || t('settings.maintenance.updateApplyFailed'));
    }
    const taskId = res?.data?.data?.task_id;
    updateStatusMessage.value = t('settings.maintenance.updateStarted', {
      task: taskId || 'current',
    });
    // Poll progress until the guarded flow settles; no percentage
    // exists, so only the terminal state is reported.
    for (let attempt = 0; attempt < 720; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const progress = await updatesApi.progress(taskId || 'current');
      const data = progress?.data?.data;
      if (data?.status === 'completed') {
        updateStatusMessage.value = t('settings.maintenance.updateCompleted');
        toast.success(updateStatusMessage.value);
        return;
      }
      if (data?.status === 'failed') {
        updateStatusMessage.value = t('settings.maintenance.updateFailed', {
          log: data.log_file || '',
        });
        toast.error(updateStatusMessage.value);
        return;
      }
    }
  } catch (error: any) {
    const message =
      error?.response?.data?.message ||
      error?.message ||
      t('settings.maintenance.updateApplyFailed');
    updateStatusMessage.value = message;
    toast.error(message);
  } finally {
    updateApplying.value = false;
  }
}

function openExternal(url: string) {
  window.open(url, '_blank', 'noopener,noreferrer');
}

onMounted(() => {
  void loadSystemConfig();
  void loadOptIns();
  clockTimer = setInterval(() => {
    clockTickMs.value = performance.now();
  }, 1000);
});
onUnmounted(() => {
  if (clockTimer) clearInterval(clockTimer);
  if (autosaveTimer) clearTimeout(autosaveTimer);
  restartCancelled = true;
});
</script>

<template>
  <div class="set-page">
    <h1 class="set-title">{{ t('settings.title') }}</h1>
    <div class="set-layout">
      <nav class="set-nav" :aria-label="t('settings.title')">
        <button
          v-for="item in SETTINGS_SECTIONS"
          :key="item"
          type="button"
          class="set-nav-item"
          :class="{ 'is-active': section === item }"
          :aria-pressed="section === item"
          @click="selectSection(item)"
        >
          <Icon :name="SECTION_ICONS[item]" :size="20" />
          <span>{{ t(`settings.section.${item}`) }}</span>
        </button>
      </nav>

      <main class="set-main">
        <div class="set-section-head">
          <h2>{{ t(`settings.section.${section}`) }}</h2>
          <p>{{ t(`settings.sectionHint.${section}`) }}</p>
        </div>

        <div v-if="restartRequired" class="set-alert is-warning" role="status">
          <div class="set-actions" style="justify-content: space-between">
            <span>{{ t('settings.config.restartRequired') }}</span>
            <Button
              variant="tonal"
              size="sm"
              icon="refresh"
              :disabled="restartDisabled"
              @click="doRestart"
            >
              {{ t('settings.maintenance.restartButton') }}
            </Button>
          </div>
          <div v-if="restartDisabled" class="set-muted">
            {{
              t('settings.maintenance.howToEnable', {
                env: optIns.restart?.env || 'MOHO_ALLOW_DASHBOARD_RESTART',
              })
            }}
          </div>
        </div>
        <Progress v-if="configLoading || configSaving" />

        <!-- General -->
        <template v-if="section === 'general'">
          <p class="set-muted" style="margin: 0">
            {{ t('settings.config.autoSaveHint') }}
            <template v-if="clockPreview">
              · {{ t('settings.config.timePreview') }} {{ clockPreview.offsetLabel }}
              {{ clockPreview.localTime }}
            </template>
          </p>
          <SystemConfigGroups
            v-if="!configLoading"
            :groups="generalGroups"
            :config="configData"
            :items="configItems"
            @update="onConfigUpdate"
          />
          <ProbePanel />
        </template>

        <!-- Appearance -->
        <template v-else-if="section === 'appearance'">
          <Card variant="filled" padding="lg">
            <div class="set-row" style="border-top: 0; padding-top: 0">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.appearance.themeMode') }}</div>
                <div class="set-row-hint">{{ t('settings.appearance.themeModeHint') }}</div>
              </div>
              <div class="set-row-control">
                <Tabs
                  :model-value="appearance.mode"
                  :items="themeModeItems"
                  variant="segmented"
                  @update:model-value="appearance.setMode($event as ThemeMode)"
                />
              </div>
            </div>
            <div class="set-row">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.appearance.seedColor') }}</div>
                <div class="set-row-hint">{{ t('settings.appearance.seedColorHint') }}</div>
                <div class="set-chip-row" style="margin-top: var(--moa-space-3)">
                  <button
                    v-for="preset in SEED_PRESETS"
                    :key="preset"
                    type="button"
                    class="set-seed-swatch"
                    :class="{ 'is-active': appearance.seed === preset }"
                    :style="{ background: preset }"
                    :aria-label="`${t('settings.appearance.seedPresets')} ${preset}`"
                    :title="preset"
                    @click="appearance.setSeed(preset)"
                  />
                </div>
              </div>
              <div class="set-row-control">
                <TextField
                  v-model="seedInput"
                  :label="t('settings.appearance.seedCustom')"
                  :error="seedError"
                  @enter="applySeedInput"
                />
                <input
                  type="color"
                  class="set-color-input"
                  :value="appearance.seed"
                  :aria-label="t('settings.appearance.seedColor')"
                  @input="appearance.setSeed(($event.target as HTMLInputElement).value)"
                />
                <Button variant="tonal" size="sm" icon="refresh" @click="appearance.resetSeed()">
                  {{ t('settings.appearance.seedReset') }}
                </Button>
              </div>
            </div>
            <div class="set-row">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.appearance.chatNav') }}</div>
                <div class="set-row-hint">{{ t('settings.appearance.chatNavHint') }}</div>
              </div>
              <div class="set-row-control">
                <Switch
                  :model-value="chatNavInSidebar"
                  :label="t('settings.appearance.chatNav')"
                  hide-label
                  @update:model-value="setChatNav"
                />
              </div>
            </div>
            <div class="set-row">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.appearance.language') }}</div>
                <div class="set-row-hint">{{ t('settings.appearance.languageHint') }}</div>
              </div>
              <div class="set-row-control">
                <Select
                  :model-value="locale"
                  :options="localeOptions"
                  @update:model-value="setLocale($event as Locale)"
                />
              </div>
            </div>
          </Card>
        </template>

        <!-- Security -->
        <template v-else-if="section === 'security'">
          <TotpPanel />
          <SystemConfigGroups
            v-if="!configLoading"
            :groups="securityGroups"
            :config="configData"
            :items="configItems"
            @update="onConfigUpdate"
          />
        </template>

        <!-- Maintenance -->
        <template v-else-if="section === 'maintenance'">
          <Card variant="filled" padding="lg">
            <div class="set-row" style="border-top: 0; padding-top: 0">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.maintenance.backupTitle') }}</div>
                <div class="set-row-hint">{{ t('settings.maintenance.backupHint') }}</div>
              </div>
              <div class="set-row-control">
                <Button variant="tonal" icon="archive" @click="backupOpen = true">
                  {{ t('settings.maintenance.backupOpen') }}
                </Button>
              </div>
            </div>
            <div class="set-row">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.maintenance.diagnosticsTitle') }}</div>
                <div class="set-row-hint">{{ t('settings.maintenance.diagnosticsHint') }}</div>
              </div>
              <div class="set-row-control">
                <Button variant="tonal" icon="download" @click="diagnosticsOpen = true">
                  {{ t('settings.maintenance.diagnosticsOpen') }}
                </Button>
              </div>
            </div>
            <div class="set-row">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.maintenance.restartTitle') }}</div>
                <div class="set-row-hint">{{ t('settings.maintenance.restartHint') }}</div>
                <div v-if="optIns.restart" class="set-row-hint">
                  <Chip variant="assist" :selected="optIns.restart.enabled">
                    {{
                      optIns.restart.enabled
                        ? t('settings.maintenance.optInEnabled', { env: optIns.restart.env })
                        : t('settings.maintenance.optInDisabled')
                    }}
                  </Chip>
                </div>
                <div v-if="desktopCapable" class="set-row-hint">
                  {{ t('settings.maintenance.desktopRestart') }}
                </div>
                <template v-else-if="optIns.restart && !optIns.restart.enabled">
                  <div class="set-row-hint">
                    {{ t('settings.maintenance.howToEnable', { env: optIns.restart.env }) }}
                  </div>
                  <div v-if="optIns.restart.behavior" class="set-row-hint">
                    {{ optIns.restart.behavior }}
                  </div>
                </template>
              </div>
              <div class="set-row-control">
                <Button variant="danger" icon="refresh" :disabled="restartDisabled" @click="doRestart">
                  {{ t('settings.maintenance.restartButton') }}
                </Button>
              </div>
            </div>
            <div class="set-row">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.maintenance.updateTitle') }}</div>
                <div class="set-row-hint">{{ t('settings.maintenance.updateHint') }}</div>
                <div v-if="optIns.update" class="set-row-hint">
                  <Chip variant="assist" :selected="optIns.update.enabled">
                    {{
                      optIns.update.enabled
                        ? t('settings.maintenance.optInEnabled', { env: optIns.update.env })
                        : t('settings.maintenance.optInDisabled')
                    }}
                  </Chip>
                </div>
                <template v-if="optIns.update && !optIns.update.enabled">
                  <div class="set-row-hint">
                    {{ t('settings.maintenance.howToEnable', { env: optIns.update.env }) }}
                  </div>
                  <div v-if="optIns.update.behavior" class="set-row-hint">
                    {{ optIns.update.behavior }}
                  </div>
                </template>
                <div v-if="updateCheckResult" class="set-row-hint">
                  {{
                    t('settings.maintenance.currentVersion', {
                      version: updateCheckResult.current_version || '?',
                    })
                  }}
                  <template v-if="updateCheckResult.latest_version">
                    ·
                    {{
                      t('settings.maintenance.latestVersion', {
                        version: updateCheckResult.latest_version,
                      })
                    }}
                  </template>
                  · {{ updateSummary }}
                </div>
                <div v-if="updateStatusMessage" class="set-row-hint">
                  {{ updateStatusMessage }}
                </div>
              </div>
              <div class="set-row-control">
                <Button variant="tonal" icon="refresh" :loading="updateChecking" @click="checkForUpdate">
                  {{ t('settings.maintenance.updateCheck') }}
                </Button>
                <Button
                  variant="danger"
                  icon="download"
                  :disabled="updateDisabled"
                  :loading="updateApplying"
                  @click="applyUpdate"
                >
                  {{
                    updateApplying
                      ? t('settings.maintenance.updateApplying')
                      : t('settings.maintenance.updateApply')
                  }}
                </Button>
              </div>
            </div>
          </Card>
          <StorageCleanup />
        </template>

        <!-- Access -->
        <template v-else-if="section === 'access'">
          <UsersPanel />
          <ApiKeysPanel />
        </template>

        <!-- Resources -->
        <template v-else>
          <Card variant="filled" padding="lg">
            <div class="set-row" style="border-top: 0; padding-top: 0">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.resources.version') }}</div>
                <div class="set-row-hint">{{ t('settings.resources.versionHint') }}</div>
              </div>
              <div class="set-row-control">
                <Chip v-if="backendVersion" variant="assist">moa {{ backendVersion }}</Chip>
                <span v-else class="set-muted">{{ t('settings.resources.versionUnknown') }}</span>
              </div>
            </div>
            <div class="set-row">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.resources.faq') }}</div>
                <div class="set-row-hint">{{ t('settings.resources.faqHint') }}</div>
              </div>
              <div class="set-row-control">
                <Button
                  variant="tonal"
                  icon="external"
                  @click="openExternal('https://github.com/mohodev/mohobot')"
                >
                  {{ t('settings.resources.faq') }}
                </Button>
              </div>
            </div>
            <div class="set-row">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.resources.github') }}</div>
                <div class="set-row-hint">{{ t('settings.resources.githubHint') }}</div>
              </div>
              <div class="set-row-control">
                <Button
                  variant="tonal"
                  icon="external"
                  @click="openExternal('https://github.com/mohodev/mohobot')"
                >
                  {{ t('settings.resources.github') }}
                </Button>
              </div>
            </div>
            <div class="set-row">
              <div class="set-row-label">
                <div class="set-row-title">{{ t('settings.resources.openApiDocs') }}</div>
                <div class="set-row-hint">{{ t('settings.resources.openApiDocsHint') }}</div>
              </div>
              <div class="set-row-control">
                <Button
                  variant="tonal"
                  icon="external"
                  @click="openExternal('https://github.com/mohodev/mohobot/blob/master/docs/OPENAPI.md')"
                >
                  {{ t('settings.resources.openApiDocs') }}
                </Button>
              </div>
            </div>
          </Card>
        </template>
      </main>
    </div>

    <BackupPanel
      v-model="backupOpen"
      :restart-disabled="restartDisabled"
      :restart-env="optIns.restart?.env || 'MOHO_ALLOW_DASHBOARD_RESTART'"
      @restart="doRestart"
    />
    <DiagnosticsDialog v-model="diagnosticsOpen" />
    <Dialog
      :model-value="restartWaiting"
      :title="t('settings.maintenance.restartTitle')"
      :width="400"
      persistent
      hide-close
    >
      <div class="set-stack">
        <p class="set-muted" style="margin: 0">
          {{
            restartWaitFailed
              ? t('settings.maintenance.restartTimeout')
              : t('settings.maintenance.restartWaiting')
          }}
        </p>
        <Progress v-if="!restartWaitFailed" />
      </div>
      <template v-if="restartWaitFailed" #actions>
        <Button variant="filled" @click="restartWaiting = false">
          {{ t('common.close') }}
        </Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.set-seed-swatch {
  width: var(--moa-touch-target);
  height: var(--moa-touch-target);
  border-radius: var(--moa-radius-full);
  border: 2px solid var(--moa-color-outline-variant);
  cursor: pointer;
  padding: 0;
}
.set-seed-swatch.is-active {
  border-color: var(--moa-color-on-surface);
  outline: 2px solid var(--moa-color-primary);
  outline-offset: 2px;
}
.set-color-input {
  width: var(--moa-touch-target);
  height: var(--moa-touch-target);
  border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-high);
  padding: var(--moa-space-1);
  cursor: pointer;
  flex: none;
}
</style>
