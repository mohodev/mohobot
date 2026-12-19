<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  Button,
  Card,
  Chip,
  EmptyState,
  Icon,
  Progress,
  SearchInput,
  Select,
  Switch,
  Table,
  Tabs,
  type TableColumn,
} from '@/ui';
import { commandApi, toolApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { envelopeData, envelopeMessage, errorMessage } from './shared';

interface CommandRow {
  handler_full_name: string;
  handler_name?: string;
  effective_command?: string;
  current_fragment?: string;
  aliases?: string[];
  type?: string;
  plugin?: string;
  plugin_display_name?: string;
  description?: string;
  permission?: string;
  enabled?: boolean;
  has_conflict?: boolean;
  [key: string]: any;
}

interface ToolRow {
  id: string;
  name?: string;
  description?: string;
  origin?: string;
  origin_name?: string;
  permission?: string;
  active?: boolean;
  readonly?: boolean;
  [key: string]: any;
}

const { t } = useI18n();
const toast = useToastStore();

const tab = ref<'commands' | 'tools'>('commands');
const loading = ref(false);
const loadError = ref('');
const commands = ref<CommandRow[]>([]);
const wakePrefix = ref('');
const tools = ref<ToolRow[]>([]);
const commandSearch = ref('');
const toolSearch = ref('');
const showSystemCommands = ref(true);
const showBuiltinTools = ref(true);
const busyIds = ref<Set<string>>(new Set());

const commandColumns = computed<TableColumn[]>(() => [
  { key: 'command', label: t('extension.components.columns.command') },
  { key: 'type', label: t('extension.components.columns.type') },
  { key: 'plugin', label: t('extension.components.columns.plugin') },
  { key: 'description', label: t('extension.components.columns.description') },
  { key: 'permission', label: t('extension.components.columns.permission'), width: '190px' },
  { key: 'status', label: t('extension.components.columns.status'), width: '150px' },
]);

const toolColumns = computed<TableColumn[]>(() => [
  { key: 'tool', label: t('extension.components.columns.tool') },
  { key: 'description', label: t('extension.components.columns.description') },
  { key: 'origin', label: t('extension.components.columns.origin') },
  { key: 'permission', label: t('extension.components.columns.permission'), width: '170px' },
  { key: 'status', label: t('extension.components.columns.status'), width: '150px' },
]);

const permissionOptions = computed(() => [
  { value: 'everyone', label: t('extension.components.permissionEveryone') },
  { value: 'member', label: t('extension.components.permissionMember') },
  { value: 'admin', label: t('extension.components.permissionAdmin') },
  { value: 'group_admin', label: t('extension.components.permissionGroupAdmin') },
  {
    value: 'shared_group_admin',
    label: t('extension.components.permissionSharedGroupAdmin'),
  },
]);

const toolPermissionOptions = computed(() => [
  { value: 'member', label: t('extension.components.permissionMember') },
  { value: 'admin', label: t('extension.components.permissionAdmin') },
]);

const visibleCommands = computed(() => {
  const query = commandSearch.value.trim().toLowerCase();
  return commands.value.filter((command) => {
    if (!showSystemCommands.value && String(command.plugin || '').startsWith('mohobot.')) {
      return false;
    }
    if (!query) return true;
    return [
      command.effective_command || '',
      command.handler_name || '',
      command.plugin_display_name || command.plugin || '',
      command.description || '',
      ...(command.aliases || []),
    ]
      .join(' ')
      .toLowerCase()
      .includes(query);
  });
});

const visibleTools = computed(() => {
  const query = toolSearch.value.trim().toLowerCase();
  return tools.value.filter((tool) => {
    if (!showBuiltinTools.value && ['builtin', 'operator'].includes(tool.origin || '')) {
      return false;
    }
    if (!query) return true;
    return [tool.name || tool.id, tool.description || '', tool.origin_name || '']
      .join(' ')
      .toLowerCase()
      .includes(query);
  });
});

const conflictCount = computed(
  () => commands.value.filter((command) => command.has_conflict).length,
);
const disabledCommands = computed(
  () => visibleCommands.value.filter((command) => !command.enabled).length,
);
const disabledTools = computed(
  () => visibleTools.value.filter((tool) => !tool.active).length,
);

function setBusy(id: string, busy: boolean) {
  const next = new Set(busyIds.value);
  if (busy) next.add(id);
  else next.delete(id);
  busyIds.value = next;
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    const [commandRes, toolRes] = await Promise.all([
      commandApi.list(),
      toolApi.list(),
    ]);
    const commandData = envelopeData<any>(commandRes) || {};
    commands.value = Array.isArray(commandData.items) ? commandData.items : [];
    wakePrefix.value = commandData.wake_prefix || '';
    const toolData = envelopeData<any>(toolRes);
    tools.value = Array.isArray(toolData) ? toolData : toolData?.items || [];
  } catch (err) {
    loadError.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

function commandLabel(command: CommandRow): string {
  const name = command.effective_command || command.handler_name || command.handler_full_name;
  return `${wakePrefix.value}${name}`;
}

async function toggleCommand(command: CommandRow, enabled: boolean) {
  setBusy(command.handler_full_name, true);
  try {
    const res = await commandApi.update(command.handler_full_name, { enabled });
    const note = envelopeData<any>(res)?.note;
    toast.success(
      t('extension.components.toggleDone', {
        name: commandLabel(command),
        state: enabled ? t('extension.status.enabled') : t('extension.status.disabled'),
      }),
      [envelopeMessage(res), note].filter(Boolean).join(' ') || undefined,
    );
    await load();
  } catch (err) {
    toast.error(t('extension.components.updateFailed'), errorMessage(err));
    await load();
  } finally {
    setBusy(command.handler_full_name, false);
  }
}

async function changeCommandPermission(command: CommandRow, permission: string) {
  setBusy(command.handler_full_name, true);
  try {
    const res = await commandApi.update(command.handler_full_name, {
      permission_group: permission,
    } as any);
    const note = envelopeData<any>(res)?.note;
    toast.success(
      t('extension.components.permissionDone', { name: commandLabel(command) }),
      [envelopeMessage(res), note].filter(Boolean).join(' ') || undefined,
    );
    await load();
  } catch (err) {
    toast.error(t('extension.components.updateFailed'), errorMessage(err));
    await load();
  } finally {
    setBusy(command.handler_full_name, false);
  }
}

async function toggleTool(tool: ToolRow, enabled: boolean) {
  setBusy(tool.id, true);
  try {
    const res = await toolApi.setEnabled(tool.id, enabled);
    const note = envelopeData<any>(res)?.note;
    toast.success(
      t('extension.components.toggleDone', {
        name: tool.name || tool.id,
        state: enabled ? t('extension.status.enabled') : t('extension.status.disabled'),
      }),
      [envelopeMessage(res), note].filter(Boolean).join(' ') || undefined,
    );
    await load();
  } catch (err) {
    toast.error(t('extension.components.updateFailed'), errorMessage(err));
    await load();
  } finally {
    setBusy(tool.id, false);
  }
}

async function changeToolPermission(tool: ToolRow, permission: string) {
  setBusy(tool.id, true);
  try {
    const res = await toolApi.setPermission(
      tool.id,
      permission === 'admin' ? 'admin' : 'member',
    );
    const note = envelopeData<any>(res)?.note;
    toast.success(
      t('extension.components.permissionDone', { name: tool.name || tool.id }),
      [envelopeMessage(res), note].filter(Boolean).join(' ') || undefined,
    );
    await load();
  } catch (err) {
    toast.error(t('extension.components.updateFailed'), errorMessage(err));
    await load();
  } finally {
    setBusy(tool.id, false);
  }
}

onMounted(load);
</script>

<template>
  <div class="behavior-page">
    <Tabs
      v-model="tab"
      :items="[
        {
          value: 'commands',
          label: t('extension.components.commands', { count: commands.length }),
          icon: 'terminal',
        },
        {
          value: 'tools',
          label: t('extension.components.tools', { count: tools.length }),
          icon: 'sliders',
        },
      ]"
    />

    <p v-if="conflictCount" class="conflict-alert" role="alert">
      <Icon name="alert" :size="18" />
      <span>{{ t('extension.components.conflictAlert', { count: conflictCount }) }}</span>
    </p>

    <div v-if="loading && !commands.length && !tools.length" class="state">
      <Progress variant="circular" />
    </div>
    <EmptyState
      v-else-if="loadError"
      icon="alert"
      :title="t('extension.components.loadFailed')"
      :description="loadError"
    >
      <Button variant="tonal" @click="load">{{ t('extension.actions.refresh') }}</Button>
    </EmptyState>

    <template v-else-if="tab === 'commands'">
      <div class="toolbar">
        <SearchInput
          v-model="commandSearch"
          class="search"
          :placeholder="t('extension.components.searchCommands')"
        />
        <Switch
          v-model="showSystemCommands"
          :label="t('extension.components.showSystemCommands')"
        />
        <span class="summary">
          {{
            t('extension.components.summary', {
              total: visibleCommands.length,
              disabled: disabledCommands,
            })
          }}
        </span>
      </div>
      <Card padding="none">
        <Table
          :columns="commandColumns"
          :rows="visibleCommands"
          row-key="handler_full_name"
          :empty-text="t('extension.components.emptyCommands')"
        >
          <template #cell-command="{ row }">
            <div class="cell-main">
              <span class="cell-name">{{ commandLabel(row) }}</span>
              <span v-if="row.aliases?.length" class="cell-sub">
                {{ t('extension.components.aliases', { aliases: row.aliases.join(', ') }) }}
              </span>
            </div>
          </template>
          <template #cell-type="{ row }">{{ row.type || '' }}</template>
          <template #cell-plugin="{ row }">
            {{ row.plugin_display_name || row.plugin || '' }}
          </template>
          <template #cell-description="{ row }">{{ row.description || '' }}</template>
          <template #cell-permission="{ row }">
            <Select
              :model-value="row.permission || 'everyone'"
              :options="permissionOptions"
              :disabled="busyIds.has(row.handler_full_name)"
              @update:model-value="changeCommandPermission(row, String($event))"
            />
          </template>
          <template #cell-status="{ row }">
            <div class="status-cell">
              <span v-if="row.has_conflict" class="state-chip is-error">
                {{ t('extension.status.conflict') }}
              </span>
              <span v-else class="state-chip" :class="row.enabled ? 'is-success' : 'is-muted'">
                {{
                  row.enabled
                    ? t('extension.status.enabled')
                    : t('extension.status.disabled')
                }}
              </span>
              <Switch
                :model-value="!!row.enabled"
                :disabled="busyIds.has(row.handler_full_name)"
                :label="commandLabel(row)"
                @update:model-value="toggleCommand(row, $event)"
              />
            </div>
          </template>
        </Table>
      </Card>
    </template>

    <template v-else>
      <div class="toolbar">
        <SearchInput
          v-model="toolSearch"
          class="search"
          :placeholder="t('extension.components.searchTools')"
        />
        <Switch
          v-model="showBuiltinTools"
          :label="t('extension.components.showBuiltinTools')"
        />
        <span class="summary">
          {{
            t('extension.components.summary', {
              total: visibleTools.length,
              disabled: disabledTools,
            })
          }}
        </span>
      </div>
      <Card padding="none">
        <Table
          :columns="toolColumns"
          :rows="visibleTools"
          row-key="id"
          :empty-text="t('extension.components.emptyTools')"
        >
          <template #cell-tool="{ row }">
            <div class="cell-main">
              <span class="cell-name">{{ row.name || row.id }}</span>
              <Chip v-if="row.readonly" variant="suggestion">
                {{ t('extension.components.readonly') }}
              </Chip>
            </div>
          </template>
          <template #cell-description="{ row }">{{ row.description || '' }}</template>
          <template #cell-origin="{ row }">
            {{ row.origin_name || row.origin || '' }}
          </template>
          <template #cell-permission="{ row }">
            <Select
              :model-value="row.permission || 'member'"
              :options="toolPermissionOptions"
              :disabled="!!row.readonly || busyIds.has(row.id)"
              @update:model-value="changeToolPermission(row, String($event))"
            />
          </template>
          <template #cell-status="{ row }">
            <div class="status-cell">
              <span class="state-chip" :class="row.active ? 'is-success' : 'is-muted'">
                {{
                  row.active
                    ? t('extension.status.enabled')
                    : t('extension.status.disabled')
                }}
              </span>
              <Switch
                :model-value="!!row.active"
                :disabled="!!row.readonly || busyIds.has(row.id)"
                :label="row.name || row.id"
                @update:model-value="toggleTool(row, $event)"
              />
            </div>
          </template>
        </Table>
      </Card>
    </template>
  </div>
</template>

<style scoped>
.behavior-page {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-5);
}
.conflict-alert {
  display: flex;
  gap: var(--moa-space-2);
  margin: 0;
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
  font-size: var(--moa-type-body-small);
}
.state {
  display: flex;
  justify-content: center;
  padding: var(--moa-space-7) 0;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--moa-space-4);
}
.search {
  flex: 1;
  min-width: min(240px, 100%);
}
.summary {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.cell-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.cell-name {
  font-weight: var(--moa-weight-medium);
  overflow-wrap: anywhere;
}
.cell-sub {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.status-cell :deep(.moa-switch-label) {
  display: none;
}
.status-cell {
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
}
.state-chip {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 2px var(--moa-space-3);
  border-radius: var(--moa-radius-sm);
  font-size: var(--moa-type-label-medium);
  font-weight: var(--moa-weight-medium);
  white-space: nowrap;
}
.state-chip.is-success {
  background: var(--moa-color-success-container);
  color: var(--moa-color-on-success-container);
}
.state-chip.is-error {
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
}
.state-chip.is-muted {
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface-variant);
}
@media (max-width: 599px) {
  .search { flex-basis: 100%; }
  .toolbar-actions { flex-wrap: wrap; width: 100%; }
  .toolbar-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
</style>
