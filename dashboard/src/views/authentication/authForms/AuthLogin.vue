<script setup lang="ts">
import { ref } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useModuleI18n } from '@/i18n/composables';
import AuthStageAccount from './stages/AuthStageAccount.vue';

const authStore = useAuthStore();
const { tm: t } = useModuleI18n('features/auth');

const username = ref('');
const password = ref('');
const code = ref('');
const stage = ref<'account' | 'totp'>('account');
const useRecovery = ref(false);
const loading = ref(false);
const apiError = ref('');

function describeError(err: unknown): string {
  const message = String(err || '');
  if (message === 'invalid totp code') return t('setup.totp.verifyError');
  if (message === 'account locked') return message;
  return message || 'Login failed';
}

async function attemptLogin(withCode: boolean) {
  loading.value = true;
  apiError.value = '';
  try {
    // @ts-ignore
    authStore.returnUrl = new URLSearchParams(window.location.search).get('redirect');
    const outcome = await authStore.login(
      username.value,
      password.value,
      withCode ? code.value.trim() : undefined,
    );
    if (outcome === 'totp_required') {
      // Password verified; the account has TOTP enabled. No session was
      // issued yet — collect the second factor and retry.
      stage.value = 'totp';
      code.value = '';
    }
  } catch (err) {
    apiError.value = describeError(err);
  } finally {
    loading.value = false;
  }
}

async function submitAccountStage() {
  if (!username.value || !password.value) return;
  await attemptLogin(false);
}

async function submitTotpStage() {
  if (!code.value.trim()) return;
  await attemptLogin(true);
}

function backToAccount() {
  stage.value = 'account';
  code.value = '';
  useRecovery.value = false;
  apiError.value = '';
}
</script>

<template>
  <div class="mt-4 login-form">
    <AuthStageAccount
      v-if="stage === 'account'"
      :username="username"
      :password="password"
      :loading="loading"
      @update:username="(value) => (username = value)"
      @update:password="(value) => (password = value)"
      @submit="submitAccountStage"
    />

    <form v-else autocomplete="off" @submit.prevent="submitTotpStage">
      <div class="account-stage-header">
        <span class="account-stage-user">{{ username }}</span>
        <v-btn variant="text" size="small" :disabled="loading" @click="backToAccount">
          {{ t('recovery.backToLogin') }}
        </v-btn>
      </div>
      <p v-if="useRecovery" class="text-body-2 mb-4">{{ t('recovery.subtitle') }}</p>
      <v-text-field
        v-model="code"
        :label="useRecovery ? t('recovery.code') : t('totp.code')"
        :autocomplete="useRecovery ? 'off' : 'one-time-code'"
        :inputmode="useRecovery ? 'text' : 'numeric'"
        required
        variant="outlined"
        hide-details="auto"
        class="input-field"
        prepend-inner-icon="mdi-shield-key-outline"
        :disabled="loading"
        autofocus
      ></v-text-field>
      <v-btn
        type="submit"
        color="secondary"
        block
        class="login-btn mt-8"
        variant="flat"
        size="large"
        :loading="loading"
        :disabled="loading || !code.trim()"
      >
        <span class="login-btn-text">
          {{ useRecovery ? t('recovery.submit') : t('totp.verify') }}
        </span>
      </v-btn>
      <v-btn
        variant="text"
        block
        class="mt-2"
        :disabled="loading"
        @click="useRecovery = !useRecovery; code = ''"
      >
        {{ useRecovery ? t('totp.code') : t('recovery.useRecoveryCode') }}
      </v-btn>
    </form>

    <div v-if="apiError" class="mt-4 error-container">
      <v-alert color="error" variant="tonal" icon="mdi-alert-circle" border="start">
        {{ apiError }}
      </v-alert>
    </div>
  </div>
</template>

<style lang="scss">
.login-form {
  .v-text-field .v-field--active input {
    font-weight: 500;
  }

  .input-field,
  .pwd-input {
    .v-field__field {
      padding-top: 5px;
      padding-bottom: 5px;
    }

    .v-field__outline {
      opacity: 0.7;
    }

    &:hover .v-field__outline {
      opacity: 0.9;
    }

    .v-field--focused .v-field__outline {
      opacity: 1;
    }

    .v-field__prepend-inner {
      padding-right: 8px;
      opacity: 0.7;
    }
  }

  .pwd-input {
    position: relative;

    .v-input__append {
      position: absolute;
      right: 10px;
      top: 50%;
      transform: translateY(-50%);
      opacity: 0.7;

      &:hover {
        opacity: 1;
      }
    }
  }

  .login-btn {
    margin-top: 12px;
    height: 48px;
    transition: all 0.3s ease;
    letter-spacing: 0.5px;
    border-radius: 8px !important;

    &:hover {
      transform: translateY(-2px);
      box-shadow: 0 5px 15px rgba(94, 53, 177, 0.2) !important;
    }

    .login-btn-text {
      font-size: 1.05rem;
      font-weight: 500;
    }
  }

  .error-container {
    .v-alert {
      border-left-width: 4px !important;
    }
  }

  .account-stage-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 0 4px;
  }

  .account-stage-user {
    font-size: 0.95rem;
    font-weight: 600;
    color: rgba(var(--v-theme-on-surface), 0.85);
  }

}
</style>
