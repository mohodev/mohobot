<template>
  <v-container fluid class="pa-4">
    <div class="d-flex align-center mb-1">
      <h1 class="text-h5">MohoBot 功能总览</h1>
    </div>
    <p class="text-body-2 text-medium-emphasis mb-4">
      MohoBot 独有功能（AstrBot 前端没有对应概念的部分）集中在这里：开关状态看得见、点得动；
      已有专页的功能给入口卡片，未暴露后端的明确标注。对照表见仓库 docs/MOHO_WEBUI.md。
    </p>

    <v-row class="mb-2">
      <v-col v-for="entry in entries" :key="entry.to" cols="12" sm="6" lg="3">
        <v-card :to="entry.to" class="h-100" variant="outlined">
          <v-card-title class="text-subtitle-1">{{ entry.title }}</v-card-title>
          <v-card-text class="text-body-2 text-medium-emphasis">{{ entry.hint }}</v-card-text>
        </v-card>
      </v-col>
    </v-row>

    <v-alert type="info" variant="tonal" class="mb-4">
      Discord 广播（broadcast）后端未暴露 WebUI/API：只能在 Discord 里由管理员人格用
      <code>?广播 内容</code> 预览、<code>?广播确认</code> 发送、<code>?广播取消</code> 取消（两步确认）。
      Guild 清单/规划/应用在「机器人运行」页；future tasks 与 interval 任务在「未来任务」页。
    </v-alert>

    <FeatureToggles />
    <MemoryGovernance />
    <BehaviorPanel />
    <CharactersPanel />
    <NeoSkillsPanel />
    <OpsPanel />
    <ConfigPublicationPanel />
  </v-container>
</template>

<script setup lang="ts">
import FeatureToggles from './hub/FeatureToggles.vue';
import MemoryGovernance from './hub/MemoryGovernance.vue';
import BehaviorPanel from './hub/BehaviorPanel.vue';
import CharactersPanel from './hub/CharactersPanel.vue';
import NeoSkillsPanel from './hub/NeoSkillsPanel.vue';
import OpsPanel from './hub/OpsPanel.vue';
import ConfigPublicationPanel from './hub/ConfigPublicationPanel.vue';

const entries = [
  { to: '/bots', title: '机器人运行 / Discord 网关', hint: '运行状态、网关延迟、每 bot 插件、guild 清单/规划/应用、重启' },
  { to: '/persona/world', title: '世界', hint: '世界状态、今日计划、日程与信任确认、事件写入、时间推进' },
  { to: '/persona/device', title: '设备', hint: '角色设备状态与转移（勿扰/电量/活动）' },
  { to: '/persona/affinity', title: '好感度', hint: '关系分数查看与人工调整' },
  { to: '/persona/memory', title: '长期 / 情景记忆', hint: '记忆列表、详情、删除、向量化状态' },
  { to: '/persona/jargon', title: '黑话', hint: '黑话候选审核（批准/拒绝）' },
  { to: '/tasks', title: '未来任务', hint: 'interval 任务与 future tasks：新建、暂停/恢复、reconcile' },
  { to: '/models', title: '模型运营', hint: '模型目录、健康、用量与运营看板' },
  { to: '/data/sessions', title: '会话与审计', hint: '会话、Discord 聊天日志、admin/operator/披露审计' },
  { to: '/settings#access', title: '用户与令牌', hint: '管理员账号、登录会话、临时令牌' },
  { to: '/extension/mcp', title: 'MCP 服务器', hint: 'MCP 服务器配置与启停（策略/直调在本页下方）' },
  { to: '/providers', title: '模型提供商', hint: '含 decision provider 配置（Planner 决策用）' },
];
</script>
