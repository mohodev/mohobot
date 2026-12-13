import { markRaw, type Component } from 'vue';
import {
  BookSearch,
  Bot,
  Box,
  Clock3,
  Database,
  Heart,
  House,
  Puzzle,
  SlidersHorizontal,
  ListChecks,
  Sparkles,
  Users,
} from '@lucide/vue';

export interface menu {
  header?: string;
  value?: string;
  title?: string;
  icon?: string | Component;
  to?: string;
  divider?: boolean;
  chip?: string;
  chipColor?: string;
  chipVariant?: string;
  chipIcon?: string;
  children?: menu[];
  disabled?: boolean;
  type?: string;
  subCaption?: string;
  isRawTitle?: boolean;
  collapsible?: boolean;
  pluginInfo?: {
    id: string;
    displayName?: string;
    author?: string | null;
    version?: string;
  };
  groupToggle?: boolean;
}

// AstrBot 4.28「更多功能」折叠组（自定义规则/未来任务/子代理编排，插件页也落此组）。
export const EXTENSION_GROUP_KEY = 'core.navigation.groups.more';
export const MOHO_GROUP_KEY = 'core.navigation.groups.moho';

// 注意：这个文件现在包含i18n键值而不是直接的文本
// 在组件中使用时需要通过t()函数进行翻译
// 所有键名都使用 core.navigation.* 格式
const sidebarItem: menu[] = [
  // AstrBot 4.28 单列主导航（无分组标题）：欢迎→机器人→模型提供商→插件→
  // 配置文件→知识库→人格设定→数据与日志。
  {
    title: 'core.navigation.welcome',
    icon: markRaw(House),
    to: '/welcome',
  },
  {
    title: 'core.navigation.platforms',
    icon: markRaw(Bot),
    to: '/platforms',
  },
  {
    title: 'core.navigation.providers',
    icon: markRaw(Box),
    to: '/providers',
  },
  {
    title: 'core.navigation.extension',
    icon: markRaw(Puzzle),
    to: '/extension',
  },
  {
    title: 'core.navigation.config',
    icon: markRaw(SlidersHorizontal),
    to: '/config',
  },
  {
    title: 'core.navigation.knowledgeBase',
    icon: markRaw(BookSearch),
    to: '/knowledge-base',
  },
  {
    title: 'core.navigation.persona',
    icon: markRaw(Heart),
    to: '/persona'
  },
  {
    title: 'core.navigation.data',
    icon: markRaw(Database),
    to: '/data'
  },
  {
    header: EXTENSION_GROUP_KEY,
    collapsible: true,
    groupToggle: true,
  },
  {
    title: 'core.navigation.sessionManagement',
    icon: markRaw(ListChecks),
    to: '/session-management'
  },
  {
    title: 'core.navigation.cron',
    icon: markRaw(Clock3),
    to: '/tasks?tab=cron'
  },
  {
    title: 'core.navigation.subagent',
    icon: markRaw(Users),
    to: '/subagents'
  },
  // MohoBot 独有组保留，位置后置于 AstrBot 主导航与更多功能之后。
  {
    header: MOHO_GROUP_KEY,
    collapsible: true,
    groupToggle: true,
  },
  {
    title: 'core.navigation.mohoHub',
    icon: markRaw(Sparkles),
    to: '/moho'
  },
  {
    title: 'core.navigation.mohoBots',
    icon: markRaw(Bot),
    to: '/bots'
  },
  {
    title: 'core.navigation.models',
    icon: markRaw(Box),
    to: '/models'
  },

];

export default sidebarItem;
