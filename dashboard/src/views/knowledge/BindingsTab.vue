<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { botApi, knowledgeApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { Alert, Button, Card, Chip, Progress, Switch, TextField } from '@/ui';
import { botKnowledgeState, normalizeBindings } from './kbLogic.mjs';

const props = defineProps<{ kbId: string }>();
const emit = defineEmits<{ refresh: [] }>();
const { t } = useI18n();
const toast = useToastStore();

type Row = Record<string, any>;

const loading = ref(true);
const loadError = ref('');
const bots = ref<Row[]>([]);
const bindings = ref<Row[]>([]);
const busyBot = ref('');
const busyCharacter = ref('');
const newCharacterId = ref('');
const characterDrafts = ref<Record<string, string>>({});

const characterBindings = computed(() =>
  normalizeBindings(bindings.value).filter((b) => b.targetType === 'character'),
);

function stateOf(bot: Row) {
  return botKnowledgeState(bot, bindings.value);
}
function statusLabel(status: string) {
  const key = {
    active: 'statusActive',
    'bound-disabled': 'statusBoundDisabled',
    'enabled-unbound': 'statusEnabledUnbound',
    off: 'statusOff',
    unknown: 'statusUnknown',
  }[status];
  return t(`knowledge.bindings.${key || 'statusUnknown'}`);
}
function errorMessage(error: any, fallback: string) {
  return error?.response?.data?.message || error?.message || fallback;
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    const [botRes, bindingRes] = await Promise.all([
      botApi.list(),
      knowledgeApi.bindings(props.kbId),
    ]);
    bots.value = botRes.data?.data?.bots ?? [];
    bindings.value = bindingRes.data?.data?.items ?? [];
    characterDrafts.value = Object.fromEntries(
      bots.value.map((bot) => [bot.id, bot.knowledge?.character_id ?? '']),
    );
  } catch (error) {
    loadError.value = errorMessage(error, t('knowledge.bindings.loadError'));
  } finally {
    loading.value = false;
  }
}

async function toggleEnabled(bot: Row, next: boolean) {
  busyBot.value = bot.id;
  try {
    await botApi.update(bot.id, { knowledge: { enabled: next } });
    toast.success(
      t(next ? 'knowledge.bindings.enabledDone' : 'knowledge.bindings.disabledDone', {
        id: bot.id,
      }),
    );
    await load();
    emit('refresh');
  } catch (error) {
    toast.error(errorMessage(error, t('knowledge.bindings.actionFailed')));
    await load();
  } finally {
    busyBot.value = '';
  }
}

async function toggleBind(bot: Row, next: boolean) {
  busyBot.value = bot.id;
  try {
    if (next) await knowledgeApi.bind(props.kbId, 'bot', bot.id);
    else await knowledgeApi.unbind(props.kbId, 'bot', bot.id);
    toast.success(
      t(next ? 'knowledge.bindings.boundDone' : 'knowledge.bindings.unboundDone', {
        id: bot.id,
      }),
    );
    await load();
    emit('refresh');
  } catch (error) {
    toast.error(errorMessage(error, t('knowledge.bindings.actionFailed')));
    await load();
  } finally {
    busyBot.value = '';
  }
}

function characterDirty(bot: Row) {
  return (characterDrafts.value[bot.id] ?? '').trim() !== (bot.knowledge?.character_id ?? '');
}

async function saveCharacterId(bot: Row) {
  busyBot.value = bot.id;
  try {
    await botApi.update(bot.id, {
      knowledge: { characterId: (characterDrafts.value[bot.id] ?? '').trim() },
    });
    toast.success(t('knowledge.bindings.characterSaved', { id: bot.id }));
    await load();
    emit('refresh');
  } catch (error) {
    toast.error(errorMessage(error, t('knowledge.bindings.actionFailed')));
    await load();
  } finally {
    busyBot.value = '';
  }
}

async function addCharacterBinding() {
  const targetId = newCharacterId.value.trim();
  if (!targetId) return;
  busyCharacter.value = targetId;
  try {
    await knowledgeApi.bind(props.kbId, 'character', targetId);
    newCharacterId.value = '';
    toast.success(t('knowledge.bindings.boundDone', { id: targetId }));
    await load();
    emit('refresh');
  } catch (error) {
    toast.error(errorMessage(error, t('knowledge.bindings.actionFailed')));
  } finally {
    busyCharacter.value = '';
  }
}

async function removeCharacterBinding(targetId: string) {
  busyCharacter.value = targetId;
  try {
    await knowledgeApi.unbind(props.kbId, 'character', targetId);
    toast.success(t('knowledge.bindings.unboundDone', { id: targetId }));
    await load();
    emit('refresh');
  } catch (error) {
    toast.error(errorMessage(error, t('knowledge.bindings.actionFailed')));
  } finally {
    busyCharacter.value = '';
  }
}

onMounted(load);
</script>

<template>
  <div class="bindings-tab">
    <Alert kind="info">{{ t('knowledge.bindings.explain') }}</Alert>

    <div v-if="loading" class="bindings-loading">
      <Progress variant="circular" :size="40" />
    </div>
    <Alert v-else-if="loadError" kind="error">
      {{ loadError }}
      <template #actions>
        <Button variant="text" size="sm" @click="load">{{ t('common.retry') }}</Button>
      </template>
    </Alert>

    <template v-else>
      <Card variant="outlined" padding="lg">
        <template #header><h2 class="bindings-title">{{ t('knowledge.bindings.botsTitle') }}</h2></template>
        <p v-if="bots.length === 0" class="bindings-empty">{{ t('knowledge.bindings.noBots') }}</p>
        <div v-else class="bot-list">
          <div v-for="bot in bots" :key="bot.id" class="bot-row">
            <div class="bot-head">
              <span class="bot-name">{{ bot.name || bot.id }}</span>
              <span class="bot-id">({{ bot.id }})</span>
              <Chip variant="filter" :selected="stateOf(bot).status === 'active'">
                {{ statusLabel(stateOf(bot).status) }}
              </Chip>
              <Chip v-if="bot.local_override">{{ t('knowledge.bindings.localOverride') }}</Chip>
            </div>
            <p v-if="stateOf(bot).status === 'unknown'" class="bindings-hint">
              {{ t('knowledge.bindings.unknownHint') }}
            </p>
            <div class="bot-controls">
              <Switch
                :model-value="stateOf(bot).enabled === true"
                :label="t('knowledge.bindings.enabledSwitch')"
                :disabled="stateOf(bot).enabled === null || busyBot === bot.id"
                @update:model-value="toggleEnabled(bot, $event)"
              />
              <Switch
                :model-value="stateOf(bot).boundBot"
                :label="t('knowledge.bindings.bindSwitch')"
                :disabled="busyBot === bot.id"
                @update:model-value="toggleBind(bot, $event)"
              />
              <div class="character-field">
                <TextField
                  v-model="characterDrafts[bot.id]"
                  :label="t('knowledge.bindings.characterId')"
                  :placeholder="t('knowledge.bindings.characterIdPlaceholder')"
                  :disabled="stateOf(bot).enabled === null || busyBot === bot.id"
                />
                <Button
                  variant="tonal"
                  size="sm"
                  :disabled="!characterDirty(bot) || busyBot === bot.id"
                  @click="saveCharacterId(bot)"
                >
                  {{ t('knowledge.bindings.saveCharacterId') }}
                </Button>
              </div>
            </div>
            <p v-if="stateOf(bot).boundCharacter" class="bindings-hint">
              {{ t('knowledge.bindings.boundViaCharacter', { id: stateOf(bot).characterId ?? '' }) }}
            </p>
          </div>
        </div>
      </Card>

      <Card variant="outlined" padding="lg">
        <template #header>
          <h2 class="bindings-title">{{ t('knowledge.bindings.charactersTitle') }}</h2>
        </template>
        <p class="bindings-hint">{{ t('knowledge.bindings.charactersHint') }}</p>
        <div v-if="characterBindings.length" class="character-chips">
          <Chip
            v-for="binding in characterBindings"
            :key="binding.targetId"
            variant="input"
            closable
            :disabled="busyCharacter === binding.targetId"
            @close="removeCharacterBinding(binding.targetId)"
          >
            {{ binding.targetId }}
          </Chip>
        </div>
        <p v-else class="bindings-empty">{{ t('knowledge.bindings.noCharacters') }}</p>
        <div class="character-add">
          <TextField
            v-model="newCharacterId"
            :label="t('knowledge.bindings.characterId')"
            :placeholder="t('knowledge.bindings.characterIdPlaceholder')"
            @enter="addCharacterBinding"
          />
          <Button
            variant="tonal"
            :disabled="!newCharacterId.trim() || busyCharacter !== ''"
            @click="addCharacterBinding"
          >
            {{ t('knowledge.bindings.bindCharacter') }}
          </Button>
        </div>
      </Card>
    </template>
  </div>
</template>

<style scoped>
.bindings-tab { display: flex; flex-direction: column; gap: var(--moa-space-4); }
.bindings-loading { display: flex; justify-content: center; padding: var(--moa-space-8); }
.bindings-title {
  margin: 0; font-size: var(--moa-type-title-large);
  color: var(--moa-color-on-surface); font-weight: var(--moa-weight-medium);
}
.bindings-empty, .bindings-hint {
  color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-medium);
}
.bot-list { display: flex; flex-direction: column; }
.bot-row {
  padding: var(--moa-space-4) 0;
  border-top: 1px solid var(--moa-color-outline-variant);
}
.bot-row:first-child { border-top: 0; padding-top: 0; }
.bot-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--moa-space-2); }
.bot-name { font-weight: var(--moa-weight-semibold); color: var(--moa-color-on-surface); }
.bot-id { color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small); }
.bot-controls {
  display: flex; align-items: flex-end; flex-wrap: wrap;
  gap: var(--moa-space-4); margin-top: var(--moa-space-3);
}
.character-field { display: flex; align-items: flex-end; gap: var(--moa-space-2); flex: 1; min-width: min(260px, 100%); }
.character-field > :first-child { flex: 1; min-width: 0; }
.character-chips { display: flex; flex-wrap: wrap; gap: var(--moa-space-2); margin: var(--moa-space-3) 0; }
.character-add { display: flex; align-items: flex-end; gap: var(--moa-space-2); margin-top: var(--moa-space-3); }
.character-add > :first-child { flex: 1; min-width: 0; }
@media (max-width: 599px) {
  .character-field, .character-add { flex-wrap: wrap; }
  .bot-controls { gap: var(--moa-space-3); }
  .bot-controls > * { flex: 1 1 100%; }
}
</style>
