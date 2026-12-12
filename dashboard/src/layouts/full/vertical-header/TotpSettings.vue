<script setup lang="ts">
import { onMounted, ref } from 'vue';
import QRCode from 'qrcode';
import { authApi } from '@/api/v1';
import { useModuleI18n } from '@/i18n/composables';

const emit = defineEmits<{ (e: 'disabled'): void }>();
const { tm: t } = useModuleI18n('features/auth');

// TOTP management for the account dialog (backend: account.ts totp
// routes). Secrets and recovery codes live only in these refs, are
// shown once, and are cleared on acknowledge/cancel; nothing is
// persisted to web storage.
const loading = ref(false);
const enabled = ref(false);
const recoveryRemaining = ref(0);
const password = ref('');
const code = ref('');
const pendingSecret = ref('');
const pendingUri = ref('');
const qrDataUrl = ref('');
const recoveryCodes = ref<string[]>([]);
const error = ref('');
const notice = ref('');

function envelope(res: any): { ok: boolean; data: any; message: string } {
  const body = res?.data ?? {};
  return {
    ok: body.status === 'ok',
    data: body.data ?? {},
    message: String(body.message || ''),
  };
}

function describe(message: string): string {
  if (message === 'invalid totp code') return t('setup.totp.verifyError');
  if (message.includes('current password is required')) return '请输入当前密码';
  if (message.includes('current password is incorrect') || message === 'invalid credentials') {
    return '当前密码不正确';
  }
  if (message.includes('temporarily locked')) return '验证失败次数过多，请稍后再试';
  return message || '操作失败，请重试';
}

async function refresh() {
  try {
    const { ok, data } = envelope(await authApi.getAccount());
    if (ok) {
      enabled.value = data.totp_enabled === true;
      recoveryRemaining.value = Number(data.recovery_codes_remaining ?? 0);
    }
  } catch {
    // Status is best-effort; actions below surface real errors.
  }
}

onMounted(refresh);

async function run(action: () => Promise<any>): Promise<any | null> {
  if (!password.value) {
    error.value = '请输入当前密码';
    return null;
  }
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const { ok, data, message } = envelope(await action());
    if (!ok) {
      error.value = describe(message);
      return null;
    }
    return data;
  } catch (err: any) {
    error.value = describe(String(err?.response?.data?.message || err || ''));
    return null;
  } finally {
    loading.value = false;
    code.value = '';
  }
}

async function beginSetup(rotate: boolean) {
  if (rotate && !code.value.trim()) {
    error.value = '轮换密钥需要先输入当前验证码';
    return;
  }
  const currentCode = code.value.trim();
  const data = await run(() =>
    authApi.setupTotp({
      password: password.value,
      ...(rotate ? { action: 'begin' as const, current_code: currentCode } : {}),
    }),
  );
  if (!data) return;
  pendingSecret.value = String(data.secret || '');
  pendingUri.value = String(data.otpauth_uri || '');
  qrDataUrl.value = pendingUri.value
    ? await QRCode.toDataURL(pendingUri.value, { width: 220, margin: 1 }).catch(() => '')
    : '';
}

async function confirmSetup() {
  if (!code.value.trim()) {
    error.value = '请输入认证器应用中的验证码';
    return;
  }
  const confirmCode = code.value.trim();
  const data = await run(() =>
    authApi.setupTotp({ password: password.value, code: confirmCode }),
  );
  if (!data) return;
  pendingSecret.value = '';
  pendingUri.value = '';
  qrDataUrl.value = '';
  password.value = '';
  recoveryCodes.value = Array.isArray(data.recovery_codes) ? data.recovery_codes : [];
  notice.value = '双因素认证已启用，请保存下面的恢复码（只显示这一次）。';
  await refresh();
}

function cancelPending() {
  pendingSecret.value = '';
  pendingUri.value = '';
  qrDataUrl.value = '';
  code.value = '';
  error.value = '';
}

async function regenerateRecovery() {
  if (!code.value.trim()) {
    error.value = '重新生成恢复码需要当前验证码';
    return;
  }
  const currentCode = code.value.trim();
  const data = await run(() =>
    authApi.recoverTotp({ password: password.value, code: currentCode }),
  );
  if (!data) return;
  password.value = '';
  recoveryCodes.value = Array.isArray(data.recovery_codes) ? data.recovery_codes : [];
  notice.value = '恢复码已重新生成，旧恢复码已失效。新恢复码只显示这一次。';
  await refresh();
}

async function disableTotp() {
  if (!code.value.trim()) {
    error.value = '禁用双因素认证需要当前验证码或恢复码';
    return;
  }
  const currentCode = code.value.trim();
  const data = await run(() =>
    authApi.setupTotp({ password: password.value, action: 'disable', code: currentCode }),
  );
  if (!data) return;
  password.value = '';
  recoveryCodes.value = [];
  notice.value = '双因素认证已禁用，所有登录会话已被撤销，请重新登录。';
  enabled.value = false;
  setTimeout(() => emit('disabled'), 1500);
}
</script>

<template>
  <div class="totp-settings">
    <v-divider class="my-4"></v-divider>
    <div class="d-flex align-center justify-space-between mb-2">
      <span class="text-subtitle-1 font-weight-medium">双因素认证 (TOTP)</span>
      <v-chip size="small" :color="enabled ? 'success' : 'default'" variant="tonal">
        {{ enabled ? '已启用' : '未启用' }}
      </v-chip>
    </div>
    <p class="text-body-2 text-medium-emphasis mb-3">
      <template v-if="enabled">
        登录时除密码外还需认证器验证码。剩余恢复码 {{ recoveryRemaining }} 个。
      </template>
      <template v-else>
        启用后，登录时除密码外还需认证器应用（如 Google Authenticator）生成的验证码。
      </template>
    </p>

    <v-alert v-if="error" type="error" variant="tonal" border="start" class="mb-3">
      {{ error }}
    </v-alert>
    <v-alert v-if="notice" type="success" variant="tonal" border="start" class="mb-3">
      {{ notice }}
    </v-alert>

    <div v-if="recoveryCodes.length" class="mb-3">
      <div class="recovery-codes">
        <code v-for="item in recoveryCodes" :key="item">{{ item }}</code>
      </div>
      <v-btn variant="tonal" color="primary" class="mt-2" @click="recoveryCodes = []">
        {{ t('recovery.acknowledge') }}
      </v-btn>
    </div>

    <v-text-field
      v-model="password"
      type="password"
      label="当前密码"
      autocomplete="current-password"
      variant="outlined"
      hide-details="auto"
      prepend-inner-icon="mdi-lock-outline"
      class="mb-3"
      :disabled="loading"
    ></v-text-field>

    <template v-if="pendingSecret">
      <p class="text-body-2 mb-2">{{ t('setup.totp.step2Hint') }}</p>
      <div class="d-flex flex-column align-center mb-2">
        <img v-if="qrDataUrl" :src="qrDataUrl" :alt="t('setup.totp.qrAlt')" width="220" height="220" />
        <code class="pending-secret">{{ pendingSecret }}</code>
      </div>
      <v-text-field
        v-model="code"
        :label="t('totp.code')"
        autocomplete="one-time-code"
        inputmode="numeric"
        variant="outlined"
        hide-details="auto"
        prepend-inner-icon="mdi-shield-key-outline"
        class="mb-3"
        :disabled="loading"
      ></v-text-field>
      <div class="d-flex ga-2">
        <v-btn color="primary" variant="tonal" :loading="loading" @click="confirmSetup">
          {{ t('setup.totp.verify') }}
        </v-btn>
        <v-btn variant="text" :disabled="loading" @click="cancelPending">
          {{ t('setup.totp.back') }}
        </v-btn>
      </div>
    </template>

    <template v-else-if="!enabled">
      <v-btn color="primary" variant="tonal" :loading="loading" @click="beginSetup(false)">
        启用双因素认证
      </v-btn>
    </template>

    <template v-else>
      <v-text-field
        v-model="code"
        :label="t('totp.code')"
        autocomplete="one-time-code"
        variant="outlined"
        hide-details="auto"
        prepend-inner-icon="mdi-shield-key-outline"
        class="mb-3"
        :disabled="loading"
      ></v-text-field>
      <div class="d-flex flex-wrap ga-2">
        <v-btn variant="tonal" :loading="loading" @click="regenerateRecovery">
          重新生成恢复码
        </v-btn>
        <v-btn variant="tonal" :loading="loading" @click="beginSetup(true)">
          轮换密钥
        </v-btn>
        <v-btn color="error" variant="tonal" :loading="loading" @click="disableTotp">
          禁用双因素认证
        </v-btn>
      </div>
    </template>
  </div>
</template>

<style scoped>
.recovery-codes {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px 16px;
  font-family: monospace;
}
.pending-secret {
  margin-top: 8px;
  word-break: break-all;
  text-align: center;
}
</style>
