<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Button, Chip, Dialog, TextField } from '@/ui';
import { pluginApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { buildValidatePayload, classifyInstallSource } from '../extensionLogic.mjs';
import {
  envelopeMessage,
  errorMessage,
  githubProxy,
  pluginDisplayName,
  type PluginRow,
} from '../shared';

// Per-plugin update source binding is the real update path in moa:
// bind an https ZIP URL or GitHub repository; locator-less update
// consumes it. There is no market registry to bind against.
const props = defineProps<{ modelValue: boolean; plugin: PluginRow | null }>();
const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  bound: [plugin: PluginRow];
}>();

const { t, locale } = useI18n();
const toast = useToastStore();
const locator = ref('');
const busy = ref(false);
const error = ref('');

const currentSource = computed(
  () =>
    props.plugin?.install_source?.update_source ||
    props.plugin?.install_source?.source_url ||
    '',
);
const classified = computed(() => classifyInstallSource(locator.value));
const kindLabel = computed(() => {
  switch (classified.value.kind) {
    case 'github':
      return t('extension.install.kindGithub');
    case 'url':
      return t('extension.install.kindZip');
    default:
      return '';
  }
});

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    locator.value = currentSource.value || props.plugin?.repo || '';
    error.value = '';
  },
);

async function bind() {
  const plugin = props.plugin;
  if (!plugin || busy.value) return;
  error.value = '';
  if (!classified.value.kind || classified.value.kind === 'git') {
    error.value = t('extension.install.invalidSource');
    return;
  }
  busy.value = true;
  try {
    const validatePayload = buildValidatePayload(locator.value);
    if (validatePayload) {
      const proxy = githubProxy();
      await pluginApi.validateRepo({
        ...validatePayload,
        ...(proxy ? { proxy } : {}),
      } as any);
    }
    const res = await pluginApi.bindSource(plugin.name, {
      registry_url: locator.value.trim(),
    });
    toast.success(t('extension.market.bindingDone'), envelopeMessage(res) || undefined);
    emit('bound', plugin);
    emit('update:modelValue', false);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    busy.value = false;
  }
}

async function unbind() {
  const plugin = props.plugin;
  if (!plugin || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const res = await pluginApi.bindSource(plugin.name, { registry_url: null });
    toast.success(t('extension.market.bindingDone'), envelopeMessage(res) || undefined);
    emit('bound', plugin);
    emit('update:modelValue', false);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog
    :model-value="modelValue"
    :title="t('extension.market.bindingTitle')"
    :width="560"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="binding-body">
      <p class="hint">
        {{
          t('extension.market.bindingHint', {
            name: plugin ? pluginDisplayName(plugin, locale) : '',
          })
        }}
      </p>
      <TextField
        v-model="locator"
        :label="t('extension.market.bindingDestination')"
        :hint="t('extension.install.urlHint')"
        placeholder="owner/repo"
        icon="link"
        @enter="bind"
      />
      <div v-if="kindLabel"><Chip variant="suggestion">{{ kindLabel }}</Chip></div>
      <p v-if="error" class="error-note" role="alert">{{ error }}</p>
    </div>
    <template #actions>
      <Button
        v-if="currentSource"
        variant="text"
        :disabled="busy"
        @click="unbind"
      >
        {{ t('extension.actions.delete') }}
      </Button>
      <Button variant="text" @click="emit('update:modelValue', false)">
        {{ t('extension.actions.cancel') }}
      </Button>
      <Button :loading="busy" @click="bind">
        {{ t('extension.market.bindingConfirm') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.binding-body {
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-4);
}
.hint {
  margin: 0;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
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
