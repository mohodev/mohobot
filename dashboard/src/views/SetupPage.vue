<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from '@/i18n';
import { useAuthStore } from '@/stores/auth';
import { copyToClipboard } from '@/utils/clipboard';
import {
  attemptMasterTokenCopy,
  hasPendingMasterToken,
  setupRedirectFor,
} from '@/utils/authFlow.mjs';
import { Button, Card, Checkbox, Icon, TextField } from '@/ui';
import AuthCard from './AuthCard.vue';

const { t } = useI18n();
const auth = useAuthStore();
const router = useRouter();

const showMasterToken = computed(() => hasPendingMasterToken(auth.masterToken));

// ---- setup form (backend rules: username 1-64, password >= 10) ----
const username = ref('');
const password = ref('');
const confirmPassword = ref('');
const loading = ref(false);
const apiError = ref('');
const fieldErrors = computed(() => ({
  username: !username.value
    ? ''
    : username.value.length > 64
      ? t('auth.usernameLength')
      : '',
  password:
    password.value && password.value.length < 10
      ? t('auth.passwordMinLength')
      : '',
  confirm:
    confirmPassword.value && confirmPassword.value !== password.value
      ? t('auth.passwordMatch')
      : '',
}));
const canSubmit = computed(
  () =>
    !!username.value &&
    !!password.value &&
    !!confirmPassword.value &&
    !fieldErrors.value.username &&
    !fieldErrors.value.password &&
    !fieldErrors.value.confirm,
);

async function submitSetup() {
  if (!canSubmit.value || loading.value) return;
  loading.value = true;
  apiError.value = '';
  try {
    await auth.setup(username.value, password.value, confirmPassword.value);
    // On success the master-token panel replaces the form (same page);
    // the router guard blocks leaving until it is acknowledged.
  } catch (err) {
    apiError.value = String(err ?? '') || t('auth.setupFailed');
  } finally {
    loading.value = false;
  }
}

// ---- one-time master token panel (memory only, never persisted) ----
const tokenField = ref<HTMLTextAreaElement | null>(null);
const acknowledged = ref(false);
const confirming = ref(false);
const copyState = ref<'idle' | 'copied' | 'manual'>('idle');

function selectToken() {
  tokenField.value?.focus();
  tokenField.value?.select();
}
async function copyToken() {
  copyState.value = await attemptMasterTokenCopy(auth.masterToken, copyToClipboard);
  if (copyState.value === 'manual') selectToken();
}
function confirmSaved() {
  if (!acknowledged.value || confirming.value) return;
  confirming.value = true;
  auth.acknowledgeMasterToken();
}
function warnBeforeUnload(event: BeforeUnloadEvent) {
  if (!showMasterToken.value) return;
  event.preventDefault();
  event.returnValue = '';
}

onMounted(async () => {
  window.addEventListener('beforeunload', warnBeforeUnload);
  if (showMasterToken.value) {
    selectToken();
    return;
  }
  // Setup is only available before first-run initialization; unknown
  // status stays (backend rejects setup once initialized anyway).
  const redirect = setupRedirectFor(
    '/auth/setup',
    await auth.refreshSetupInitialized(true),
  );
  if (redirect) router.push(redirect);
});
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', warnBeforeUnload);
  // Leaving the panel for any reason drops the token from memory
  // (acknowledgeMasterToken already cleared it on the confirm path).
  auth.discardMasterToken();
});
</script>

<template>
  <AuthCard
    :title="showMasterToken ? t('auth.masterTokenTitle') : t('auth.setupTitle')"
    :subtitle="showMasterToken ? t('auth.masterTokenSubtitle') : t('auth.setupSubtitle')"
  >
    <form
      v-if="!showMasterToken"
      class="moa-setup-form"
      @submit.prevent="submitSetup"
    >
      <TextField
        v-model="username"
        :label="t('auth.setupUsername')"
        icon="user"
        autocomplete="username"
        :error="fieldErrors.username"
        :disabled="loading"
      />
      <TextField
        v-model="password"
        :label="t('auth.setupPassword')"
        type="password"
        icon="lock"
        autocomplete="new-password"
        revealable
        :hint="t('auth.setupPasswordHint')"
        :error="fieldErrors.password"
        :disabled="loading"
      />
      <TextField
        v-model="confirmPassword"
        :label="t('auth.setupConfirmPassword')"
        type="password"
        icon="shield"
        autocomplete="new-password"
        revealable
        :error="fieldErrors.confirm"
        :disabled="loading"
      />
      <Button
        type="submit"
        size="lg"
        block
        :loading="loading"
        :disabled="!canSubmit"
      >
        {{ t('auth.setupSubmit') }}
      </Button>
      <Card v-if="apiError" variant="outlined" class="moa-setup-error" role="alert">
        <Icon name="alert" :size="20" />
        <span>{{ apiError }}</span>
      </Card>
    </form>

    <div v-else class="moa-token-panel">
      <Card variant="filled" class="moa-token-warning">
        <Icon name="alert" :size="20" />
        <span>{{ t('auth.masterTokenWarning') }}</span>
      </Card>
      <label class="moa-token-label" for="master-token-field">
        {{ t('auth.masterTokenLabel') }}
      </label>
      <textarea
        id="master-token-field"
        ref="tokenField"
        class="moa-token-field"
        :value="auth.masterToken"
        readonly
        rows="2"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        @focus="selectToken"
        @click="selectToken"
      />
      <div class="moa-token-actions">
        <Button
          variant="outlined"
          :icon="copyState === 'copied' ? 'check' : 'copy'"
          @click="copyToken"
        >
          {{ t('auth.masterTokenCopy') }}
        </Button>
        <span v-if="copyState === 'copied'" class="moa-token-copied">
          {{ t('auth.masterTokenCopied') }}
        </span>
      </div>
      <Card v-if="copyState === 'manual'" variant="outlined" class="moa-setup-error">
        <Icon name="alert" :size="20" />
        <span>{{ t('auth.masterTokenCopyFailed') }}</span>
      </Card>
      <Checkbox v-model="acknowledged" :label="t('auth.masterTokenAcknowledge')" />
      <Button
        size="lg"
        block
        :disabled="!acknowledged || confirming"
        @click="confirmSaved"
      >
        {{ t('auth.masterTokenContinue') }}
      </Button>
    </div>
  </AuthCard>
</template>

<style scoped>
.moa-setup-form, .moa-token-panel {
  display: flex; flex-direction: column; gap: var(--moa-space-4);
  margin-top: var(--moa-space-6);
}
.moa-setup-form .moa-setup-error, .moa-token-panel .moa-setup-error {
  display: flex; align-items: center; gap: var(--moa-space-3);
  border-color: var(--moa-color-error);
  color: var(--moa-color-error);
}
.moa-token-panel .moa-token-warning {
  display: flex; align-items: flex-start; gap: var(--moa-space-3);
  background: var(--moa-color-warning-container);
  color: var(--moa-color-on-warning-container);
}
.moa-token-label {
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-medium);
}
.moa-token-field {
  width: 100%;
  padding: var(--moa-space-3) var(--moa-space-4);
  border: 1px solid var(--moa-color-outline);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-low);
  color: var(--moa-color-on-surface);
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-medium);
  resize: none;
  word-break: break-all;
}
.moa-token-actions { display: flex; align-items: center; gap: var(--moa-space-3); flex-wrap: wrap; }
@media (max-width: 599px) {
  .moa-token-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
.moa-token-copied { color: var(--moa-color-success); }
</style>
