<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import {
  Button,
  Card,
  Chip,
  Dialog,
  Select,
  Table,
  Tabs,
  TextField,
  type TableColumn,
} from '@/ui';
import { useI18n } from '@/i18n';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { formatDateTime } from './settingsLib.mjs';
import SecretValue from './SecretValue.vue';

// Admin accounts / sessions / temporary tokens (moho-v1 users domain).
// Writes go through the typed-confirmation + nonce flow (confirmed());
// session revoke is confirmation:false on the backend, so it keeps only
// the in-app confirm dialog. One-time tokens are masked until revealed.
const { t } = useI18n();
const confirm = useConfirmStore();
const toast = useToastStore();

interface UserRow {
  username: string;
  role?: string;
  enabled?: boolean;
  createdAt?: number;
  [key: string]: unknown;
}
interface SessionRow {
  id: string;
  username?: string;
  role?: string;
  createdAt?: number;
  lastSeenAt?: number;
  current?: boolean;
  [key: string]: unknown;
}
interface TokenRow {
  id: string;
  label?: string;
  role?: string;
  createdBy?: string;
  createdAt?: number;
  expiresAt?: number;
  [key: string]: unknown;
}

const tab = ref('users');
const loading = ref(false);
const submitting = ref(false);
const error = ref('');
const formError = ref('');
const users = ref<UserRow[]>([]);
const sessions = ref<SessionRow[]>([]);
const tokens = ref<TokenRow[]>([]);
const createDialog = ref(false);
const rotateDialog = ref(false);
const rotateTarget = ref<UserRow | null>(null);
const rotatePassword = ref('');
const createForm = reactive({ username: '', password: '', role: 'viewer' });
const tokenForm = reactive({ label: '', role: 'viewer', ttlMinutes: '60' });
const createdToken = ref('');

const tabs = computed(() => [
  { value: 'users', label: t('settings.users.tabUsers') },
  { value: 'sessions', label: t('settings.users.tabSessions') },
  { value: 'tokens', label: t('settings.users.tabTokens') },
]);
const roleOptions = ['admin', 'developer', 'operator', 'viewer'].map((role) => ({
  value: role,
  label: role,
}));
const tokenRoleOptions = ['viewer', 'operator', 'admin', 'developer'].map(
  (role) => ({ value: role, label: role }),
);
const userColumns = computed<TableColumn[]>(() => [
  { key: 'username', label: t('settings.users.username') },
  { key: 'role', label: t('settings.users.role') },
  { key: 'status', label: t('settings.users.status') },
  { key: 'createdAt', label: t('settings.users.createdAt') },
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);
const sessionColumns = computed<TableColumn[]>(() => [
  { key: 'id', label: t('settings.users.sessionId') },
  { key: 'username', label: t('settings.users.username') },
  { key: 'role', label: t('settings.users.role') },
  { key: 'createdAt', label: t('settings.users.createdAt') },
  { key: 'lastSeenAt', label: t('settings.users.lastSeen') },
  { key: 'current', label: t('settings.users.currentSession') },
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);
const tokenColumns = computed<TableColumn[]>(() => [
  { key: 'id', label: 'ID' },
  { key: 'label', label: t('settings.users.tokenLabel') },
  { key: 'role', label: t('settings.users.role') },
  { key: 'createdBy', label: t('settings.users.createdBy') },
  { key: 'expiresAt', label: t('settings.users.tokenExpires') },
  { key: 'actions', label: t('common.actions'), align: 'end' },
]);

function isCancelled(e: unknown): boolean {
  return e instanceof Error && e.message === '操作已取消';
}
function messageOf(e: unknown, fallback: string): string {
  const err = e as any;
  return err?.response?.data?.message || err?.message || fallback;
}

async function loadAll() {
  loading.value = true;
  error.value = '';
  try {
    const [u, s, tk] = await Promise.all([
      mohoV1.usersList(),
      mohoV1.sessionsList(),
      mohoV1.tokensList(),
    ]);
    users.value = Array.isArray(u.data.users) ? (u.data.users as UserRow[]) : [];
    sessions.value = Array.isArray(s.data.sessions)
      ? (s.data.sessions as SessionRow[])
      : [];
    tokens.value = Array.isArray(tk.data.tokens) ? (tk.data.tokens as TokenRow[]) : [];
  } catch (e) {
    error.value = messageOf(e, t('settings.users.loadFailed'));
  } finally {
    loading.value = false;
  }
}
onMounted(loadAll);

async function submitCreate() {
  const payload = {
    username: createForm.username.trim(),
    password: createForm.password,
    role: createForm.role,
  };
  if (!payload.username || !payload.password) {
    formError.value = t('settings.users.formRequired');
    return;
  }
  submitting.value = true;
  formError.value = '';
  try {
    await confirmed(
      t('settings.users.confirmCreate', { name: payload.username }),
      'POST',
      '/api/v1/moho/users',
      payload,
      (h) => mohoV1.usersCreate({ body: payload, headers: h }),
    );
    toast.success(t('settings.users.created'));
    createDialog.value = false;
    createForm.username = '';
    createForm.password = '';
    await loadAll();
  } catch (e) {
    if (!isCancelled(e)) formError.value = messageOf(e, t('settings.users.createFailed'));
  } finally {
    submitting.value = false;
  }
}

async function toggleUser(row: UserRow) {
  const payload = { enabled: !row.enabled };
  try {
    await confirmed(
      t(row.enabled ? 'settings.users.confirmToggleDisable' : 'settings.users.confirmToggleEnable', {
        name: row.username,
      }),
      'PATCH',
      `/api/v1/moho/users/${encodeURIComponent(row.username)}`,
      payload,
      (h) =>
        mohoV1.usersUpdate({ path: { userId: row.username }, body: payload, headers: h }),
    );
    toast.success(t('settings.users.updated'));
    await loadAll();
  } catch (e) {
    if (!isCancelled(e)) error.value = messageOf(e, t('settings.users.updateFailed'));
  }
}

function openRotate(row: UserRow) {
  rotateTarget.value = row;
  rotatePassword.value = '';
  formError.value = '';
  rotateDialog.value = true;
}

async function submitRotate() {
  const target = rotateTarget.value;
  if (!target) return;
  if (rotatePassword.value.length < 10) {
    formError.value = t('settings.users.passwordMin');
    return;
  }
  const payload = { password: rotatePassword.value };
  submitting.value = true;
  formError.value = '';
  try {
    await confirmed(
      t('settings.users.confirmRotate', { name: target.username }),
      'POST',
      `/api/v1/moho/users/${encodeURIComponent(target.username)}/password`,
      payload,
      (h) =>
        mohoV1.usersPasswordRotate({
          path: { userId: target.username },
          body: payload,
          headers: h,
        }),
    );
    toast.success(t('settings.users.rotated'));
    rotateDialog.value = false;
    rotatePassword.value = '';
    await loadAll();
  } catch (e) {
    if (!isCancelled(e)) formError.value = messageOf(e, t('settings.users.rotateFailed'));
  } finally {
    submitting.value = false;
  }
}

async function revokeSession(row: SessionRow) {
  if (
    !(await confirm.confirm({
      title: t('settings.users.confirmRevokeSession'),
      danger: true,
    }))
  ) {
    return;
  }
  try {
    await mohoV1.sessionsRevoke({ path: { sessionId: row.id } });
    toast.success(t('settings.users.revoked'));
    await loadAll();
  } catch (e) {
    error.value = messageOf(e, t('settings.users.revokeFailed'));
  }
}

async function submitToken() {
  const payload = {
    label: tokenForm.label.trim(),
    role: tokenForm.role,
    ttlMinutes: Number(tokenForm.ttlMinutes),
  };
  if (
    !payload.label ||
    !Number.isSafeInteger(payload.ttlMinutes) ||
    payload.ttlMinutes < 1 ||
    payload.ttlMinutes > 10080
  ) {
    error.value = t('settings.users.tokenFormError');
    return;
  }
  submitting.value = true;
  error.value = '';
  try {
    const res = await confirmed(
      t('settings.users.confirmTokenCreate', {
        label: payload.label,
        role: payload.role,
      }),
      'POST',
      '/api/v1/moho/auth/temporary-tokens',
      payload,
      (h) => mohoV1.tokensCreate({ body: payload, headers: h }),
    );
    createdToken.value = String(
      (res.data as Record<string, unknown>)?.token ?? '',
    );
    toast.success(t('settings.users.tokenCreated'));
    await loadAll();
  } catch (e) {
    if (!isCancelled(e)) error.value = messageOf(e, t('settings.users.tokenCreateFailed'));
  } finally {
    submitting.value = false;
  }
}

async function revokeToken(row: TokenRow) {
  try {
    await confirmed(
      t('settings.users.confirmTokenRevoke', { label: row.label || row.id }),
      'DELETE',
      `/api/v1/moho/auth/temporary-tokens/${encodeURIComponent(row.id)}`,
      {},
      (h) => mohoV1.tokensRevoke({ path: { tokenId: row.id }, headers: h }),
    );
    toast.success(t('settings.users.tokenRevoked'));
    await loadAll();
  } catch (e) {
    if (!isCancelled(e)) error.value = messageOf(e, t('settings.users.tokenRevokeFailed'));
  }
}
</script>

<template>
  <Card variant="filled" padding="lg">
    <div class="set-actions" style="justify-content: space-between">
      <h3 class="set-card-title">{{ t('settings.users.title') }}</h3>
      <div class="set-actions">
        <Button variant="text" size="sm" icon="refresh" :loading="loading" @click="loadAll">
          {{ t('common.refresh') }}
        </Button>
        <Button variant="tonal" icon="plus" @click="createDialog = true">
          {{ t('settings.users.create') }}
        </Button>
      </div>
    </div>
    <p class="set-card-hint">{{ t('settings.users.hint') }}</p>
    <div class="set-stack">
      <div v-if="error" class="set-alert is-error" role="alert">{{ error }}</div>
      <Tabs v-model="tab" :items="tabs" />
      <div v-if="tab === 'users'" class="set-table-wrap">
        <Table :columns="userColumns" :rows="users" row-key="username" :empty-text="t('common.empty')">
          <template #cell-status="{ row }">
            <Chip variant="assist" :selected="row.enabled">
              {{ row.enabled ? t('common.enabled') : t('common.disabled') }}
            </Chip>
          </template>
          <template #cell-createdAt="{ row }">{{ formatDateTime(row.createdAt) }}</template>
          <template #cell-actions="{ row }">
            <div class="set-actions" style="justify-content: flex-end">
              <Button variant="text" size="sm" @click="toggleUser(row as UserRow)">
                {{ row.enabled ? t('settings.users.disable') : t('settings.users.enable') }}
              </Button>
              <Button variant="text" size="sm" @click="openRotate(row as UserRow)">
                {{ t('settings.users.resetPassword') }}
              </Button>
            </div>
          </template>
        </Table>
      </div>
      <div v-else-if="tab === 'sessions'" class="set-table-wrap">
        <Table :columns="sessionColumns" :rows="sessions" row-key="id" :empty-text="t('common.empty')">
          <template #cell-id="{ row }"><code class="set-mono">{{ row.id }}</code></template>
          <template #cell-createdAt="{ row }">{{ formatDateTime(row.createdAt) }}</template>
          <template #cell-lastSeenAt="{ row }">{{ formatDateTime(row.lastSeenAt) }}</template>
          <template #cell-current="{ row }">
            <Chip v-if="row.current" variant="assist" selected>{{ t('settings.users.currentSession') }}</Chip>
            <span v-else>—</span>
          </template>
          <template #cell-actions="{ row }">
            <Button variant="danger" size="sm" @click="revokeSession(row as SessionRow)">
              {{ t('settings.users.revoke') }}
            </Button>
          </template>
        </Table>
      </div>
      <template v-else>
        <div class="set-form-grid">
          <TextField v-model="tokenForm.label" :label="t('settings.users.tokenLabel')" />
          <Select v-model="tokenForm.role" :options="tokenRoleOptions" :label="t('settings.users.tokenRole')" />
          <TextField v-model="tokenForm.ttlMinutes" type="number" :label="t('settings.users.tokenTtl')" />
          <Button variant="filled" icon="key" :loading="submitting" @click="submitToken">
            {{ t('settings.users.tokenCreate') }}
          </Button>
        </div>
        <div v-if="createdToken" class="set-alert is-warning">
          <div>{{ t('settings.users.tokenCreatedOnce') }}</div>
          <SecretValue
            :value="createdToken"
            reveal-key="settings.users.reveal"
            hide-key="settings.users.hide"
          />
          <div class="set-actions" style="margin-top: var(--moa-space-2)">
            <Button variant="tonal" size="sm" @click="createdToken = ''">
              {{ t('settings.apiKey.dismiss') }}
            </Button>
          </div>
        </div>
        <div class="set-table-wrap">
          <Table :columns="tokenColumns" :rows="tokens" row-key="id" :empty-text="t('common.empty')">
            <template #cell-id="{ row }"><code class="set-mono">{{ row.id }}</code></template>
            <template #cell-expiresAt="{ row }">{{ formatDateTime(row.expiresAt) }}</template>
            <template #cell-actions="{ row }">
              <Button variant="danger" size="sm" @click="revokeToken(row as TokenRow)">
                {{ t('settings.users.revoke') }}
              </Button>
            </template>
          </Table>
        </div>
      </template>
    </div>

    <Dialog v-model="createDialog" :title="t('settings.users.create')" :width="480">
      <div class="set-stack">
        <TextField v-model="createForm.username" icon="user" :label="t('settings.users.username')" />
        <TextField
          v-model="createForm.password"
          type="password"
          revealable
          icon="lock"
          autocomplete="new-password"
          :label="t('settings.users.passwordLabel')"
        />
        <Select v-model="createForm.role" :options="roleOptions" :label="t('settings.users.role')" />
        <div v-if="formError" class="set-alert is-error" role="alert">{{ formError }}</div>
      </div>
      <template #actions>
        <Button variant="text" @click="createDialog = false">{{ t('common.cancel') }}</Button>
        <Button variant="filled" :loading="submitting" @click="submitCreate">
          {{ t('common.create') }}
        </Button>
      </template>
    </Dialog>

    <Dialog
      v-model="rotateDialog"
      :title="`${t('settings.users.resetPassword')}: ${rotateTarget?.username || ''}`"
      :width="480"
    >
      <div class="set-stack">
        <TextField
          v-model="rotatePassword"
          type="password"
          revealable
          icon="lock"
          autocomplete="new-password"
          :label="t('settings.users.newPassword')"
          :hint="t('settings.users.passwordMin')"
        />
        <div v-if="formError" class="set-alert is-error" role="alert">{{ formError }}</div>
      </div>
      <template #actions>
        <Button variant="text" @click="rotateDialog = false">{{ t('common.cancel') }}</Button>
        <Button variant="filled" :loading="submitting" @click="submitRotate">
          {{ t('settings.users.resetPassword') }}
        </Button>
      </template>
    </Dialog>
  </Card>
</template>
