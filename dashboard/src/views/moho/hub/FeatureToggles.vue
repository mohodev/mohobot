<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { useI18n } from '@/i18n';
import { Alert, Button, Card, Chip, Select, Tile, type IconName } from '@/ui';
import { errorMessage, isCancelled } from '../shared';
import '../page.css';

interface BotFeatures {
  id: string;
  name?: string;
  enabled?: boolean;
  running?: boolean;
  gatewayConnected?: boolean;
  configFile?: string | null;
  localOverride?: boolean;
  invalid?: string;
  features: Record<string, unknown> | null;
}
interface Toggle {
  key: string;
  icon: IconName;
  path: string;
  patch: (v: boolean) => Record<string, unknown>;
  defaultOff?: boolean;
}

// QS-tile switch surface: tile active = primary (SystemUI §2.2), the
// switch state is the bot config file layer, writes deep-merge + hot reload.
const TOGGLES: Toggle[] = [
  { key: 'emotion', icon: 'heart', path: 'emotion.enabled', patch: (v) => ({ emotion: { enabled: v } }), defaultOff: true },
  { key: 'songs', icon: 'sparkles', path: 'songs.enabled', patch: (v) => ({ songs: { enabled: v } }), defaultOff: true },
  { key: 'messagePlanner', icon: 'listChecks', path: 'messagePlanner.enabled', patch: (v) => ({ messagePlanner: { enabled: v } }), defaultOff: true },
  { key: 'useDecisionProvider', icon: 'cpu', path: 'messagePlanner.useDecisionProvider', patch: (v) => ({ messagePlanner: { useDecisionProvider: v } }), defaultOff: true },
  { key: 'proactiveParticipation', icon: 'users', path: 'social.proactiveParticipation', patch: (v) => ({ social: { proactiveParticipation: v } }), defaultOff: true },
  { key: 'talkGovernor', icon: 'activity', path: 'social.talkGovernor.enabled', patch: (v) => ({ social: { talkGovernor: { enabled: v } } }), defaultOff: true },
  { key: 'jargonMemory', icon: 'message', path: 'jargonMemory.enabled', patch: (v) => ({ jargonMemory: { enabled: v } }), defaultOff: true },
  { key: 'personaAb', icon: 'layers', path: 'personaAb.enabled', patch: (v) => ({ personaAb: { enabled: v } }), defaultOff: true },
  { key: 'presence', icon: 'wifi', path: 'presence.enabled', patch: (v) => ({ presence: { enabled: v } }), defaultOff: true },
  { key: 'adminPersona', icon: 'shield', path: 'admin.enabled', patch: (v) => ({ admin: { enabled: v } }), defaultOff: true },
  { key: 'memoryEnabled', icon: 'database', path: 'memory.enabled', patch: (v) => ({ memory: { enabled: v } }) },
  { key: 'media', icon: 'eye', path: 'media.enabled', patch: (v) => ({ media: { enabled: v } }), defaultOff: true },
  { key: 'knowledge', icon: 'book', path: 'knowledge.enabled', patch: (v) => ({ knowledge: { enabled: v } }), defaultOff: true },
  { key: 'skills', icon: 'puzzle', path: 'skills.enabled', patch: (v) => ({ skills: { enabled: v } }), defaultOff: true },
  { key: 'aiTools', icon: 'terminal', path: 'ai.tools.enabled', patch: (v) => ({ ai: { tools: { enabled: v } } }), defaultOff: true },
  { key: 'repeatGuard', icon: 'filter', path: 'repeatGuard.enabled', patch: (v) => ({ repeatGuard: { enabled: v } }) },
  { key: 'rateLimit', icon: 'clock', path: 'rateLimit.enabled', patch: (v) => ({ rateLimit: { enabled: v } }) },
  { key: 'sessionPersist', icon: 'folder', path: 'session.persist', patch: (v) => ({ session: { persist: v } }) },
  { key: 'contextSummary', icon: 'file', path: 'session.contextSummary.enabled', patch: (v) => ({ session: { contextSummary: { enabled: v } } }) },
];

const { t } = useI18n();
const loading = ref(false);
const busy = ref('');
const error = ref('');
const notice = ref('');
const bots = ref<BotFeatures[]>([]);
const botId = ref('');
const botItems = computed(() =>
  bots.value.map((b) => ({ label: `${b.name || b.id} (${b.id})`, value: b.id })),
);
const bot = computed(
  () => bots.value.find((b) => b.id === botId.value) ?? bots.value[0] ?? null,
);
const yn = (v: unknown) => t(v ? 'moho.shared.on' : 'moho.shared.off');
const feature = (key: string) => bot.value?.features?.[key];

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await mohoV1.featuresRead();
    const d = (res.data ?? {}) as Record<string, unknown>;
    bots.value = Array.isArray(d.bots) ? (d.bots as BotFeatures[]) : [];
    if (!bots.value.some((b) => b.id === botId.value)) {
      botId.value = bots.value[0]?.id ?? '';
    }
  } catch (e) {
    error.value = errorMessage(e, t('moho.features.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function toggle(item: Toggle) {
  if (!bot.value?.features || busy.value) return;
  const id = bot.value.id;
  const value = !bot.value.features[item.key];
  const body = item.patch(value);
  const label = t(`moho.features.toggles.${item.key}.label`);
  busy.value = item.key;
  error.value = '';
  notice.value = '';
  try {
    await confirmed(
      t('moho.features.toggleConfirm', {
        action: t(value ? 'moho.features.turnOn' : 'moho.features.turnOff'),
        label,
        bot: id,
      }),
      'PUT',
      `/api/v1/bots/${encodeURIComponent(id)}`,
      body,
      (h) => mohoV1.botConfigPatch({ path: { botId: id }, body, headers: h }),
    );
    notice.value = t('moho.features.written', {
      path: item.path,
      value: String(value),
    });
    await load();
  } catch (e) {
    if (!isCancelled(e)) error.value = errorMessage(e, t('moho.features.writeFailed'));
  } finally {
    busy.value = '';
  }
}

onMounted(load);
</script>

<template>
  <Card>
    <template #header>
      <span>{{ t('moho.features.title') }}</span>
      <span class="p7-spacer" />
      <div class="p7-field-narrow">
        <Select v-model="botId" :options="botItems" :label="t('moho.shared.bot')" />
      </div>
      <Button variant="tonal" icon="refresh" :loading="loading" @click="load">
        {{ t('common.refresh') }}
      </Button>
    </template>
    <div class="p7-stack">
      <Alert v-if="error" variant="error">{{ error }}</Alert>
      <Alert v-if="notice" variant="success">{{ notice }}</Alert>
      <template v-if="bot">
        <div class="p7-chips">
          <Chip :selected="bot.running">
            {{ t(bot.running ? 'moho.shared.running' : 'moho.shared.stopped') }}
          </Chip>
          <Chip :selected="bot.gatewayConnected">
            {{ t(bot.gatewayConnected ? 'moho.features.gatewayConnected' : 'moho.features.gatewayDisconnected') }}
          </Chip>
          <Chip>{{ t(bot.enabled ? 'moho.features.configEnabled' : 'moho.features.configDisabled') }}</Chip>
          <Chip v-if="bot.configFile">{{ bot.configFile }}</Chip>
          <Chip v-if="bot.localOverride">{{ t('moho.features.localOverride') }}</Chip>
        </div>
        <Alert v-if="bot.invalid" variant="warning">
          {{ t('moho.features.invalidConfig', { msg: bot.invalid }) }}
        </Alert>
        <Alert v-else-if="!bot.features" variant="info">
          {{ t('moho.features.noConfig') }}
        </Alert>
        <template v-else>
          <p class="p7-subtitle">{{ t('moho.features.intro') }}</p>
          <div class="p7-tile-grid is-3">
            <Tile
              v-for="item in TOGGLES"
              :key="item.key"
              :icon="item.icon"
              :label="t(`moho.features.toggles.${item.key}.label`)"
              :sublabel="t(`moho.features.toggles.${item.key}.hint`)"
              :active="Boolean(bot.features[item.key])"
              :disabled="Boolean(busy)"
              @click="toggle(item)"
            >
              <template #trailing>
                <Chip v-if="busy === item.key">…</Chip>
                <Chip v-else-if="item.defaultOff && !bot.features[item.key]">
                  {{ t('moho.features.defaultOff') }}
                </Chip>
              </template>
            </Tile>
          </div>
          <p class="p7-small p7-muted p7-mono">
            {{ TOGGLES.map((item) => item.path).join(' · ') }}
          </p>
          <table class="p7-kv">
            <tbody>
              <tr>
                <td>{{ t('moho.features.adapter') }}</td>
                <td>{{ t('moho.features.adapterValue', { adapter: String(feature('memoryAdapter')) }) }}</td>
              </tr>
              <tr>
                <td>{{ t('moho.features.social') }}</td>
                <td>
                  {{ t('moho.features.socialValue', {
                    chance: String(feature('proactiveChance')),
                    threshold: String(feature('decisionThreshold')),
                  }) }}
                </td>
              </tr>
              <tr>
                <td>{{ t('moho.features.governor') }}</td>
                <td>
                  {{ t('moho.features.governorValue', {
                    budget: String(feature('talkGovernorHourlyBudget')),
                    cooldown: String(feature('talkGovernorCooldownMs')),
                  }) }}
                </td>
              </tr>
              <tr>
                <td>{{ t('moho.features.adminAuth') }}</td>
                <td>
                  {{ t('moho.features.adminAuthValue', {
                    users: String(feature('adminUserCount')),
                    guilds: String(feature('adminGuildCount')),
                  }) }}
                </td>
              </tr>
              <tr>
                <td>{{ t('moho.features.webhook') }}</td>
                <td>
                  {{ t('moho.features.webhookValue', {
                    configured: t(feature('webhookConfigured') ? 'moho.features.webhookConfigured' : 'moho.features.webhookNotConfigured'),
                    state: yn(feature('webhookEnabled')),
                  }) }}
                </td>
              </tr>
              <tr>
                <td>{{ t('moho.features.discordBehavior') }}</td>
                <td>
                  {{ t('moho.features.discordBehaviorValue', {
                    mentions: yn(feature('discordRespondToMentionsOnly')),
                    dm: yn(feature('discordRespondToDM')),
                    ignoreBots: yn(feature('discordIgnoreBots')),
                    logChannel: t(feature('discordLogChannelConfigured') ? 'moho.features.configured' : 'moho.features.notConfigured'),
                  }) }}
                </td>
              </tr>
            </tbody>
          </table>
        </template>
      </template>
      <p v-else-if="!loading" class="p7-muted">{{ t('moho.features.empty') }}</p>
    </div>
  </Card>
</template>
