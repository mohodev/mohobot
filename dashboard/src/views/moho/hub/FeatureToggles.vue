<template>
  <v-card class="mb-4">
    <v-card-title class="d-flex align-center">
      独有功能开关
      <v-spacer />
      <v-select
        v-model="botId"
        :items="botItems"
        item-title="title"
        item-value="value"
        label="Bot"
        variant="outlined"
        density="compact"
        hide-details
        style="max-width: 240px"
      />
      <v-btn class="ml-2" variant="tonal" :loading="loading" @click="load">刷新</v-btn>
    </v-card-title>
    <v-card-text>
      <v-alert v-if="error" type="error" variant="tonal" class="mb-3">{{ error }}</v-alert>
      <v-alert v-if="notice" type="success" variant="tonal" class="mb-3">{{ notice }}</v-alert>
      <template v-if="bot">
        <div class="d-flex flex-wrap ga-2 mb-3">
          <v-chip size="small" :color="bot.running ? 'success' : 'default'">
            {{ bot.running ? '运行中' : '未运行' }}
          </v-chip>
          <v-chip size="small" :color="bot.gatewayConnected ? 'success' : 'default'">
            网关{{ bot.gatewayConnected ? '已连接' : '未连接' }}
          </v-chip>
          <v-chip size="small" variant="tonal">{{ bot.enabled ? '配置启用' : '配置停用' }}</v-chip>
          <v-chip v-if="bot.configFile" size="small" variant="tonal">{{ bot.configFile }}</v-chip>
          <v-chip v-if="bot.localOverride" size="small" color="warning" variant="tonal">
            有 .local.yaml 覆盖（开关已合并显示，写入主文件可能被覆盖层盖住）
          </v-chip>
        </div>
        <v-alert v-if="bot.invalid" type="warning" variant="tonal" class="mb-3">
          配置文件无效，loader 会跳过该 bot：{{ bot.invalid }}
        </v-alert>
        <v-alert v-else-if="!bot.features" type="info" variant="tonal" class="mb-3">
          该 bot 只有运行时实例、没有配置文件，后端未暴露其功能开关状态；先在「机器人」页为它创建配置。
        </v-alert>
        <template v-else>
          <p class="text-body-2 text-medium-emphasis mb-3">
            状态来自 bot 配置文件层（已合并 .local.yaml 并补 schema 默认值；global.yaml 的
            media/memory/ai/session 默认未合并）。切换会深合并写入配置文件，靠热重载或重启生效，
            不是即时内存开关。默认关的功能开启后通常会增加模型调用或主动发言，请逐个确认。
          </p>
          <v-row>
            <v-col v-for="item in toggles" :key="item.key" cols="12" sm="6" lg="4">
              <div class="d-flex align-start">
                <v-switch
                  :model-value="Boolean(bot.features[item.key])"
                  :loading="busy === item.key"
                  :disabled="Boolean(busy)"
                  color="primary"
                  density="compact"
                  hide-details
                  @update:model-value="(v) => toggle(item, Boolean(v))"
                />
                <div class="ml-2">
                  <div class="text-body-2 font-weight-medium">
                    {{ item.label }}
                    <v-chip v-if="item.defaultOff" size="x-small" variant="tonal" class="ml-1">默认关</v-chip>
                  </div>
                  <div class="text-caption text-medium-emphasis">{{ item.hint }}</div>
                  <div class="text-caption text-medium-emphasis">{{ item.path }}</div>
                </div>
              </div>
            </v-col>
          </v-row>
          <v-table density="compact" class="mt-2">
            <tbody>
              <tr><td>长期记忆适配器</td><td>{{ bot.features.memoryAdapter }}（null = 不召回长期记忆）</td></tr>
              <tr><td>社交概率 / 决策阈值</td><td>主动参与 {{ bot.features.proactiveChance }}；decision 阈值 {{ bot.features.decisionThreshold }}</td></tr>
              <tr><td>Talk Governor 预算</td><td>每小时 {{ bot.features.talkGovernorHourlyBudget }} 条，冷却 {{ bot.features.talkGovernorCooldownMs }}ms</td></tr>
              <tr><td>管理员人格授权</td><td>{{ bot.features.adminUserCount }} 个用户 / {{ bot.features.adminGuildCount }} 个服务器（名单不回显）</td></tr>
              <tr><td>入站 Webhook</td><td>{{ bot.features.webhookConfigured ? '已配置 uuid' : '未配置 uuid' }}，开关{{ bot.features.webhookEnabled ? '开' : '关' }}</td></tr>
              <tr><td>Discord 行为</td><td>仅 @ 回复 {{ yn(bot.features.discordRespondToMentionsOnly) }}；私信 {{ yn(bot.features.discordRespondToDM) }}；忽略其他 bot {{ yn(bot.features.discordIgnoreBots) }}；运维日志频道{{ bot.features.discordLogChannelConfigured ? '已配置' : '未配置' }}</td></tr>
            </tbody>
          </v-table>
        </template>
      </template>
      <p v-else-if="!loading" class="text-medium-emphasis">暂无 bot 配置。</p>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { confirmed } from '@/api/moho';
import { mohoV1 } from '@/api/moho-v1';
import { pageErrorMessage } from '@/utils/mohoPages.mjs';

interface BotFeatures {
  id: string; name?: string; enabled?: boolean; running?: boolean;
  gatewayConnected?: boolean; configFile?: string | null; localOverride?: boolean;
  invalid?: string; features: Record<string, unknown> | null;
}
interface Toggle { key: string; label: string; hint: string; path: string; patch: (v: boolean) => Record<string, unknown>; defaultOff?: boolean }

const toggles: Toggle[] = [
  { key: 'emotion', label: '情绪 / 关系', hint: '好感度与八维心情分析，每轮多一次小模型调用', path: 'emotion.enabled', patch: (v) => ({ emotion: { enabled: v } }), defaultOff: true },
  { key: 'songs', label: '歌曲知识', hint: '识别歌名/歌词片段并注入歌曲信息（需同步曲库）', path: 'songs.enabled', patch: (v) => ({ songs: { enabled: v } }), defaultOff: true },
  { key: 'messagePlanner', label: 'Message Planner', hint: '规则决定回复后再用 LLM 判断是否值得回（私信/@ 不受限）', path: 'messagePlanner.enabled', patch: (v) => ({ messagePlanner: { enabled: v } }), defaultOff: true },
  { key: 'useDecisionProvider', label: 'Decision Provider', hint: 'Planner 改问 decision 供应商（需 Planner 开 + 已配 decision）', path: 'messagePlanner.useDecisionProvider', patch: (v) => ({ messagePlanner: { useDecisionProvider: v } }), defaultOff: true },
  { key: 'proactiveParticipation', label: '主动参与群聊', hint: '没人 @ 时也按概率插话', path: 'social.proactiveParticipation', patch: (v) => ({ social: { proactiveParticipation: v } }), defaultOff: true },
  { key: 'talkGovernor', label: 'Talk Governor', hint: '主动发言的小时预算/冷却/连发上限', path: 'social.talkGovernor.enabled', patch: (v) => ({ social: { talkGovernor: { enabled: v } } }), defaultOff: true },
  { key: 'jargonMemory', label: '黑话记忆', hint: '学习群内黑话并召回（审核在人格设定→黑话）', path: 'jargonMemory.enabled', patch: (v) => ({ jargonMemory: { enabled: v } }), defaultOff: true },
  { key: 'personaAb', label: '人格 A/B 评估', hint: '私信偶尔双答盲投，成本约三倍', path: 'personaAb.enabled', patch: (v) => ({ personaAb: { enabled: v } }), defaultOff: true },
  { key: 'presence', label: 'Discord 状态投影', hint: '把角色活动粗粒度投影到 Discord presence', path: 'presence.enabled', patch: (v) => ({ presence: { enabled: v } }), defaultOff: true },
  { key: 'adminPersona', label: '管理员人格（? 指令）', hint: '仅此 bot 响应 ? 管理指令，仍受用户/角色名单限制', path: 'admin.enabled', patch: (v) => ({ admin: { enabled: v } }), defaultOff: true },
  { key: 'memoryEnabled', label: '长期记忆', hint: '适配器为 null 时开启也不召回，见下方适配器', path: 'memory.enabled', patch: (v) => ({ memory: { enabled: v } }) },
  { key: 'media', label: '媒体理解', hint: '附件下载 + vision/OCR（主机白名单限制）', path: 'media.enabled', patch: (v) => ({ media: { enabled: v } }), defaultOff: true },
  { key: 'knowledge', label: '知识库注入', hint: '仅注入已绑定到该 bot/角色的知识库', path: 'knowledge.enabled', patch: (v) => ({ knowledge: { enabled: v } }), defaultOff: true },
  { key: 'skills', label: '技能包注入', hint: '把已启用技能摘要注入上下文（脚本不执行）', path: 'skills.enabled', patch: (v) => ({ skills: { enabled: v } }), defaultOff: true },
  { key: 'aiTools', label: 'AI 工具调用', hint: '回复路径 function calling，开启后强制非流式', path: 'ai.tools.enabled', patch: (v) => ({ ai: { tools: { enabled: v } } }), defaultOff: true },
  { key: 'repeatGuard', label: '重复消息防护', hint: '忽略刷屏/回声循环的重复文本', path: 'repeatGuard.enabled', patch: (v) => ({ repeatGuard: { enabled: v } }) },
  { key: 'rateLimit', label: '单用户限流', hint: '窗口内消息数上限', path: 'rateLimit.enabled', patch: (v) => ({ rateLimit: { enabled: v } }) },
  { key: 'sessionPersist', label: '会话持久化', hint: '重启后恢复会话上下文', path: 'session.persist', patch: (v) => ({ session: { persist: v } }) },
  { key: 'contextSummary', label: '上下文摘要', hint: '超长上下文先摘要再截断', path: 'session.contextSummary.enabled', patch: (v) => ({ session: { contextSummary: { enabled: v } } }) },
];

const loading = ref(false);
const busy = ref('');
const error = ref('');
const notice = ref('');
const bots = ref<BotFeatures[]>([]);
const botId = ref('');
const botItems = computed(() => bots.value.map((b) => ({ title: `${b.name || b.id}（${b.id}）`, value: b.id })));
const bot = computed(() => bots.value.find((b) => b.id === botId.value) ?? bots.value[0] ?? null);
const yn = (v: unknown) => (v ? '开' : '关');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await mohoV1.featuresRead();
    const d = (res.data ?? {}) as Record<string, unknown>;
    bots.value = Array.isArray(d.bots) ? (d.bots as BotFeatures[]) : [];
    if (!bots.value.some((b) => b.id === botId.value)) botId.value = bots.value[0]?.id ?? '';
  } catch (e) {
    error.value = pageErrorMessage(e, '读取功能开关失败');
  } finally {
    loading.value = false;
  }
}

async function toggle(item: Toggle, value: boolean) {
  if (!bot.value) return;
  const id = bot.value.id;
  const body = item.patch(value);
  busy.value = item.key;
  error.value = '';
  try {
    await confirmed(
      `${value ? '开启' : '关闭'}「${item.label}」（${id}）`,
      'PUT',
      `/api/v1/bots/${encodeURIComponent(id)}`,
      body,
      (h) => mohoV1.botConfigPatch({ path: { botId: id }, body, headers: h }),
    );
    notice.value = `已写入 ${item.path}=${value}，热重载或重启后生效。`;
    await load();
  } catch (e) {
    if (e instanceof Error && e.message === '操作已取消') return;
    error.value = pageErrorMessage(e, '写入开关失败');
  } finally {
    busy.value = '';
  }
}

onMounted(load);
</script>
