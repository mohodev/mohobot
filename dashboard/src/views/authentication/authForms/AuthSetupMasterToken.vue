<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useModuleI18n } from '@/i18n/composables';
import { useAuthStore } from '@/stores/auth';
import { copyToClipboard } from '@/utils/clipboard';
import { attemptMasterTokenCopy } from '@/utils/authFlow.mjs';

// One-time master token panel, shown on the setup page right after
// first-run setup succeeds. The token lives only in auth store memory:
// it is never persisted to storage and never put in the URL, so leaving
// or refreshing loses it. Confirming clears it and enters the dashboard;
// the router guard blocks other navigation until then.
const { tm: t } = useModuleI18n('features/auth');
const authStore = useAuthStore();

const tokenField = ref<HTMLTextAreaElement | null>(null);
const acknowledged = ref(false);
const confirming = ref(false);
const copyState = ref<'idle' | 'copied' | 'manual'>('idle');

function selectToken() {
  tokenField.value?.focus();
  tokenField.value?.select();
}

async function copyToken() {
  copyState.value = await attemptMasterTokenCopy(
    authStore.masterToken,
    copyToClipboard,
  );
  if (copyState.value === 'manual') {
    // Clipboard unavailable/failed (e.g. non-secure context): select the
    // token so the user can copy it manually.
    selectToken();
  }
}

function confirmSaved() {
  if (!acknowledged.value || confirming.value) {
    return;
  }
  confirming.value = true;
  authStore.acknowledgeMasterToken();
}

function warnBeforeUnload(event: BeforeUnloadEvent) {
  // Refresh/close destroys the in-memory token; make the browser warn.
  event.preventDefault();
  event.returnValue = '';
}

onMounted(() => {
  window.addEventListener('beforeunload', warnBeforeUnload);
  selectToken();
});

onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', warnBeforeUnload);
  // Leaving the panel for any reason drops the token from memory
  // (acknowledgeMasterToken already cleared it on the confirm path).
  authStore.discardMasterToken();
});
</script>

<template>
  <div class="mt-4 master-token-panel">
    <v-alert
      color="warning"
      variant="tonal"
      icon="mdi-alert"
      border="start"
      class="mb-5 master-token-warning"
    >
      {{ t('setup.masterToken.warning') }}
    </v-alert>

    <label class="master-token-label" for="master-token-field">
      {{ t('setup.masterToken.label') }}
    </label>
    <textarea
      id="master-token-field"
      ref="tokenField"
      :value="authStore.masterToken"
      readonly
      rows="2"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
      class="master-token-field"
      @focus="selectToken"
      @click="selectToken"
    ></textarea>

    <div class="d-flex align-center gap-2 mt-3">
      <v-btn
        variant="outlined"
        :prepend-icon="copyState === 'copied' ? 'mdi-check' : 'mdi-content-copy'"
        @click="copyToken"
      >
        {{ t('setup.masterToken.copy') }}
      </v-btn>
      <span v-if="copyState === 'copied'" class="master-token-copied">
        {{ t('setup.masterToken.copied') }}
      </span>
    </div>

    <v-alert
      v-if="copyState === 'manual'"
      color="error"
      variant="tonal"
      icon="mdi-alert-circle"
      border="start"
      class="mt-4 master-token-copy-failed"
    >
      {{ t('setup.masterToken.copyFailed') }}
    </v-alert>

    <small class="master-token-hint">{{ t('setup.masterToken.resetHint') }}</small>

    <v-checkbox
      v-model="acknowledged"
      :label="t('setup.masterToken.acknowledge')"
      hide-details
      class="mt-2"
    ></v-checkbox>

    <v-btn
      color="secondary"
      block
      class="master-token-btn mt-4"
      variant="flat"
      size="large"
      :disabled="!acknowledged || confirming"
      @click="confirmSaved"
    >
      <span class="master-token-btn-text">{{ t('setup.masterToken.continue') }}</span>
    </v-btn>
  </div>
</template>

<style lang="scss">
.master-token-panel {
  .master-token-warning,
  .master-token-copy-failed {
    border-left-width: 4px !important;
  }

  .master-token-label {
    display: block;
    margin-bottom: 6px;
    color: rgba(var(--v-theme-on-surface), 0.62);
    font-size: 14px;
  }

  .master-token-field {
    width: 100%;
    padding: 12px;
    border: 1px solid rgba(var(--v-theme-on-surface), 0.38);
    border-radius: 8px;
    background: rgba(var(--v-theme-on-surface), 0.04);
    color: rgba(var(--v-theme-on-surface), 0.92);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 14px;
    line-height: 1.45;
    word-break: break-all;
    resize: none;

    &:focus {
      outline: 2px solid rgb(var(--v-theme-primary));
      outline-offset: 1px;
    }
  }

  .master-token-copied {
    color: rgb(var(--v-theme-success));
    font-size: 14px;
  }

  .master-token-hint {
    display: block;
    margin-top: 12px;
    color: rgba(var(--v-theme-on-surface), 0.62);
  }

  .master-token-btn {
    height: 48px;
    transition: all 0.3s ease;
    letter-spacing: 0.5px;
    border-radius: 8px !important;

    &:hover:not(:disabled) {
      transform: translateY(-2px);
      box-shadow: 0 5px 15px rgba(94, 53, 177, 0.2) !important;
    }

    .master-token-btn-text {
      font-size: 1.05rem;
      font-weight: 500;
    }
  }
}
</style>
