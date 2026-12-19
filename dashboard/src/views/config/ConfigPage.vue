<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import { configProfileApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import {
  Alert,
  Button,
  Card,
  Chip,
  Dialog,
  Icon,
  IconButton,
  Progress,
  SearchInput,
  Select,
  Switch,
  TextField,
  type IconName,
} from '@/ui';
import {
  cloneJson,
  configNamePlan,
  flattenConfigMetadata,
  getPathValue,
  pageErrorMessage,
  schemaFieldMatches,
  setPathValue,
  type SchemaGroup,
} from '@/utils/p3Pages.mjs';
import { codedErrorText, metaText, useMetaText } from '../shared/p3Text';
import PluginSetField from './PluginSetField.vue';
import SchemaField from './SchemaField.vue';
import SessionMappingsDialog from './SessionMappingsDialog.vue';

// 配置文件页：配置档 CRUD（新建/复制/改名/删除）+ schema 驱动表单
// （后端 metadata 分组，点号键绑定配置对象）+ AI 配置面板（启用开关、
// 不受支持 runtime 诚实提示、页签按 metadata 实际字段显隐）+ 插件集
// 选择器 + 会话绑定弹窗 + JSON 编辑 + 未保存守卫。
// 系统配置不在此页（/config#system 跳设置页，与旧版一致）。
const { t, locale } = useI18n();
const resolveMetaText = useMetaText();
const toast = useToastStore();
const confirm = useConfirmStore();
const route = useRoute();
const router = useRouter();

type Rec = Record<string, any>;

const profiles = ref<Array<{ id: string; name: string }>>([]);
const selectedId = ref('');
const configData = ref<Rec>({});
const metadata = ref<Rec>({});
const storedOnlyFields = ref<string[]>([]);
const fetched = ref(false);
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const searchKeyword = ref('');
const activeGroup = ref('');
const mappingsOpen = ref(false);
const mappingsDialog = ref<InstanceType<typeof SessionMappingsDialog> | null>(null);
const manageOpen = ref(false);
const jsonOpen = ref(false);
const jsonText = ref('');
const jsonError = ref('');
const lastSavedSnapshot = ref('');

const profileFormOpen = ref(false);
const profileFormMode = ref<'create' | 'copy' | 'rename'>('create');
const profileFormName = ref('');
const profileFormSourceId = ref('');
const profileFormError = ref('');

const aiTab = ref('model');

const GROUP_ICONS: Record<string, IconName> = {
  ai_group: 'sparkles',
  platform_group: 'bot',
  access_group: 'shield',
  plugin_group: 'puzzle',
  ext_group: 'sliders',
  system_group: 'settings',
};

const groups = computed<SchemaGroup[]>(() => flattenConfigMetadata(metadata.value));
const visibleGroups = computed(() => {
  const q = searchKeyword.value.trim();
  if (!q) return groups.value;
  return groups.value.filter(
    (group) =>
      group.key === 'plugin_group' ||
      group.sections.some((section) =>
        section.fields.some((field) =>
          schemaFieldMatches(field, q, resolveMetaText),
        ),
      ),
  );
});
const currentGroup = computed(
  () => visibleGroups.value.find((group) => group.key === activeGroup.value) ?? visibleGroups.value[0],
);
const dirty = computed(
  () => fetched.value && JSON.stringify(configData.value) !== lastSavedSnapshot.value,
);
const profileOptions = computed(() =>
  profiles.value.map((profile) => ({
    value: profile.id,
    label: profile.id === 'default' ? t('config.defaultProfile') : profile.name || profile.id,
  })),
);
const selectedProfile = computed(
  () => profiles.value.find((profile) => profile.id === selectedId.value),
);

// ---- AI 面板 ----
const aiEnabled = computed({
  get: () => configData.value?.provider_settings?.enable !== false,
  set: (value: boolean) => {
    if (!configData.value.provider_settings) configData.value.provider_settings = {};
    configData.value.provider_settings.enable = value;
  },
});
const unsupportedRunner = computed(() => {
  const runtime = configData.value?.agent?.runtime;
  return typeof runtime === 'string' && runtime && runtime !== 'astrbot' ? runtime : null;
});
function resetUnsupportedRunner() {
  configData.value.agent = { runtime: 'astrbot' };
}
const aiSections = computed(() => {
  const group = groups.value.find((item) => item.key === 'ai_group');
  // provider_settings.enable 由面板页头开关控制，字段区不重复渲染。
  return (group?.sections ?? [])
    .map((section) => ({
      ...section,
      fields: section.fields.filter(
        (field) => field.key !== 'provider_settings.enable',
      ),
    }))
    .filter((section) => section.fields.length);
});
/** AI 页签按 metadata 实际字段显隐（无字段的页签不渲染空面板）。 */
const aiTabs = computed(() => {
  const allFields = aiSections.value.flatMap((section) => section.fields);
  const has = (predicate: (key: string) => boolean) =>
    allFields.some((field) => predicate(field.key));
  const tabs = [
    { value: 'model', label: t('config.ai.tabModel'), show: has((key) => key.startsWith('agent.config.model.')) },
    { value: 'persona', label: t('config.ai.tabPersona'), show: aiSections.value.some((s) => s.key === 'persona') },
    {
      value: 'capabilities',
      label: t('config.ai.tabCapabilities'),
      show: aiSections.value.some((s) =>
        ['websearch', 'agent_computer_use', 'subagents', 'knowledgebase', 'proactive_capability'].includes(s.key),
      ),
    },
    {
      value: 'advanced',
      label: t('config.ai.tabAdvanced'),
      show:
        aiSections.value.some((s) => s.key === 'truncate_and_compress') ||
        has((key) => key.startsWith('agent.config.misc.')),
    },
  ];
  return tabs.filter((tab) => tab.show);
});
const aiTabSections = computed(() => {
  if (!aiTabs.value.length) return aiSections.value;
  const active = aiTabs.value.some((tab) => tab.value === aiTab.value)
    ? aiTab.value
    : aiTabs.value[0].value;
  if (active === 'model') {
    return aiSections.value
      .map((section) => ({
        ...section,
        fields: section.fields.filter((field) => field.key.startsWith('agent.config.model.')),
      }))
      .filter((section) => section.fields.length);
  }
  if (active === 'persona') return aiSections.value.filter((s) => s.key === 'persona');
  if (active === 'capabilities') {
    return aiSections.value.filter((s) =>
      ['websearch', 'agent_computer_use', 'subagents', 'knowledgebase', 'proactive_capability'].includes(s.key),
    );
  }
  return aiSections.value
    .map((section) => ({
      ...section,
      fields:
        section.key === 'truncate_and_compress'
          ? section.fields
          : section.fields.filter((field) => field.key.startsWith('agent.config.misc.')),
    }))
    .filter((section) => section.fields.length);
});
/** AI 通用区：不属于 agent.config.* 的字段（stored-only 等）。 */
const aiCommonSections = computed(() => {
  if (!aiTabs.value.length) return [];
  return aiSections.value
    .map((section) => ({
      ...section,
      fields: section.fields.filter((field) => !field.key.startsWith('agent.config.')),
    }))
    .filter((section) => section.fields.length);
});

function groupLabel(group: SchemaGroup): string {
  return metaText(t, group.name) || group.key;
}
function sectionLabel(description: string, key: string): string {
  return metaText(t, description) || key;
}
function visibleFields(section: SchemaGroup['sections'][number]) {
  const q = searchKeyword.value.trim();
  if (!q) return section.fields;
  return section.fields.filter((field) => schemaFieldMatches(field, q, resolveMetaText));
}

async function loadProfiles(targetId?: string) {
  loading.value = true;
  error.value = '';
  try {
    const res = await configProfileApi.list();
    profiles.value = (res.data?.data?.info_list ?? []) as Array<{ id: string; name: string }>;
    const target =
      targetId && profiles.value.some((profile) => profile.id === targetId)
        ? targetId
        : profiles.value.some((profile) => profile.id === 'default')
          ? 'default'
          : profiles.value[0]?.id || '';
    selectedId.value = target;
    if (target) await loadConfig(target);
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.loadProfilesFailed'));
  } finally {
    loading.value = false;
  }
}

async function loadConfig(profileId: string) {
  fetched.value = false;
  error.value = '';
  try {
    const res = await configProfileApi.get(profileId);
    configData.value = cloneJson(res.data?.data?.config ?? {});
    metadata.value = res.data?.data?.metadata ?? {};
    storedOnlyFields.value = res.data?.data?.stored_only_fields ?? [];
    lastSavedSnapshot.value = JSON.stringify(configData.value);
    fetched.value = true;
    if (!visibleGroups.value.some((group) => group.key === activeGroup.value)) {
      activeGroup.value = visibleGroups.value[0]?.key ?? '';
    }
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.loadFailed'));
  }
}

async function saveConfig(): Promise<boolean> {
  if (!fetched.value || saving.value) return false;
  saving.value = true;
  error.value = '';
  try {
    const res = await configProfileApi.update(selectedId.value, cloneJson(configData.value));
    if (res.data?.status === 'error') {
      throw new Error(res.data?.message || t('config.saveFailed'));
    }
    lastSavedSnapshot.value = JSON.stringify(configData.value);
    if (Array.isArray(res.data?.data?.stored_only_fields)) {
      storedOnlyFields.value = res.data.data.stored_only_fields;
    }
    toast.success(res.data?.message || t('config.saved'));
    return true;
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.saveFailed'));
    return false;
  } finally {
    saving.value = false;
  }
}

async function guardUnsaved(body: string): Promise<'save' | 'discard' | 'stay'> {
  if (!dirty.value) return 'discard';
  const save = await confirm.confirm({
    title: t('config.unsavedSwitchTitle'),
    message: body,
    confirmText: t('config.saveAndContinue'),
    cancelText: t('config.discardAndContinue'),
  });
  return save ? 'save' : 'discard';
}

async function onProfileSelect(nextId: string) {
  if (nextId === selectedId.value) return;
  const decision = await guardUnsaved(t('config.unsavedSwitchBody'));
  if (decision === 'save' && !(await saveConfig())) return;
  selectedId.value = nextId;
  await loadConfig(nextId);
}

onBeforeRouteLeave(async () => {
  if (mappingsOpen.value && !(await mappingsDialog.value?.canLeave())) return false;
  if (!dirty.value) return true;
  const decision = await guardUnsaved(t('config.unsavedLeaveBody'));
  if (decision === 'save') return saveConfig();
  return true;
});

function beforeUnload(event: BeforeUnloadEvent) {
  if (dirty.value) {
    event.preventDefault();
    event.returnValue = '';
  }
}

function syncFromRoute() {
  const hash = route.hash.replace(/^#/, '');
  if (hash === 'system') {
    void router.replace('/settings#system-config');
    return;
  }
  if (route.query.scope === 'sessions') mappingsOpen.value = true;
}

watch(
  () => route.fullPath,
  () => syncFromRoute(),
);
watch(locale, () => {
  // 语言切换后重读配置，拿后端按 Accept-Language 返回的 metadata 文案。
  if (selectedId.value && !dirty.value) void loadConfig(selectedId.value);
});
watch(visibleGroups, (next) => {
  if (!next.some((group) => group.key === activeGroup.value)) {
    activeGroup.value = next[0]?.key ?? '';
  }
});

onMounted(() => {
  syncFromRoute();
  window.addEventListener('beforeunload', beforeUnload);
  void loadProfiles('default');
});
onBeforeUnmount(() => window.removeEventListener('beforeunload', beforeUnload));

function onMappingsToggle(open: boolean) {
  mappingsOpen.value = open;
  if (!open && route.query.scope === 'sessions') {
    const query = { ...route.query };
    delete query.scope;
    void router.replace({ path: '/config', query });
  }
}

// ---- 配置档 CRUD ----
function startProfileForm(mode: 'create' | 'copy' | 'rename', profile?: { id: string; name: string }) {
  profileFormMode.value = mode;
  profileFormSourceId.value = profile?.id ?? '';
  profileFormName.value =
    mode === 'copy' ? `${profile?.name || profile?.id || ''}-copy` : mode === 'rename' ? profile?.name || '' : '';
  profileFormError.value = '';
  profileFormOpen.value = true;
}

async function saveProfileForm() {
  const excludeId = profileFormMode.value === 'rename' ? profileFormSourceId.value : null;
  const plan = configNamePlan(profileFormName.value, profiles.value, excludeId);
  if (plan.kind !== 'ok') {
    profileFormError.value = codedErrorText(
      t,
      'config',
      { code: plan.code, message: plan.code },
      t('config.profileCreateFailed'),
    );
    return;
  }
  saving.value = true;
  profileFormError.value = '';
  try {
    if (profileFormMode.value === 'rename') {
      const res = await configProfileApi.rename(profileFormSourceId.value, plan.name!);
      if (res.data?.status === 'error') throw new Error(res.data?.message || t('config.profileRenameFailed'));
      toast.success(t('config.profileRenamed'));
      profileFormOpen.value = false;
      await loadProfiles(profileFormSourceId.value);
    } else if (profileFormMode.value === 'copy') {
      const sourceRes = await configProfileApi.get(profileFormSourceId.value);
      const sourceConfig = sourceRes.data?.data?.config;
      if (!sourceConfig) throw new Error(t('config.profileCopyFailed'));
      const res = await configProfileApi.create({ name: plan.name, config: sourceConfig });
      if (res.data?.status === 'error') throw new Error(res.data?.message || t('config.profileCopyFailed'));
      toast.success(t('config.profileCreated'));
      profileFormOpen.value = false;
      manageOpen.value = false;
      await loadProfiles(res.data?.data?.conf_id);
    } else {
      const res = await configProfileApi.create({ name: plan.name });
      if (res.data?.status === 'error') throw new Error(res.data?.message || t('config.profileCreateFailed'));
      toast.success(t('config.profileCreated'));
      profileFormOpen.value = false;
      manageOpen.value = false;
      await loadProfiles(res.data?.data?.conf_id);
    }
  } catch (e) {
    profileFormError.value = pageErrorMessage(
      e,
      profileFormMode.value === 'copy'
        ? t('config.profileCopyFailed')
        : profileFormMode.value === 'rename'
          ? t('config.profileRenameFailed')
          : t('config.profileCreateFailed'),
    );
  } finally {
    saving.value = false;
  }
}

async function deleteProfile(profile: { id: string; name: string }) {
  const ok = await confirm.confirm({
    title: t('config.profileDeleteConfirmTitle', {
      name: profile.name || profile.id,
    }),
    message: t('config.profileDeleteConfirmBody'),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  error.value = '';
  try {
    const res = await configProfileApi.delete(profile.id);
    if (res.data?.status === 'error') throw new Error(res.data?.message || t('config.profileDeleteFailed'));
    toast.success(t('config.profileDeleted'));
    await loadProfiles('default');
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.profileDeleteFailed'));
  }
}

// ---- JSON 编辑 ----
function openJson() {
  jsonText.value = JSON.stringify(configData.value, null, 2);
  jsonError.value = '';
  jsonOpen.value = true;
}
function revertJson() {
  jsonText.value = JSON.stringify(configData.value, null, 2);
  jsonError.value = '';
}
function applyJson() {
  try {
    const parsed = JSON.parse(jsonText.value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('config must be a JSON object');
    }
    configData.value = parsed;
    jsonOpen.value = false;
    toast.success(t('config.jsonApplied'));
  } catch (e) {
    jsonError.value = t('config.jsonInvalid', {
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

function testChat() {
  void router.push({ path: '/chat', query: { config_id: selectedId.value } });
}

function fieldValue(key: string): unknown {
  return getPathValue(configData.value, key);
}
function setFieldValue(key: string, value: unknown) {
  setPathValue(configData.value, key, value);
  // 触发响应式（点号路径深写不一定被代理追踪到顶层引用变化）。
  configData.value = { ...configData.value };
}
</script>

<template>
  <div class="p3-page">
    <header class="p3-head">
      <div class="p3-head-text">
        <h1 class="p3-title">{{ t('config.title') }}</h1>
        <p class="p3-subtitle">{{ t('config.subtitle') }}</p>
      </div>
      <div class="p3-head-actions">
        <Select
          class="config-profile-select"
          :model-value="selectedId"
          :options="profileOptions"
          :label="t('config.profile')"
          @update:model-value="onProfileSelect"
        />
        <Button variant="outlined" icon="layers" @click="manageOpen = true">
          {{ t('config.manageProfiles') }}
        </Button>
        <SearchInput v-model="searchKeyword" class="p3-search" :placeholder="t('config.searchPlaceholder')" />
        <Button variant="outlined" icon="link" @click="mappingsOpen = true">
          {{ t('config.mappingsButton') }}
        </Button>
        <Button variant="outlined" icon="code" :disabled="!fetched" @click="openJson">
          {{ t('config.jsonEditor') }}
        </Button>
        <Button variant="outlined" icon="message" :disabled="!fetched" @click="testChat">
          {{ t('config.testChat') }}
        </Button>
        <Button icon="check" :loading="saving" :disabled="!fetched" @click="saveConfig">
          {{ t('config.save') }}
        </Button>
      </div>
    </header>

    <Progress v-if="loading || !fetched" />
    <Alert v-if="error" kind="error" closable :close-label="t('common.close')" @close="error = ''">{{ error }}</Alert>
    <Alert v-if="dirty" kind="warning">{{ t('config.unsaved') }}</Alert>
    <Alert v-if="storedOnlyFields.length" kind="warning" :title="t('config.storedOnlyTitle')">
      {{ t('config.storedOnlyBody', { fields: storedOnlyFields.join(', ') }) }}
    </Alert>

    <div v-if="fetched" class="config-layout">
      <nav class="config-nav" :aria-label="t('config.title')">
        <button
          v-for="group in visibleGroups"
          :key="group.key"
          type="button"
          class="config-nav-item"
          :class="{ 'is-active': currentGroup?.key === group.key }"
          :aria-pressed="currentGroup?.key === group.key"
          @click="activeGroup = group.key"
        >
          <Icon :name="GROUP_ICONS[group.key] || 'settings'" :size="18" />
          <span>{{ groupLabel(group) }}</span>
        </button>
        <p v-if="!visibleGroups.length" class="p3-muted">{{ t('config.searchNoResult') }}</p>
      </nav>

      <main v-if="currentGroup" class="config-main">
        <!-- AI 配置面板 -->
        <template v-if="currentGroup.key === 'ai_group'">
          <Card variant="filled" padding="lg">
            <div class="config-ai-head">
              <div>
                <h2 class="p3-section-title">{{ t('config.ai.title') }}</h2>
                <p class="config-note">{{ t('config.ai.summary') }}</p>
              </div>
              <Switch v-model="aiEnabled" :label="t('config.ai.enable')" />
            </div>
            <template v-if="aiEnabled">
              <Alert v-if="unsupportedRunner" kind="warning">
                <p class="config-note">
                  {{ t('config.ai.unsupportedRunner', { runtime: unsupportedRunner }) }}
                </p>
                <Button size="sm" variant="tonal" @click="resetUnsupportedRunner">
                  {{ t('config.ai.resetRunner') }}
                </Button>
              </Alert>
              <h3 class="p3-section-title">{{ t('config.ai.localTitle') }}</h3>
              <p class="config-note">{{ t('config.ai.localBody') }}</p>
              <div v-if="aiTabs.length > 1" class="config-ai-tabs" role="tablist">
                <button
                  v-for="tab in aiTabs"
                  :key="tab.value"
                  type="button"
                  role="tab"
                  class="config-ai-tab"
                  :class="{ 'is-active': (aiTabs.some((item) => item.value === aiTab) ? aiTab : aiTabs[0].value) === tab.value }"
                  :aria-selected="aiTab === tab.value"
                  @click="aiTab = tab.value"
                >
                  {{ tab.label }}
                </button>
              </div>
              <section v-for="section in aiTabSections" :key="section.key" class="config-section">
                <h4 class="config-section-title">{{ sectionLabel(section.description, section.key) }}</h4>
                <p v-if="section.hint" class="config-note">{{ metaText(t, section.hint) }}</p>
                <div class="config-fields">
                  <SchemaField
                    v-for="field in visibleFields(section)"
                    :key="field.key"
                    :field-key="field.key"
                    :meta="field.meta"
                    :model-value="fieldValue(field.key)"
                    :config-root="configData"
                    @update:model-value="setFieldValue(field.key, $event)"
                  />
                </div>
              </section>
              <template v-if="aiCommonSections.length">
                <h3 class="p3-section-title">{{ t('config.ai.commonTitle') }}</h3>
                <p class="config-note">{{ t('config.ai.commonBody') }}</p>
                <section v-for="section in aiCommonSections" :key="`common-${section.key}`" class="config-section">
                  <h4 class="config-section-title">{{ sectionLabel(section.description, section.key) }}</h4>
                  <p v-if="section.hint" class="config-note">{{ metaText(t, section.hint) }}</p>
                  <div class="config-fields">
                    <SchemaField
                      v-for="field in visibleFields(section)"
                      :key="field.key"
                      :field-key="field.key"
                      :meta="field.meta"
                      :model-value="fieldValue(field.key)"
                      :config-root="configData"
                      @update:model-value="setFieldValue(field.key, $event)"
                    />
                  </div>
                </section>
              </template>
            </template>
            <div v-else class="config-ai-disabled">
              <Icon name="bot" :size="30" />
              <div>
                <p class="config-ai-disabled-title">{{ t('config.ai.disabledTitle') }}</p>
                <p class="config-note">{{ t('config.ai.disabledBody') }}</p>
              </div>
            </div>
          </Card>
        </template>

        <!-- 插件组：插件集选择器 -->
        <template v-else-if="currentGroup.key === 'plugin_group'">
          <Card variant="filled" padding="lg">
            <h2 class="p3-section-title">{{ t('config.meta.pluginSetTitle') }}</h2>
            <p class="config-note">{{ t('config.meta.pluginSetBody') }}</p>
            <PluginSetField
              :model-value="Array.isArray(configData.plugin_set) ? configData.plugin_set : []"
              :search-keyword="searchKeyword"
              @update:model-value="configData.plugin_set = $event"
            />
            <template v-if="Array.isArray(configData.disabled_plugins) && configData.disabled_plugins.length">
              <h3 class="p3-section-title config-disabled-title">{{ t('config.meta.disabledPlugins') }}</h3>
              <p class="config-note">{{ t('config.meta.disabledPluginsHint') }}</p>
              <PluginSetField
                :model-value="configData.disabled_plugins"
                selection-only
                @update:model-value="configData.disabled_plugins = $event"
              />
            </template>
          </Card>
        </template>

        <!-- 通用 schema 组 -->
        <template v-else>
          <Card variant="filled" padding="lg">
            <h2 class="p3-section-title">{{ groupLabel(currentGroup) }}</h2>
            <section v-for="section in currentGroup.sections" :key="section.key" class="config-section">
              <h4 class="config-section-title">{{ sectionLabel(section.description, section.key) }}</h4>
              <p v-if="section.hint" class="config-note">{{ metaText(t, section.hint) }}</p>
              <div class="config-fields">
                <SchemaField
                  v-for="field in visibleFields(section)"
                  :key="field.key"
                  :field-key="field.key"
                  :meta="field.meta"
                  :model-value="fieldValue(field.key)"
                  :config-root="configData"
                  @update:model-value="setFieldValue(field.key, $event)"
                />
              </div>
              <p v-if="!visibleFields(section).length" class="p3-muted">
                {{ t('config.searchNoResult') }}
              </p>
            </section>
          </Card>
        </template>
      </main>
    </div>

    <!-- 配置档管理 -->
    <Dialog v-model="manageOpen" :title="t('config.manageTitle')" :width="720">
      <div class="p3-form">
        <p class="config-note">{{ t('config.manageBody') }}</p>
        <Button variant="tonal" icon="plus" @click="startProfileForm('create')">
          {{ t('config.newProfile') }}
        </Button>
        <div class="config-profile-list">
          <div v-for="profile in profiles" :key="profile.id" class="config-profile-item">
            <div class="config-profile-copy">
              <span class="config-profile-name">
                {{ profile.id === 'default' ? t('config.defaultProfile') : profile.name || profile.id }}
              </span>
              <span class="p3-mono p3-muted">{{ profile.id }}</span>
              <Chip v-if="profile.id === selectedId" variant="filter" selected>
                {{ t('config.profile') }}
              </Chip>
            </div>
            <div class="p3-row-actions">
              <IconButton icon="copy" size="sm" :label="t('config.copyProfile')" @click="startProfileForm('copy', profile)" />
              <IconButton
                v-if="profile.id !== 'default'"
                icon="pencil"
                size="sm"
                :label="t('config.renameProfile')"
                @click="startProfileForm('rename', profile)"
              />
              <IconButton
                v-if="profile.id !== 'default'"
                icon="trash"
                size="sm"
                :label="t('common.delete')"
                @click="deleteProfile(profile)"
              />
            </div>
          </div>
        </div>
      </div>
      <template #actions>
        <Button variant="text" @click="manageOpen = false">{{ t('common.close') }}</Button>
      </template>
    </Dialog>

    <!-- 新建/复制/改名 -->
    <Dialog
      v-model="profileFormOpen"
      :title="
        profileFormMode === 'create'
          ? t('config.createProfileTitle')
          : profileFormMode === 'copy'
            ? t('config.copyProfileTitle')
            : t('config.renameProfileTitle')
      "
      :width="480"
    >
      <div class="p3-form">
        <Alert v-if="profileFormError" kind="error">{{ profileFormError }}</Alert>
        <TextField
          v-model="profileFormName"
          :label="t('config.profileName')"
          required
          @enter="saveProfileForm"
        />
      </div>
      <template #actions>
        <Button variant="text" :disabled="saving" @click="profileFormOpen = false">{{ t('common.cancel') }}</Button>
        <Button :loading="saving" :disabled="!profileFormName.trim()" @click="saveProfileForm">
          {{ profileFormMode === 'rename' ? t('common.save') : t('common.create') }}
        </Button>
      </template>
    </Dialog>

    <!-- JSON 编辑 -->
    <Dialog v-model="jsonOpen" :title="t('config.jsonEditor')" :width="860">
      <div class="p3-form">
        <p class="config-note">{{ t('config.jsonHint') }}</p>
        <Alert v-if="jsonError" kind="error">{{ jsonError }}</Alert>
        <TextField v-model="jsonText" multiline :rows="20" class="config-json" />
      </div>
      <template #actions>
        <Button variant="text" @click="revertJson">{{ t('config.jsonRevert') }}</Button>
        <span class="config-spacer" />
        <Button variant="text" @click="jsonOpen = false">{{ t('common.cancel') }}</Button>
        <Button @click="applyJson">{{ t('config.jsonApply') }}</Button>
      </template>
    </Dialog>

    <SessionMappingsDialog
      ref="mappingsDialog"
      :model-value="mappingsOpen"
      @update:model-value="onMappingsToggle"
    />
  </div>
</template>

<style scoped src="../shared/page.css"></style>
<style scoped>
.config-profile-select { min-width: min(180px, 100%); }
.p3-head-actions .p3-search { width: 210px; }
.config-layout {
  display: grid;
  grid-template-columns: minmax(150px, 200px) minmax(0, 1fr);
  gap: var(--moa-space-5);
  align-items: start;
}
@media (max-width: 820px) {
  .config-layout { grid-template-columns: 1fr; }
}
.config-nav {
  position: sticky;
  top: var(--moa-space-4);
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-1);
}
@media (max-width: 820px) {
  .config-nav { position: static; flex-direction: row; flex-wrap: wrap; }
}
.config-nav-item {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  min-height: 48px;
  padding: 0 var(--moa-space-4);
  border: 0;
  border-radius: var(--moa-radius-full);
  background: transparent;
  color: var(--moa-color-on-surface-variant);
  cursor: pointer;
  font-weight: var(--moa-weight-medium);
  text-align: start;
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.config-nav-item:hover { background: var(--moa-color-surface-container-high); }
.config-nav-item.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.config-main { min-width: 0; }
.config-note { margin: 0 0 var(--moa-space-3); color: var(--moa-color-on-surface-variant); }
.config-section { margin-top: var(--moa-space-5); }
.config-section:first-of-type { margin-top: var(--moa-space-3); }
.config-section-title {
  margin: 0 0 var(--moa-space-3);
  font-size: var(--moa-type-title-small);
  font-weight: var(--moa-weight-semibold);
}
.config-fields { display: flex; flex-direction: column; gap: var(--moa-space-4); max-width: 760px; }
.config-ai-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--moa-space-4);
  flex-wrap: wrap;
}
.config-ai-tabs {
  display: flex;
  gap: var(--moa-space-1);
  padding: var(--moa-space-1);
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-surface-container-high);
  width: fit-content;
  max-width: 100%;
  overflow-x: auto;
  margin-bottom: var(--moa-space-3);
}
.config-ai-tab {
  min-height: var(--moa-touch-target);
  padding: 0 var(--moa-space-4);
  border: 0;
  border-radius: var(--moa-radius-full);
  background: transparent;
  color: var(--moa-color-on-surface-variant);
  cursor: pointer;
  font-weight: var(--moa-weight-medium);
  white-space: nowrap;
}
.config-ai-tab.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.config-ai-disabled {
  display: flex;
  gap: var(--moa-space-4);
  align-items: center;
  padding: var(--moa-space-5);
  border-radius: var(--moa-radius-tile);
  background: var(--moa-tile-inactive-bg);
  color: var(--moa-tile-inactive-fg);
}
.config-ai-disabled-title { margin: 0 0 var(--moa-space-1); font-weight: var(--moa-weight-semibold); }
.config-disabled-title { margin-top: var(--moa-space-6); }
.config-profile-list { display: flex; flex-direction: column; gap: var(--moa-space-2); }
.config-profile-item {
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-card);
  background: var(--moa-color-surface-container-high);
}
.config-profile-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  flex-wrap: wrap;
}
.config-profile-name { font-weight: var(--moa-weight-medium); }
.config-json :deep(textarea) {
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
}
.config-spacer { flex: 1; }
@media (max-width: 599px) {
  .config-profile-select { flex: 1 1 100%; }
  .config-ai-disabled { flex-wrap: wrap; padding: var(--moa-space-4); }
  .config-profile-item { flex-wrap: wrap; padding-inline: var(--moa-space-3); }
}
</style>
