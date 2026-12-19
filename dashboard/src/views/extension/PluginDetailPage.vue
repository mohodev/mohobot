<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Button, Card, Chip, EmptyState, FadeImage, Icon, Progress, Skeleton, Switch, Tabs } from '@/ui';
import { pluginApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useShellStore } from '@/stores/shell';
import { useToastStore } from '@/stores/toast';
import { groupPluginComponents } from './extensionLogic.mjs';
import {
  envelopeData,
  envelopeMessage,
  errorMessage,
  formatDateTime,
  pluginDescription,
  pluginDisplayName,
  pluginViewTitle,
  type PluginRow,
} from './shared';
import MarkdownDialog from './components/MarkdownDialog.vue';
import MarkdownView from './components/MarkdownView.vue';
import PluginConfigDialog from './components/PluginConfigDialog.vue';
import SourceBindingDialog from './components/SourceBindingDialog.vue';
import UninstallDialog from './components/UninstallDialog.vue';

const route = useRoute();
const router = useRouter();
const { t, locale } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();
const shell = useShellStore();

const pluginId = computed(() => String(route.params.pluginId || ''));
const loading = ref(false);
const loadError = ref('');
const plugin = ref<PluginRow | null>(null);
const logoFailed = ref(false);
const docTab = ref<'readme' | 'changelog'>('readme');
const docContent = ref('');
const docLoading = ref(false);
const docError = ref('');
const configOpen = ref(false);
const uninstallOpen = ref(false);
const sourceOpen = ref(false);
const changelogDialogOpen = ref(false);
const componentsRef = ref<HTMLElement | null>(null);

const displayName = computed(() =>
  plugin.value ? pluginDisplayName(plugin.value, locale.value) : pluginId.value,
);
const description = computed(() =>
  plugin.value ? pluginDescription(plugin.value, locale.value) : '',
);
const groups = computed(() =>
  plugin.value ? groupPluginComponents(plugin.value) : [],
);
const infoRows = computed(() => {
  const p = plugin.value;
  if (!p) return [];
  const rows: Array<{ label: string; value: string; href?: string }> = [];
  const push = (label: string, value: unknown, href?: string) => {
    if (value !== undefined && value !== null && String(value).trim()) {
      rows.push({ label, value: String(value), href });
    }
  };
  push(t('extension.detail.version'), p.version ? `v${p.version}` : '');
  push(t('extension.detail.author'), p.author);
  push(t('extension.detail.category'), p.category);
  push(t('extension.detail.versionRequirement'), p.astrbot_version);
  push(
    t('extension.detail.supportPlatforms'),
    Array.isArray(p.support_platforms) ? p.support_platforms.join(', ') : p.support_platforms,
  );
  push(t('extension.detail.stars'), p.stars);
  push(t('extension.detail.updatedAt'), formatDateTime(p.updated_at, locale.value));
  push(t('extension.detail.authorWebsite'), p.author_website || p.website, p.author_website || p.website);
  push(t('extension.detail.repository'), p.repo, p.repo);
  return rows;
});

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    const res = await pluginApi.get(pluginId.value);
    const data = envelopeData<any>(res);
    plugin.value = data && typeof data === 'object' ? data : null;
    if (!plugin.value) loadError.value = t('extension.detail.notFound');
  } catch (err) {
    loadError.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
  await loadDoc();
  if (route.hash === '#plugin-components') {
    await nextTick();
    componentsRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

async function loadDoc() {
  if (!plugin.value) return;
  docLoading.value = true;
  docError.value = '';
  docContent.value = '';
  try {
    const res =
      docTab.value === 'changelog'
        ? await pluginApi.changelog(pluginId.value)
        : await pluginApi.readme(pluginId.value);
    docContent.value = envelopeData<any>(res)?.content || '';
  } catch (err) {
    docError.value = errorMessage(err);
  } finally {
    docLoading.value = false;
  }
}

async function toggle(enabled: boolean) {
  if (!plugin.value) return;
  const previous = plugin.value.enabled;
  plugin.value.enabled = enabled;
  try {
    const res = await pluginApi.setEnabled(plugin.value.name, enabled);
    toast.success(
      enabled ? t('extension.plugins.enabledDone') : t('extension.plugins.disabledDone'),
      envelopeMessage(res) || undefined,
    );
    await load();
    await shell.fetchPlugins(true).catch(() => undefined);
  } catch (err) {
    if (plugin.value) plugin.value.enabled = previous;
    toast.error(t('extension.components.updateFailed'), errorMessage(err));
  }
}

async function reload() {
  if (!plugin.value) return;
  try {
    const res = await pluginApi.reload(plugin.value.name);
    toast.success(t('extension.plugins.reloadDone'), envelopeMessage(res) || undefined);
    await load();
  } catch (err) {
    toast.error(t('extension.actions.reload'), errorMessage(err));
  }
}

async function update() {
  if (!plugin.value) return;
  const p = plugin.value;
  const hasSource = !!(
    p.install_source?.update_source || p.install_source?.source_url || p.repo
  );
  if (!hasSource) {
    sourceOpen.value = true;
    return;
  }
  const ok = await confirm.confirm({
    title: t('extension.plugins.updateConfirmTitle'),
    message: p.has_update
      ? t('extension.plugins.updateConfirmBody', {
          name: displayName.value,
          from: p.version || '?',
          to: p.online_version || '?',
        })
      : t('extension.plugins.updateConfirmBodyUnknown', { name: displayName.value }),
  });
  if (!ok) return;
  try {
    const res = await pluginApi.update(p.name, {});
    toast.success(t('extension.actions.update'), envelopeMessage(res) || undefined);
    await load();
    changelogDialogOpen.value = true;
  } catch (err) {
    toast.error(t('extension.actions.update'), errorMessage(err));
  }
}

async function confirmUninstall(options: { deleteConfig: boolean; deleteData: boolean }) {
  if (!plugin.value) return;
  uninstallOpen.value = false;
  try {
    const res = await pluginApi.uninstall(plugin.value.name, {
      delete_config: options.deleteConfig,
      delete_data: options.deleteData,
    });
    toast.success(t('extension.plugins.uninstallDone'), envelopeMessage(res) || undefined);
    await shell.fetchPlugins(true).catch(() => undefined);
    void router.push({ name: 'Extensions' });
  } catch (err) {
    toast.error(t('extension.actions.uninstall'), errorMessage(err));
  }
}

function componentName(item: Record<string, any>): string {
  return String(
    item.title || item.name || item.cmd || item.handler_name || item.id || '',
  );
}
function componentDesc(item: Record<string, any>): string {
  return String(item.description || item.desc || '');
}
function openComponentPage(item: Record<string, any>) {
  const viewName = String(item.name || item.page_name || '');
  if (!viewName || !plugin.value) return;
  void router.push({
    name: 'PluginView',
    params: { pluginId: plugin.value.name, viewName },
  });
}

onMounted(load);
</script>

<template>
  <div class="detail-page">
    <Button variant="text" icon="arrowLeft" @click="router.push({ name: 'Extensions' })">
      {{ t('extension.actions.backToList') }}
    </Button>

    <Skeleton v-if="loading && !plugin" variant="detail" :rows="6" />
    <EmptyState
      v-else-if="loadError && !plugin"
      icon="alert"
      :title="t('extension.detail.notFound')"
      :description="loadError"
    />

    <template v-else-if="plugin">
      <Card padding="lg">
        <div class="head">
          <span class="logo">
            <FadeImage
              v-if="plugin.logo && !logoFailed"
              class="logo-img"
              :src="plugin.logo"
              radius="var(--moa-radius-lg)"
              @error="logoFailed = true"
            />
            <Icon v-else name="puzzle" :size="34" />
          </span>
          <div class="head-main">
            <h1>
              {{ displayName }}
              <span v-if="displayName !== plugin.name" class="plugin-id">
                ({{ plugin.name }})
              </span>
            </h1>
            <p>{{ description || t('extension.plugins.noDescription') }}</p>
            <div class="chip-row">
              <Chip v-if="plugin.reserved" variant="suggestion">
                {{ t('extension.status.reserved') }}
              </Chip>
              <Chip variant="suggestion">
                {{
                  plugin.activated
                    ? t('extension.status.loaded')
                    : plugin.enabled
                      ? t('extension.status.enabled')
                      : t('extension.status.disabled')
                }}
              </Chip>
              <Chip v-for="tag in plugin.tags || []" :key="tag" variant="suggestion">
                {{ tag }}
              </Chip>
            </div>
          </div>
          <Switch
            :model-value="!!plugin.enabled"
            :label="plugin.enabled ? t('extension.actions.disable') : t('extension.actions.enable')"
            @update:model-value="toggle"
          />
        </div>
        <div class="actions">
          <Button
            v-if="(plugin.pages?.length || plugin.views?.length) && plugin.activated"
            icon="external"
            @click="
              router.push({
                name: 'PluginView',
                params: {
                  pluginId: plugin.name,
                  viewName: plugin.views?.[0]?.name || plugin.pages?.[0],
                },
              })
            "
          >
            {{ t('extension.actions.openPage') }}
          </Button>
          <Button variant="tonal" icon="sliders" @click="configOpen = true">
            {{ t('extension.actions.configure') }}
          </Button>
          <Button variant="tonal" icon="refresh" @click="reload">
            {{ t('extension.actions.reload') }}
          </Button>
          <template v-if="!plugin.reserved">
            <Button variant="tonal" icon="download" @click="update">
              {{ t('extension.actions.update') }}
            </Button>
            <Button variant="tonal" icon="link" @click="sourceOpen = true">
              {{ t('extension.actions.changeSource') }}
            </Button>
            <Button variant="danger" icon="trash" @click="uninstallOpen = true">
              {{ t('extension.actions.uninstall') }}
            </Button>
          </template>
        </div>
      </Card>

      <div class="columns">
        <Card v-if="infoRows.length" padding="md">
          <h2>{{ t('extension.detail.info') }}</h2>
          <dl class="info-list">
            <div v-for="row in infoRows" :key="row.label" class="info-row">
              <dt>{{ row.label }}</dt>
              <dd>
                <a v-if="row.href" :href="row.href" target="_blank" rel="noopener noreferrer">
                  {{ row.value }}
                </a>
                <span v-else>{{ row.value }}</span>
              </dd>
            </div>
          </dl>
        </Card>

        <Card ref="componentsRef" padding="md" class="components-card">
          <h2>{{ t('extension.detail.contents') }}</h2>
          <EmptyState
            v-if="!groups.length && !(plugin.pages?.length || plugin.views?.length)"
            icon="layers"
            :title="t('extension.detail.docEmpty')"
          />
          <div
            v-if="(plugin.pages?.length || plugin.views?.length) && !groups.some((g) => g.key === 'page')"
            class="group"
          >
            <h3>{{ t('extension.detail.groups.page') }}</h3>
            <div
              v-for="view in plugin.views?.length
                ? plugin.views
                : (plugin.pages || []).map((name) => ({ name }))"
              :key="view.name"
              class="component-row"
            >
              <span>{{ pluginViewTitle(plugin, locale, view.name) }}</span>
              <Button
                size="sm"
                variant="text"
                icon="external"
                :disabled="!plugin.activated"
                @click="openComponentPage(view)"
              >
                {{ t('extension.detail.openPage') }}
              </Button>
            </div>
          </div>
          <div v-for="group in groups" :key="group.key" class="group">
            <h3>{{ t(`extension.detail.groups.${group.key}`) }}</h3>
            <div
              v-for="(item, index) in group.items"
              :key="`${group.key}-${index}`"
              class="component-block"
            >
              <div class="component-row">
                <span class="component-name">{{ componentName(item) }}</span>
                <span v-if="componentDesc(item)" class="component-desc">
                  {{ componentDesc(item) }}
                </span>
                <Button
                  v-if="group.key === 'page'"
                  size="sm"
                  variant="text"
                  icon="external"
                  :disabled="!plugin.activated"
                  @click="openComponentPage(item)"
                >
                  {{ t('extension.detail.openPage') }}
                </Button>
              </div>
              <div
                v-if="Array.isArray(item.subcommands) && item.subcommands.length"
                class="subcommands"
              >
                <span class="subcommands-label">{{ t('extension.detail.subcommands') }}</span>
                <div
                  v-for="(sub, subIndex) in item.subcommands"
                  :key="subIndex"
                  class="component-row"
                >
                  <span class="component-name">{{ componentName(sub) }}</span>
                  <span v-if="componentDesc(sub)" class="component-desc">
                    {{ componentDesc(sub) }}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </Card>
      </div>

      <Card padding="lg">
        <Tabs
          v-model="docTab"
          variant="segmented"
          :items="[
            { value: 'readme', label: t('extension.detail.readme'), icon: 'book' },
            { value: 'changelog', label: t('extension.detail.changelog'), icon: 'listChecks' },
          ]"
          @update:model-value="loadDoc"
        />
        <div v-if="docLoading" class="state"><Progress variant="circular" /></div>
        <EmptyState
          v-else-if="docError"
          icon="alert"
          :title="t('extension.detail.docLoadFailed')"
          :description="docError"
        />
        <EmptyState
          v-else-if="!docContent.trim()"
          icon="book"
          :title="t('extension.detail.docEmpty')"
        />
        <MarkdownView v-else class="doc" :source="docContent" />
      </Card>
    </template>

    <PluginConfigDialog v-model="configOpen" :plugin="plugin" @saved="load" />
    <UninstallDialog
      v-model="uninstallOpen"
      :name="displayName"
      @confirm="confirmUninstall"
    />
    <SourceBindingDialog v-model="sourceOpen" :plugin="plugin" @bound="load" />
    <MarkdownDialog
      v-model="changelogDialogOpen"
      :plugin-id="pluginId"
      kind="changelog"
      :title="`${t('extension.detail.changelog')} · ${displayName}`"
    />
  </div>
</template>

<style scoped>
.detail-page {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--moa-space-5);
  width: 100%;
}
.detail-page > :not(button) {
  align-self: stretch;
}
.state {
  display: flex;
  justify-content: center;
  padding: var(--moa-space-7) 0;
}
.head :deep(.moa-switch-label) {
  display: none;
}
.head {
  display: flex;
  align-items: flex-start;
  gap: var(--moa-space-4);
}
.logo {
  flex: none;
  width: 72px;
  height: 72px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--moa-radius-tile);
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
  overflow: hidden;
}
.logo-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.head-main {
  flex: 1;
  min-width: 0;
}
.head-main h1 {
  margin: 0;
  font-size: var(--moa-type-title-large);
}
.plugin-id {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
  font-weight: var(--moa-weight-regular);
}
.head-main p {
  margin: var(--moa-space-2) 0;
  color: var(--moa-color-on-surface-variant);
  line-height: var(--moa-type-body-large-line);
}
.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
  margin-top: var(--moa-space-5);
}
.columns {
  display: grid;
  grid-template-columns: minmax(260px, 1fr) 2fr;
  gap: var(--moa-tile-gap);
  align-items: start;
}
@media (max-width: 900px) {
  .columns {
    grid-template-columns: 1fr;
  }
}
.columns h2,
.components-card h2 {
  margin: 0 0 var(--moa-space-3);
  font-size: var(--moa-type-title-medium);
}
.info-list {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-3);
}
.info-row dt {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-medium);
}
.info-row dd {
  margin: 2px 0 0;
  overflow-wrap: anywhere;
}
.info-row a {
  color: var(--moa-color-primary);
}
.group {
  margin-top: var(--moa-space-4);
}
.group h3 {
  margin: 0 0 var(--moa-space-2);
  font-size: var(--moa-type-title-small);
  color: var(--moa-color-on-surface-variant);
}
.component-row {
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
  padding: var(--moa-space-2) 0;
  border-top: 1px solid var(--moa-color-outline-variant);
}
.component-name {
  font-weight: var(--moa-weight-medium);
  overflow-wrap: anywhere;
}
.component-desc {
  flex: 1;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.subcommands {
  margin-left: var(--moa-space-5);
}
.subcommands-label {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-medium);
}
.doc {
  margin-top: var(--moa-space-4);
}
@media (max-width: 599px) {
  .head { flex-wrap: wrap; gap: var(--moa-space-3); }
  .logo { width: 56px; height: 56px; }
  .actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
  .component-row { flex-wrap: wrap; }
  .subcommands { margin-left: var(--moa-space-3); }
  .info-row a { overflow-wrap: anywhere; }
}
</style>
