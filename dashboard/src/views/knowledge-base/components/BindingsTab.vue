<template>
  <div class="bindings-tab">
    <v-alert type="info" variant="tonal" density="comfortable" class="mb-4">
      {{ t('bindings.explain') }}
    </v-alert>

    <div v-if="loading" class="d-flex justify-center pa-8">
      <v-progress-circular indeterminate color="primary" />
    </div>

    <v-alert v-else-if="loadError" type="error" variant="tonal" class="mb-4">
      {{ loadError }}
      <v-btn class="ml-2" size="small" variant="text" @click="load">{{ t('states.retry') }}</v-btn>
    </v-alert>

    <template v-else>
      <v-card variant="outlined" class="mb-4">
        <v-card-title class="pa-4">{{ t('bindings.botsTitle') }}</v-card-title>
        <v-card-text class="pa-4 pt-0">
          <p v-if="bots.length === 0" class="text-body-2 text-medium-emphasis">
            {{ t('bindings.noBots') }}
          </p>
          <v-list v-else density="comfortable">
            <v-list-item v-for="bot in bots" :key="bot.id" class="binding-bot-row">
              <v-list-item-title>
                {{ bot.name || bot.id }}
                <span class="text-caption text-medium-emphasis">({{ bot.id }})</span>
                <v-chip
                  class="ml-2"
                  size="x-small"
                  variant="tonal"
                  :color="statusColor(stateOf(bot).status)"
                >
                  {{ t(`bindings.status.${stateOf(bot).status}`) }}
                </v-chip>
                <v-chip v-if="bot.local_override" class="ml-1" size="x-small" variant="tonal" color="warning">
                  {{ t('bindings.localOverride') }}
                </v-chip>
              </v-list-item-title>
              <v-list-item-subtitle v-if="stateOf(bot).status === 'unknown'">
                {{ t('bindings.unknownHint') }}
              </v-list-item-subtitle>

              <div class="binding-controls">
                <v-switch
                  :model-value="stateOf(bot).enabled === true"
                  :label="t('bindings.enabledSwitch')"
                  color="primary"
                  density="compact"
                  hide-details
                  :disabled="stateOf(bot).enabled === null || busyBot === bot.id"
                  @update:model-value="toggleEnabled(bot, $event)"
                />
                <v-switch
                  :model-value="stateOf(bot).boundBot"
                  :label="t('bindings.bindSwitch')"
                  color="primary"
                  density="compact"
                  hide-details
                  :disabled="busyBot === bot.id"
                  @update:model-value="toggleBind(bot, $event)"
                />
                <div class="character-id-field">
                  <v-text-field
                    v-model="characterDrafts[bot.id]"
                    :label="t('bindings.characterId')"
                    :placeholder="t('bindings.characterIdPlaceholder')"
                    variant="outlined"
                    density="compact"
                    hide-details
                    clearable
                    :disabled="stateOf(bot).enabled === null || busyBot === bot.id"
                  />
                  <v-btn
                    size="small"
                    variant="tonal"
                    :disabled="!characterDirty(bot) || busyBot === bot.id"
                    @click="saveCharacterId(bot)"
                  >
                    {{ t('bindings.saveCharacterId') }}
                  </v-btn>
                </div>
              </div>
              <p
                v-if="stateOf(bot).boundCharacter"
                class="text-caption text-medium-emphasis mt-1"
              >
                {{ t('bindings.boundViaCharacter', { id: stateOf(bot).characterId }) }}
              </p>
            </v-list-item>
          </v-list>
        </v-card-text>
      </v-card>

      <v-card variant="outlined">
        <v-card-title class="pa-4">{{ t('bindings.charactersTitle') }}</v-card-title>
        <v-card-text class="pa-4 pt-0">
          <p class="text-body-2 text-medium-emphasis mb-3">{{ t('bindings.charactersHint') }}</p>
          <div v-if="characterBindings.length" class="mb-3 d-flex flex-wrap ga-2">
            <v-chip
              v-for="binding in characterBindings"
              :key="binding.targetId"
              closable
              variant="tonal"
              :disabled="busyCharacter === binding.targetId"
              @click:close="removeCharacterBinding(binding.targetId)"
            >
              {{ binding.targetId }}
            </v-chip>
          </div>
          <p v-else class="text-body-2 text-medium-emphasis mb-3">
            {{ t('bindings.noCharacterBindings') }}
          </p>
          <div class="d-flex ga-2 align-start">
            <v-text-field
              v-model="newCharacterId"
              :label="t('bindings.characterId')"
              :placeholder="t('bindings.characterIdPlaceholder')"
              variant="outlined"
              density="compact"
              hide-details
              class="flex-grow-1"
              @keyup.enter="addCharacterBinding"
            />
            <v-btn
              color="primary"
              variant="tonal"
              :disabled="!newCharacterId.trim() || busyCharacter !== ''"
              @click="addCharacterBinding"
            >
              {{ t('bindings.bindCharacter') }}
            </v-btn>
          </div>
        </v-card-text>
      </v-card>
    </template>

    <v-snackbar v-model="snackbar.show" :color="snackbar.color">{{ snackbar.text }}</v-snackbar>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { botApi, knowledgeApi } from '@/api/v1'
import { useModuleI18n } from '@/i18n/composables'
import { botKnowledgeState, normalizeBindings } from '@/utils/kbBinding.mjs'
import { pageErrorMessage } from '@/utils/mohoPages.mjs'

const { tm: t } = useModuleI18n('features/knowledge-base/detail')

const props = defineProps<{ kbId: string }>()
const emit = defineEmits(['refresh'])

const loading = ref(true)
const loadError = ref('')
const bots = ref<any[]>([])
const bindings = ref<any[]>([])
const busyBot = ref('')
const busyCharacter = ref('')
const newCharacterId = ref('')
const characterDrafts = ref<Record<string, string>>({})
const snackbar = ref({ show: false, text: '', color: 'success' })

const characterBindings = computed(() =>
  normalizeBindings(bindings.value).filter((b: any) => b.targetType === 'character'),
)

function stateOf(bot: any) {
  return botKnowledgeState(bot, bindings.value)
}

function statusColor(status: string) {
  return {
    active: 'success',
    'bound-disabled': 'warning',
    'enabled-unbound': 'warning',
    off: 'grey',
    unknown: 'grey',
  }[status] || 'grey'
}

function showSnackbar(text: string, color = 'success') {
  snackbar.value = { show: true, text, color }
}

async function load() {
  loading.value = true
  loadError.value = ''
  try {
    const [botRes, bindingRes] = await Promise.all([
      botApi.list(),
      knowledgeApi.bindings(props.kbId),
    ])
    bots.value = botRes.data?.data?.bots ?? []
    bindings.value = bindingRes.data?.data?.items ?? []
    characterDrafts.value = Object.fromEntries(
      bots.value.map((bot: any) => [bot.id, bot.knowledge?.character_id ?? '']),
    )
  } catch (error) {
    loadError.value = pageErrorMessage(error, t('bindings.loadError'))
  } finally {
    loading.value = false
  }
}

async function toggleEnabled(bot: any, next: boolean | null) {
  if (typeof next !== 'boolean') return
  busyBot.value = bot.id
  try {
    await botApi.update(bot.id, { knowledge: { enabled: next } })
    showSnackbar(t(next ? 'bindings.enabledDone' : 'bindings.disabledDone', { id: bot.id }))
    await load()
    emit('refresh')
  } catch (error) {
    showSnackbar(pageErrorMessage(error, t('bindings.actionFailed')), 'error')
    await load()
  } finally {
    busyBot.value = ''
  }
}

async function toggleBind(bot: any, next: boolean | null) {
  if (typeof next !== 'boolean') return
  busyBot.value = bot.id
  try {
    if (next) await knowledgeApi.bind(props.kbId, 'bot', bot.id)
    else await knowledgeApi.unbind(props.kbId, 'bot', bot.id)
    showSnackbar(t(next ? 'bindings.boundDone' : 'bindings.unboundDone', { id: bot.id }))
    await load()
    emit('refresh')
  } catch (error) {
    showSnackbar(pageErrorMessage(error, t('bindings.actionFailed')), 'error')
    await load()
  } finally {
    busyBot.value = ''
  }
}

function characterDirty(bot: any) {
  return (characterDrafts.value[bot.id] ?? '').trim() !== (bot.knowledge?.character_id ?? '')
}

async function saveCharacterId(bot: any) {
  busyBot.value = bot.id
  try {
    await botApi.update(bot.id, {
      knowledge: { characterId: (characterDrafts.value[bot.id] ?? '').trim() },
    })
    showSnackbar(t('bindings.characterSaved', { id: bot.id }))
    await load()
    emit('refresh')
  } catch (error) {
    showSnackbar(pageErrorMessage(error, t('bindings.actionFailed')), 'error')
    await load()
  } finally {
    busyBot.value = ''
  }
}

async function addCharacterBinding() {
  const targetId = newCharacterId.value.trim()
  if (!targetId) return
  busyCharacter.value = targetId
  try {
    await knowledgeApi.bind(props.kbId, 'character', targetId)
    newCharacterId.value = ''
    showSnackbar(t('bindings.boundDone', { id: targetId }))
    await load()
    emit('refresh')
  } catch (error) {
    showSnackbar(pageErrorMessage(error, t('bindings.actionFailed')), 'error')
  } finally {
    busyCharacter.value = ''
  }
}

async function removeCharacterBinding(targetId: string) {
  busyCharacter.value = targetId
  try {
    await knowledgeApi.unbind(props.kbId, 'character', targetId)
    showSnackbar(t('bindings.unboundDone', { id: targetId }))
    await load()
    emit('refresh')
  } catch (error) {
    showSnackbar(pageErrorMessage(error, t('bindings.actionFailed')), 'error')
  } finally {
    busyCharacter.value = ''
  }
}

onMounted(load)
</script>

<style scoped>
.binding-controls {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
  margin-top: 4px;
}

.character-id-field {
  align-items: center;
  display: flex;
  gap: 8px;
  min-width: 280px;
}

.binding-bot-row {
  border-bottom: 1px solid rgba(var(--v-theme-on-surface), 0.08);
  padding-bottom: 12px;
  padding-top: 12px;
}
</style>
