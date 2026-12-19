<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import QRCode from 'qrcode';
import { Button, Card, Chip, TextField } from '@/ui';
import { useI18n } from '@/i18n';
import { authApi } from '@/api/v1';
import { useAuthStore } from '@/stores/auth';
import SecretValue from './SecretValue.vue';

// Per-account TOTP management. Secrets and recovery codes live only in
// these refs, are shown once (masked until revealed), and are cleared
// on acknowledge/cancel; nothing is persisted to web storage. Enrollment
// shows a QR code of the otpauth URI (rendered locally, data: URL only)
// plus the manual secret / otpauth link as fallback.
const { t } = useI18n();
const auth = useAuthStore();

const loading = ref(false);
const enabled = ref(false);
const recoveryRemaining = ref(0);
const password = ref('');
const code = ref('');
const pendingSecret = ref('');
const pendingUri = ref('');
const pendingQr = ref('');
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
  if (message === 'invalid totp code') return t('settings.totp.errorInvalidCode');
  if (message.includes('current password is required')) {
    return t('settings.totp.errorPasswordRequired');
  }
  if (
    message.includes('current password is incorrect') ||
    message === 'invalid credentials'
  ) {
    return t('settings.totp.errorPasswordWrong');
  }
  if (message.includes('temporarily locked')) return t('settings.totp.errorLocked');
  return message || t('settings.totp.errorGeneric');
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

// Render the enrollment QR locally from the otpauth URI; the secret never
// leaves the browser (no external QR service).
watch(pendingUri, async (uri) => {
  pendingQr.value = '';
  if (!uri) return;
  try {
    pendingQr.value = await QRCode.toDataURL(uri, { width: 220, margin: 2 });
  } catch {
    pendingQr.value = '';
  }
});

async function run(action: () => Promise<any>): Promise<any | null> {
  if (!password.value) {
    error.value = t('settings.totp.errorPasswordRequired');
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
    error.value = t('settings.totp.errorRotateCode');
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
}

async function confirmSetup() {
  if (!code.value.trim()) {
    error.value = t('settings.totp.errorCodeRequired');
    return;
  }
  const confirmCode = code.value.trim();
  const data = await run(() =>
    authApi.setupTotp({ password: password.value, code: confirmCode }),
  );
  if (!data) return;
  pendingSecret.value = '';
  pendingUri.value = '';
  password.value = '';
  recoveryCodes.value = Array.isArray(data.recovery_codes) ? data.recovery_codes : [];
  notice.value = t('settings.totp.noticeEnabled');
  await refresh();
}

function cancelPending() {
  pendingSecret.value = '';
  pendingUri.value = '';
  code.value = '';
  error.value = '';
}

async function regenerateRecovery() {
  if (!code.value.trim()) {
    error.value = t('settings.totp.errorRegenCode');
    return;
  }
  const currentCode = code.value.trim();
  const data = await run(() =>
    authApi.recoverTotp({ password: password.value, code: currentCode }),
  );
  if (!data) return;
  password.value = '';
  recoveryCodes.value = Array.isArray(data.recovery_codes) ? data.recovery_codes : [];
  notice.value = t('settings.totp.noticeRegenerated');
  await refresh();
}

async function disableTotp() {
  if (!code.value.trim()) {
    error.value = t('settings.totp.errorDisableCode');
    return;
  }
  const currentCode = code.value.trim();
  const data = await run(() =>
    authApi.setupTotp({ password: password.value, action: 'disable', code: currentCode }),
  );
  if (!data) return;
  password.value = '';
  recoveryCodes.value = [];
  notice.value = t('settings.totp.noticeDisabled');
  enabled.value = false;
  // All sessions were revoked server-side; send the user to re-login.
  setTimeout(() => auth.forceRelogin(), 1500);
}
</script>

<template>
  <Card variant="filled" padding="lg">
    <div class="set-actions" style="justify-content: space-between">
      <h3 class="set-card-title">{{ t('settings.totp.title') }}</h3>
      <Chip variant="assist" :selected="enabled">
        {{ t(enabled ? 'settings.totp.enabled' : 'settings.totp.disabled') }}
      </Chip>
    </div>
    <p class="set-card-hint">
      {{
        enabled
          ? t('settings.totp.hintEnabled', { count: recoveryRemaining })
          : t('settings.totp.hintDisabled')
      }}
    </p>
    <div class="set-stack">
      <div v-if="error" class="set-alert is-error" role="alert">{{ error }}</div>
      <div v-if="notice" class="set-alert is-success" role="status">{{ notice }}</div>
      <div v-if="recoveryCodes.length" class="set-stack">
        <div class="set-row-title">{{ t('settings.totp.recoveryCodesTitle') }}</div>
        <SecretValue
          v-for="item in recoveryCodes"
          :key="item"
          :value="item"
          reveal-key="settings.totp.reveal"
          hide-key="settings.totp.hide"
        />
        <div class="set-actions">
          <Button variant="tonal" @click="recoveryCodes = []">
            {{ t('settings.totp.recoveryAcknowledge') }}
          </Button>
        </div>
      </div>
      <TextField
        v-model="password"
        type="password"
        revealable
        icon="lock"
        autocomplete="current-password"
        :label="t('settings.totp.currentPassword')"
        :disabled="loading"
      />
      <template v-if="pendingSecret">
        <p class="set-muted">{{ t(pendingQr ? 'settings.totp.qrHint' : 'settings.totp.beginHint') }}</p>
        <div v-if="pendingQr" class="totp-qr">
          <img :src="pendingQr" :alt="t('settings.totp.qrAlt')" width="220" height="220" />
        </div>
        <div class="set-row">
          <div class="set-row-label"><div class="set-row-title">{{ t('settings.totp.secretLabel') }}</div></div>
          <div class="set-row-control">
            <SecretValue
              :value="pendingSecret"
              reveal-key="settings.totp.reveal"
              hide-key="settings.totp.hide"
            />
          </div>
        </div>
        <div v-if="pendingUri" class="set-row">
          <div class="set-row-label"><div class="set-row-title">{{ t('settings.totp.uriLabel') }}</div></div>
          <div class="set-row-control">
            <SecretValue
              :value="pendingUri"
              reveal-key="settings.totp.reveal"
              hide-key="settings.totp.hide"
            />
          </div>
        </div>
        <TextField
          v-model="code"
          icon="shield"
          autocomplete="one-time-code"
          inputmode="numeric"
          :label="t('settings.totp.code')"
          :disabled="loading"
          @enter="confirmSetup"
        />
        <div class="set-actions">
          <Button variant="filled" :loading="loading" @click="confirmSetup">
            {{ t('settings.totp.verify') }}
          </Button>
          <Button variant="text" :disabled="loading" @click="cancelPending">
            {{ t('settings.totp.cancelPending') }}
          </Button>
        </div>
      </template>

<style scoped>
.totp-qr {
  display: flex;
  justify-content: center;
  padding: var(--moa-space-3);
}
.totp-qr img {
  max-width: 100%;
  height: auto;
  border-radius: var(--moa-radius-card);
  background: #fff;
}
</style>
      <template v-else-if="!enabled">
        <div class="set-actions">
          <Button variant="filled" icon="shield" :loading="loading" @click="beginSetup(false)">
            {{ t('settings.totp.enable') }}
          </Button>
        </div>
      </template>
      <template v-else>
        <TextField
          v-model="code"
          icon="shield"
          autocomplete="one-time-code"
          :label="t('settings.totp.code')"
          :disabled="loading"
        />
        <div class="set-actions">
          <Button variant="tonal" :loading="loading" @click="regenerateRecovery">
            {{ t('settings.totp.regenerateRecovery') }}
          </Button>
          <Button variant="tonal" :loading="loading" @click="beginSetup(true)">
            {{ t('settings.totp.rotate') }}
          </Button>
          <Button variant="danger" :loading="loading" @click="disableTotp">
            {{ t('settings.totp.disable') }}
          </Button>
        </div>
      </template>
    </div>
  </Card>
</template>
