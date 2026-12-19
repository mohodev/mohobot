<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { Alert, Button, Card, Chip, Table, TextField, type TableColumn } from '@/ui';
import JsonBox from '../components/JsonBox.vue';
import { errorMessage, isCancelled, parseJsonObject } from '../shared';
import '../page.css';

const { t } = useI18n();
const busy = ref('');
const error = ref('');
const notice = ref('');
const result = ref('');
const operatorTools = ref<Record<string, unknown>[]>([]);
const actions = ref<Record<string, unknown>[]>([]);
const mcpRules = ref<unknown[]>([]);
const mcpAuditRows = ref<unknown[]>([]);
const extensions = ref<unknown>(null);
const debugCapabilities = ref<unknown>(null);
const mcpServer = ref('');
const mcpTool = ref('');
const mcpArgs = ref('');

const toolColumns = computed<TableColumn[]>(() => [
  { key: 'name', label: t('moho.ops.colTool') },
  { key: 'risk', label: t('moho.ops.colRisk') },
  { key: 'usage', label: t('moho.ops.colUsage') },
  { key: 'description', label: t('moho.shared.description') },
]);
const actionColumns = computed<TableColumn[]>(() => [
  { key: 'id', label: t('moho.ops.colAction') },
  { key: 'title', label: t('moho.ops.colTitle') },
  { key: 'risk', label: t('moho.ops.colRisk') },
  { key: 'confirmation', label: t('moho.ops.colConfirmation') },
  { key: 'description', label: t('moho.shared.description') },
]);

async function load() {
  busy.value = 'load';
  error.value = '';
  const [tools, acts, policy, audit, ext, debug] = await Promise.allSettled([
    mohoV1.operatorTools(),
    mohoV1.adminActions(),
    mohoV1.mcpPolicy(),
    mohoV1.mcpAudit(),
    mohoV1.extensionsList(),
    mohoV1.debugChatCapabilities(),
  ]);
  const failures: string[] = [];
  const pick = (
    r: PromiseSettledResult<{ data?: Record<string, unknown> }>,
    label: string,
  ) => {
    if (r.status === 'fulfilled') return r.value.data ?? {};
    failures.push(`${label}：${errorMessage(r.reason, t('moho.shared.readFailed'))}`);
    return {};
  };
  operatorTools.value = (pick(tools, t('moho.ops.operatorToolsLabel')).tools as Record<string, unknown>[]) ?? [];
  actions.value = (pick(acts, t('moho.ops.adminActionsLabel')).actions as Record<string, unknown>[]) ?? [];
  mcpRules.value = (pick(policy, t('moho.ops.mcpPolicyLabel')).rules as unknown[]) ?? [];
  mcpAuditRows.value = (pick(audit, t('moho.ops.mcpAuditLabel')).entries as unknown[]) ?? [];
  extensions.value = pick(ext, t('moho.ops.extensionsLabel')).extensions ?? null;
  debugCapabilities.value = pick(debug, t('moho.ops.debugLabel')).capabilities ?? null;
  if (failures.length) error.value = failures.join('；');
  busy.value = '';
}

async function callMcp() {
  if (!mcpServer.value.trim() || !mcpTool.value.trim()) {
    error.value = t('moho.ops.callMissing');
    return;
  }
  let args: Record<string, unknown> | undefined;
  if (mcpArgs.value.trim()) {
    const parsed = parseJsonObject(mcpArgs.value);
    if (!parsed) {
      error.value = t('moho.ops.argsInvalid');
      return;
    }
    args = parsed;
  }
  const body: Record<string, unknown> = {
    server: mcpServer.value.trim(),
    tool: mcpTool.value.trim(),
  };
  if (args) body.arguments = args;
  busy.value = 'mcp';
  error.value = '';
  notice.value = '';
  try {
    const res = await confirmed(
      t('moho.ops.callConfirm', { server: String(body.server), tool: String(body.tool) }),
      'POST',
      '/api/v1/moho/mcp/call',
      body,
      (h) => mohoV1.mcpCall({ body, headers: h }),
    );
    result.value = JSON.stringify(res.data?.result ?? res.data, null, 2);
    notice.value = t('moho.ops.callDone');
  } catch (e) {
    if (!isCancelled(e)) error.value = errorMessage(e, t('moho.ops.callFailed'));
  } finally {
    busy.value = '';
  }
}

onMounted(load);
</script>

<template>
  <Card>
    <template #header>
      <span>{{ t('moho.ops.title') }}</span>
      <span class="p7-spacer" />
      <Button variant="tonal" icon="refresh" :loading="busy === 'load'" @click="load">
        {{ t('common.refresh') }}
      </Button>
    </template>
    <div class="p7-stack">
      <Alert v-if="error" variant="error">{{ error }}</Alert>
      <Alert v-if="notice" variant="success">{{ notice }}</Alert>
      <p class="p7-subtitle">{{ t('moho.ops.intro') }}</p>
      <details class="p7-details">
        <summary>{{ t('moho.ops.operatorTools', { count: operatorTools.length }) }}</summary>
        <div class="p7-details-body">
          <Table :columns="toolColumns" :rows="operatorTools" row-key="name" :empty-text="t('moho.ops.notLoadedAudit')">
            <template #cell-risk="{ row }"><Chip>{{ row.risk }}</Chip></template>
          </Table>
        </div>
      </details>
      <details class="p7-details">
        <summary>{{ t('moho.ops.adminActions', { count: actions.length }) }}</summary>
        <div class="p7-details-body">
          <Table :columns="actionColumns" :rows="actions" :empty-text="t('moho.ops.notLoaded')">
            <template #cell-confirmation="{ row }">
              {{ row.confirmation ? t('moho.ops.needConfirmation') : '—' }}
            </template>
          </Table>
        </div>
      </details>
      <details class="p7-details">
        <summary>
          {{ t('moho.ops.mcpPolicyAudit', { rules: mcpRules.length, audit: mcpAuditRows.length }) }}
        </summary>
        <div class="p7-details-body">
          <JsonBox :value="{ rules: mcpRules, audit: mcpAuditRows }" />
        </div>
      </details>
      <details class="p7-details">
        <summary>{{ t('moho.ops.extensionsDebug') }}</summary>
        <div class="p7-details-body">
          <JsonBox :value="{ extensions, debugCapabilities }" />
        </div>
      </details>
      <div>
        <h3 class="p7-section-title">{{ t('moho.ops.mcpCallTitle') }}</h3>
        <div class="p7-grid-3">
          <TextField v-model="mcpServer" :label="t('moho.ops.server')" />
          <TextField v-model="mcpTool" :label="t('moho.ops.tool')" />
          <TextField v-model="mcpArgs" :label="t('moho.ops.argsOptional')" />
        </div>
        <div style="margin-top: var(--moa-space-3)">
          <Button variant="tonal" icon="terminal" :loading="busy === 'mcp'" @click="callMcp">
            {{ t('moho.ops.call') }}
          </Button>
        </div>
      </div>
      <JsonBox v-if="result" :value="result" />
    </div>
  </Card>
</template>
