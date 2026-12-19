<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { personaApi, providerApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { Alert, Combobox } from '@/ui';
import { errorMessage } from '../moho/shared';
import '../moho/page.css';

// Native ('astrbot' runtime) agent config: persona + provider pickers,
// empty means follow the main config. Values are persisted only; with no
// executor nothing runs (see SubagentPage notice).
const props = defineProps<{ modelValue: Record<string, any> }>();
const emit = defineEmits<{
  'update:modelValue': [value: Record<string, any>];
}>();

const { t } = useI18n();
const personas = ref<string[]>([]);
const providers = ref<string[]>([]);
const error = ref('');

const personaId = computed<string>({
  get: () => props.modelValue.persona?.persona_id || '',
  set: (value) =>
    emit('update:modelValue', {
      model: { provider_id: props.modelValue.model?.provider_id || '' },
      persona: { persona_id: value || '' },
    }),
});
const providerId = computed<string>({
  get: () => props.modelValue.model?.provider_id || '',
  set: (value) =>
    emit('update:modelValue', {
      model: { provider_id: value || '' },
      persona: { persona_id: props.modelValue.persona?.persona_id || '' },
    }),
});

onMounted(async () => {
  try {
    const [personaResponse, providerResponse] = await Promise.all([
      personaApi.list(),
      providerApi.listByProviderType('chat_completion'),
    ]);
    personas.value = personaResponse.data.data.map(
      (persona: { persona_id: string }) => persona.persona_id,
    );
    providers.value = providerResponse.data.data
      .filter((provider) => provider.enable !== false)
      .flatMap((provider) =>
        typeof provider.id === 'string' ? [provider.id] : [],
      );
  } catch (err) {
    error.value = errorMessage(err, t('moho.shared.readFailed'));
  }
});
</script>

<template>
  <div>
    <div class="p7-grid-2">
      <Combobox
        v-model="personaId"
        :options="personas"
        :label="t('more.subagents.persona')"
        :placeholder="t('more.subagents.inheritPersona')"
        :hint="t('more.subagents.inheritPersona')"
      />
      <Combobox
        v-model="providerId"
        :options="providers"
        :label="t('more.subagents.provider')"
        :placeholder="t('more.subagents.inheritProvider')"
        :hint="t('more.subagents.inheritProvider')"
      />
    </div>
    <p class="p7-small p7-muted" style="margin-top: var(--moa-space-3)">
      {{ t('more.subagents.inheritSettings') }}
    </p>
    <Alert v-if="error" variant="error" style="margin-top: var(--moa-space-3)">
      {{ error }}
    </Alert>
  </div>
</template>
