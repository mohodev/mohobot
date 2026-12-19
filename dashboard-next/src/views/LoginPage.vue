<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/i18n';
import { useAuthStore } from '@/stores/auth';
import { POST_LOGIN_ROUTE, setupRedirectFor } from '@/utils/authFlow.mjs';
import { Button, Card, Icon, TextField } from '@/ui';
import AuthCard from './AuthCard.vue';

const { t } = useI18n();
const auth = useAuthStore();
const route = useRoute();
const router = useRouter();

// Set by forceRelogin() after an account change revoked all sessions.
const showReloginNotice = computed(() => route.query.reason === 'relogin');

const username = ref('');
const password = ref('');
const code = ref('');
const stage = ref<'account' | 'totp'>('account');
const useRecovery = ref(false);
const loading = ref(false);
const apiError = ref('');

function describeError(err: unknown): string {
  const message = String(err ?? '');
  if (message === 'invalid totp code') return t('auth.totpInvalid');
  if (message === 'account locked') return t('auth.accountLocked');
  return message || t('auth.loginFailed');
}

async function attemptLogin(withCode: boolean) {
  loading.value = true;
  apiError.value = '';
  try {
    const redirect = new URLSearchParams(window.location.search).get('redirect');
    if (redirect) auth.returnUrl = redirect;
    const outcome = await auth.login(
      username.value,
      password.value,
      withCode ? code.value.trim() : undefined,
    );
    if (outcome === 'totp_required') {
      // Password verified; TOTP enabled. No session yet — collect code.
      stage.value = 'totp';
      code.value = '';
    }
  } catch (err) {
    apiError.value = describeError(err);
  } finally {
    loading.value = false;
  }
}

function submitAccount() {
  if (!username.value || !password.value || loading.value) return;
  void attemptLogin(false);
}
function submitTotp() {
  if (!code.value.trim() || loading.value) return;
  void attemptLogin(true);
}
function backToAccount() {
  stage.value = 'account';
  code.value = '';
  useRecovery.value = false;
  apiError.value = '';
}

onMounted(async () => {
  if (auth.has_token()) {
    router.push(POST_LOGIN_ROUTE);
    return;
  }
  // Uninitialized deployment must go through first-run setup
  // (unknown status keeps the normal login flow).
  const redirect = setupRedirectFor(
    '/auth/login',
    await auth.refreshSetupInitialized(true),
  );
  if (redirect) router.push(redirect);
});
</script>

<template>
  <AuthCard :title="t('auth.loginTitle')" :subtitle="t('auth.loginSubtitle')">
    <Card v-if="showReloginNotice" variant="filled" class="moa-login-notice">
      <Icon name="info" :size="20" />
      <span>{{ t('auth.reloginNotice') }}</span>
    </Card>

    <form
      v-if="stage === 'account'"
      class="moa-login-form"
      @submit.prevent="submitAccount"
    >
      <TextField
        v-model="username"
        :label="t('auth.username')"
        icon="user"
        autocomplete="username"
        :disabled="loading"
      />
      <TextField
        v-model="password"
        :label="t('auth.password')"
        type="password"
        icon="lock"
        autocomplete="current-password"
        revealable
        :disabled="loading"
      />
      <Button
        type="submit"
        size="lg"
        block
        :loading="loading"
        :disabled="!username || !password"
      >
        {{ t('auth.login') }}
      </Button>
    </form>

    <form v-else class="moa-login-form" autocomplete="off" @submit.prevent="submitTotp">
      <div class="moa-login-stage-head">
        <span class="moa-login-stage-user">{{ username }}</span>
        <Button variant="text" size="sm" :disabled="loading" @click="backToAccount">
          {{ t('auth.backToLogin') }}
        </Button>
      </div>
      <p class="moa-login-stage-title">{{ t('auth.totpTitle') }}</p>
      <p v-if="useRecovery" class="moa-login-stage-hint">{{ t('auth.recoveryHint') }}</p>
      <TextField
        v-model="code"
        :label="useRecovery ? t('auth.recoveryCode') : t('auth.totpCode')"
        icon="shield"
        :autocomplete="useRecovery ? 'off' : 'one-time-code'"
        :inputmode="useRecovery ? 'text' : 'numeric'"
        :disabled="loading"
      />
      <Button
        type="submit"
        size="lg"
        block
        :loading="loading"
        :disabled="!code.trim()"
      >
        {{ useRecovery ? t('auth.recoverySubmit') : t('auth.totpVerify') }}
      </Button>
      <Button
        variant="text"
        block
        :disabled="loading"
        @click="useRecovery = !useRecovery; code = ''"
      >
        {{ useRecovery ? t('auth.totpCode') : t('auth.recoveryUse') }}
      </Button>
    </form>

    <Card v-if="apiError" variant="outlined" class="moa-login-error" role="alert">
      <Icon name="alert" :size="20" />
      <span>{{ apiError }}</span>
    </Card>
  </AuthCard>
</template>

<style scoped>
.moa-login-form {
  display: flex; flex-direction: column; gap: var(--moa-space-4);
  margin-top: var(--moa-space-6);
}
.moa-login-notice, .moa-login-error.moa-login-error {
  display: flex; align-items: center; gap: var(--moa-space-3);
  margin-top: var(--moa-space-4);
}
.moa-login-notice.moa-login-notice { background: var(--moa-color-secondary-container); color: var(--moa-color-on-secondary-container); }
.moa-login-error.moa-login-error { border-color: var(--moa-color-error); color: var(--moa-color-error); }
.moa-login-stage-head {
  display: flex; align-items: center; justify-content: space-between;
}
.moa-login-stage-user {
  font-weight: var(--moa-weight-medium);
  color: var(--moa-color-on-surface-variant);
}
.moa-login-stage-title {
  margin: 0;
  font-size: var(--moa-type-title-medium);
  font-weight: var(--moa-weight-medium);
}
.moa-login-stage-hint {
  margin: 0;
  color: var(--moa-color-on-surface-variant);
}
</style>
