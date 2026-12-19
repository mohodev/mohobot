<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Button, Chip, Dialog, Icon, Tabs, TextField } from '@/ui';
import { pluginApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { buildValidatePayload, classifyInstallSource } from '../extensionLogic.mjs';
import { envelope, envelopeData, envelopeMessage, errorMessage, githubProxy } from '../shared';

const props = defineProps<{ modelValue: boolean; initialUrl?: string }>();
const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  installed: [pluginName: string];
  failed: [];
}>();

const { t } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();

const tab = ref<'file' | 'url'>('file');
const file = ref<File | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const url = ref('');
const busy = ref(false);
const validating = ref(false);
const error = ref('');
const validateInfo = ref('');

const classified = computed(() => classifyInstallSource(url.value));
const kindLabel = computed(() => {
  switch (classified.value.kind) {
    case 'github':
      return t('extension.install.kindGithub');
    case 'git':
      return t('extension.install.kindGit');
    case 'url':
      return t('extension.install.kindZip');
    default:
      return '';
  }
});
const urlError = computed(() => {
  if (!url.value.trim() || classified.value.kind) return '';
  if (classified.value.error === 'https-required') return t('extension.install.httpsRequired');
  if (classified.value.error === 'credentials') return t('extension.install.credentialsNotAllowed');
  return t('extension.install.invalidSource');
});

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    tab.value = props.initialUrl ? 'url' : 'file';
    url.value = props.initialUrl || '';
    file.value = null;
    error.value = '';
    validateInfo.value = '';
  },
);

function onFileChosen(event: Event) {
  const input = event.target as HTMLInputElement;
  file.value = input.files?.[0] || null;
  error.value = '';
}

async function validateUrlSource(): Promise<boolean> {
  const payload = buildValidatePayload(url.value);
  if (!payload) return true; // git clone sources validate at install time
  validating.value = true;
  validateInfo.value = '';
  try {
    const proxy = githubProxy();
    const res = await pluginApi.validateRepo({
      ...payload,
      ...(proxy ? { proxy } : {}),
    } as any);
    const data = envelopeData<any>(res) || {};
    validateInfo.value = t('extension.install.validateOk', {
      version: data.version || data.plugin?.version || '?',
    });
    return true;
  } catch (err) {
    error.value = `${t('extension.install.validateFailed')}：${errorMessage(err)}`;
    return false;
  } finally {
    validating.value = false;
  }
}

async function runInstall(ignoreVersionCheck: boolean) {
  if (tab.value === 'file') {
    const form = new FormData();
    form.append('file', file.value as File);
    form.append('ignore_version_check', String(ignoreVersionCheck));
    return pluginApi.installUpload(form);
  }
  const { kind, payload } = classified.value;
  const proxy = githubProxy();
  const body = { ...(payload || {}), ...(proxy ? { proxy } : {}) };
  if (kind === 'github') return pluginApi.installGithub(body);
  if (kind === 'git') return pluginApi.installGit(body);
  return pluginApi.installUrl(body);
}

async function install() {
  if (busy.value) return;
  error.value = '';
  if (tab.value === 'file' && !file.value) {
    error.value = t('extension.install.fillUrlOrFile');
    return;
  }
  if (tab.value === 'url' && !classified.value.kind) {
    error.value = urlError.value || t('extension.install.fillUrlOrFile');
    return;
  }
  busy.value = true;
  try {
    if (tab.value === 'url' && !(await validateUrlSource())) {
      emit('failed');
      return;
    }
    let res = await runInstall(false);
    let env = envelope(res);
    if (env.status === 'warning' && env.data?.warning_type === 'astrbot_version_unsupported') {
      const proceed = await confirm.confirm({
        title: t('extension.install.versionWarningTitle'),
        message: env.message || t('extension.install.versionWarningBody'),
        confirmText: t('extension.install.versionWarningContinue'),
      });
      if (!proceed) return;
      // Only the ZIP upload path carries ignore_version_check upstream.
      res = await runInstall(tab.value === 'file');
      env = envelope(res);
    }
    if (env.status === 'error') throw new Error(env.message || t('extension.install.installFailed'));
    const name =
      env.data?.name || env.data?.plugin_id || env.data?.plugin?.name || '';
    toast.success(t('extension.install.installDone'), envelopeMessage(res) || undefined);
    emit('installed', name);
    emit('update:modelValue', false);
  } catch (err) {
    error.value = errorMessage(err);
    emit('failed');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog
    :model-value="modelValue"
    :title="t('extension.install.title')"
    :width="560"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="install-body">
      <p class="node-note">
        <Icon name="info" :size="18" />
        <span>{{ t('extension.install.nodeOnly') }}</span>
      </p>
      <Tabs
        v-model="tab"
        variant="segmented"
        :items="[
          { value: 'file', label: t('extension.install.fromFile'), icon: 'upload' },
          { value: 'url', label: t('extension.install.fromUrl'), icon: 'link' },
        ]"
      />

      <div v-if="tab === 'file'" class="file-pane">
        <input
          ref="fileInput"
          class="hidden-input"
          type="file"
          accept=".zip,application/zip"
          @change="onFileChosen"
        />
        <Button variant="tonal" icon="upload" block @click="fileInput?.click()">
          {{ file ? file.name : t('extension.install.selectFile') }}
        </Button>
        <p class="hint">{{ t('extension.install.fileHint') }}</p>
      </div>

      <div v-else class="url-pane">
        <TextField
          v-model="url"
          :label="t('extension.install.urlLabel')"
          :hint="t('extension.install.urlHint')"
          :error="urlError"
          placeholder="owner/repo"
          icon="link"
          @enter="install"
        />
        <div v-if="kindLabel" class="kind-row">
          <Chip variant="suggestion">{{ kindLabel }}</Chip>
        </div>
        <p v-if="classified.kind === 'git'" class="hint">
          {{ t('extension.install.gitHint') }}
        </p>
        <p v-if="validating" class="hint">{{ t('extension.install.validating') }}</p>
        <p v-else-if="validateInfo" class="hint ok">{{ validateInfo }}</p>
      </div>

      <p class="security-note">
        <Icon name="shield" :size="18" />
        <span>{{ t('extension.install.securityWarning') }}</span>
      </p>
      <p v-if="error" class="error-note" role="alert">{{ error }}</p>
    </div>
    <template #actions>
      <Button variant="text" @click="emit('update:modelValue', false)">
        {{ t('extension.actions.cancel') }}
      </Button>
      <Button :loading="busy" @click="install">
        {{ t('extension.actions.install') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.install-body {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-4);
}
.node-note,
.security-note {
  display: flex;
  gap: var(--moa-space-2);
  margin: 0;
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  font-size: var(--moa-type-body-small);
  line-height: var(--moa-type-body-small-line);
}
.security-note {
  background: var(--moa-color-warning-container);
  color: var(--moa-color-on-warning-container);
}
.file-pane,
.url-pane {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-3);
}
.hidden-input {
  display: none;
}
.hint {
  margin: 0;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.hint.ok {
  color: var(--moa-color-success);
}
.kind-row {
  display: flex;
}
.error-note {
  margin: 0;
  padding: var(--moa-space-3) var(--moa-space-4);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
  font-size: var(--moa-type-body-small);
  overflow-wrap: anywhere;
}
</style>
