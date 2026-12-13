<template>
  <v-container fluid class="pa-4">
    <div class="d-flex align-center flex-wrap ga-2 mb-4">
      <h1 class="text-h5">管理行为</h1>
      <v-spacer />
      <v-btn variant="tonal" :loading="loading" @click="load">刷新</v-btn>
    </div>

    <v-alert v-if="error" type="error" variant="tonal" class="mb-4" closable @click:close="error = ''">
      {{ error }}
    </v-alert>
    <v-alert v-if="notice" type="success" variant="tonal" class="mb-4" closable @click:close="notice = ''">
      {{ notice }}
    </v-alert>
    <v-alert v-if="conflicts > 0" type="warning" variant="tonal" class="mb-4">
      {{ tm('conflictAlert.title') }}：{{ tm('conflictAlert.description', { count: conflicts }) }}
    </v-alert>

    <v-tabs v-model="tab" class="mb-4">
      <v-tab value="commands">指令（{{ visibleCommands.length }}）</v-tab>
      <v-tab value="tools">函数工具（{{ visibleTools.length }}）</v-tab>
    </v-tabs>

    <v-window v-model="tab">
      <v-window-item value="commands">
        <div class="d-flex flex-wrap ga-3 align-center mb-3">
          <v-text-field
            v-model="commandSearch"
            label="搜索指令"
            density="compact"
            variant="outlined"
            hide-details
            clearable
            style="max-width: 280px"
            prepend-inner-icon="mdi-magnify"
          />
          <v-switch
            v-model="showSystemCommands"
            label="显示系统插件指令"
            color="primary"
            hide-details
            inset
            density="compact"
          />
          <span class="text-caption text-medium-emphasis">
            {{ tm('summary.total') }} {{ commands.length }} · {{ tm('summary.disabled') }} {{ disabledCommands }}
          </span>
        </div>
        <v-card>
          <v-data-table
            :headers="commandHeaders"
            :items="visibleCommands"
            :loading="loading"
            density="compact"
            :items-per-page="20"
          >
            <template #item.command="{ item }">
              <div>{{ item.effective_command || item.current_fragment }}</div>
              <div v-if="item.aliases?.length" class="text-caption text-medium-emphasis">
                别名 {{ item.aliases.join('、') }}
              </div>
            </template>
            <template #item.permission="{ item }">
              <v-select
                :model-value="item.permission"
                :items="commandPermissionItems"
                density="compact"
                variant="outlined"
                hide-details
                style="max-width: 170px"
                :loading="busyId === `cmd-perm:${item.handler_full_name}`"
                @update:model-value="setCommandPermission(item, $event)"
              />
            </template>
            <template #item.status="{ item }">
              <v-chip v-if="item.has_conflict" size="x-small" variant="tonal" color="warning">
                {{ tm('status.conflict') }}
              </v-chip>
              <v-chip v-else size="x-small" variant="tonal" :color="item.enabled ? 'success' : 'default'">
                {{ item.enabled ? tm('status.enabled') : tm('status.disabled') }}
              </v-chip>
            </template>
            <template #item.actions="{ item }">
              <v-switch
                :model-value="item.enabled"
                :loading="busyId === `cmd:${item.handler_full_name}`"
                color="success"
                density="compact"
                hide-details
                inset
                @update:model-value="toggleCommand(item, $event)"
              />
            </template>
            <template #no-data>
              <div class="py-6 text-center text-medium-emphasis">暂无指令。</div>
            </template>
          </v-data-table>
        </v-card>
      </v-window-item>

      <v-window-item value="tools">
        <div class="d-flex flex-wrap ga-3 align-center mb-3">
          <v-text-field
            v-model="toolSearch"
            label="搜索函数工具"
            density="compact"
            variant="outlined"
            hide-details
            clearable
            style="max-width: 280px"
            prepend-inner-icon="mdi-magnify"
          />
          <v-switch
            v-model="showBuiltinTools"
            label="显示内置工具"
            color="primary"
            hide-details
            inset
            density="compact"
          />
          <span class="text-caption text-medium-emphasis">
            共 {{ tools.length }} 个 · 已停用 {{ disabledTools }}
          </span>
        </div>
        <v-card>
          <v-data-table
            :headers="toolHeaders"
            :items="visibleTools"
            :loading="loading"
            density="compact"
            :items-per-page="20"
          >
            <template #item.permission="{ item }">
              <v-select
                :model-value="item.permission"
                :items="toolPermissionItems"
                density="compact"
                variant="outlined"
                hide-details
                style="max-width: 140px"
                :loading="busyId === `tool-perm:${item.id}`"
                @update:model-value="setToolPermission(item, $event)"
              />
            </template>
            <template #item.actions="{ item }">
              <v-switch
                :model-value="item.active"
                :loading="busyId === `tool:${item.id}`"
                color="success"
                density="compact"
                hide-details
                inset
                @update:model-value="toggleTool(item, $event)"
              />
            </template>
            <template #no-data>
              <div class="py-6 text-center text-medium-emphasis">
                暂无函数工具。打开「显示内置工具」可查看内置/Operator 工具。
              </div>
            </template>
          </v-data-table>
        </v-card>
      </v-window-item>
    </v-window>
  </v-container>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { commandApi, toolApi } from '@/api/v1';
import { useModuleI18n } from '@/i18n/composables';

const { tm } = useModuleI18n('features/command');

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
  enabled: boolean;
  has_conflict?: boolean;
  [key: string]: unknown;
}
interface ToolRow {
  id: string;
  name: string;
  description?: string;
  origin?: string;
  origin_name?: string;
  permission?: string;
  active: boolean;
  readonly?: boolean;
  [key: string]: unknown;
}

const loading = ref(false);
const busyId = ref('');
const error = ref('');
const notice = ref('');
const tab = ref('commands');
const commands = ref<CommandRow[]>([]);
const tools = ref<ToolRow[]>([]);
const conflicts = ref(0);
const commandSearch = ref('');
const toolSearch = ref('');
const showSystemCommands = ref(true);
const showBuiltinTools = ref(true);

const commandHeaders = [
  { title: tm('table.headers.command'), key: 'command', sortable: false },
  { title: tm('table.headers.type'), key: 'type' },
  { title: tm('table.headers.plugin'), key: 'plugin_display_name' },
  { title: tm('table.headers.description'), key: 'description', sortable: false },
  { title: tm('table.headers.permission'), key: 'permission', sortable: false },
  { title: tm('table.headers.status'), key: 'status', sortable: false },
  { title: tm('table.headers.actions'), key: 'actions', sortable: false },
];
const toolHeaders = [
  { title: '函数工具', key: 'name' },
  { title: '功能描述', key: 'description', sortable: false },
  { title: '来源', key: 'origin' },
  { title: '来源名称', key: 'origin_name' },
  { title: '权限', key: 'permission', sortable: false },
  { title: '操作', key: 'actions', sortable: false },
];
const commandPermissionItems = [
  { title: tm('permission.everyone'), value: 'everyone' },
  { title: '成员', value: 'member' },
  { title: tm('permission.admin'), value: 'admin' },
  { title: tm('permission.groupAdmin'), value: 'group_admin' },
  { title: tm('permission.followIsolation'), value: 'shared_group_admin' },
];
const toolPermissionItems = [
  { title: '成员', value: 'member' },
  { title: tm('permission.admin'), value: 'admin' },
];

function matches(row: Record<string, unknown>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return Object.values(row)
    .filter((v) => typeof v === 'string')
    .join(' ')
    .toLowerCase()
    .includes(q);
}
const visibleCommands = computed(() => commands.value.filter((c) =>
  (showSystemCommands.value || !String(c.plugin ?? '').startsWith('mohobot.'))
  && matches(c, commandSearch.value)));
const visibleTools = computed(() => tools.value.filter((t) =>
  (showBuiltinTools.value || !['builtin', 'operator'].includes(String(t.origin ?? '')))
  && matches(t, toolSearch.value)));
const disabledCommands = computed(() => commands.value.filter((c) => !c.enabled).length);
const disabledTools = computed(() => tools.value.filter((t) => !t.active).length);

function errText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}
function noteOf(data: unknown): string {
  const note = (data as Record<string, unknown> | undefined)?.note;
  return typeof note === 'string' && note ? ` ${note}` : '';
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [commandRes, toolRes] = await Promise.allSettled([
      commandApi.list(),
      toolApi.list(),
    ]);
    if (commandRes.status === 'fulfilled') {
      const data = commandRes.value.data.data;
      commands.value = (data.items ?? []) as CommandRow[];
      conflicts.value = Number(data.summary?.conflicts ?? 0);
    } else {
      error.value = errText(commandRes.reason, '读取指令列表失败');
    }
    if (toolRes.status === 'fulfilled') {
      const data = toolRes.value.data.data as unknown;
      tools.value = (Array.isArray(data) ? data : []) as ToolRow[];
    } else if (!error.value) {
      error.value = errText(toolRes.reason, '读取函数工具列表失败');
    }
  } finally {
    loading.value = false;
  }
}

async function toggleCommand(item: CommandRow, next: boolean | null) {
  const enabled = Boolean(next);
  if (enabled === item.enabled) return;
  busyId.value = `cmd:${item.handler_full_name}`;
  error.value = '';
  try {
    const res = await commandApi.update(item.handler_full_name, { enabled });
    notice.value = `指令 ${item.effective_command || item.handler_name} 已${enabled ? '启用' : '停用'}。${noteOf(res.data.data)}`;
    await load();
  } catch (e) {
    error.value = errText(e, '切换指令状态失败');
  } finally {
    busyId.value = '';
  }
}

async function setCommandPermission(item: CommandRow, permission: string) {
  if (!permission || permission === item.permission) return;
  busyId.value = `cmd-perm:${item.handler_full_name}`;
  error.value = '';
  try {
    const res = await commandApi.update(item.handler_full_name, { permission_group: permission });
    notice.value = `指令 ${item.effective_command || item.handler_name} 权限已更新。${noteOf(res.data.data)}`;
    await load();
  } catch (e) {
    error.value = errText(e, '更新指令权限失败');
    await load();
  } finally {
    busyId.value = '';
  }
}

async function toggleTool(item: ToolRow, next: boolean | null) {
  const enabled = Boolean(next);
  if (enabled === item.active) return;
  busyId.value = `tool:${item.id}`;
  error.value = '';
  try {
    const res = await toolApi.setEnabled(item.id, enabled);
    notice.value = `工具 ${item.name} 已${enabled ? '启用' : '停用'}。${noteOf(res.data.data)}`;
    await load();
  } catch (e) {
    error.value = errText(e, '切换工具状态失败');
  } finally {
    busyId.value = '';
  }
}

async function setToolPermission(item: ToolRow, permission: string) {
  if ((permission !== 'admin' && permission !== 'member') || permission === item.permission) return;
  busyId.value = `tool-perm:${item.id}`;
  error.value = '';
  try {
    const res = await toolApi.setPermission(item.id, permission);
    notice.value = `工具 ${item.name} 权限已更新。${noteOf(res.data.data)}`;
    await load();
  } catch (e) {
    error.value = errText(e, '更新工具权限失败');
    await load();
  } finally {
    busyId.value = '';
  }
}

onMounted(load);
</script>
