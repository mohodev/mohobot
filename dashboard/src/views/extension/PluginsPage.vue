<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Button,
  Card,
  EmptyState,
  Icon,
  IconButton,
  PullToRefresh,
  Skeleton,
  SearchInput,
  Tabs,
} from '@/ui';
import { commandApi, pluginApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useShellStore } from '@/stores/shell';
import { useToastStore } from '@/stores/toast';
import { readPinnedPlugins, writePinnedPlugins } from './extensionLogic.mjs';
import {
  envelopeData,
  envelopeMessage,
  errorMessage,
  pluginDescription,
  pluginDisplayName,
  type PluginRow,
} from './shared';
import InstallPluginDialog from './components/InstallPluginDialog.vue';
import MarkdownDialog from './components/MarkdownDialog.vue';
import PluginCard from './components/PluginCard.vue';
import PluginConfigDialog from './components/PluginConfigDialog.vue';
import PluginSourcesDialog from './components/PluginSourcesDialog.vue';
import SourceBindingDialog from './components/SourceBindingDialog.vue';
import UninstallDialog from './components/UninstallDialog.vue';

const props = withDefaults(defineProps<{ initialTab?: string }>(), {
  initialTab: 'installed',
});

const route = useRoute();
const router = useRouter();
const { t, locale } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();
const shell = useShellStore();

const tab = ref(props.initialTab === 'market' ? 'market' : 'installed');
const loading = ref(false);
const loadError = ref('');
const plugins = ref<PluginRow[]>([]);
const failedPlugins = ref<PluginRow[]>([]);
const search = ref('');
const pinned = ref<string[]>(readPinnedPlugins());
const busyNames = ref<Set<string>>(new Set());

const installOpen = ref(false);
const sourcesOpen = ref(false);
const configPlugin = ref<PluginRow | null>(null);
const configOpen = ref(false);
const docPlugin = ref<PluginRow | null>(null);
const docKind = ref<'readme' | 'changelog'>('readme');
const docOpen = ref(false);
const uninstallTarget = ref<PluginRow | null>(null);
const uninstallOpen = ref(false);
const sourceTarget = ref<PluginRow | null>(null);
const sourceOpen = ref(false);
const pendingUpdateAfterBind = ref<PluginRow | null>(null);

const marketMessage = ref('');
const marketLoading = ref(false);

const visiblePlugins = computed(() => {
  const query = search.value.trim().toLowerCase();
  const filtered = plugins.value.filter((plugin) => {
    if (!query) return true;
    const haystack = [
      plugin.name,
      pluginDisplayName(plugin, locale.value),
      pluginDescription(plugin, locale.value),
      plugin.author || '',
      ...(plugin.tags || []),
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(query);
  });
  const pinIndex = new Map(pinned.value.map((name, index) => [name, index]));
  return [...filtered].sort((a, b) => {
    const aPin = pinIndex.get(a.name);
    const bPin = pinIndex.get(b.name);
    if (aPin !== undefined || bPin !== undefined) {
      if (aPin === undefined) return 1;
      if (bPin === undefined) return -1;
      return aPin - bPin;
    }
    if (!!a.reserved !== !!b.reserved) return a.reserved ? 1 : -1;
    return pluginDisplayName(a, locale.value).localeCompare(
      pluginDisplayName(b, locale.value),
    );
  });
});

const updatablePlugins = computed(() =>
  plugins.value.filter(
    (plugin) =>
      !plugin.reserved &&
      (plugin.has_update ||
        plugin.install_source?.update_source ||
        plugin.install_source?.source_url ||
        plugin.repo),
  ),
);

function setBusy(name: string, busy: boolean) {
  const next = new Set(busyNames.value);
  if (busy) next.add(name);
  else next.delete(name);
  busyNames.value = next;
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    const [listRes, failedRes] = await Promise.all([
      pluginApi.list({ include_reserved: true }),
      pluginApi.failed().catch(() => null),
    ]);
    const data = envelopeData<any>(listRes);
    plugins.value = Array.isArray(data) ? data : data?.plugins || [];
    const failedData = failedRes ? envelopeData<any>(failedRes) : null;
    if (Array.isArray(failedData)) {
      failedPlugins.value = failedData;
    } else if (failedData && typeof failedData === 'object') {
      failedPlugins.value = Object.entries(failedData).map(([dirName, value]: any) => ({
        dir_name: dirName,
        name: value?.name || dirName,
        ...value,
      }));
    } else {
      failedPlugins.value = [];
    }
    // Failed entries that are also in the main list stay only in the list.
    const listed = new Set(plugins.value.map((plugin) => plugin.name));
    failedPlugins.value = failedPlugins.value.filter(
      (plugin) => plugin.state === 'failed' || !listed.has(plugin.name),
    );
  } catch (err) {
    loadError.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function loadMarket() {
  marketLoading.value = true;
  try {
    const res = await pluginApi.market({ page: 1, page_size: 1 });
    marketMessage.value = envelopeMessage(res);
  } catch (err) {
    marketMessage.value = errorMessage(err);
  } finally {
    marketLoading.value = false;
  }
}

async function refreshShell() {
  await shell.fetchPlugins(true).catch(() => undefined);
}

async function checkConflicts() {
  try {
    const res = await commandApi.list();
    const data = envelopeData<any>(res) || {};
    const count =
      data.summary?.conflicts ??
      (Array.isArray(data.items)
        ? data.items.filter((item: any) => item.has_conflict).length
        : 0);
    if (count > 0) {
      const go = await confirm.confirm({
        title: t('extension.plugins.conflictTitle'),
        message: t('extension.plugins.conflictBody', { count }),
        confirmText: t('extension.plugins.conflictGo'),
        cancelText: t('extension.plugins.conflictLater'),
      });
      if (go) void router.push({ name: 'ExtensionComponents' });
    }
  } catch {
    // conflict check is advisory; never block the main flow
  }
}

function openDetail(plugin: PluginRow) {
  void router.push({
    name: 'ExtensionDetails',
    params: { pluginId: plugin.name },
  });
}

function openPluginPage(plugin: PluginRow) {
  const viewName = plugin.views?.[0]?.name || plugin.pages?.[0];
  if (!viewName) return;
  void router.push({
    name: 'PluginView',
    params: { pluginId: plugin.name, viewName },
  });
}

async function togglePlugin(plugin: PluginRow, enabled: boolean) {
  const previous = plugin.enabled;
  plugin.enabled = enabled;
  setBusy(plugin.name, true);
  try {
    const res = await pluginApi.setEnabled(plugin.name, enabled);
    toast.success(
      enabled ? t('extension.plugins.enabledDone') : t('extension.plugins.disabledDone'),
      envelopeMessage(res) || undefined,
    );
    await load();
    await refreshShell();
    if (enabled) await checkConflicts();
  } catch (err) {
    plugin.enabled = previous;
    toast.error(t('extension.components.updateFailed'), errorMessage(err));
  } finally {
    setBusy(plugin.name, false);
  }
}

function togglePin(plugin: PluginRow) {
  pinned.value = pinned.value.includes(plugin.name)
    ? pinned.value.filter((name) => name !== plugin.name)
    : [plugin.name, ...pinned.value];
  writePinnedPlugins(pinned.value);
}

async function reloadPlugin(plugin: PluginRow) {
  setBusy(plugin.name, true);
  try {
    const res = await pluginApi.reload(plugin.name);
    toast.success(t('extension.plugins.reloadDone'), envelopeMessage(res) || undefined);
    await load();
    await refreshShell();
  } catch (err) {
    toast.error(t('extension.actions.reload'), errorMessage(err));
  } finally {
    setBusy(plugin.name, false);
  }
}

async function reloadFailed(plugin: PluginRow) {
  setBusy(plugin.name, true);
  try {
    const res = await pluginApi.reloadFailed(plugin.dir_name || plugin.name);
    toast.success(t('extension.plugins.reloadDone'), envelopeMessage(res) || undefined);
    await load();
    await refreshShell();
  } catch (err) {
    toast.error(t('extension.actions.reload'), errorMessage(err));
  } finally {
    setBusy(plugin.name, false);
  }
}

async function reloadAllFailed() {
  await Promise.allSettled(failedPlugins.value.map((plugin) => reloadFailed(plugin)));
}

function hasUpdateSource(plugin: PluginRow): boolean {
  return !!(
    plugin.install_source?.update_source ||
    plugin.install_source?.source_url ||
    plugin.repo
  );
}

async function updatePlugin(plugin: PluginRow, skipConfirm = false) {
  if (!hasUpdateSource(plugin)) {
    pendingUpdateAfterBind.value = plugin;
    sourceTarget.value = plugin;
    sourceOpen.value = true;
    return;
  }
  if (!skipConfirm) {
    const ok = plugin.has_update
      ? await confirm.confirm({
          title: t('extension.plugins.updateConfirmTitle'),
          message: t('extension.plugins.updateConfirmBody', {
            name: pluginDisplayName(plugin, locale.value),
            from: plugin.version || '?',
            to: plugin.online_version || '?',
          }),
        })
      : await confirm.confirm({
          title: t('extension.plugins.forceUpdateTitle'),
          message: t('extension.plugins.forceUpdateBody', {
            name: pluginDisplayName(plugin, locale.value),
          }),
        });
    if (!ok) return;
  }
  setBusy(plugin.name, true);
  try {
    const res = await pluginApi.update(plugin.name, {});
    toast.success(t('extension.actions.update'), envelopeMessage(res) || undefined);
    await load();
    await refreshShell();
    const fresh = plugins.value.find((item) => item.name === plugin.name) || plugin;
    docPlugin.value = fresh;
    docKind.value = 'changelog';
    docOpen.value = true;
  } catch (err) {
    toast.error(t('extension.actions.update'), errorMessage(err));
  } finally {
    setBusy(plugin.name, false);
  }
}

async function updateAll() {
  const targets = updatablePlugins.value;
  if (!targets.length) {
    toast.info(t('extension.plugins.noUpdates'));
    return;
  }
  const ok = await confirm.confirm({
    title: t('extension.plugins.updateAllTitle'),
    message: t('extension.plugins.updateAllBody', { count: targets.length }),
  });
  if (!ok) return;
  try {
    const res = await pluginApi.updateMany({
      names: targets.map((plugin) => plugin.name),
    });
    const data = envelopeData<any>(res) || {};
    const results: any[] = Array.isArray(data.results) ? data.results : [];
    const failed = results.filter(
      (result) => result.status === 'error' || result.ok === false,
    ).length;
    if (failed > 0) {
      toast.warning(
        t('extension.plugins.updateAllPartial', {
          failed,
          total: results.length || targets.length,
        }),
        envelopeMessage(res) || undefined,
      );
    } else {
      toast.success(
        t('extension.plugins.updateAllSuccess'),
        envelopeMessage(res) || undefined,
      );
    }
    await load();
    await refreshShell();
  } catch (err) {
    toast.error(t('extension.actions.updateAll'), errorMessage(err));
  }
}

async function confirmUninstall(options: { deleteConfig: boolean; deleteData: boolean }) {
  const plugin = uninstallTarget.value;
  if (!plugin) return;
  uninstallOpen.value = false;
  setBusy(plugin.name, true);
  try {
    const isFailedOnly = !plugins.value.some((item) => item.name === plugin.name);
    const body = {
      delete_config: options.deleteConfig,
      delete_data: options.deleteData,
    };
    const res = isFailedOnly
      ? await pluginApi.uninstallFailed(plugin.dir_name || plugin.name, body)
      : await pluginApi.uninstall(plugin.name, body);
    toast.success(t('extension.plugins.uninstallDone'), envelopeMessage(res) || undefined);
    pinned.value = pinned.value.filter((name) => name !== plugin.name);
    writePinnedPlugins(pinned.value);
    await load();
    await refreshShell();
  } catch (err) {
    toast.error(t('extension.actions.uninstall'), errorMessage(err));
  } finally {
    setBusy(plugin.name, false);
    uninstallTarget.value = null;
  }
}

function onCardAction(plugin: PluginRow, action: string) {
  switch (action) {
    case 'pin':
      togglePin(plugin);
      break;
    case 'readme':
    case 'changelog':
      docPlugin.value = plugin;
      docKind.value = action;
      docOpen.value = true;
      break;
    case 'page':
      openPluginPage(plugin);
      break;
    case 'config':
      configPlugin.value = plugin;
      configOpen.value = true;
      break;
    case 'reload':
      void reloadPlugin(plugin);
      break;
    case 'handlers':
      void router.push({
        name: 'ExtensionDetails',
        params: { pluginId: plugin.name },
        hash: '#plugin-components',
      });
      break;
    case 'update':
      void updatePlugin(plugin);
      break;
    case 'source':
      pendingUpdateAfterBind.value = null;
      sourceTarget.value = plugin;
      sourceOpen.value = true;
      break;
    case 'uninstall':
      uninstallTarget.value = plugin;
      uninstallOpen.value = true;
      break;
  }
}

async function onInstalled(pluginName: string) {
  await load();
  await refreshShell();
  const plugin = plugins.value.find((item) => item.name === pluginName);
  if (plugin) {
    docPlugin.value = plugin;
    docKind.value = 'readme';
    docOpen.value = true;
  }
  await checkConflicts();
}

async function onBound(plugin: PluginRow) {
  await load();
  const pending = pendingUpdateAfterBind.value;
  pendingUpdateAfterBind.value = null;
  if (pending && pending.name === plugin.name) {
    const fresh = plugins.value.find((item) => item.name === plugin.name) || plugin;
    await updatePlugin(fresh, true);
  }
}

onMounted(async () => {
  await load();
  const openConfig = route.query.open_config;
  if (typeof openConfig === 'string' && openConfig) {
    const plugin = plugins.value.find((item) => item.name === openConfig);
    if (plugin) {
      configPlugin.value = plugin;
      configOpen.value = true;
    } else {
      toast.error(t('extension.plugins.openConfigFailed'), openConfig);
    }
  }
});
</script>

<template>
  <PullToRefresh :refreshing="loading" @refresh="load">
  <div class="plugins-page">
    <div class="toolbar">
      <Tabs
        v-model="tab"
        variant="segmented"
        :items="[
          { value: 'installed', label: t('extension.tabs.installed'), icon: 'puzzle' },
          { value: 'market', label: t('extension.tabs.market'), icon: 'box' },
        ]"
        @update:model-value="tab === 'market' && loadMarket()"
      />
      <div class="toolbar-actions">
        <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
          {{ t('extension.actions.refresh') }}
        </Button>
        <Button variant="tonal" icon="download" @click="updateAll">
          {{ t('extension.actions.updateAll') }}
        </Button>
        <Button variant="tonal" icon="globe" @click="sourcesOpen = true">
          {{ t('extension.actions.sources') }}
        </Button>
        <Button icon="plus" @click="installOpen = true">
          {{ t('extension.actions.install') }}
        </Button>
      </div>
    </div>

    <template v-if="tab === 'installed'">
      <SearchInput
        v-model="search"
        :placeholder="t('extension.plugins.searchPlaceholder')"
      />
      <Skeleton v-if="loading && !plugins.length" variant="cards" :rows="6" />
      <EmptyState
        v-else-if="loadError"
        icon="alert"
        :title="t('extension.plugins.loadFailed')"
        :description="loadError"
      >
        <Button variant="tonal" @click="load">{{ t('extension.actions.refresh') }}</Button>
      </EmptyState>
      <EmptyState
        v-else-if="!plugins.length"
        icon="puzzle"
        :title="t('extension.plugins.empty')"
        :description="t('extension.plugins.emptyHint')"
      >
        <Button icon="plus" @click="installOpen = true">
          {{ t('extension.actions.install') }}
        </Button>
      </EmptyState>
      <EmptyState
        v-else-if="!visiblePlugins.length"
        icon="search"
        :title="t('extension.plugins.noSearchResult')"
      />
      <div v-else class="plugin-grid">
        <PluginCard
          v-for="plugin in visiblePlugins"
          :key="plugin.name"
          :plugin="plugin"
          :pinned="pinned.includes(plugin.name)"
          @open="openDetail"
          @toggle="togglePlugin"
          @action="onCardAction"
        />
      </div>

      <Card v-if="failedPlugins.length" class="failed-card" padding="md">
        <div class="failed-head">
          <div>
            <h2>{{ t('extension.plugins.failedTitle', { count: failedPlugins.length }) }}</h2>
            <p>{{ t('extension.plugins.failedHint') }}</p>
          </div>
          <Button variant="tonal" icon="refresh" @click="reloadAllFailed">
            {{ t('extension.actions.reloadAllFailed') }}
          </Button>
        </div>
        <div v-for="plugin in failedPlugins" :key="plugin.dir_name || plugin.name" class="failed-row">
          <div class="failed-main">
            <span class="failed-name">
              {{ pluginDisplayName(plugin, locale) }}
              <span v-if="plugin.reserved" class="failed-reserved">
                · {{ t('extension.status.reserved') }}
              </span>
            </span>
            <span class="failed-error">
              {{ plugin.error || plugin.errors?.join('; ') || t('extension.status.failed') }}
            </span>
          </div>
          <IconButton
            icon="refresh"
            :label="t('extension.actions.reload')"
            :disabled="busyNames.has(plugin.name)"
            @click="reloadFailed(plugin)"
          />
          <IconButton
            icon="trash"
            :label="t('extension.actions.uninstall')"
            :disabled="!!plugin.reserved || busyNames.has(plugin.name)"
            @click="
              uninstallTarget = plugin;
              uninstallOpen = true;
            "
          />
        </div>
      </Card>
    </template>

    <Card v-else class="market-card" padding="lg">
      <div class="market-icon"><Icon name="alert" :size="30" /></div>
      <h2>{{ t('extension.market.incompatibleTitle') }}</h2>
      <p>{{ t('extension.market.incompatibleBody') }}</p>
      <p class="market-hint">{{ t('extension.market.incompatibleHint') }}</p>
      <p v-if="marketLoading" class="market-backend">{{ t('extension.status.loading') }}</p>
      <p v-else-if="marketMessage" class="market-backend">
        {{ t('extension.market.backendMessage', { message: marketMessage }) }}
      </p>
      <div class="market-actions">
        <Button icon="upload" @click="installOpen = true">
          {{ t('extension.actions.install') }}
        </Button>
        <Button variant="tonal" icon="globe" @click="sourcesOpen = true">
          {{ t('extension.actions.sources') }}
        </Button>
      </div>
    </Card>

    <InstallPluginDialog
      v-model="installOpen"
      @installed="onInstalled"
      @failed="load"
    />
    <PluginSourcesDialog v-model="sourcesOpen" />
    <PluginConfigDialog
      v-model="configOpen"
      :plugin="configPlugin"
      @saved="load"
    />
    <MarkdownDialog
      v-model="docOpen"
      :plugin-id="docPlugin?.name || ''"
      :kind="docKind"
      :title="`${docKind === 'readme' ? t('extension.detail.readme') : t('extension.detail.changelog')} · ${docPlugin ? pluginDisplayName(docPlugin, locale) : ''}`"
    />
    <UninstallDialog
      v-model="uninstallOpen"
      :name="uninstallTarget ? pluginDisplayName(uninstallTarget, locale) : ''"
      @confirm="confirmUninstall"
    />
    <SourceBindingDialog
      v-model="sourceOpen"
      :plugin="sourceTarget"
      @bound="onBound"
    />
  </div>
  </PullToRefresh>
</template>

<style scoped>
.plugins-page {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-5);
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--moa-space-3);
}
.toolbar-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
}
.state {
  display: flex;
  justify-content: center;
  padding: var(--moa-space-7) 0;
}
.plugin-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(340px, 100%), 1fr));
  gap: var(--moa-tile-gap);
}
.failed-card h2 {
  margin: 0;
  font-size: var(--moa-type-title-medium);
}
.failed-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--moa-space-3);
  margin-bottom: var(--moa-space-3);
}
.failed-head p {
  margin: var(--moa-space-1) 0 0;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.failed-row {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  padding: var(--moa-space-3) 0;
  border-top: 1px solid var(--moa-color-outline-variant);
}
.failed-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.failed-name {
  font-weight: var(--moa-weight-semibold);
}
.failed-reserved {
  color: var(--moa-color-on-surface-variant);
  font-weight: var(--moa-weight-regular);
}
.failed-error {
  color: var(--moa-color-error);
  font-size: var(--moa-type-body-small);
  overflow-wrap: anywhere;
}
.market-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--moa-space-3);
}
.market-icon {
  width: 56px;
  height: 56px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--moa-radius-tile);
  background: var(--moa-color-warning-container);
  color: var(--moa-color-on-warning-container);
}
.market-card h2 {
  margin: 0;
  font-size: var(--moa-type-title-large);
}
.market-card p {
  margin: 0;
  max-width: 72ch;
  line-height: var(--moa-type-body-large-line);
}
.market-hint {
  color: var(--moa-color-on-surface-variant);
}
.market-backend {
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-high);
  font-size: var(--moa-type-body-small);
  overflow-wrap: anywhere;
}
.market-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
}
@media (min-width: 600px) and (max-width: 839px) {
  /* medium 双列卡片：下限降到 280，800 档可排两列 */
  .plugin-grid { grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr)); }
}
@media (max-width: 599px) {
  .plugin-grid { grid-template-columns: 1fr; }
  .toolbar-actions { flex-wrap: wrap; width: 100%; }
  .toolbar-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
</style>
