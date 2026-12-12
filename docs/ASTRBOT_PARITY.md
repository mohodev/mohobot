# 与 AstrBot 无差别对齐清单（Discord 精简版）

目标：MohoBot 的控制台与 AstrBot **外观、交互、导航、路由、API 形状无差别**；
后端只支持 Discord 平台（平台适配层不做 QQ/OneBot/WebChat）。

不在范围：插件市场/远程安装升级、TOTP、升级/更新流、stats 上报等联网功能
（AstrBot 基座代码在前端保留入口，但 MohoBot 后端不实现，页面应在无数据时
优雅降级为空状态，而不是报错或留下死按钮）。

## 差异审计（2026-12-12）

### 1. 导航与分组

现状：侧边栏多了一个独立的 `MohoBot` 分组（世界/设备/好感度/记忆/黑话/
会话/用户/模型/调试/服务健康），AstrBot 本体没有这一组。

收口：去掉独立分组。MohoBot 专属功能并入 AstrBot 对应入口：

| 功能 | AstrBot 入口 |
| --- | --- |
| 会话 / 聊天记录 / 审计类 | 数据 → 对话（Conversation） |
| 平台日志 | 数据 → 日志（Console） |
| 模型健康 / 用量 | 模型提供商页统计区 |
| 未来任务 | 定时任务（已有，指向 /tasks） |
| 调试聊天 | 模型提供商 / 聊天页「调试」入口 |
| 世界 / 设备 / 好感度 / 记忆 / 黑话 | 人格设定扩展区（persona 域） |
| 用户 / 令牌 | 系统设置内「访问控制」区 |
| 服务健康 | 总览页状态区 |

要求：每个入口在 AstrBot 里本来就存在；不新造导航层级、不新造分组名。

### 2. API 形状

现状：AstrBot 前端（`dashboard/src/api/generated/openapi-v1`，249 条路径）
调用的 `/api/v1/*` 在 MohoBot 后端**一个都没有**；父子页面能跑，是因为
moho 专属页走的是 `/api/*`（105 条），基座页面多数处于「数据为空」状态。

收口分域（按页面点开即报错的优先级排）：

1. auth：login/logout/setup/setup-status/account（前端已适配 MohoBot
   `POST /api/auth/login`，需对齐响应形状）
2. bots/platforms：Discord-only 列表与网关状态
3. providers：供应商列表/健康/测试（只读+探测，配置仍走文件）
4. chat/conversations/sessions：会话列表、历史、消息流（Discord 频道映射）
5. personas：人格列表/详情/CRUD
6. plugins：本地插件列表/启停/重载（无市场、无远程安装）
7. knowledge-bases：CRUD + 文档（已有 /api/knowledge-bases，需在 /api/v1 镜像）
8. logs/trace：日志历史与实时流（Console/Trace 组件已在用）
9. config/system-config：只读展示（配置发布仍走既有流程）
10. files/backups：上传下载与备份（最低优先级，可先返回空集合）

原则：形状对齐 AstrBot 的 OpenAPI（字段名、envelope、分页参数），
实现复用既有 `/api/*` 服务层，`/api/v1` 只做形状适配，不复制业务逻辑。

### 3. 品牌与版本

现状：侧边栏品牌名是 `AstrBot`、页脚版本号读 `astrbotVersion` 但后端
没有版本接口所以永远为空；`<title>` 是 `MohoBot Dashboard`。

收口：品牌显示与 AstrBot 一致（`AstrBot`）；版本号接后端真实版本
（`GET /api/status` 增加 `version`，或新增 `/api/v1/stats/version` 兼容形状）。
内部存储键名（`astrbot:*`、`moho-admin-*`）不外显，不改。

### 4. 样式与组件

现状：已用 AstrBot 基座（Vuetify + SCSS 标记 + Lucide 图标），这一点是对的。
MohoBot 专属页面保持基座页面的拼法（标题行、过滤栏、JSON 块、表格密度），
不自创样式体系、不新造组件库。

## 验收

- 每个导航入口点开不报错、无死按钮、无裸 JSON 倾倒（结构化表格/键值展示）
- 前端不再出现对 `/api/v1/*` 的 404/403（route policy 拒绝）——被调用的
  路径必须有真实实现或显式空集合实现
- `webui-contract.test.ts` 与 dashboard node 测试保持绿
