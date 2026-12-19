<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  Button,
  Card,
  Checkbox,
  Chip,
  Dialog,
  EmptyState,
  IconButton,
  Progress,
  SearchInput,
  Switch,
  TextField,
} from '@/ui';
import { mcpApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { envelopeData, envelopeMessage, errorMessage } from './shared';

interface McpServer {
  name: string;
  active?: boolean;
  connected?: boolean;
  tools?: string[];
  errlogs?: string;
  [key: string]: any;
}

const { t } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();

const loading = ref(false);
const loadError = ref('');
const servers = ref<McpServer[]>([]);
const search = ref('');
const selectMode = ref(false);
const selected = ref<Set<string>>(new Set());
let pollTimer: number | undefined;

const editOpen = ref(false);
const editingName = ref<string | null>(null);
const formName = ref('');
const formConfig = ref('{}');
const formError = ref('');
const saving = ref(false);
const testing = ref(false);
const testResult = ref('');

const toolsTarget = ref<McpServer | null>(null);
const toolsOpen = ref(false);

const modelscopeOpen = ref(false);
const modelscopeToken = ref('');
const modelscopeBusy = ref(false);
const modelscopeError = ref('');
const modelscopeResult = ref<string[]>([]);

const visibleServers = computed(() => {
  const query = search.value.trim().toLowerCase();
  if (!query) return servers.value;
  return servers.value.filter((server) =>
    [
      server.name,
      server.transport || '',
      server.command || '',
      ...(Array.isArray(server.args) ? server.args : []),
      ...(server.tools || []),
    ]
      .join(' ')
      .toLowerCase()
      .includes(query),
  );
});

function summary(server: McpServer): string {
  if (server.transport && server.url) return `${server.transport} · ${server.url}`;
  if (server.command) {
    return [server.command, ...(Array.isArray(server.args) ? server.args : [])].join(' ');
  }
  if (server.url) return String(server.url);
  const keys = Object.keys(server).filter(
    (key) => !['name', 'active', 'connected', 'tools', 'errlogs'].includes(key),
  );
  return keys.join(', ');
}

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    const res = await mcpApi.list();
    const data = envelopeData<any>(res);
    servers.value = Array.isArray(data) ? data : data?.servers || [];
    loadError.value = '';
  } catch (err) {
    if (!silent) loadError.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void load();
  pollTimer = window.setInterval(() => {
    if (!editOpen.value && !modelscopeOpen.value) void load(true);
  }, 30_000);
});
onBeforeUnmount(() => {
  if (pollTimer) window.clearInterval(pollTimer);
  modelscopeToken.value = '';
});

async function toggle(server: McpServer, enabled: boolean) {
  const previousActive = server.active;
  const previousConnected = server.connected;
  server.active = enabled;
  server.connected = enabled;
  try {
    const res = await mcpApi.setEnabled(server.name, enabled);
    toast.success(t('extension.mcp.toggleDone'), envelopeMessage(res) || undefined);
    await load(true);
  } catch (err) {
    server.active = previousActive;
    server.connected = previousConnected;
    toast.error(t('extension.mcp.toggleFailed'), errorMessage(err));
  }
}

function openAdd() {
  editingName.value = null;
  formName.value = '';
  formConfig.value = JSON.stringify(
    { command: 'python', args: ['-m', 'your_module'] },
    null,
    2,
  );
  formError.value = '';
  testResult.value = '';
  editOpen.value = true;
}

function openEdit(server: McpServer) {
  editingName.value = server.name;
  formName.value = server.name;
  const { name, active, connected, tools, errlogs, ...config } = server;
  void name;
  void active;
  void connected;
  void tools;
  void errlogs;
  formConfig.value = JSON.stringify(config, null, 2);
  formError.value = '';
  testResult.value = '';
  editOpen.value = true;
}

function applyTemplate(kind: 'stdio' | 'http' | 'sse') {
  const templates = {
    stdio: { command: 'python', args: ['-m', 'your_module'] },
    http: {
      transport: 'streamable_http',
      url: 'https://example.com/mcp',
      headers: {},
      timeout: 5,
      sse_read_timeout: 300,
    },
    sse: {
      transport: 'sse',
      url: 'https://example.com/sse',
      headers: {},
      timeout: 5,
      sse_read_timeout: 300,
    },
  };
  formConfig.value = JSON.stringify(templates[kind], null, 2);
}

function parseConfig(): Record<string, any> | null {
  if (!formName.value.trim()) {
    formError.value = t('extension.mcp.nameRequired');
    return null;
  }
  if (!formConfig.value.trim()) {
    formError.value = t('extension.mcp.configEmpty');
    return null;
  }
  try {
    const parsed = JSON.parse(formConfig.value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      formError.value = t('extension.mcp.configEmpty');
      return null;
    }
    formError.value = '';
    return parsed;
  } catch (err) {
    formError.value = t('extension.mcp.jsonInvalid', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function testConnection() {
  const config = parseConfig();
  if (!config) return;
  testing.value = true;
  testResult.value = '';
  try {
    const res = await mcpApi.test(formName.value.trim() || 'draft', config);
    const data = envelopeData<any>(res) || {};
    const tools: string[] = Array.isArray(data.tools) ? data.tools : [];
    testResult.value = [
      envelopeMessage(res) || t('extension.mcp.testDone'),
      tools.length ? t('extension.mcp.testTools', { count: tools.length }) : '',
      tools.length ? tools.join(', ') : '',
    ]
      .filter(Boolean)
      .join('\n');
  } catch (err) {
    testResult.value = `${t('extension.mcp.testFailed')}：${errorMessage(err)}`;
  } finally {
    testing.value = false;
  }
}

async function save() {
  const config = parseConfig();
  if (!config || saving.value) return;
  saving.value = true;
  try {
    const name = formName.value.trim();
    const existing = servers.value.find((server) => server.name === editingName.value);
    const body: Record<string, any> = {
      name,
      active: existing?.active ?? true,
      ...config,
    };
    if (editingName.value && editingName.value !== name) body.oldName = editingName.value;
    const res = editingName.value
      ? await mcpApi.update(editingName.value, body)
      : await mcpApi.create(body);
    toast.success(t('extension.mcp.saveDone'), envelopeMessage(res) || undefined);
    editOpen.value = false;
    await load(true);
  } catch (err) {
    formError.value = errorMessage(err);
  } finally {
    saving.value = false;
  }
}

async function remove(server: McpServer) {
  const ok = await confirm.confirm({
    title: t('extension.mcp.deleteTitle'),
    message: t('extension.mcp.deleteBody', { name: server.name }),
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await mcpApi.delete(server.name);
    toast.success(t('extension.mcp.deleteDone'), envelopeMessage(res) || undefined);
    selected.value.delete(server.name);
    await load(true);
  } catch (err) {
    toast.error(t('extension.mcp.deleteTitle'), errorMessage(err));
  }
}

function toggleSelected(name: string, checked: boolean) {
  const next = new Set(selected.value);
  if (checked) next.add(name);
  else next.delete(name);
  selected.value = next;
}

async function deleteSelected() {
  const names = [...selected.value];
  if (!names.length) return;
  const ok = await confirm.confirm({
    title: t('extension.mcp.batchDeleteTitle'),
    message: t('extension.mcp.batchDeleteBody', { count: names.length }),
    danger: true,
  });
  if (!ok) return;
  let succeeded = 0;
  const failedNames: string[] = [];
  for (const name of names) {
    try {
      await mcpApi.delete(name);
      succeeded += 1;
    } catch {
      failedNames.push(name);
    }
  }
  selected.value = new Set(failedNames);
  if (failedNames.length) {
    toast.warning(
      t('extension.mcp.batchDeletePartial', {
        succeeded,
        failed: failedNames.length,
      }),
    );
  } else {
    toast.success(t('extension.mcp.batchDeleteDone', { count: succeeded }));
    selectMode.value = false;
  }
  await load(true);
}

async function syncModelScope() {
  const token = modelscopeToken.value.trim();
  if (!token) {
    modelscopeError.value = t('extension.mcp.modelscopeTokenRequired');
    return;
  }
  modelscopeBusy.value = true;
  modelscopeError.value = '';
  modelscopeResult.value = [];
  try {
    const res = await mcpApi.syncModelScope(token);
    const data = envelopeData<any>(res) || {};
    const imported: any[] = Array.isArray(data.imported) ? data.imported : [];
    const updated: any[] = Array.isArray(data.updated) ? data.updated : [];
    const skipped: any[] = Array.isArray(data.skipped) ? data.skipped : [];
    modelscopeResult.value = [
      envelopeMessage(res),
      t('extension.mcp.modelscopeDone', {
        imported: imported.length,
        updated: updated.length,
        skipped: skipped.length,
      }),
      ...skipped.map((item) =>
        t('extension.mcp.modelscopeSkipped', {
          name: item?.name || '?',
          reason: item?.reason || '',
        }),
      ),
    ].filter(Boolean);
    modelscopeToken.value = '';
    await load(true);
  } catch (err) {
    modelscopeError.value = errorMessage(err);
  } finally {
    modelscopeBusy.value = false;
  }
}
</script>

<template>
  <div class="mcp-page">
    <div class="toolbar">
      <SearchInput
        v-model="search"
        class="search"
        :placeholder="t('extension.mcp.searchPlaceholder')"
      />
      <div class="toolbar-actions">
        <Button variant="tonal" icon="refresh" :loading="loading" @click="load()">
          {{ t('extension.actions.refresh') }}
        </Button>
        <Button variant="tonal" icon="globe" @click="modelscopeOpen = true">
          {{ t('extension.mcp.modelscope') }}
        </Button>
        <Button
          variant="tonal"
          icon="listChecks"
          @click="
            selectMode = !selectMode;
            if (!selectMode) selected = new Set();
          "
        >
          {{ t('extension.actions.select') }}
        </Button>
        <Button icon="plus" @click="openAdd">{{ t('extension.actions.add') }}</Button>
      </div>
    </div>

    <div v-if="selectMode" class="select-bar">
      <Button
        size="sm"
        variant="text"
        @click="selected = new Set(visibleServers.map((s) => s.name))"
      >
        {{ t('extension.actions.selectAll') }}
      </Button>
      <Button size="sm" variant="text" @click="selected = new Set()">
        {{ t('extension.actions.clearSelection') }}
      </Button>
      <Button
        size="sm"
        variant="danger"
        :disabled="!selected.size"
        @click="deleteSelected"
      >
        {{ t('extension.actions.deleteSelected', { count: selected.size }) }}
      </Button>
    </div>

    <div v-if="loading && !servers.length" class="state">
      <Progress variant="circular" />
    </div>
    <EmptyState
      v-else-if="loadError"
      icon="alert"
      :title="t('extension.mcp.loadFailed')"
      :description="loadError"
    >
      <Button variant="tonal" @click="load()">{{ t('extension.actions.refresh') }}</Button>
    </EmptyState>
    <EmptyState
      v-else-if="!servers.length"
      icon="server"
      :title="t('extension.mcp.empty')"
      :description="t('extension.mcp.emptyHint')"
    >
      <Button icon="plus" @click="openAdd">{{ t('extension.actions.add') }}</Button>
    </EmptyState>
    <EmptyState
      v-else-if="!visibleServers.length"
      icon="search"
      :title="t('extension.mcp.noSearchResult')"
    />
    <div v-else class="server-list">
      <Card v-for="server in visibleServers" :key="server.name" padding="md">
        <div class="server-row">
          <Checkbox
            v-if="selectMode"
            :model-value="selected.has(server.name)"
            :label="server.name"
            @update:model-value="toggleSelected(server.name, $event)"
          />
          <div class="server-main">
            <div class="server-title">
              <span class="server-name">{{ server.name }}</span>
              <span
                class="state-chip"
                :class="server.connected ? 'is-success' : 'is-muted'"
              >
                {{
                  server.connected
                    ? t('extension.status.connected')
                    : t('extension.status.disconnected')
                }}
              </span>
              <Chip v-if="server.transport" variant="suggestion">
                {{ server.transport }}
              </Chip>
            </div>
            <p class="server-summary">{{ summary(server) }}</p>
            <p v-if="server.errlogs" class="server-error">{{ server.errlogs }}</p>
            <Button
              size="sm"
              variant="text"
              icon="sliders"
              @click="
                toolsTarget = server;
                toolsOpen = true;
              "
            >
              {{ t('extension.mcp.tools', { count: server.tools?.length || 0 }) }}
            </Button>
          </div>
          <Switch
            :model-value="!!server.connected"
            :label="server.connected ? t('extension.actions.disable') : t('extension.actions.enable')"
            @update:model-value="toggle(server, $event)"
          />
          <IconButton
            icon="pencil"
            :label="t('extension.mcp.editTitle')"
            @click="openEdit(server)"
          />
          <IconButton
            icon="trash"
            :label="t('extension.actions.delete')"
            @click="remove(server)"
          />
        </div>
      </Card>
    </div>

    <Dialog
      v-model="editOpen"
      :title="editingName ? t('extension.mcp.editTitle') : t('extension.mcp.addTitle')"
      :width="640"
    >
      <div class="form-body">
        <TextField v-model="formName" :label="t('extension.mcp.name')" icon="server" />
        <div class="template-row">
          <Button size="sm" variant="tonal" @click="applyTemplate('stdio')">
            {{ t('extension.mcp.templateStdio') }}
          </Button>
          <Button size="sm" variant="tonal" @click="applyTemplate('http')">
            {{ t('extension.mcp.templateHttp') }}
          </Button>
          <Button size="sm" variant="tonal" @click="applyTemplate('sse')">
            {{ t('extension.mcp.templateSse') }}
          </Button>
        </div>
        <TextField
          v-model="formConfig"
          class="mono-field"
          :label="t('extension.mcp.configJson')"
          :hint="t('extension.mcp.transportHint')"
          :error="formError"
          multiline
          :rows="12"
        />
        <pre v-if="testResult" class="test-result">{{ testResult }}</pre>
      </div>
      <template #actions>
        <Button variant="text" :loading="testing" @click="testConnection">
          {{ t('extension.actions.test') }}
        </Button>
        <Button variant="text" @click="editOpen = false">
          {{ t('extension.actions.cancel') }}
        </Button>
        <Button :loading="saving" @click="save">
          {{ t('extension.actions.save') }}
        </Button>
      </template>
    </Dialog>

    <Dialog
      v-model="toolsOpen"
      :title="t('extension.mcp.tools', { count: toolsTarget?.tools?.length || 0 })"
    >
      <EmptyState
        v-if="!toolsTarget?.tools?.length"
        icon="sliders"
        :title="t('extension.mcp.noTools')"
      />
      <div v-else class="tool-chips">
        <Chip v-for="tool in toolsTarget.tools" :key="tool" variant="suggestion">
          {{ tool }}
        </Chip>
      </div>
      <template #actions>
        <Button variant="text" @click="toolsOpen = false">
          {{ t('extension.actions.close') }}
        </Button>
      </template>
    </Dialog>

    <Dialog
      v-model="modelscopeOpen"
      :title="t('extension.mcp.modelscopeTitle')"
      :width="560"
      @update:model-value="
        modelscopeOpen = $event;
        if (!$event) modelscopeToken = '';
      "
    >
      <div class="form-body">
        <p class="hint">{{ t('extension.mcp.modelscopeHint') }}</p>
        <TextField
          v-model="modelscopeToken"
          type="password"
          revealable
          autocomplete="off"
          :label="t('extension.mcp.modelscopeToken')"
          :error="modelscopeError"
          icon="key"
          @enter="syncModelScope"
        />
        <div v-if="modelscopeResult.length" class="sync-result">
          <p v-for="(line, index) in modelscopeResult" :key="index">{{ line }}</p>
        </div>
      </div>
      <template #actions>
        <Button variant="text" @click="modelscopeOpen = false">
          {{ t('extension.actions.cancel') }}
        </Button>
        <Button :loading="modelscopeBusy" @click="syncModelScope">
          {{ t('extension.mcp.modelscopeSync') }}
        </Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.mcp-page {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-5);
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--moa-space-3);
}
.search {
  flex: 1;
  min-width: min(240px, 100%);
}
.toolbar-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
}
.select-bar {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
}
.state {
  display: flex;
  justify-content: center;
  padding: var(--moa-space-7) 0;
}
.server-list {
  display: flex;
  flex-direction: column;
  gap: var(--moa-tile-gap);
}
.server-row :deep(.moa-switch-label) {
  display: none;
}
.server-row {
  display: flex;
  align-items: flex-start;
  gap: var(--moa-space-3);
}
.server-main {
  flex: 1;
  min-width: 0;
}
.server-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--moa-space-2);
}
.server-name {
  font-size: var(--moa-type-title-medium);
  font-weight: var(--moa-weight-semibold);
}
.state-chip {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 2px var(--moa-space-3);
  border-radius: var(--moa-radius-sm);
  font-size: var(--moa-type-label-medium);
  font-weight: var(--moa-weight-medium);
}
.state-chip.is-success {
  background: var(--moa-color-success-container);
  color: var(--moa-color-on-success-container);
}
.state-chip.is-muted {
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface-variant);
}
.server-summary {
  margin: var(--moa-space-2) 0;
  color: var(--moa-color-on-surface-variant);
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
  overflow-wrap: anywhere;
}
.server-error {
  margin: 0 0 var(--moa-space-2);
  color: var(--moa-color-error);
  font-size: var(--moa-type-body-small);
  overflow-wrap: anywhere;
}
.form-body {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-4);
}
.template-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
}
.mono-field :deep(textarea) {
  font-family: var(--moa-font-family-mono);
}
.test-result {
  margin: 0;
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-high);
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.tool-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
}
.hint {
  margin: 0;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
  line-height: var(--moa-type-body-small-line);
}
.sync-result {
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-high);
  font-size: var(--moa-type-body-small);
}
.sync-result p {
  margin: 0 0 var(--moa-space-1);
  overflow-wrap: anywhere;
}
@media (max-width: 599px) {
  .search { flex-basis: 100%; }
  .toolbar-actions { flex-wrap: wrap; width: 100%; }
  .toolbar-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
@media (max-width: 599px) {
  .server-row { flex-wrap: wrap; }
  .select-bar { flex-wrap: wrap; }
}
</style>
