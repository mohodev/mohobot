<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  Button,
  Card,
  Checkbox,
  Chip,
  IconButton,
  Select,
  Table,
  TextField,
  type TableColumn,
} from '@/ui';
import { useI18n } from '@/i18n';
import { apiKeyApi } from '@/api/v1';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import {
  API_KEY_SCOPES,
  SENSITIVE_API_KEY_SCOPES,
  formatDateTime,
  normalizeApiKeyScopes,
} from './settingsLib.mjs';
import SecretValue from './SecretValue.vue';

// API key management. Plaintext exists only in the create response and
// this ref (masked until revealed); the list shows prefixes only.
const { t } = useI18n();
const confirm = useConfirmStore();
const toast = useToastStore();

interface ApiKeyRow {
  key_id: string;
  name?: string;
  key_prefix?: string;
  scopes?: string[];
  access?: string;
  legacy?: boolean;
  is_revoked?: boolean;
  is_expired?: boolean;
  last_used_at?: unknown;
  created_at?: unknown;
  [key: string]: unknown;
}

const keys = ref<ApiKeyRow[]>([]);
const loading = ref(false);
const creating = ref(false);
const name = ref('');
const expiresInDays = ref('30');
const access = ref('read');
const scopes = ref<string[]>(['bot', 'provider', 'im', 'chat', 'file']);
const createdPlaintext = ref('');

const expiryOptions = computed(() => [
  { value: '1', label: t('settings.apiKey.expiry1') },
  { value: '7', label: t('settings.apiKey.expiry7') },
  { value: '30', label: t('settings.apiKey.expiry30') },
  { value: '90', label: t('settings.apiKey.expiry90') },
  { value: 'permanent', label: t('settings.apiKey.expiryPermanent') },
]);
const accessOptions = computed(() => [
  { value: 'read', label: t('settings.apiKey.accessRead') },
  { value: 'write', label: t('settings.apiKey.accessWrite') },
]);
const columns = computed<TableColumn[]>(() => [
  { key: 'name', label: t('settings.apiKey.tableName') },
  { key: 'scopes', label: t('settings.apiKey.tableScopes') },
  { key: 'access', label: t('settings.apiKey.tableAccess') },
  { key: 'status', label: t('settings.apiKey.tableStatus') },
  { key: 'lastUsed', label: t('settings.apiKey.tableLastUsed') },
  { key: 'created', label: t('settings.apiKey.tableCreated') },
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);

function scopeLabel(scope: string): string {
  const key = `settings.apiKey.scope${scope
    .split(/[:_]/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')}`;
  const translated = t(key);
  return translated === key ? scope : translated;
}

function toggleScope(scope: string, on: boolean) {
  const previous = scopes.value;
  const next = on
    ? [...previous, scope]
    : previous.filter((item) => item !== scope);
  scopes.value = normalizeApiKeyScopes(next, previous);
}

async function load() {
  loading.value = true;
  try {
    const res = await apiKeyApi.list();
    if (res.data.status !== 'ok') {
      toast.error(res.data.message || t('settings.apiKey.loadFailed'));
      return;
    }
    keys.value = (res.data.data || []) as ApiKeyRow[];
  } catch (error: any) {
    toast.error(error?.response?.data?.message || t('settings.apiKey.loadFailed'));
  } finally {
    loading.value = false;
  }
}
onMounted(load);

function openDocs() {
  window.open(
    'https://github.com/mohodev/mohobot/blob/master/docs/OPENAPI.md',
    '_blank',
    'noopener,noreferrer',
  );
}

async function create() {
  const selected = normalizeApiKeyScopes(scopes.value, scopes.value);
  if (selected.length === 0) {
    toast.warning(t('settings.apiKey.scopeRequired'));
    return;
  }
  const sensitive = selected.filter((scope) =>
    SENSITIVE_API_KEY_SCOPES.includes(scope),
  );
  const message =
    (sensitive.length > 0
      ? t('settings.apiKey.sensitiveCreateConfirm', { scopes: sensitive.join(', ') })
      : t('settings.apiKey.createConfirm', { scopes: selected.join(', ') })) +
    `\n${t('settings.apiKey.access')}: ${
      access.value === 'write'
        ? t('settings.apiKey.accessWrite')
        : t('settings.apiKey.accessRead')
    }`;
  if (!(await confirm.confirm({ title: message, danger: sensitive.length > 0 }))) {
    return;
  }
  creating.value = true;
  try {
    const payload: Record<string, unknown> = {
      name: name.value,
      scopes: selected,
      access: access.value as 'read' | 'write',
    };
    if (expiresInDays.value !== 'permanent') {
      payload.expires_in_days = Number(expiresInDays.value);
    }
    const res = await apiKeyApi.create(payload as any);
    if (res.data.status !== 'ok') {
      toast.error(res.data.message || t('settings.apiKey.createFailed'));
      return;
    }
    createdPlaintext.value = String(res.data.data?.api_key || '');
    name.value = '';
    expiresInDays.value = '30';
    access.value = 'read';
    toast.success(t('settings.apiKey.created'));
    await load();
  } catch (error: any) {
    toast.error(error?.response?.data?.message || t('settings.apiKey.createFailed'));
  } finally {
    creating.value = false;
  }
}

async function revoke(row: ApiKeyRow) {
  if (
    !(await confirm.confirm({
      title: t('settings.apiKey.confirmRevoke'),
      danger: true,
    }))
  ) {
    return;
  }
  try {
    const res = await apiKeyApi.revoke(row.key_id);
    if (res.data.status !== 'ok') {
      toast.error(res.data.message || t('settings.apiKey.revokeFailed'));
      return;
    }
    toast.success(t('settings.apiKey.revoked'));
    await load();
  } catch (error: any) {
    toast.error(error?.response?.data?.message || t('settings.apiKey.revokeFailed'));
  }
}

async function remove(row: ApiKeyRow) {
  if (
    !(await confirm.confirm({
      title: t('settings.apiKey.confirmDelete'),
      danger: true,
    }))
  ) {
    return;
  }
  try {
    const res = await apiKeyApi.delete(row.key_id);
    if (res.data.status !== 'ok') {
      toast.error(res.data.message || t('settings.apiKey.deleteFailed'));
      return;
    }
    toast.success(t('settings.apiKey.deleted'));
    await load();
  } catch (error: any) {
    toast.error(error?.response?.data?.message || t('settings.apiKey.deleteFailed'));
  }
}
</script>

<template>
  <Card variant="filled" padding="lg">
    <div class="set-actions" style="justify-content: space-between">
      <h3 class="set-card-title">{{ t('settings.apiKey.title') }}</h3>
      <Button
        variant="text"
        size="sm"
        icon="external"
        @click="openDocs"
      >
        {{ t('settings.apiKey.docs') }}
      </Button>
    </div>
    <p class="set-card-hint">{{ t('settings.apiKey.hint') }}</p>
    <div class="set-stack">
      <div class="set-form-grid">
        <TextField v-model="name" icon="key" :label="t('settings.apiKey.name')" />
        <Select
          v-model="expiresInDays"
          :options="expiryOptions"
          :label="t('settings.apiKey.expires')"
        />
        <Select
          v-model="access"
          :options="accessOptions"
          :label="t('settings.apiKey.access')"
        />
        <Button variant="filled" icon="plus" :loading="creating" @click="create">
          {{ t('settings.apiKey.create') }}
        </Button>
      </div>
      <div v-if="expiresInDays === 'permanent'" class="set-alert is-warning">
        {{ t('settings.apiKey.permanentWarning') }}
      </div>
      <div v-if="access === 'write'" class="set-alert is-warning">
        {{ t('settings.apiKey.writeWarning') }}
      </div>
      <p v-else class="set-muted">{{ t('settings.apiKey.readHint') }}</p>
      <div>
        <div class="set-row-title" style="margin-bottom: var(--moa-space-2)">
          {{ t('settings.apiKey.scopes') }}
        </div>
        <div class="set-stack" style="gap: var(--moa-space-1)">
          <template v-for="scope in API_KEY_SCOPES" :key="scope.value">
            <Checkbox
              :model-value="scopes.includes(scope.value)"
              @update:model-value="toggleScope(scope.value, $event)"
            >
              <code class="set-mono">{{ scope.value }}</code>
              <span class="set-muted" style="margin-left: var(--moa-space-2)">{{ scopeLabel(scope.value) }}</span>
            </Checkbox>
            <template v-if="scope.children && scopes.includes(scope.value)">
              <div class="set-muted" style="margin-left: var(--moa-space-6)">
                {{ t('settings.apiKey.sensitiveSubscope') }}
              </div>
              <Checkbox
                v-for="child in scope.children"
                :key="child.value"
                style="margin-left: var(--moa-space-6)"
                :model-value="scopes.includes(child.value)"
                @update:model-value="toggleScope(child.value, $event)"
              >
                <code class="set-mono">{{ child.value }}</code>
                <span class="set-muted" style="margin-left: var(--moa-space-2)">{{ scopeLabel(child.value) }}</span>
              </Checkbox>
            </template>
          </template>
        </div>
      </div>
      <div v-if="scopes.includes('chat:admin')" class="set-alert is-warning">
        {{ t('settings.apiKey.chatAdminWarning') }}
      </div>
      <div v-if="createdPlaintext" class="set-alert is-warning">
        <div>{{ t('settings.apiKey.plaintextHint') }}</div>
        <SecretValue :value="createdPlaintext" />
        <div class="set-actions" style="margin-top: var(--moa-space-2)">
          <Button variant="tonal" size="sm" @click="createdPlaintext = ''">
            {{ t('settings.apiKey.dismiss') }}
          </Button>
        </div>
      </div>
      <div class="set-table-wrap">
        <Table :columns="columns" :rows="keys" row-key="key_id" :empty-text="t('settings.apiKey.empty')">
          <template #cell-name="{ row }">
            <div>{{ row.name || '—' }}</div>
            <code class="set-mono set-muted">{{ row.key_prefix }}</code>
          </template>
          <template #cell-scopes="{ row }">{{ (row.scopes || []).join(', ') }}</template>
          <template #cell-access="{ row }">
            <Chip variant="assist" :title="row.legacy ? t('settings.apiKey.legacyHint') : ''">
              {{
                row.legacy
                  ? t('settings.apiKey.legacy')
                  : row.access === 'write'
                    ? t('settings.apiKey.accessWrite')
                    : t('settings.apiKey.accessRead')
              }}
            </Chip>
          </template>
          <template #cell-status="{ row }">
            <Chip variant="assist" :selected="!row.is_revoked && !row.is_expired">
              {{
                row.is_revoked || row.is_expired
                  ? t('settings.apiKey.statusInactive')
                  : t('settings.apiKey.statusActive')
              }}
            </Chip>
          </template>
          <template #cell-lastUsed="{ row }">{{ formatDateTime(row.last_used_at) }}</template>
          <template #cell-created="{ row }">{{ formatDateTime(row.created_at) }}</template>
          <template #cell-actions="{ row }">
            <div class="set-actions" style="justify-content: flex-end">
              <Button
                v-if="!row.is_revoked"
                variant="tonal"
                size="sm"
                @click="revoke(row as ApiKeyRow)"
              >
                {{ t('settings.apiKey.revoke') }}
              </Button>
              <IconButton
                icon="trash"
                :label="t('common.delete')"
                @click="remove(row as ApiKeyRow)"
              />
            </div>
          </template>
        </Table>
      </div>
      <div class="set-actions">
        <Button variant="text" size="sm" icon="refresh" :loading="loading" @click="load">
          {{ t('common.refresh') }}
        </Button>
      </div>
    </div>
  </Card>
</template>
